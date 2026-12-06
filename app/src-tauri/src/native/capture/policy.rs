use std::ffi::c_void;
use std::mem::size_of;
use std::sync::mpsc::{self, Receiver, SyncSender};
use std::sync::Arc;
use std::thread;
use std::time::{Duration, Instant};

use serde_json::{json, Value};
use windows::Win32::Foundation::{CloseHandle, FILETIME, HANDLE, HWND, RECT, WAIT_TIMEOUT};
use windows::Win32::Graphics::Dwm::{DwmGetWindowAttribute, DWMWA_CLOAKED};
use windows::Win32::Graphics::Gdi::{
    CombineRgn, CreateRectRgn, DeleteObject, GetMonitorInfoW, GetWindowRgn, MonitorFromRect,
    HMONITOR, MONITORINFO, MONITOR_DEFAULTTONULL, NULLREGION, RGN_DIFF,
};
use windows::Win32::Security::{
    GetSidSubAuthority, GetSidSubAuthorityCount, GetTokenInformation, IsValidSid,
    TokenIntegrityLevel, TOKEN_MANDATORY_LABEL, TOKEN_QUERY,
};
use windows::Win32::System::Performance::QueryPerformanceCounter;
use windows::Win32::System::Threading::{
    GetCurrentProcess, GetProcessTimes, OpenProcess, OpenProcessToken, WaitForSingleObject,
    PROCESS_QUERY_LIMITED_INFORMATION, PROCESS_SYNCHRONIZE,
};
use windows::Win32::UI::WindowsAndMessaging::{
    GetForegroundWindow, GetTopWindow, GetWindow, GetWindowLongPtrW, GetWindowThreadProcessId,
    IsIconic, IsWindowVisible, GWL_EXSTYLE, GW_HWNDNEXT, PW_RENDERFULLCONTENT, WS_EX_LAYERED,
};

use super::gpu::{DesktopCapture, GpuFrame, WindowCapture};
use super::targets::{CaptureTarget, DisplaySource};
use super::{
    client_rect_screen, contains_rect, crop_bgra_frame, grab_screen_rect_bgra, has_non_black_rgb,
    print_window_bgra, visual_rect, window_rect, BgraFrame,
};

const WGC_STALL: Duration = Duration::from_millis(1500);
const DXGI_START: Duration = Duration::from_millis(500);
const RETRY_INTERVAL: Duration = Duration::from_secs(2);
const PRINT_INTERVAL: Duration = Duration::from_millis(40);

struct OwnedHandle(HANDLE);

impl Drop for OwnedHandle {
    fn drop(&mut self) {
        let _ = unsafe { CloseHandle(self.0) };
    }
}

#[derive(Clone, Copy)]
struct Identity {
    hwnd: isize,
    pid: u32,
    started: f64,
}

impl Identity {
    fn window(self) -> HWND {
        HWND(self.hwnd as *mut c_void)
    }

    fn process(self) -> Result<OwnedHandle, String> {
        let process = OwnedHandle(unsafe {
            OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_SYNCHRONIZE, false, self.pid)
        }.map_err(|e| format!("Open target process: {e}"))?);
        if (process_started(process.0)? - self.started).abs() > 0.000_002 {
            return Err("Target process creation time changed".into());
        }
        self.validate(&process)?;
        Ok(process)
    }

    fn validate(self, process: &OwnedHandle) -> Result<(), String> {
        let mut pid = 0;
        let thread = unsafe { GetWindowThreadProcessId(self.window(), Some(&mut pid)) };
        if thread == 0 || pid != self.pid || unsafe { WaitForSingleObject(process.0, 0) } != WAIT_TIMEOUT {
            return Err("Target window or process identity changed".into());
        }
        Ok(())
    }
}

fn process_started(process: HANDLE) -> Result<f64, String> {
    let mut created = FILETIME::default();
    let mut exited = FILETIME::default();
    let mut kernel = FILETIME::default();
    let mut user = FILETIME::default();
    unsafe { GetProcessTimes(process, &mut created, &mut exited, &mut kernel, &mut user) }
        .map_err(|e| format!("Read target creation time: {e}"))?;
    let ticks = (u64::from(created.dwHighDateTime) << 32) | u64::from(created.dwLowDateTime);
    let unix_ticks = ticks.checked_sub(116_444_736_000_000_000)
        .ok_or("Target creation time precedes the Unix epoch")?;
    Ok(unix_ticks as f64 / 10_000_000.0)
}

pub(super) fn window_identity(hwnd: HWND) -> Option<(u32, f64)> {
    let mut pid = 0;
    (unsafe { GetWindowThreadProcessId(hwnd, Some(&mut pid)) } != 0).then_some(())?;
    let process = OwnedHandle(unsafe {
        OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_SYNCHRONIZE, false, pid)
    }.ok()?);
    let started = process_started(process.0).ok()?;
    Identity { hwnd: hwnd.0 as isize, pid, started }.validate(&process).ok()?;
    Some((pid, started))
}

fn integrity(process: HANDLE) -> Result<u32, String> {
    let mut handle = HANDLE::default();
    unsafe { OpenProcessToken(process, TOKEN_QUERY, &mut handle) }
        .map_err(|e| format!("Open process token: {e}"))?;
    let token = OwnedHandle(handle);
    let mut length = 0;
    let _ = unsafe { GetTokenInformation(token.0, TokenIntegrityLevel, None, 0, &mut length) };
    if (length as usize) < size_of::<TOKEN_MANDATORY_LABEL>() {
        return Err("TokenIntegrityLevel returned an invalid buffer length".into());
    }
    let mut buffer = vec![0usize; (length as usize).div_ceil(size_of::<usize>())];
    let label = unsafe {
        GetTokenInformation(token.0, TokenIntegrityLevel, Some(buffer.as_mut_ptr().cast()), length, &mut length)
            .map_err(|e| format!("Read TokenIntegrityLevel: {e}"))?;
        &*buffer.as_ptr().cast::<TOKEN_MANDATORY_LABEL>()
    };
    let sid = label.Label.Sid;
    if !unsafe { IsValidSid(sid) }.as_bool() {
        return Err("TokenIntegrityLevel returned an invalid SID".into());
    }
    let count = unsafe { *GetSidSubAuthorityCount(sid) };
    if count == 0 {
        return Err("TokenIntegrityLevel SID has no RID".into());
    }
    Ok(unsafe { *GetSidSubAuthority(sid, u32::from(count - 1)) })
}

pub enum CaptureSample {
    Frame {
        image: BgraFrame,
        client_bbox: [i32; 4],
        backend: &'static str,
        captured: Instant,
    },
    Unchanged {
        client_bbox: [i32; 4],
        backend: &'static str,
    },
}

pub struct CaptureManager {
    source: Source,
    pub self_integrity: Option<u32>,
    pub target_integrity: Option<u32>,
}

enum Source {
    Window(Box<WindowSource>),
    Display(DisplaySource),
}

impl CaptureManager {
    pub fn new(
        target: CaptureTarget,
        bounds: (u32, u32),
        wake: Arc<dyn Fn() + Send + Sync>,
    ) -> Result<Self, String> {
        let self_integrity = integrity(unsafe { GetCurrentProcess() })?;
        let (source, target_integrity) = match target {
            CaptureTarget::Window { hwnd, pid, started } => {
                let window = WindowSource::new(Identity { hwnd, pid, started }, self_integrity, bounds, wake)?;
                let level = window.target_integrity;
                (Source::Window(Box::new(window)), Some(level))
            }
            CaptureTarget::Display { index, device_name, region } => (
                Source::Display(DisplaySource::new(index, device_name.as_deref(), region, bounds)?),
                None,
            ),
        };
        Ok(Self { source, self_integrity: Some(self_integrity), target_integrity })
    }

    pub fn poll(&mut self, now: Instant, submit: bool) -> Result<CaptureSample, String> {
        match &mut self.source {
            Source::Window(window) => window.poll(now, submit),
            Source::Display(display) => display.poll(now, submit),
        }
    }

    pub fn has_pending(&self) -> bool {
        match &self.source {
            Source::Window(window) => window.wgc.as_ref().is_some_and(WindowCapture::has_pending)
                || window.dxgi.as_ref().is_some_and(DesktopCapture::has_pending),
            Source::Display(display) => display.has_pending(),
        }
    }

    pub fn target_metadata(&self) -> Value {
        match &self.source {
            Source::Window(window) => {
                let Identity { hwnd, pid, started } = window.identity;
                json!({"kind": "window", "hwnd": hwnd, "pid": pid, "started": started})
            }
            Source::Display(display) => display.metadata(),
        }
    }
}

struct WindowSource {
    identity: Identity,
    process: OwnedHandle,
    self_integrity: u32,
    target_integrity: u32,
    bounds: (u32, u32),
    wake: Arc<dyn Fn() + Send + Sync>,
    wgc: Option<WindowCapture>,
    wgc_retry: Instant,
    wgc_active: Instant,
    wgc_client: Option<RECT>,
    wgc_error: String,
    screen: Option<(HMONITOR, RECT, Instant, i64)>,
    dxgi: Option<DesktopCapture>,
    dxgi_retry: Instant,
    dxgi_client: Option<RECT>,
    dxgi_error: Option<String>,
    print: Option<PrintCapture>,
}

impl WindowSource {
    fn new(identity: Identity, self_integrity: u32, bounds: (u32, u32), wake: Arc<dyn Fn() + Send + Sync>) -> Result<Self, String> {
        let process = identity.process()?;
        let target_integrity = integrity(process.0)?;
        let now = Instant::now();
        Ok(Self {
            identity, process, self_integrity, target_integrity, bounds, wake,
            wgc: None, wgc_retry: now, wgc_active: now, wgc_client: None,
            wgc_error: String::new(), screen: None, dxgi: None, dxgi_retry: now,
            dxgi_client: None, dxgi_error: None, print: None,
        })
    }

    fn poll(&mut self, now: Instant, submit: bool) -> Result<CaptureSample, String> {
        let hwnd = self.identity.window();
        let client = match self.client() {
            Ok(client) => client,
            Err(error) => {
                self.wgc = None;
                self.wgc_client = None;
                self.invalidate_screen();
                return Err(error);
            }
        };
        if self.target_integrity > self.self_integrity {
            return self.poll_screen(hwnd, client, now, true, submit);
        }
        if submit && self.wgc.is_none() && now >= self.wgc_retry {
            self.wgc_retry = now + RETRY_INTERVAL;
            match WindowCapture::new(hwnd, self.bounds, Arc::clone(&self.wake)) {
                Ok(wgc) => {
                    self.wgc = Some(wgc);
                    self.wgc_active = now;
                    self.wgc_client = None;
                    self.wgc_error = "WGC is waiting for a usable client frame".into();
                }
                Err(error) => self.wgc_error = error,
            }
        }
        if let Some(wgc) = self.wgc.as_mut() {
            match wgc.poll(hwnd, client, submit) {
                Ok(Some(frame)) if has_non_black_rgb(&frame.image.bytes) => {
                    self.wgc_active = now;
                    self.wgc_client = Some(client);
                    return self.accept(frame, "wgc");
                }
                Ok(Some(_)) => {
                    self.wgc_client = None;
                    self.wgc_error = "WGC returned a black client frame".into();
                }
                Ok(None) if now.duration_since(self.wgc_active) < WGC_STALL => {
                    if self.wgc_client == Some(client) {
                        return Ok(unchanged(client, "wgc"));
                    }
                    if now < self.wgc_active + DXGI_START {
                        return Err(self.wgc_error.clone());
                    }
                }
                Ok(None) => self.wgc_error = "WGC did not deliver a new client frame".into(),
                Err(error) => {
                    self.wgc = None;
                    self.wgc_client = None;
                    self.wgc_error = error;
                }
            }
        }

        let screen_error = match self.poll_screen(hwnd, client, now, false, submit) {
            Ok(frame) => return Ok(frame),
            Err(error) => error,
        };
        if !submit {
            return Err(screen_error);
        }
        if self.print.is_none() {
            self.print = Some(PrintCapture::new(self.identity, self.self_integrity)?);
        }
        let print = self.print.as_mut().expect("PrintWindow worker initialized");
        match print.poll(client, now) {
            Ok(Some(frame)) => self.accept(frame, "print_window"),
            Ok(None) => Err(format!("{}; {screen_error}; PrintWindow is waiting for a client frame", self.wgc_error)),
            Err(error) => Err(format!("{}; {screen_error}; {error}", self.wgc_error)),
        }
    }

    fn client(&self) -> Result<RECT, String> {
        self.identity.validate(&self.process)?;
        let hwnd = self.identity.window();
        if unsafe { IsIconic(hwnd).as_bool() || !IsWindowVisible(hwnd).as_bool() } || cloaked(hwnd) {
            return Err("Target window is minimized or hidden".into());
        }
        client_rect_screen(hwnd).ok_or_else(|| "Target window has no client area".into())
    }

    fn accept(&self, frame: GpuFrame, backend: &'static str) -> Result<CaptureSample, String> {
        if self.client()? != frame.client {
            return Err("Target client geometry changed during capture".into());
        }
        Ok(CaptureSample::Frame {
            image: frame.image, client_bbox: bbox(frame.client), captured: frame.captured, backend,
        })
    }

    fn invalidate_screen(&mut self) {
        self.screen = None;
        self.dxgi_client = None;
        if let Some(dxgi) = &mut self.dxgi {
            dxgi.discard();
        }
    }

    fn poll_screen(&mut self, hwnd: HWND, client: RECT, now: Instant, prefer_dxgi: bool, submit: bool) -> Result<CaptureSample, String> {
        let monitor = match visible_monitor(hwnd, client) {
            Ok(monitor) => monitor,
            Err(error) => {
                self.invalidate_screen();
                return Err(error);
            }
        };
        if prefer_dxgi {
            if !matches!(self.screen, Some((m, r, _, _)) if m == monitor && r == client) {
                // Recreate on monitor/layout changes or after the window was not continuously visible.
                self.dxgi = None;
                self.dxgi_client = None;
                self.dxgi_retry = now;
                self.dxgi_error = None;
                let mut qpc = 0;
                unsafe { QueryPerformanceCounter(&mut qpc) }
                    .map_err(|e| format!("Read DXGI visibility clock: {e}"))?;
                self.screen = Some((monitor, client, now, qpc));
            }
            let (_, _, since, safe_qpc) = self.screen.expect("screen visibility checked");
            if submit && self.dxgi.is_none() && now >= self.dxgi_retry {
                self.dxgi_retry = now + RETRY_INTERVAL;
                match DesktopCapture::new(monitor, self.bounds) {
                    Ok(dxgi) => self.dxgi = Some(dxgi),
                    Err(error) => self.dxgi_error = Some(error),
                }
            }
            if let Some(dxgi) = &mut self.dxgi {
                match dxgi.poll(client, safe_qpc, submit) {
                    Ok(Some(frame)) if has_non_black_rgb(&frame.image.bytes) => {
                        self.verify_screen(hwnd, client, monitor)?;
                        self.dxgi_client = Some(client);
                        self.dxgi_error = None;
                        return self.accept(frame, "dxgi");
                    }
                    Ok(Some(_)) => {
                        self.dxgi_client = None;
                        self.dxgi_error = Some("DXGI returned a black client frame".into());
                    }
                    Ok(None) if self.dxgi_client == Some(client) => {
                        return Ok(unchanged(client, "dxgi"));
                    }
                    Ok(None) if now.duration_since(since) < DXGI_START => {
                        return Err("DXGI is waiting for a fresh foreground client frame".into());
                    }
                    Ok(None) => {}
                    Err(error) => {
                        self.dxgi = None;
                        self.dxgi_client = None;
                        self.dxgi_error = Some(error);
                    }
                }
            }
        }
        if !submit {
            return Err("Waiting for the next display capture tick".into());
        }

        let captured = Instant::now();
        let image = grab_screen_rect_bgra(client).filter(|frame| has_non_black_rgb(&frame.bytes));
        self.verify_screen(hwnd, client, monitor)?;
        match image {
            Some(image) => self.accept(GpuFrame { image, client, captured }, "bitblt"),
            None => Err(match &self.dxgi_error {
                Some(error) => format!("{error}; BitBlt returned no usable client pixels"),
                None => "BitBlt returned no usable client pixels".into(),
            }),
        }
    }

    fn verify_screen(&mut self, hwnd: HWND, client: RECT, expected_monitor: HMONITOR) -> Result<(), String> {
        let result = self.client().and_then(|rect| {
            if rect != client || visible_monitor(hwnd, client)? != expected_monitor {
                return Err("Target geometry changed during display capture".into());
            }
            Ok(())
        });
        if result.is_err() {
            self.invalidate_screen();
        }
        result
    }
}

pub(super) fn bbox(rect: RECT) -> [i32; 4] {
    [rect.left, rect.top, rect.right, rect.bottom]
}

pub(super) fn unchanged(client: RECT, backend: &'static str) -> CaptureSample {
    CaptureSample::Unchanged { client_bbox: bbox(client), backend }
}

pub(super) fn cloaked(hwnd: HWND) -> bool {
    let mut cloaked = 0u32;
    let result = unsafe {
        DwmGetWindowAttribute(hwnd, DWMWA_CLOAKED, (&mut cloaked as *mut u32).cast(), size_of::<u32>() as u32)
    };
    result.is_ok() && cloaked != 0
}

fn overlaps(a: RECT, b: RECT) -> bool {
    a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom
}

fn covers_client(hwnd: HWND, client: RECT) -> bool {
    let style = unsafe { GetWindowLongPtrW(hwnd, GWL_EXSTYLE) } as u32;
    if style & WS_EX_LAYERED.0 != 0 {
        return false;
    }
    let Some(window) = window_rect(hwnd) else { return false };
    if !contains_rect(window, client) {
        return false;
    }
    unsafe {
        let region = CreateRectRgn(0, 0, 0, 0);
        if region.is_invalid() {
            return false;
        }
        // GetWindowRgn returns ERROR (zero) for ordinary windows with no custom shape.
        let shape = GetWindowRgn(hwnd, region);
        let covered = if shape.0 == 0 {
            true
        } else {
            let area = CreateRectRgn(
                client.left - window.left, client.top - window.top,
                client.right - window.left, client.bottom - window.top,
            );
            let covered = !area.is_invalid()
                && CombineRgn(Some(area), Some(area), Some(region), RGN_DIFF) == NULLREGION;
            let _ = DeleteObject(area.into());
            covered
        };
        let _ = DeleteObject(region.into());
        covered
    }
}

fn visible_monitor(hwnd: HWND, client: RECT) -> Result<HMONITOR, String> {
    if unsafe { GetForegroundWindow() } != hwnd {
        return Err("Display capture requires the target in the foreground".into());
    }
    let monitor = unsafe { MonitorFromRect(&client, MONITOR_DEFAULTTONULL) };
    let mut info = MONITORINFO { cbSize: size_of::<MONITORINFO>() as u32, ..Default::default() };
    if monitor.is_invalid() || !unsafe { GetMonitorInfoW(monitor, &mut info) }.as_bool()
        || !contains_rect(info.rcMonitor, client) || !covers_client(hwnd, client)
    {
        return Err("Display capture requires an opaque client area fully inside one display".into());
    }
    let mut next = unsafe { GetTopWindow(None) };
    // Z-order can change during enumeration. Bound the walk and fail if it cannot prove visibility.
    for _ in 0..4096 {
        let window = next.map_err(|_| "Could not verify the target window's desktop Z-order")?;
        if window == hwnd {
            return Ok(monitor);
        }
        if unsafe { IsWindowVisible(window).as_bool() && !IsIconic(window).as_bool() }
            && !cloaked(window)
            && visual_rect(window).map_or(true, |rect| overlaps(rect, client))
        {
            return Err("Display capture paused because another window covers the target client".into());
        }
        next = unsafe { GetWindow(window, GW_HWNDNEXT) };
    }
    Err("Could not verify the target window's desktop Z-order".into())
}

struct PrintCapture {
    request: SyncSender<RECT>,
    response: Receiver<Result<GpuFrame, String>>,
    submitted: Instant,
    in_flight: bool,
}

impl PrintCapture {
    fn new(identity: Identity, self_integrity: u32) -> Result<Self, String> {
        let (request, requests) = mpsc::sync_channel(1);
        let (results, response) = mpsc::sync_channel(1);
        // A hung target can block PrintWindow. Keep one outstanding call on a sacrificial thread.
        thread::Builder::new().name("obs-print-window".into()).spawn(move || {
            let hwnd = identity.window();
            while let Ok(client) = requests.recv() {
                let captured = Instant::now();
                let result = (|| {
                    let process = identity.process()?;
                    if integrity(process.0)? > self_integrity {
                        return Err("PrintWindow refused a higher-integrity target".into());
                    }
                    let source = window_rect(hwnd).ok_or("PrintWindow target has no window bounds")?;
                    for flags in [PW_RENDERFULLCONTENT, 0] {
                        if client_rect_screen(hwnd) != Some(client) {
                            break;
                        }
                        if let Some(mut image) = print_window_bgra(hwnd, flags, source) {
                            identity.validate(&process)?;
                            if window_rect(hwnd) == Some(source)
                                && crop_bgra_frame(&mut image, source, client).is_some()
                                && has_non_black_rgb(&image.bytes)
                            {
                                return Ok(GpuFrame { image, client, captured });
                            }
                        }
                    }
                    Err("PrintWindow returned no usable client pixels".into())
                })();
                if results.send(result).is_err() {
                    break;
                }
            }
        }).map_err(|e| format!("Start PrintWindow worker: {e}"))?;
        Ok(Self { request, response, submitted: Instant::now() - PRINT_INTERVAL, in_flight: false })
    }

    fn poll(&mut self, client: RECT, now: Instant) -> Result<Option<GpuFrame>, String> {
        let result = match self.response.try_recv() {
            Ok(result) => {
                self.in_flight = false;
                result.map(|frame| (frame.client == client).then_some(frame))
            }
            Err(mpsc::TryRecvError::Empty) => Ok(None),
            Err(mpsc::TryRecvError::Disconnected) => return Err("PrintWindow worker stopped".into()),
        };
        if !self.in_flight && now.duration_since(self.submitted) >= PRINT_INTERVAL {
            self.request.try_send(client).map_err(|e| format!("Request PrintWindow: {e}"))?;
            self.in_flight = true;
            self.submitted = now;
        }
        result
    }
}
