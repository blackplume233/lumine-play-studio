use std::ffi::c_void;
use std::fs::{self, File, OpenOptions};
use std::io::{self, BufRead, BufReader, BufWriter, Read, Seek, SeekFrom, Write};
use std::mem::size_of;
use std::os::windows::{ffi::OsStrExt, fs::OpenOptionsExt, io::AsRawHandle, process::CommandExt};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::{mpsc::{self, Receiver}, Arc};
use std::thread;
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use windows::core::PCWSTR;
use windows::Win32::Foundation::{CloseHandle, HANDLE};
use windows::Win32::Storage::FileSystem::{MoveFileExW, MOVEFILE_REPLACE_EXISTING, MOVEFILE_WRITE_THROUGH};
use windows::Win32::System::JobObjects::{
    AssignProcessToJobObject, CreateJobObjectW, JobObjectExtendedLimitInformation,
    SetInformationJobObject, JOBOBJECT_EXTENDED_LIMIT_INFORMATION, JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
};
use windows::Win32::System::Threading::CREATE_NO_WINDOW;

use super::{update, Frame, Shared, ARCHIVE_INTERVAL};

const SEGMENT_FRAMES: usize = 150;
pub(super) const DEFAULT_VIDEO_LIMIT_SECONDS: u32 = 300;
const MAX_FRAME_ID: u64 = 99_999_999;
const FRAME_LOG: &str = "frames.jsonl";
const SEGMENT_LOG: &str = "segments.jsonl";
const PLAYLIST: &str = ".obs.ffconcat";
const VIDEO_TEMP: &str = ".obs.mp4.part";

pub(super) struct Archive {
    directory: PathBuf,
    video_limit: f64,
    _lock: File,
    pub(super) last_frame_id: u64,
    pub(super) elapsed_floor: f64,
}

impl Archive {
    pub(super) fn open(directory: &Path, video_limit_seconds: u32) -> io::Result<Self> {
        fs::create_dir_all(directory)?;
        let lock = OpenOptions::new().write(true).create(true).truncate(false).share_mode(0)
            .open(directory.join(".obs.lock"))?;
        fs::create_dir_all(directory.join("frames"))?;
        fs::create_dir_all(directory.join("segments"))?;
        repair_tail(&directory.join(FRAME_LOG))?;
        let indexed = last_indexed_frame(directory)?;
        repair_tail(&directory.join(SEGMENT_LOG))?;
        let mut last_frame_id = indexed.as_ref().map_or(0, |row| row.frame_id);
        let elapsed_floor = indexed.map_or(0.0, |row| row.elapsed);
        for entry in fs::read_dir(directory.join("frames"))? {
            let name = entry?.file_name();
            let name = name.to_string_lossy();
            let stem = name.strip_suffix(".jpg").or_else(|| name.strip_suffix(".jpg.part"));
            if let Some(id) = stem.filter(|stem| stem.len() == 8).and_then(|stem| stem.parse::<u64>().ok()) {
                last_frame_id = last_frame_id.max(id);
            }
        }
        Ok(Self { directory: directory.to_owned(), video_limit: f64::from(video_limit_seconds), _lock: lock, last_frame_id, elapsed_floor })
    }

    pub(super) fn run(self, frames: Receiver<Arc<Frame>>, ffmpeg: &Path, state: &Shared) -> Result<(), String> {
        thread::scope(|scope| {
            let (wake, updates) = mpsc::sync_channel(1);
            let encoder = scope.spawn(|| self.encode(updates, ffmpeg, state));
            let result = self.write_frames(frames, &wake, state);
            drop(wake);
            if let Err(error) = &result {
                update(state, |state| state.archive_error = Some(format!("Archive frame: {error}")));
            }
            let encoded = encoder.join().map_err(|_| "OBS encoder thread panicked".to_string())?;
            if let Some(error) = state.0.lock().unwrap().archive_error.as_ref() {
                eprintln!("OBS recording: {error}");
            }
            result.map_err(|error| format!("Archive frame: {error}"))?;
            encoded
        })
    }

    fn write_frames(&self, frames: Receiver<Arc<Frame>>, wake: &mpsc::SyncSender<()>, state: &Shared) -> io::Result<()> {
        let mut index = OpenOptions::new().append(true).open(self.directory.join(FRAME_LOG))?;
        for frame in frames {
            if frame.meta.frame_id > MAX_FRAME_ID {
                return Err(io::Error::other("Session exhausted its frame IDs"));
            }
            let relative = frame_name(frame.meta.frame_id);
            let partial = self.directory.join(format!("{relative}.part"));
            let mut file = OpenOptions::new().write(true).create_new(true).open(&partial)?;
            file.write_all(&frame.jpeg)?;
            file.sync_all()?;
            drop(file);
            move_file(&partial, &self.directory.join(&relative), false)?;
            let mut meta = frame.meta.clone();
            meta.file = Some(relative);
            append_json(&mut index, &meta)?;
            let evidence = Arc::new(Frame {
                meta,
                jpeg: Arc::clone(&frame.jpeg),
                raw: Arc::clone(&frame.raw),
                observed: frame.observed,
            });
            update(state, |state| {
                if state.raw.as_ref().is_none_or(|raw| Arc::ptr_eq(&evidence.raw, raw)) {
                    state.evidence_requested = false;
                }
                state.latest_evidence = Some(evidence);
            });
            let _ = wake.try_send(());
        }
        Ok(())
    }

    fn encode(&self, updates: Receiver<()>, ffmpeg: &Path, state: &Shared) -> Result<(), String> {
        if self.video_limit == 0.0 {
            while updates.recv().is_ok() {}
            return Ok(());
        }
        let mut segments = SegmentWriter::open(&self.directory, self.video_limit);
        let mut attempted_error = None;
        loop {
            let ending = updates.recv().is_err();
            let result = match &mut segments {
                Ok(writer) if attempted_error.is_none() => writer.advance(ffmpeg, ending),
                Ok(_) => Ok(()),
                Err(error) => Err(error.to_string()),
            };
            if let Err(error) = result {
                update(state, |state| state.archive_error = Some(error.clone()));
                attempted_error = Some(error);
            }
            if ending {
                break;
            }
        }
        match finalize(&self.directory, ffmpeg, self.last_frame_id, self.video_limit) {
            Ok(()) => attempted_error.map_or(Ok(()), Err),
            Err(error) => {
                update(state, |state| state.archive_error = Some(error.clone()));
                Err(error)
            }
        }
    }
}

fn repair_tail(path: &Path) -> io::Result<()> {
    let mut file = OpenOptions::new().read(true).write(true).create(true).truncate(false).open(path)?;
    let original_end = file.metadata()?.len();
    let mut end = original_end;
    let mut buffer = [0; 4096];
    while end != 0 {
        let start = end.saturating_sub(buffer.len() as u64);
        file.seek(SeekFrom::Start(start))?;
        let chunk = &mut buffer[..(end - start) as usize];
        file.read_exact(chunk)?;
        if let Some(newline) = chunk.iter().rposition(|&byte| byte == b'\n') {
            let durable_end = start + newline as u64 + 1;
            return if durable_end == original_end { Ok(()) } else { file.set_len(durable_end) };
        }
        end = start;
    }
    file.set_len(0)
}

fn last_indexed_frame(directory: &Path) -> io::Result<Option<ArchivedFrame>> {
    let mut file = File::open(directory.join(FRAME_LOG))?;
    let end = file.metadata()?.len();
    file.seek(SeekFrom::Start(end.saturating_sub(8192)))?;
    let mut tail = Vec::new();
    file.read_to_end(&mut tail)?;
    Ok(tail.rsplit(|&byte| byte == b'\n').find_map(|line| {
        serde_json::from_slice::<ArchivedFrame>(line).ok().filter(ArchivedFrame::valid)
    }))
}

fn append_json(file: &mut File, row: &impl Serialize) -> io::Result<()> {
    let mut line = serde_json::to_vec(row).map_err(io::Error::other)?;
    line.push(b'\n');
    file.write_all(&line)?;
    file.sync_data()
}

fn frame_name(id: u64) -> String {
    format!("frames/{id:08}.jpg")
}

#[derive(Deserialize)]
struct ArchivedFrame {
    frame_id: u64,
    elapsed: f64,
    file: String,
}

impl ArchivedFrame {
    fn valid(&self) -> bool {
        self.frame_id <= MAX_FRAME_ID && self.elapsed.is_finite() && self.elapsed >= 0.0
            && self.file == frame_name(self.frame_id)
    }
}

struct FrameCursor {
    file: BufReader<File>,
    line: String,
}

impl FrameCursor {
    fn open(directory: &Path) -> io::Result<Self> {
        Ok(Self { file: BufReader::new(File::open(directory.join(FRAME_LOG))?), line: String::new() })
    }

    fn next(&mut self, directory: &Path) -> io::Result<Option<ArchivedFrame>> {
        loop {
            if self.file.read_line(&mut self.line)? == 0 || !self.line.ends_with('\n') {
                return Ok(None);
            }
            let result = serde_json::from_str::<ArchivedFrame>(&self.line);
            self.line.clear();
            if let Ok(row) = result {
                if row.valid() && directory.join(&row.file).is_file() {
                    return Ok(Some(row));
                }
            }
        }
    }
}

#[derive(Deserialize, Serialize)]
struct Segment {
    file: String,
    start: f64,
    end: f64,
    duration: f64,
    frame_start: u64,
    frame_end: u64,
    #[serde(default)]
    stream_copy: bool,
}

impl Segment {
    fn valid(&self, directory: &Path) -> bool {
        self.file.strip_prefix("segments/segment-")
            .and_then(|name| name.strip_suffix(".mp4"))
            .is_some_and(|digits| !digits.is_empty() && digits.bytes().all(|byte| byte.is_ascii_digit()))
            && self.start >= 0.0 && self.end.is_finite() && self.end > self.start
            && self.frame_end >= self.frame_start && directory.join(&self.file).is_file()
    }
}

struct SegmentWriter {
    directory: PathBuf,
    video_limit: f64,
    index: File,
    reader: FrameCursor,
    covered: u64,
    next_number: u64,
    frames: Vec<ArchivedFrame>,
    limit_reached: bool,
}

impl SegmentWriter {
    fn open(directory: &Path, video_limit: f64) -> io::Result<Self> {
        let path = directory.join(SEGMENT_LOG);
        let mut covered = 0;
        for line in BufReader::new(File::open(&path)?).lines() {
            if let Ok(row) = serde_json::from_str::<Segment>(&line?) {
                if row.valid(directory) {
                    covered = covered.max(row.frame_end);
                }
            }
        }
        let mut last_number = 0;
        for entry in fs::read_dir(directory.join("segments"))? {
            let name = entry?.file_name();
            if let Some(number) = name.to_string_lossy().strip_prefix("segment-")
                .and_then(|name| name.strip_suffix(".mp4")).and_then(|name| name.parse::<u64>().ok())
            {
                last_number = last_number.max(number);
            }
        }
        Ok(Self {
            directory: directory.to_owned(), index: OpenOptions::new().append(true).open(path)?,
            video_limit,
            reader: FrameCursor::open(directory)?, covered, next_number: last_number + 1,
            frames: Vec::with_capacity(SEGMENT_FRAMES),
            limit_reached: false,
        })
    }

    fn advance(&mut self, ffmpeg: &Path, ending: bool) -> Result<(), String> {
        if self.limit_reached {
            return Ok(());
        }
        while let Some(row) = self.reader.next(&self.directory).map_err(|e| format!("Read frame index: {e}"))? {
            if row.frame_id <= self.covered {
                continue;
            }
            if row.elapsed >= self.video_limit {
                if !self.frames.is_empty() {
                    self.flush(ffmpeg, self.video_limit)?;
                }
                self.limit_reached = true;
                break;
            }
            if self.frames.len() >= SEGMENT_FRAMES {
                self.flush(ffmpeg, row.elapsed)?;
            }
            self.frames.push(row);
        }
        if ending {
            if let Some(last) = self.frames.last() {
                self.flush(ffmpeg, last.elapsed + ARCHIVE_INTERVAL.as_secs_f64())?;
            }
        }
        Ok(())
    }

    fn flush(&mut self, ffmpeg: &Path, end: f64) -> Result<(), String> {
        let first = self.frames.first().expect("segment contains frames");
        let last = self.frames.last().expect("segment contains frames");
        let end = end.max(last.elapsed + 0.04).min(self.video_limit);
        let mut playlist = Playlist::new(&self.directory).map_err(|e| format!("Create segment playlist: {e}"))?;
        for pair in self.frames.windows(2) {
            playlist.add(&pair[0], pair[1].elapsed).map_err(|e| format!("Write segment playlist: {e}"))?;
        }
        playlist.finish(last, end).map_err(|e| format!("Finish segment playlist: {e}"))?;
        let file = format!("segments/segment-{:06}.mp4", self.next_number);
        encode(ffmpeg, &self.directory, Duration::from_secs(180), VideoSource::Frames)?;
        move_file(&self.directory.join(VIDEO_TEMP), &self.directory.join(&file), false)
            .map_err(|e| format!("Publish recording segment: {e}"))?;
        let row = Segment {
            file, start: first.elapsed, end, duration: end - first.elapsed,
            frame_start: first.frame_id, frame_end: last.frame_id,
            stream_copy: true,
        };
        append_json(&mut self.index, &row).map_err(|e| format!("Index recording segment: {e}"))?;
        self.frames.clear();
        self.next_number += 1;
        Ok(())
    }
}

struct Playlist(BufWriter<File>);

impl Playlist {
    fn new(directory: &Path) -> io::Result<Self> {
        let mut file = BufWriter::new(File::create(directory.join(PLAYLIST))?);
        writeln!(file, "ffconcat version 1.0")?;
        Ok(Self(file))
    }

    fn add(&mut self, frame: &ArchivedFrame, until: f64) -> io::Result<()> {
        writeln!(self.0, "file '{}'\noption framerate 1000\nduration {:.6}", frame.file, (until - frame.elapsed).max(0.001))
    }

    fn finish(mut self, last: &ArchivedFrame, end: f64) -> io::Result<()> {
        self.add(last, end)?;
        writeln!(self.0, "file '{}'\noption framerate 1000", last.file)?;
        self.0.flush()
    }

    fn segment(&mut self, part: &Segment, next_start: Option<f64>) -> io::Result<()> {
        writeln!(self.0, "file '{}'", part.file)?;
        if let Some(next_start) = next_start {
            writeln!(self.0, "outpoint {:.6}\nduration {:.6}", part.end - part.start, next_start - part.start)?;
        }
        Ok(())
    }
}

fn finalize(directory: &Path, ffmpeg: &Path, previous_last: u64, video_limit: f64) -> Result<(), String> {
    let result = finalize_recording(directory, ffmpeg, previous_last, video_limit);
    let _ = fs::remove_file(directory.join(PLAYLIST));
    let _ = fs::remove_file(directory.join(VIDEO_TEMP));
    result.map_err(|error| format!("Finalize OBS recording: {error}"))
}

fn finalize_recording(directory: &Path, ffmpeg: &Path, previous_last: u64, video_limit: f64) -> Result<(), String> {
    let Some(indexed) = last_indexed_frame(directory).map_err(|e| e.to_string())? else {
        return Ok(());
    };
    let canonical = directory.join("recording.mp4");
    let version = directory.join(format!("recording-{:08}.mp4", indexed.frame_id));
    if indexed.frame_id <= previous_last {
        let changed = fs::metadata(directory.join(FRAME_LOG)).and_then(|index| index.modified());
        if changed.is_ok_and(|changed| {
            [&canonical, &version].iter().any(|path| {
                fs::metadata(path).and_then(|media| media.modified()).is_ok_and(|mtime| mtime >= changed)
            })
        }) {
            return Ok(());
        }
    }

    let copied = write_segment_playlist(directory, video_limit).map_err(|e| e.to_string())?
        && encode(ffmpeg, directory, Duration::from_secs(180), VideoSource::Segments).is_ok();
    if !copied {
        let count = write_frame_playlist(directory, video_limit).map_err(|e| e.to_string())?;
        if count == 0 {
            return Ok(());
        }
        encode(ffmpeg, directory, Duration::from_secs(180 + count / 5), VideoSource::Frames)?;
    }
    let temporary = directory.join(VIDEO_TEMP);
    if move_file(&temporary, &canonical, true).is_err() {
        move_file(&temporary, &version, false).map_err(|e| e.to_string())?;
    }
    Ok(())
}

fn write_segment_playlist(directory: &Path, video_limit: f64) -> io::Result<bool> {
    let mut frames = FrameCursor::open(directory)?;
    let mut first_uncovered = frames.next(directory)?;
    let mut previous: Option<Segment> = None;
    let mut playlist = Playlist::new(directory)?;
    for line in BufReader::new(File::open(directory.join(SEGMENT_LOG))?).lines() {
        let Ok(part) = serde_json::from_str::<Segment>(&line?) else { return Ok(false) };
        if part.start >= video_limit {
            break;
        }
        if part.end > video_limit {
            return Ok(false);
        }
        if !part.stream_copy || !part.valid(directory) {
            return Ok(false);
        }
        let Some(mut frame) = first_uncovered.take() else { return Ok(false) };
        if frame.frame_id != part.frame_start || (frame.elapsed - part.start).abs() > 0.001 {
            return Ok(false);
        }
        while frame.frame_id < part.frame_end {
            let Some(next) = frames.next(directory)? else { return Ok(false) };
            frame = next;
        }
        if frame.frame_id != part.frame_end || frame.elapsed > part.end {
            return Ok(false);
        }
        let next_start = part.start;
        if let Some(previous) = previous.replace(part) {
            if next_start < previous.end {
                return Ok(false);
            }
            playlist.segment(&previous, Some(next_start))?;
        }
        first_uncovered = frames.next(directory)?;
    }
    if first_uncovered.is_some_and(|frame| frame.elapsed < video_limit) {
        return Ok(false);
    }
    let Some(last) = previous else { return Ok(false) };
    playlist.segment(&last, None)?;
    playlist.0.flush()?;
    Ok(true)
}

fn write_frame_playlist(directory: &Path, video_limit: f64) -> io::Result<u64> {
    let mut cursor = FrameCursor::open(directory)?;
    let Some(mut last) = cursor.next(directory)? else { return Ok(0) };
    if last.elapsed >= video_limit {
        return Ok(0);
    }
    let mut count = 1;
    let mut playlist = Playlist::new(directory)?;
    while let Some(next) = cursor.next(directory)? {
        if next.elapsed >= video_limit {
            break;
        }
        playlist.add(&last, next.elapsed)?;
        last = next;
        count += 1;
    }
    playlist.finish(&last, (last.elapsed + ARCHIVE_INTERVAL.as_secs_f64()).min(video_limit))?;
    Ok(count)
}

fn wide(path: &Path) -> Vec<u16> {
    path.as_os_str().encode_wide().chain([0]).collect()
}

fn move_file(from: &Path, to: &Path, replace: bool) -> io::Result<()> {
    let from = wide(from);
    let to = wide(to);
    let mut flags = MOVEFILE_WRITE_THROUGH;
    if replace {
        flags |= MOVEFILE_REPLACE_EXISTING;
    }
    unsafe { MoveFileExW(PCWSTR(from.as_ptr()), PCWSTR(to.as_ptr()), flags) }.map_err(io::Error::other)
}

struct EncoderJob(HANDLE);

impl EncoderJob {
    fn new() -> windows::core::Result<Self> {
        let job = Self(unsafe { CreateJobObjectW(None, PCWSTR::null()) }?);
        let mut limits = JOBOBJECT_EXTENDED_LIMIT_INFORMATION::default();
        limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
        unsafe {
            SetInformationJobObject(job.0, JobObjectExtendedLimitInformation,
                (&limits as *const JOBOBJECT_EXTENDED_LIMIT_INFORMATION).cast(),
                size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
            )
        }?;
        Ok(job)
    }
}

impl Drop for EncoderJob {
    fn drop(&mut self) {
        let _ = unsafe { CloseHandle(self.0) };
    }
}

enum VideoSource {
    Frames,
    Segments,
}

fn encode(ffmpeg: &Path, directory: &Path, timeout: Duration, source: VideoSource) -> Result<(), String> {
    let executable = if ffmpeg == Path::new("ffmpeg") || ffmpeg == Path::new("ffmpeg.exe") {
        ffmpeg.to_owned()
    } else {
        ffmpeg.canonicalize().map_err(|e| format!("Locate FFmpeg: {e}"))?
    };
    let job = EncoderJob::new().map_err(|e| format!("Create FFmpeg job: {e}"))?;
    let mut command = Command::new(executable);
    command.current_dir(directory)
        .creation_flags(CREATE_NO_WINDOW.0)
        .stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::inherit())
        .args(["-nostdin", "-loglevel", "error", "-xerror", "-y", "-f", "concat", "-safe", "0", "-i", PLAYLIST]);
    match source {
        VideoSource::Frames => command.args([
            "-vf", "scale=1280:720:force_original_aspect_ratio=decrease,pad=1280:720:(ow-iw)/2:(oh-ih)/2,setsar=1",
            "-fps_mode", "vfr", "-c:v", "libx264", "-preset", "veryfast", "-pix_fmt", "yuv420p",
            "-enc_time_base", "1:1000", "-bf", "0",
        ]),
        VideoSource::Segments => command.args(["-c:v", "copy"]),
    };
    let mut child = command.args(["-video_track_timescale", "1000", "-movflags", "+faststart", "-f", "mp4", VIDEO_TEMP])
        .spawn().map_err(|e| format!("Start FFmpeg: {e}"))?;
    if let Err(error) = unsafe { AssignProcessToJobObject(job.0, HANDLE(child.as_raw_handle().cast::<c_void>())) } {
        let _ = child.kill();
        let _ = child.wait();
        return Err(format!("Track FFmpeg process: {error}"));
    }
    let deadline = Instant::now() + timeout;
    loop {
        match child.try_wait().map_err(|e| format!("Wait for FFmpeg: {e}"))? {
            Some(status) if status.success() => return Ok(()),
            Some(status) => return Err(format!("FFmpeg exited with {status}")),
            None if Instant::now() >= deadline => {
                let _ = child.kill();
                let _ = child.wait();
                return Err("FFmpeg recording timed out".into());
            }
            None => thread::sleep(Duration::from_millis(50)),
        }
    }
}
