#[path = "archive.rs"]
mod archive;
#[path = "cursor.rs"]
mod cursor;
#[path = "http.rs"]
mod http;
#[path = "pipeline.rs"]
mod pipeline;

use std::collections::VecDeque;
use std::io::{self, BufRead, Read, Write};
use std::net::{Ipv4Addr, TcpListener};
use std::path::PathBuf;
use std::sync::mpsc;
use std::sync::{Arc, Condvar, Mutex};
use std::thread;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use lumine_play_studio_lib::native::{
    obs_capture::{list_targets, BgraFrame, CaptureTarget},
    enable_dpi_awareness,
};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

const FRAME_FRESHNESS: Duration = Duration::from_secs(2);
const ARCHIVE_INTERVAL: Duration = Duration::from_millis(200);
const ARCHIVE_QUEUE: usize = 5;

#[derive(Clone, Copy, Default, Deserialize)]
struct WindowConfig {
    #[serde(default)]
    hwnd: isize,
    #[serde(default)]
    pid: u32,
    #[serde(default)]
    started: f64,
}

#[derive(Deserialize)]
struct Config {
    #[serde(flatten)]
    window: WindowConfig,
    target: Option<CaptureTarget>,
    #[serde(default = "default_fps")]
    target_fps: u32,
    #[serde(default = "default_width")]
    max_width: u32,
    #[serde(default = "default_height")]
    max_height: u32,
    origin_unix_ms: f64,
    session_id: String,
    directory: PathBuf,
    ffmpeg: PathBuf,
    #[serde(default = "default_video_limit_seconds")]
    video_limit_seconds: u32,
    token: String,
}

fn default_fps() -> u32 { 30 }
fn default_width() -> u32 { 1280 }
fn default_height() -> u32 { 720 }
fn default_video_limit_seconds() -> u32 { archive::DEFAULT_VIDEO_LIMIT_SECONDS }

impl Config {
    fn take_target(&mut self) -> Result<CaptureTarget, String> {
        let WindowConfig { hwnd, pid, started } = self.window;
        if self.target.is_some() && (hwnd != 0 || pid != 0 || started != 0.0) {
            return Err("Specify either target or legacy window identity".into());
        }
        let target = self.target.take().unwrap_or(CaptureTarget::Window { hwnd, pid, started });
        if let CaptureTarget::Window { hwnd, pid, started } = &target {
            if *hwnd == 0 || *pid == 0 || !started.is_finite() || *started <= 0.0 {
                return Err("Invalid OBS window identity".into());
            }
        }
        if !(1..=60).contains(&self.target_fps)
            || !(1..=4096).contains(&self.max_width) || !(1..=4096).contains(&self.max_height)
            || !self.origin_unix_ms.is_finite() || self.origin_unix_ms <= 0.0
            || self.token.is_empty() || self.session_id.is_empty() || !self.directory.is_absolute()
        {
            return Err("Invalid OBS startup values: target_fps must be 1–60 and max dimensions 1–4096".into());
        }
        Ok(target)
    }
}

#[derive(Clone, Serialize)]
struct FrameMetadata {
    frame_id: u64,
    elapsed: f64,
    width: u32,
    height: u32,
    client_bbox: [i32; 4],
    captured_at: f64,
    bytes: usize,
    #[serde(skip_serializing_if = "Option::is_none")]
    file: Option<String>,
}

struct Frame {
    meta: FrameMetadata,
    jpeg: Arc<Vec<u8>>,
    raw: Arc<RawFrame>,
    observed: Instant,
}

struct RawFrame {
    image: BgraFrame,
    client_bbox: [i32; 4],
    backend: &'static str,
    captured: Instant,
    epoch: u64,
}

struct State {
    session_id: String,
    ended: bool,
    raw: Option<Arc<RawFrame>>,
    verified: Option<Instant>,
    epoch: u64,
    preview: Option<Arc<Frame>>,
    preview_clients: usize,
    snapshot_requested: bool,
    evidence_requested: bool,
    latest_evidence: Option<Arc<Frame>>,
    target: Value,
    target_fps: u32,
    samples: VecDeque<Instant>,
    source_samples: VecDeque<Instant>,
    capture_backend: Option<&'static str>,
    unique_frames: u64,
    last_hash: Option<u64>,
    last_changed: Option<Instant>,
    last_source_frame: Option<Instant>,
    last_error: Option<String>,
    archive_error: Option<String>,
    encode_error: Option<String>,
    dropped_archive_frames: u64,
    target_integrity: Option<u32>,
    self_integrity: Option<u32>,
}

impl State {
    fn new(session_id: String, target_fps: u32) -> Self {
        Self {
            session_id, target_fps, ended: false, raw: None, verified: None, epoch: 0,
            preview: None, preview_clients: 0, snapshot_requested: false, evidence_requested: false, latest_evidence: None,
            target: Value::Null, samples: VecDeque::new(), source_samples: VecDeque::new(),
            capture_backend: None, unique_frames: 0, last_hash: None, last_changed: None,
            last_source_frame: None, last_error: None, archive_error: None, encode_error: None,
            dropped_archive_frames: 0, target_integrity: None, self_integrity: None,
        }
    }

    fn invalidate(&mut self) {
        if self.raw.take().is_some() {
            self.epoch += 1;
        }
        self.verified = None;
        self.preview = None;
        self.evidence_requested = false;
        self.latest_evidence = None;
        self.last_hash = None;
        self.samples.clear();
        self.source_samples.clear();
    }

    fn publish_raw(&mut self, mut frame: RawFrame, hash: u64, now: Instant) {
        if self.raw.as_ref().is_some_and(|last| {
            last.client_bbox != frame.client_bbox || last.backend != frame.backend
        }) {
            self.invalidate();
        }
        frame.epoch = self.epoch;
        self.capture_backend = Some(frame.backend);
        self.last_error = None;
        self.last_source_frame = Some(frame.captured);
        self.verified = Some(now);
        record_sample(&mut self.source_samples, now);
        if self.last_hash != Some(hash) {
            self.unique_frames += 1;
            self.last_changed = Some(frame.captured);
            self.last_hash = Some(hash);
        }
        self.raw = Some(Arc::new(frame));
    }

    fn validate_unchanged(&mut self, client_bbox: [i32; 4], backend: &'static str, now: Instant) {
        if self.raw.as_ref().is_some_and(|frame| frame.client_bbox == client_bbox && frame.backend == backend) {
            self.verified = Some(now);
        } else if self.raw.is_some() {
            self.invalidate();
            self.last_error = Some("Waiting for a new image after the capture source changed".into());
        }
    }

    fn live_raw(&self, now: Instant) -> Option<&Arc<RawFrame>> {
        self.raw.as_ref().filter(|_| {
            !self.ended && self.verified.is_some_and(|time| now.saturating_duration_since(time) < FRAME_FRESHNESS)
        })
    }

    fn frame_is_live(&self, frame: &Frame) -> bool {
        self.live_raw(Instant::now()).is_some_and(|raw| {
            frame.raw.epoch == raw.epoch && frame.observed.elapsed() < FRAME_FRESHNESS
        })
    }

    fn live(&self) -> Option<&Arc<Frame>> {
        self.preview.as_ref().filter(|frame| self.frame_is_live(frame))
    }

    fn evidence(&self) -> Option<&Arc<Frame>> {
        self.latest_evidence.as_ref().filter(|frame| self.frame_is_live(frame))
    }

    fn wants_snapshot(&self) -> bool {
        self.live_raw(Instant::now()).is_some_and(|raw| {
            self.live().map_or(true, |jpeg| jpeg.observed < raw.captured)
        })
    }

    fn wants_evidence(&self, now: Instant) -> bool {
        self.live_raw(now).is_some_and(|raw| {
            self.evidence().map_or(true, |frame| !Arc::ptr_eq(&frame.raw, raw))
        })
    }

    fn status(&self) -> Value {
        let now = Instant::now();
        let since = |time: Instant| now.duration_since(time);
        let age_ms = |time: Instant| since(time).as_millis() as u64;
        let recent = |time: Instant| since(time) < Duration::from_secs(1);
        json!({
            "session_id": self.session_id,
            "target": self.target,
            "target_fps": self.target_fps,
            "capture_backend": self.capture_backend,
            "fps": self.source_samples.iter().filter(|&&time| recent(time)).count(),
            "preview_fps": self.samples.iter().filter(|&&time| recent(time)).count(),
            "unique_frames": self.unique_frames,
            "frame_hash_changed": self.last_changed.is_some_and(recent) && self.live_raw(now).is_some(),
            "frozen_ms": self.last_changed.map(age_ms),
            "frame_age_ms": self.last_source_frame.map(age_ms),
            "last_error": self.last_error.as_ref().or(self.encode_error.as_ref()).or(self.archive_error.as_ref()),
            "archive_error": self.archive_error,
            "dropped_archive_frames": self.dropped_archive_frames,
            "uipi_elevated": self.target_integrity.zip(self.self_integrity).is_some_and(|(target, own)| target > own),
            "target_integrity": self.target_integrity,
            "self_integrity": self.self_integrity,
            "latest": self.evidence().map(|frame| &frame.meta),
        })
    }
}

fn record_sample(samples: &mut VecDeque<Instant>, now: Instant) {
    while samples.front().is_some_and(|time| now.duration_since(*time) >= Duration::from_secs(1)) {
        samples.pop_front();
    }
    samples.push_back(now);
}

type Shared = Arc<(Mutex<State>, Condvar)>;

fn update(state: &Shared, change: impl FnOnce(&mut State)) {
    change(&mut state.0.lock().unwrap());
    state.1.notify_all();
}

struct SessionClock {
    started: Instant,
    unix: f64,
    origin: f64,
    elapsed_floor: f64,
}

impl SessionClock {
    fn unix_at(&self, time: Instant) -> f64 {
        let offset = time.checked_duration_since(self.started).map_or_else(
            || -self.started.duration_since(time).as_secs_f64(),
            |duration| duration.as_secs_f64(),
        );
        self.unix + offset
    }

    fn sync(&mut self, wall: SystemTime, now: Instant) {
        if let Ok(actual) = wall.duration_since(UNIX_EPOCH).map(|duration| duration.as_secs_f64()) {
            let estimated = self.unix_at(now);
            if (actual - estimated).abs() > 0.1 {
                self.unix += actual - estimated;
            }
        }
    }

    fn timestamp(&mut self, captured: Instant, sample: Instant) -> (f64, f64) {
        let captured_at = self.unix_at(captured);
        let sample_at = if sample == captured { captured_at } else { self.unix_at(sample) };
        let elapsed = self.elapsed_floor.max(((sample_at - self.origin) * 10_000.0).round() / 10_000.0);
        self.elapsed_floor = elapsed;
        (elapsed, captured_at)
    }
}

pub(super) fn enumerate() -> Result<(), String> {
    enable_dpi_awareness();
    let targets = list_targets()?;
    let mut output = io::stdout().lock();
    serde_json::to_writer(&mut output, &targets).map_err(|e| e.to_string())?;
    writeln!(output).map_err(|e| e.to_string())
}

pub(super) fn run() -> Result<(), String> {
    let mut input = io::stdin().lock();
    let mut line = String::new();
    input.by_ref().take(32 * 1024).read_line(&mut line).map_err(|e| format!("Read OBS configuration: {e}"))?;
    if !line.ends_with('\n') {
        return Err("Missing or incomplete OBS startup line".into());
    }
    let mut config = serde_json::from_str::<Config>(&line).map_err(|e| format!("Invalid OBS startup configuration: {e}"))?;
    let target = config.take_target()?;
    let fps = config.target_fps;
    let bounds = (config.max_width, config.max_height);

    enable_dpi_awareness();
    let archive = archive::Archive::open(&config.directory, config.video_limit_seconds.min(900))
        .map_err(|e| format!("Open OBS archive: {e}"))?;
    let shared = Arc::new((Mutex::new(State::new(config.session_id, fps)), Condvar::new()));
    shared.0.lock().unwrap().target = match &target {
        CaptureTarget::Window { hwnd, pid, started } => {
            json!({"kind": "window", "hwnd": hwnd, "pid": pid, "started": started})
        }
        CaptureTarget::Display { index, device_name, region } => {
            json!({"kind": "display", "index": index, "device_name": device_name, "region": region})
        }
    };
    let wake = Arc::new(pipeline::WakeEvent::open()?);
    let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).map_err(|e| format!("Bind OBS loopback: {e}"))?;
    listener.set_nonblocking(true).map_err(|e| format!("Configure OBS loopback: {e}"))?;
    let port = listener.local_addr().map_err(|e| e.to_string())?.port();
    let clock = SessionClock {
        started: Instant::now(),
        unix: SystemTime::now().duration_since(UNIX_EPOCH).map_err(|e| e.to_string())?.as_secs_f64(),
        origin: config.origin_unix_ms / 1000.0,
        elapsed_floor: archive.elapsed_floor,
    };
    let frame_id = archive.last_frame_id;
    let mut startup = io::stdout().lock();
    writeln!(startup, "{}", json!({"port": port})).and_then(|_| startup.flush()).map_err(|e| e.to_string())?;
    drop(startup);

    let shared_http = Arc::clone(&shared);
    let token = config.token;
    let server = thread::spawn(move || http::serve(listener, port, token.as_bytes(), &shared_http, bounds));
    let (frame_tx, frame_rx) = mpsc::sync_channel(ARCHIVE_QUEUE);
    let shared_archive = Arc::clone(&shared);
    let ffmpeg = config.ffmpeg;
    let writer = thread::spawn(move || archive.run(frame_rx, &ffmpeg, &shared_archive));
    let encode_state = Arc::clone(&shared);
    let encoder = thread::spawn(move || {
        if let Err(error) = pipeline::encode(&encode_state, frame_tx, clock, frame_id, bounds) {
            update(&encode_state, |state| {
                state.encode_error = Some(error);
                state.snapshot_requested = false;
                state.evidence_requested = false;
            });
        }
    });
    let capture_state = Arc::clone(&shared);
    let capture_wake = Arc::clone(&wake);
    let capture = thread::spawn(move || {
        if let Err(error) = pipeline::capture(target, bounds, fps, &capture_state, &capture_wake) {
            update(&capture_state, |state| {
                state.invalidate();
                state.last_error = Some(error);
            });
        }
    });

    let result = io::copy(&mut input, &mut io::sink());
    update(&shared, |state| state.ended = true);
    wake.signal();
    capture.join().map_err(|_| "OBS capture thread panicked".to_string())?;
    server.join().map_err(|_| "OBS HTTP thread panicked".to_string())?;
    encoder.join().map_err(|_| "OBS JPEG thread panicked".to_string())?;
    writer.join().map_err(|_| "OBS archive thread panicked".to_string())??;
    result.map(|_| ()).map_err(|e| format!("Read OBS stdin: {e}"))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn config(target: Value) -> Config {
        let mut startup = json!({
            "origin_unix_ms": 1, "session_id": "fixture", "directory": std::env::temp_dir(),
            "ffmpeg": "ffmpeg.exe", "token": "fixture-secret",
        });
        startup.as_object_mut().unwrap().extend(target.as_object().unwrap().clone());
        serde_json::from_value(startup).unwrap()
    }

    #[test]
    fn accepts_legacy_identity_and_explicit_display_startup() {
        let mut window = config(json!({"hwnd": 12, "pid": 34, "started": 56}));
        assert_eq!(window.target_fps, 30);
        assert!(matches!(window.take_target().unwrap(), CaptureTarget::Window { hwnd: 12, pid: 34, .. }));

        let mut display = config(json!({"target": {"kind": "display", "index": 1}, "target_fps": 60}));
        assert_eq!(display.target_fps, 60);
        assert!(matches!(display.take_target().unwrap(), CaptureTarget::Display { index: Some(1), .. }));
    }

    #[test]
    fn rejects_mixed_identities_and_out_of_range_capture_settings() {
        for invalid in [
            json!({"hwnd": 12, "target": {"kind": "display", "index": 0}}),
            json!({"hwnd": 12, "pid": 34, "started": 56, "max_height": 0}),
            json!({"hwnd": 12, "pid": 34, "started": 56, "target_fps": 61}),
        ] {
            assert!(config(invalid).take_target().is_err());
        }
    }

    #[test]
    fn static_verification_never_counts_as_a_new_source_frame() {
        let mut state = State::new("fixture".into(), 30);
        let captured = Instant::now() - Duration::from_millis(80);
        let bounds = [0, 0, 1, 1];
        let image = BgraFrame::new(1, 1, vec![1, 2, 3, 255]);
        state.publish_raw(RawFrame {
            image, client_bbox: bounds, backend: "wgc", captured, epoch: 0,
        }, 10, Instant::now());
        for _ in 0..5 {
            state.validate_unchanged(bounds, "wgc", Instant::now());
        }
        let status = state.status();
        assert_eq!(status["fps"], 1);
        assert_eq!(status["unique_frames"], 1);
        assert!(status["frame_age_ms"].as_u64().unwrap() >= 80);
        state.validate_unchanged([0, 0, 2, 1], "wgc", Instant::now());
        assert!(state.live_raw(Instant::now()).is_none());
        assert_eq!(state.status()["fps"], 0);
    }

    #[test]
    fn repeated_archive_image_advances_playback_time_with_its_original_verification_time() {
        let started = Instant::now();
        let mut clock = SessionClock { started, unix: 100.0, origin: 100.0, elapsed_floor: 0.0 };
        let first = clock.timestamp(started, started);
        let next = clock.timestamp(started, started + ARCHIVE_INTERVAL);
        assert_eq!(first, (0.0, 100.0));
        assert_eq!(next, (0.2, 100.0));
    }

    #[test]
    fn sync_reanchors_drifted_unix_while_preserving_monotonic_elapsed() {
        let started = Instant::now();
        let mut clock = SessionClock { started, unix: 100.0, origin: 100.0, elapsed_floor: 5.0 };
        clock.sync(UNIX_EPOCH + Duration::from_secs(200), started);
        let (elapsed, captured_at) = clock.timestamp(started, started);
        assert!(captured_at >= 199.9 && captured_at <= 200.1);
        assert!(elapsed >= 99.9);
        clock.sync(UNIX_EPOCH + Duration::from_secs(90), started);
        let (back_elapsed, back_captured) = clock.timestamp(started, started);
        assert!(back_captured >= 89.9 && back_captured <= 90.1);
        assert!(back_elapsed >= elapsed);
    }

    #[test]
    fn wants_evidence_tracks_newer_live_raw_and_stays_idle_when_unchanged() {
        let mut state = State::new("fixture".into(), 30);
        let now = Instant::now();
        assert!(!state.wants_evidence(now));

        let bounds = [0, 0, 2, 2];
        state.publish_raw(RawFrame {
            image: BgraFrame::new(2, 2, vec![10; 16]),
            client_bbox: bounds, backend: "wgc", captured: now, epoch: 0,
        }, 1, now);
        assert!(state.wants_evidence(now));

        let raw = Arc::clone(state.raw.as_ref().unwrap());
        state.latest_evidence = Some(Arc::new(Frame {
            meta: FrameMetadata {
                frame_id: 1, elapsed: 0.0, width: 2, height: 2, client_bbox: bounds,
                captured_at: 100.0, bytes: 4, file: Some("frames/00000001.jpg".into()),
            },
            jpeg: Arc::new(vec![0xff, 0xd8, 0xff, 0xd9]),
            raw,
            observed: now,
        }));
        assert!(!state.wants_evidence(now));

        state.validate_unchanged(bounds, "wgc", now + Duration::from_millis(33));
        assert!(!state.wants_evidence(now + Duration::from_millis(33)));

        let later = now + Duration::from_millis(40);
        state.publish_raw(RawFrame {
            image: BgraFrame::new(2, 2, vec![20; 16]),
            client_bbox: bounds, backend: "wgc", captured: later, epoch: 0,
        }, 2, later);
        assert!(state.wants_evidence(later));
    }
}
