use std::collections::hash_map::DefaultHasher;
use std::hash::Hasher;
use std::sync::mpsc::{SyncSender, TrySendError};
use std::sync::Arc;
use std::time::{Duration, Instant, SystemTime};

use lumine_play_studio_lib::native::obs_capture::{CaptureManager, CaptureSample, CaptureTarget, JpegEncoder};
use windows::core::PCWSTR;
use windows::Win32::Foundation::{CloseHandle, HANDLE, WAIT_FAILED, WAIT_OBJECT_0};
use windows::Win32::System::Threading::{
    CreateEventW, CreateWaitableTimerExW, SetEvent, SetWaitableTimer, WaitForMultipleObjects,
    CREATE_WAITABLE_TIMER_HIGH_RESOLUTION, INFINITE, TIMER_ALL_ACCESS,
};
use windows::Win32::System::WinRT::{RoInitialize, RoUninitialize, RO_INIT_MULTITHREADED};
use windows::Win32::UI::WindowsAndMessaging::{GetCursorInfo, CURSORINFO};

use super::{cursor, record_sample, update, Frame, FrameMetadata, RawFrame, SessionClock, Shared, ARCHIVE_INTERVAL};

const READBACK_RETRY: Duration = Duration::from_millis(1);
const TARGET_STATUS_INTERVAL: Duration = Duration::from_millis(250);
const MAX_CAPTURE_TICKS: u32 = 2;

struct Apartment;

impl Apartment {
    fn open() -> Result<Self, String> {
        unsafe { RoInitialize(RO_INIT_MULTITHREADED) }.map_err(|e| format!("Initialize OBS apartment: {e}"))?;
        Ok(Self)
    }
}

impl Drop for Apartment {
    fn drop(&mut self) {
        unsafe { RoUninitialize() };
    }
}

struct OwnedHandle(HANDLE);

impl Drop for OwnedHandle {
    fn drop(&mut self) {
        let _ = unsafe { CloseHandle(self.0) };
    }
}

pub(super) struct WakeEvent(OwnedHandle);

// Kernel event handles can be signalled and waited on across threads. Arc keeps the
// handle open until capture has revoked FrameArrived and all in-flight callbacks have left.
unsafe impl Send for WakeEvent {}
unsafe impl Sync for WakeEvent {}

impl WakeEvent {
    pub(super) fn open() -> Result<Self, String> {
        unsafe { CreateEventW(None, false, false, PCWSTR::null()) }
            .map(|handle| Self(OwnedHandle(handle)))
            .map_err(|e| format!("Create OBS wake event: {e}"))
    }

    pub(super) fn signal(&self) {
        let _ = unsafe { SetEvent(self.0.0) };
    }
}

struct CaptureTimer(OwnedHandle);

impl CaptureTimer {
    fn open() -> Result<Self, String> {
        let create = |flags| unsafe { CreateWaitableTimerExW(None, PCWSTR::null(), flags, TIMER_ALL_ACCESS.0) };
        create(CREATE_WAITABLE_TIMER_HIGH_RESOLUTION)
            .or_else(|_| create(0))
            .map(|handle| Self(OwnedHandle(handle)))
            .map_err(|e| format!("Create OBS capture timer: {e}"))
    }

    fn wait(&self, event: &WakeEvent, delay: Duration) -> Result<bool, String> {
        if delay.is_zero() {
            return Ok(false);
        }
        let due = -(delay.as_nanos().div_ceil(100) as i64);
        let timer = self.0.0;
        unsafe { SetWaitableTimer(timer, &due, 0, None, None, false) }
            .map_err(|e| format!("Set OBS capture timer: {e}"))?;
        match unsafe { WaitForMultipleObjects(&[event.0.0, timer], false, INFINITE) } {
            WAIT_FAILED => Err(format!("Wait for OBS capture: {}", std::io::Error::last_os_error())),
            result => Ok(result == WAIT_OBJECT_0),
        }
    }
}

struct Cadence {
    next: Instant,
    interval: Duration,
}

impl Cadence {
    fn new(interval: Duration) -> Self {
        Self { next: Instant::now(), interval }
    }

    fn take_ticks(&mut self, now: Instant) -> u32 {
        let Some(late) = now.checked_duration_since(self.next) else { return 0 };
        let interval = self.interval.as_nanos();
        let late = late.as_nanos();
        self.next = now + Duration::from_nanos((interval - late % interval) as u64);
        u32::try_from(1 + late / interval).unwrap_or(u32::MAX)
    }

    fn take_tick(&mut self, now: Instant) -> bool {
        self.take_ticks(now) != 0
    }
}

pub(super) fn capture(
    target: CaptureTarget,
    bounds: (u32, u32),
    fps: u32,
    shared: &Shared,
    wake: &Arc<WakeEvent>,
) -> Result<(), String> {
    let _apartment = Apartment::open()?;
    let timer = CaptureTimer::open()?;
    let event = Arc::clone(wake);
    let mut source = CaptureManager::new(target, bounds, Arc::new(move || event.signal()))?;
    update(shared, |state| {
        state.target_integrity = source.target_integrity;
        state.self_integrity = source.self_integrity;
        state.target = source.target_metadata();
    });
    let mut cadence = Cadence::new(Duration::from_secs_f64(1.0 / f64::from(fps)));
    let mut metadata = Cadence::new(TARGET_STATUS_INTERVAL);
    let mut notified = false;
    let mut available_ticks = 0u32;
    loop {
        if shared.0.lock().unwrap().ended {
            return Ok(());
        }
        let now = Instant::now();
        let due = cadence.take_ticks(now);
        available_ticks = available_ticks.saturating_add(due).min(MAX_CAPTURE_TICKS);
        let submit = available_ticks != 0 && (due != 0 || notified);
        if submit || source.has_pending() {
            let sample = source.poll(now, submit);
            // WGC can fill a tick on a later FrameArrived when the pool was empty. Keep at
            // most one missed tick plus the current tick, and spend them only on real frames.
            if submit && (source.has_pending() || matches!(sample, Ok(CaptureSample::Frame { .. }))) {
                available_ticks -= 1;
            }
            match sample {
                Ok(CaptureSample::Frame { image, client_bbox, backend, captured }) => {
                    let hash = signature(&image.bytes, image.width, image.height);
                    let frame = RawFrame { image, client_bbox, backend, captured, epoch: 0 };
                    update(shared, |state| state.publish_raw(frame, hash, Instant::now()));
                }
                Ok(CaptureSample::Unchanged { client_bbox, backend }) => {
                    update(shared, |state| state.validate_unchanged(client_bbox, backend, Instant::now()));
                }
                Err(error) => update(shared, |state| {
                    state.invalidate();
                    state.last_error = Some(error);
                }),
            }
        }
        if metadata.take_tick(now) {
            update(shared, |state| state.target = source.target_metadata());
        }
        let next = cadence.next.saturating_duration_since(Instant::now());
        notified = timer.wait(wake, if source.has_pending() { next.min(READBACK_RETRY) } else { next })?;
    }
}

fn signature(bgra: &[u8], width: u32, height: u32) -> u64 {
    let mut hash = DefaultHasher::new();
    hash.write_u32(width);
    hash.write_u32(height);
    let pixels = bgra.chunks_exact(4);
    // A spatial sample keeps change detection independent of JPEG and bounded by image size.
    let stride = (pixels.len() / 2048).max(1);
    for pixel in pixels.step_by(stride) {
        hash.write_u32(u32::from_le_bytes([pixel[0], pixel[1], pixel[2], 0]));
    }
    hash.finish()
}

pub(super) fn annotated_snapshot(
    frame: &Frame,
    bounds: (u32, u32),
    cursor: bool,
    grid: bool,
) -> Result<Option<(Vec<u8>, Option<[u32; 2]>)>, String> {
    let physical = if cursor {
        let mut info = CURSORINFO {
            cbSize: std::mem::size_of::<CURSORINFO>() as u32,
            ..Default::default()
        };
        // OBS opts into per-monitor DPI awareness before starting its HTTP threads.
        unsafe { GetCursorInfo(&mut info) }
            .ok()
            .filter(|_| info.flags.0 & 1 != 0)
            .map(|_| [info.ptScreenPos.x, info.ptScreenPos.y])
    } else {
        None
    };
    let Some((image, cursor_frame)) = cursor::render_snapshot(frame, physical, grid) else {
        return Ok(None);
    };
    let _apartment = Apartment::open()?;
    let (_, _, jpeg) = JpegEncoder::new()?.encode(&image, bounds.0, bounds.1)?;
    Ok(Some((jpeg, cursor_frame)))
}

pub(super) fn encode(
    shared: &Shared,
    archive: SyncSender<Arc<Frame>>,
    mut clock: SessionClock,
    mut frame_id: u64,
    bounds: (u32, u32),
) -> Result<(), String> {
    let _apartment = Apartment::open()?;
    let encoder = JpegEncoder::new()?;
    let mut cached: Option<Arc<Frame>> = None;
    let mut cadence = Cadence::new(ARCHIVE_INTERVAL);
    let mut last_archived = frame_id;
    let mut connected = true;
    loop {
        let (raw, verified, archive_due, send_archive, sampled) = {
            let mut state = shared.0.lock().unwrap();
            loop {
                if state.ended {
                    return Ok(());
                }
                let now = Instant::now();
                let archive_due = cadence.take_tick(now) && connected;
                if let Some(raw) = state.live_raw(now).cloned() {
                    let new = cached.as_ref().map_or(true, |previous| !Arc::ptr_eq(&previous.raw, &raw));
                    let wants_evidence = state.wants_evidence(now);
                    if state.evidence_requested && (!connected || !wants_evidence) {
                        state.evidence_requested = false;
                        shared.1.notify_all();
                    }
                    let need_evidence = state.evidence_requested
                        && connected
                        && wants_evidence
                        && cached.as_ref().map_or(true, |previous| {
                            !Arc::ptr_eq(&previous.raw, &raw) || previous.meta.frame_id > last_archived
                        });
                    if archive_due || need_evidence || (state.preview_clients != 0 && new) || state.snapshot_requested {
                        let verified = state.verified.unwrap_or(raw.captured);
                        break (
                            raw,
                            verified,
                            archive_due,
                            archive_due || need_evidence,
                            now,
                        );
                    }
                } else if state.snapshot_requested || state.evidence_requested {
                    state.snapshot_requested = false;
                    state.evidence_requested = false;
                    shared.1.notify_all();
                }
                state = shared.1.wait_timeout(state, cadence.next.saturating_duration_since(now)).unwrap().0;
            }
        };

        let same = cached.as_ref().filter(|previous| Arc::ptr_eq(&previous.raw, &raw));
        let frame = if let Some(previous) = same.filter(|previous| !archive_due || previous.meta.frame_id > last_archived) {
            Arc::clone(previous)
        } else {
            let (width, height, jpeg, observed) = if let Some(previous) = same {
                (previous.meta.width, previous.meta.height, Arc::clone(&previous.jpeg), verified)
            } else {
                match encoder.encode(&raw.image, bounds.0, bounds.1) {
                    Ok((width, height, jpeg)) => (width, height, Arc::new(jpeg), raw.captured),
                    Err(error) => {
                        update(shared, |state| {
                            state.snapshot_requested = false;
                            state.evidence_requested = false;
                            state.encode_error = Some(error);
                        });
                        // Wait for a new sample or the next archive tick before trying JPEG again.
                        let state = shared.0.lock().unwrap();
                        drop(shared.1.wait_timeout_while(state, ARCHIVE_INTERVAL, |state| {
                            !state.ended && state.raw.as_ref().is_some_and(|latest| Arc::ptr_eq(latest, &raw))
                        }).unwrap());
                        continue;
                    }
                }
            };
            frame_id += 1;
            let timeline = if same.is_some() { sampled } else { observed };
            clock.sync(SystemTime::now(), Instant::now());
            let (elapsed, captured_at) = clock.timestamp(observed, timeline);
            Arc::new(Frame {
                meta: FrameMetadata {
                    frame_id, elapsed, width, height, client_bbox: raw.client_bbox,
                    captured_at, bytes: jpeg.len(), file: None,
                },
                jpeg, raw, observed,
            })
        };
        cached = Some(Arc::clone(&frame));
        let valid = {
            let mut state = shared.0.lock().unwrap();
            let now = Instant::now();
            if state.live_raw(now).map_or(true, |raw| raw.epoch != frame.raw.epoch) {
                false
            } else {
                state.snapshot_requested = false;
                state.encode_error = None;
                if state.preview.as_ref().map_or(true, |previous| previous.meta.frame_id < frame.meta.frame_id) {
                    state.preview = Some(Arc::clone(&frame));
                    record_sample(&mut state.samples, now);
                }
                true
            }
        };
        shared.1.notify_all();
        if valid && send_archive {
            let sent_id = frame.meta.frame_id;
            match archive.try_send(frame) {
                Err(TrySendError::Full(_)) => update(shared, |state| {
                    state.evidence_requested = false;
                    state.dropped_archive_frames += 1;
                }),
                Err(TrySendError::Disconnected(_)) => {
                    connected = false;
                    update(shared, |state| {
                        state.evidence_requested = false;
                        state.archive_error.get_or_insert_with(|| "Frame archive stopped".into());
                    });
                }
                Ok(()) => last_archived = sent_id,
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cadence_keeps_its_phase_and_reports_missed_ticks() {
        let interval = Duration::from_millis(10);
        let mut cadence = Cadence::new(interval);
        let start = cadence.next;
        assert!(cadence.take_tick(start));
        assert!(!cadence.take_tick(start + Duration::from_millis(9)));
        assert!(cadence.take_tick(start + Duration::from_millis(11)));
        assert!(cadence.take_tick(start + Duration::from_millis(20)));
        let stalled = start + Duration::from_millis(61);
        assert_eq!(cadence.take_ticks(stalled), 4);
        assert!(!cadence.take_tick(stalled));
        assert!(cadence.take_tick(start + Duration::from_millis(70)));
    }

    #[test]
    fn on_demand_evidence_request_dispatches_new_raw_frame_before_archive_cadence() {
        use super::super::{State, ARCHIVE_QUEUE};
        use lumine_play_studio_lib::native::obs_capture::BgraFrame;
        use std::sync::{mpsc, Condvar, Mutex};
        use std::time::UNIX_EPOCH;

        let shared: Shared = Arc::new((Mutex::new(State::new("fixture".into(), 30)), Condvar::new()));
        let (tx, rx) = mpsc::sync_channel(ARCHIVE_QUEUE);
        let started = Instant::now();
        let clock = SessionClock { started, unix: 100.0, origin: 100.0, elapsed_floor: 0.0 };
        let encoder_state = Arc::clone(&shared);
        let handle = std::thread::spawn(move || encode(&encoder_state, tx, clock, 0, (128, 128)));

        // Consume the initial cadence tick frame (taken immediately on Cadence::new).
        let first_now = Instant::now();
        update(&shared, |state| {
            state.publish_raw(RawFrame {
                image: BgraFrame::new(4, 4, vec![42; 64]),
                client_bbox: [0, 0, 4, 4], backend: "wgc", captured: first_now, epoch: 0,
            }, 1, first_now);
        });
        let first = rx.recv_timeout(Duration::from_millis(100)).unwrap();
        update(&shared, |state| state.latest_evidence = Some(first));

        // Publish a newer raw frame right after the cadence tick and request on-demand evidence.
        let second_now = Instant::now();
        update(&shared, |state| {
            state.publish_raw(RawFrame {
                image: BgraFrame::new(4, 4, vec![99; 64]),
                client_bbox: [0, 0, 4, 4], backend: "wgc", captured: second_now, epoch: 0,
            }, 2, second_now);
            state.evidence_requested = true;
        });
        let fast = rx.recv_timeout(Duration::from_millis(100))
            .expect("on-demand evidence frame should arrive well before 200ms ARCHIVE_INTERVAL");
        assert_eq!(fast.meta.frame_id, 2);

        // When latest_evidence already points to the current raw frame, no extra frame is queued early.
        update(&shared, |state| {
            state.latest_evidence = Some(fast);
            state.evidence_requested = true;
        });
        assert!(rx.recv_timeout(Duration::from_millis(40)).is_err());
        assert!(!shared.0.lock().unwrap().evidence_requested);

        update(&shared, |state| state.ended = true);
        handle.join().unwrap().unwrap();
        let _ = UNIX_EPOCH;
    }
}
