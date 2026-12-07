use std::{mem::size_of, path::Path, thread, time::{Duration, Instant}};

use serde::{Deserialize, Serialize};
use windows::{
    core::{BOOL, PWSTR},
    Win32::{
        Foundation::{
            CloseHandle, GetLastError, SetLastError, ERROR_NO_MORE_FILES, ERROR_SUCCESS, FILETIME,
            HANDLE, HWND, LPARAM, POINT, RECT,
        },
        Graphics::Gdi::ClientToScreen,
        Security::{GetSidSubAuthority, GetSidSubAuthorityCount, GetTokenInformation, TokenIntegrityLevel,
            TOKEN_MANDATORY_LABEL, TOKEN_QUERY},
        System::Threading::{AttachThreadInput, GetCurrentProcess, GetCurrentThreadId, GetProcessTimes,
            OpenProcess, OpenProcessToken, QueryFullProcessImageNameW, PROCESS_NAME_WIN32, PROCESS_QUERY_LIMITED_INFORMATION},
        UI::{HiDpi::*, Input::KeyboardAndMouse::{GetAsyncKeyState, SetActiveWindow}, WindowsAndMessaging::*},
    },
};

use super::{context::StaticContext, Fault, Result};

#[derive(Deserialize)]
pub(super) struct Profile {
    pub executable: String,
    #[serde(default)]
    pub window_title: String,
    pub window_title_contains: Option<String>,
    pub profile_id: Option<String>,
    pub extension_id: Option<String>,
    pub game_context: Option<StaticContext>,
}

#[derive(Clone, Serialize)]
pub(super) struct Target {
    pub hwnd: isize,
    pub pid: u32,
    pub started: f64,
    pub title: String,
    pub executable: String,
    pub target_integrity: Option<u32>,
    pub self_integrity: Option<u32>,
    pub uipi_elevated: bool,
    pub input_ready: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    extension_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    profile_id: Option<String>,
    #[serde(skip)]
    created: u64,
    #[cfg(test)]
    #[serde(skip)]
    mock_geometry: Option<Geometry>,
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub(super) struct Geometry {
    pub bbox: [i32; 4],
    pub dpi: u32,
    pub awareness: &'static str,
}

#[derive(Clone, Copy)]
pub(super) enum PointerCheck { Destination([i32; 2]), Current([i32; 2]), Client }

impl Geometry {
    pub fn size(self) -> [i32; 2] {
        [self.bbox[2] - self.bbox[0], self.bbox[3] - self.bbox[1]]
    }

    pub fn public(self) -> serde_json::Value {
        serde_json::json!({"client_screen_origin": self.bbox[..2], "client_size": self.size(),
            "dpi_scale": self.dpi as f64 / 96.0, "dpi_awareness": self.awareness})
    }

    pub fn position(self, fraction: [f64; 2]) -> [i32; 2] {
        let [w, h] = self.size();
        [self.bbox[0] + (fraction[0] * f64::from(w - 1)).round() as i32,
         self.bbox[1] + (fraction[1] * f64::from(h - 1)).round() as i32]
    }
}

struct Handle(HANDLE);
impl Drop for Handle {
    fn drop(&mut self) {
        unsafe { let _ = CloseHandle(self.0); }
    }
}

fn process(pid: u32) -> Option<Handle> {
    unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid).ok().map(Handle) }
}

fn creation(process: HANDLE) -> Option<u64> {
    let (mut created, mut exit, mut kernel, mut user) = (FILETIME::default(), FILETIME::default(), FILETIME::default(), FILETIME::default());
    unsafe { GetProcessTimes(process, &mut created, &mut exit, &mut kernel, &mut user).ok()?; }
    Some((u64::from(created.dwHighDateTime) << 32) | u64::from(created.dwLowDateTime))
}

fn integrity(process: HANDLE) -> Option<u32> {
    unsafe {
        let mut token = HANDLE::default();
        OpenProcessToken(process, TOKEN_QUERY, &mut token).ok()?;
        let token = Handle(token);
        let mut bytes = 0;
        let _ = GetTokenInformation(token.0, TokenIntegrityLevel, None, 0, &mut bytes);
        if !(size_of::<TOKEN_MANDATORY_LABEL>() as u32..=4096).contains(&bytes) { return None; }
        let mut buffer = vec![0usize; (bytes as usize).div_ceil(size_of::<usize>())];
        GetTokenInformation(token.0, TokenIntegrityLevel, Some(buffer.as_mut_ptr().cast()), bytes, &mut bytes).ok()?;
        let sid = (*buffer.as_ptr().cast::<TOKEN_MANDATORY_LABEL>()).Label.Sid;
        let count = *GetSidSubAuthorityCount(sid);
        (count > 0).then(|| *GetSidSubAuthority(sid, u32::from(count - 1)))
    }
}

fn owner(hwnd: HWND) -> Option<u32> {
    let mut pid = 0;
    let tid = unsafe { GetWindowThreadProcessId(hwnd, Some(&mut pid)) };
    (tid != 0 && pid != 0).then_some(pid)
}

fn inspect(hwnd: HWND, profile: &Profile, self_integrity: Option<u32>) -> Option<Target> {
    unsafe {
        if !IsWindowVisible(hwnd).as_bool() || GetAncestor(hwnd, GA_ROOT) != hwnd { return None; }
        let len = GetWindowTextLengthW(hwnd);
        if len <= 0 { return None; }
        let mut title = vec![0; len as usize + 1];
        let len = GetWindowTextW(hwnd, &mut title).max(0) as usize;
        let title = String::from_utf16_lossy(&title[..len]);
        if title.is_empty() || !title.to_lowercase().contains(&profile.window_title_contains.as_deref()
            .unwrap_or(&profile.window_title).to_lowercase()) { return None; }
        let pid = owner(hwnd)?;
        let process = process(pid)?;
        let mut path = [0u16; 32768];
        let mut len = path.len() as u32;
        QueryFullProcessImageNameW(process.0, PROCESS_NAME_WIN32, PWSTR(path.as_mut_ptr()), &mut len).ok()?;
        let path = String::from_utf16_lossy(&path[..len as usize]);
        let executable = Path::new(&path).file_name()?.to_str()?;
        if executable.to_lowercase() != profile.executable.to_lowercase() { return None; }
        let created = creation(process.0)?;
        let target_integrity = integrity(process.0);
        let uipi_elevated = target_integrity.zip(self_integrity).is_some_and(|(target, own)| target > own);
        let mut target = Target {
            hwnd: hwnd.0 as isize, pid, started: (created as f64 / 10_000_000.0) - 11_644_473_600.0,
            title, executable: profile.executable.clone(), target_integrity, self_integrity, uipi_elevated,
            input_ready: false, extension_id: profile.extension_id.clone(), profile_id: profile.profile_id.clone(), created,
            #[cfg(test)]
            mock_geometry: None,
        };
        if !target.identity_valid() { return None; }
        target.input_ready = target.foreground() && target.integrity_ready();
        Some(target)
    }
}

pub(super) fn enumerate(profile: &Profile) -> Result<Vec<Target>> {
    struct Search<'a> { profile: &'a Profile, self_integrity: Option<u32>, targets: Vec<Target> }
    unsafe extern "system" fn visit(hwnd: HWND, state: LPARAM) -> BOOL {
        let state = unsafe { &mut *(state.0 as *mut Search<'_>) };
        if let Some(target) = inspect(hwnd, state.profile, state.self_integrity) { state.targets.push(target); }
        BOOL(1)
    }
    let mut state = Search { profile, self_integrity: integrity(unsafe { GetCurrentProcess() }), targets: Vec::new() };
    unsafe { SetLastError(ERROR_SUCCESS) };
    if let Err(error) = unsafe { EnumWindows(Some(visit), LPARAM((&mut state as *mut Search<'_>) as isize)) } {
        let last = unsafe { GetLastError() };
        if last != ERROR_SUCCESS && last != ERROR_NO_MORE_FILES {
            return Err(Fault::new("window_enumeration_failed", error.to_string()));
        }
    }
    Ok(state.targets)
}

struct AttachedInput { current: u32, target: u32 }

impl AttachedInput {
    fn new(current: u32, target: u32) -> Option<Self> {
        unsafe { AttachThreadInput(current, target, true).as_bool() }.then_some(Self { current, target })
    }
}

impl Drop for AttachedInput {
    fn drop(&mut self) {
        unsafe { let _ = AttachThreadInput(self.current, self.target, false); }
    }
}

fn focus_threads(current: u32, foreground: u32, target: u32) -> [Option<u32>; 2] {
    [Some(foreground).filter(|&id| id != 0 && id != current),
        Some(target).filter(|&id| id != 0 && id != current && id != foreground)]
}

impl Target {
    #[cfg(test)]
    pub fn for_test(geometry: Geometry) -> Self {
        Self {
            hwnd: 1, pid: 1, started: 1.0, title: "test".into(), executable: "test.exe".into(),
            target_integrity: Some(0x2000), self_integrity: Some(0x2000), uipi_elevated: false,
            input_ready: true, extension_id: None, profile_id: None, created: 1,
            mock_geometry: Some(geometry),
        }
    }

    pub fn bind(hwnd: isize, profile: &Profile) -> Result<Self> {
        inspect(HWND(hwnd as _), profile, integrity(unsafe { GetCurrentProcess() }))
            .ok_or_else(|| Fault::new("window_mismatch", "窗口不再匹配当前预设"))
    }

    fn handle(&self) -> HWND { HWND(self.hwnd as _) }

    pub fn identity_valid(&self) -> bool {
        #[cfg(test)]
        if self.mock_geometry.is_some() { return true; }
        let hwnd = self.handle();
        if !unsafe { IsWindow(Some(hwnd)).as_bool() } || owner(hwnd) != Some(self.pid) { return false; }
        process(self.pid).and_then(|p| creation(p.0)) == Some(self.created) && owner(hwnd) == Some(self.pid)
    }

    pub fn foreground(&self) -> bool {
        #[cfg(test)]
        if self.mock_geometry.is_some() { return true; }
        let hwnd = self.handle();
        unsafe { GetForegroundWindow() == hwnd && IsWindowVisible(hwnd).as_bool()
            && !IsIconic(hwnd).as_bool() && self.identity_valid() && GetForegroundWindow() == hwnd }
    }

    #[cfg(test)]
    pub(super) fn is_mock(&self) -> bool {
        self.mock_geometry.is_some()
    }

    pub fn integrity_ready(&self) -> bool {
        self.target_integrity.zip(self.self_integrity).is_some_and(|(target, own)| target <= own)
    }

    pub fn geometry(&self) -> Option<Geometry> {
        #[cfg(test)]
        if let Some(geometry) = self.mock_geometry { return Some(geometry); }
        let hwnd = self.handle();
        unsafe {
            if IsIconic(hwnd).as_bool() { return None; }
            let mut rect = RECT::default();
            GetClientRect(hwnd, &mut rect).ok()?;
            let mut top = POINT { x: rect.left, y: rect.top };
            let mut bottom = POINT { x: rect.right, y: rect.bottom };
            if !ClientToScreen(hwnd, &mut top).as_bool() || !ClientToScreen(hwnd, &mut bottom).as_bool()
                || top.x >= bottom.x || top.y >= bottom.y { return None; }
            let context = GetThreadDpiAwarenessContext();
            let awareness = if AreDpiAwarenessContextsEqual(context, DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2).as_bool() {
                "per_monitor_v2"
            } else {
                match GetAwarenessFromDpiAwarenessContext(context) {
                    DPI_AWARENESS_PER_MONITOR_AWARE => "per_monitor_aware",
                    DPI_AWARENESS_SYSTEM_AWARE => "system_aware",
                    DPI_AWARENESS_UNAWARE => "unaware",
                    _ => "unknown",
                }
            };
            let dpi = match GetDpiForWindow(hwnd) { 0 => 96, dpi => dpi };
            Some(Geometry { bbox: [top.x, top.y, bottom.x, bottom.y], dpi, awareness })
        }
    }

    pub fn pointer_ready(&self, geometry: Geometry, check: PointerCheck) -> bool {
        #[cfg(test)]
        if self.mock_geometry.is_some() {
            let [left, top, right, bottom] = geometry.bbox;
            return match check {
                PointerCheck::Destination([x, y]) | PointerCheck::Current([x, y]) => {
                    (left..right).contains(&x) && (top..bottom).contains(&y)
                }
                PointerCheck::Client => true,
            };
        }
        let point = if let PointerCheck::Destination([x, y]) = check { POINT { x, y } } else {
            let mut cursor = POINT::default();
            if unsafe { GetCursorPos(&mut cursor) }.is_err() { return false; }
            if let PointerCheck::Current([x, y]) = check {
                if cursor.x.abs_diff(x) > 1 || cursor.y.abs_diff(y) > 1 { return false; }
            }
            cursor
        };
        let [left, top, right, bottom] = geometry.bbox;
        (left..right).contains(&point.x) && (top..bottom).contains(&point.y)
            && unsafe { GetAncestor(WindowFromPoint(point), GA_ROOT) } == self.handle()
    }

    pub fn request_focus(&self) -> Result<bool> {
        if !self.identity_valid() { return Err(Fault::new("target_closed", "目标窗口已关闭")); }
        let hwnd = self.handle();
        unsafe {
            if IsIconic(hwnd).as_bool() { let _ = ShowWindowAsync(hwnd, SW_RESTORE); }
            let _ = BringWindowToTop(hwnd);
            let _ = SetForegroundWindow(hwnd);
        }
        if self.foreground() { return Ok(true); }

        let (current, foreground, target) = unsafe {
            // The dedicated focus worker needs a Win32 message queue before attaching.
            let _ = PeekMessageW(&mut MSG::default(), None, 0, 0, PM_NOREMOVE);
            (GetCurrentThreadId(), GetWindowThreadProcessId(GetForegroundWindow(), None),
                GetWindowThreadProcessId(hwnd, None))
        };
        let attached = focus_threads(current, foreground, target)
            .map(|id| id.and_then(|id| AttachedInput::new(current, id)));
        if !self.identity_valid() { return Err(Fault::new("target_closed", "目标窗口已关闭")); }
        unsafe {
            let _ = BringWindowToTop(hwnd);
            if !SetForegroundWindow(hwnd).as_bool() && attached.iter().flatten().any(|input| input.target == target) {
                let _ = SetActiveWindow(hwnd);
            }
        }
        let deadline = Instant::now() + Duration::from_millis(140);
        loop {
            if self.foreground() { return Ok(true); }
            let remaining = deadline.saturating_duration_since(Instant::now());
            if remaining.is_zero() { return Ok(false); }
            thread::sleep(remaining.min(Duration::from_millis(10)));
        }
    }
}

pub(super) fn cursor(geometry: Geometry) -> Option<(bool, Option<[f64; 2]>)> {
    let mut info = CURSORINFO { cbSize: size_of::<CURSORINFO>() as u32, ..Default::default() };
    unsafe { GetCursorInfo(&mut info).ok()?; }
    let visible = info.flags.0 & 1 != 0;
    let [w, h] = geometry.size();
    let x = info.ptScreenPos.x - geometry.bbox[0];
    let y = info.ptScreenPos.y - geometry.bbox[1];
    let fraction = (visible && x >= 0 && y >= 0 && x < w && y < h)
        .then_some([f64::from(x) / f64::from(w), f64::from(y) / f64::from(h)]);
    Some((visible, fraction))
}

pub(super) fn takeover_pressed() -> bool {
    unsafe { GetAsyncKeyState(0x11) < 0 && GetAsyncKeyState(0x7b) < 0 }
}

pub(super) fn use_physical_coordinates() {
    unsafe { let _ = SetThreadDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2); }
}

#[cfg(test)]
mod tests {
    use super::focus_threads;

    #[test]
    fn focus_thread_attachment_skips_missing_current_and_duplicate_queues() {
        assert_eq!(focus_threads(1, 2, 3), [Some(2), Some(3)]);
        assert_eq!(focus_threads(1, 2, 2), [Some(2), None]);
        assert_eq!(focus_threads(1, 1, 3), [None, Some(3)]);
        assert_eq!(focus_threads(1, 2, 1), [Some(2), None]);
        assert_eq!(focus_threads(1, 0, 3), [None, Some(3)]);
        assert_eq!(focus_threads(1, 0, 0), [None, None]);
    }
}
