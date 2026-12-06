//! Three-shape native window management: Studio, docked overlay and edge pill.
//!
//! The docked window is topmost and uses `WS_EX_NOACTIVATE` until the player
//! explicitly interacts with it. Entering Studio or interactive overlay focus
//! first asks the control service to pause keyboard/mouse output.

use serde::Serialize;
use serde_json::json;
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::Duration;
use tauri::{
    AppHandle, Emitter, LogicalUnit, Manager, PixelUnit, WebviewWindow, Window,
    WindowSizeConstraints,
};
use windows::Win32::Foundation::{HWND, RECT};
use windows::Win32::Graphics::Dwm::{DwmGetWindowAttribute, DWMWA_EXTENDED_FRAME_BOUNDS};
use windows::Win32::Graphics::Gdi::{
    GetMonitorInfoW, MonitorFromWindow, MONITORINFO, MONITOR_DEFAULTTONEAREST,
};
use windows::Win32::UI::WindowsAndMessaging::{
    GetAncestor, GetForegroundWindow, GetWindowRect, GetWindowThreadProcessId, IsIconic,
    IsWindow, IsWindowVisible, SetForegroundWindow, SetWindowPos, GA_ROOTOWNER, SWP_NOACTIVATE,
    SWP_NOOWNERZORDER, SWP_NOZORDER,
};

const OVERLAY_WIDTH: f64 = 420.0;
const PILL_WIDTH: f64 = 356.0;
const PILL_HEIGHT: f64 = 64.0;
const PILL_TOP_GAP: f64 = 12.0;

#[derive(Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum WindowMode {
    Studio,
    Overlay,
    Pill,
}

impl WindowMode {
    pub fn parse(value: &str) -> Result<Self, String> {
        match value {
            "studio" => Ok(Self::Studio),
            "overlay" => Ok(Self::Overlay),
            "pill" => Ok(Self::Pill),
            other => Err(format!("未知窗口形态：{other}")),
        }
    }

    fn label(self) -> &'static str {
        match self {
            Self::Studio => "studio",
            Self::Overlay => "overlay",
            Self::Pill => "pill",
        }
    }
}

#[derive(Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum DockSide {
    Left,
    Right,
}

impl DockSide {
    fn parse(value: &str) -> Result<Self, String> {
        match value {
            "left" => Ok(Self::Left),
            "right" => Ok(Self::Right),
            other => Err(format!("未知贴边方向：{other}")),
        }
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
struct Bounds {
    x: i32,
    y: i32,
    width: u32,
    height: u32,
}

#[derive(Clone, Copy, PartialEq, Eq)]
struct TargetWindow {
    hwnd: isize,
    pid: u32,
}

#[derive(Clone, Copy)]
struct Area {
    left: i32,
    top: i32,
    right: i32,
    bottom: i32,
}

#[derive(Clone)]
struct OverlayInner {
    mode: WindowMode,
    side: DockSide,
    target: Option<TargetWindow>,
    interactive: bool,
    studio_bounds: Option<Bounds>,
}

/// Shared overlay state. The monitor thread reads snapshots without holding the
/// mutex while it calls into the Tauri event loop.
pub struct OverlayState {
    inner: Mutex<OverlayInner>,
}

impl OverlayState {
    pub fn new() -> Self {
        Self {
            inner: Mutex::new(OverlayInner {
                mode: WindowMode::Studio,
                side: DockSide::Right,
                target: None,
                interactive: false,
                studio_bounds: None,
            }),
        }
    }

    fn snapshot(&self) -> Option<OverlayInner> {
        self.inner.lock().ok().map(|inner| inner.clone())
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WindowModeReply {
    mode: WindowMode,
    side: DockSide,
    target_hwnd: Option<i64>,
}

pub fn current_mode(app: &AppHandle) -> WindowMode {
    let Some(state) = app.try_state::<Arc<OverlayState>>() else {
        return WindowMode::Studio;
    };
    state
        .inner()
        .inner
        .lock()
        .map(|inner| inner.mode)
        .unwrap_or(WindowMode::Studio)
}

pub fn apply_initial(window: &WebviewWindow) -> Result<(), String> {
    window.set_size_constraints(studio_constraints()).map_err(stringify)
}

pub fn set_mode(
    app: &AppHandle,
    mode: WindowMode,
    side: Option<&str>,
    target_hwnd: Option<i64>,
    expected_foreground: isize,
) -> Result<WindowModeReply, String> {
    let window = app
        .get_webview_window("main")
        .ok_or_else(|| "主窗口尚未创建".to_string())?;
    let state = app
        .state::<Arc<OverlayState>>()
        .inner()
        .clone();
    let previous = state.snapshot().ok_or("窗口状态锁已损坏")?;
    let side = match side {
        Some(value) => DockSide::parse(value)?,
        None => previous.side,
    };
    let target = target_hwnd.and_then(identify_target);
    let was_studio = previous.mode == WindowMode::Studio;
    let studio = mode == WindowMode::Studio;
    let mode_changed = previous.mode != mode;
    let dock_changed = mode_changed || previous.side != side || previous.target != target;
    let interactive = mode == WindowMode::Overlay && previous.interactive;
    let old_focusable = was_studio || previous.interactive;
    let focusable = studio || interactive;
    let hwnd = window.hwnd().map_err(stringify)?;
    let studio_bounds = if was_studio && !studio {
        window_bounds(hwnd).or(previous.studio_bounds)
    } else {
        previous.studio_bounds
    };
    {
        let mut inner = state.inner.lock().map_err(|_| "窗口状态锁已损坏")?;
        inner.mode = mode;
        inner.side = side;
        inner.target = target;
        inner.interactive = interactive;
        inner.studio_bounds = studio_bounds;
    }
    if old_focusable && !focusable {
        restore_target(hwnd, target);
    }
    if mode_changed {
        let constraints = if studio {
            studio_constraints()
        } else {
            dock_constraints(mode)
        };
        window.set_size_constraints(constraints).map_err(stringify)?;
    }
    if was_studio != studio {
        window.set_resizable(studio).map_err(stringify)?;
        window.set_shadow(studio).map_err(stringify)?;
        window.set_skip_taskbar(!studio).map_err(stringify)?;
        window.set_always_on_top(!studio).map_err(stringify)?;
        if window.is_maximized().unwrap_or(false) {
            window.unmaximize().map_err(stringify)?;
        }
    }
    if old_focusable != focusable {
        window.set_focusable(focusable).map_err(stringify)?;
    }
    if studio && mode_changed {
        if let Some(bounds) = studio_bounds {
            set_bounds(hwnd, bounds)?;
        }
        if expected_foreground != 0 && foreground_window() == expected_foreground && !owns_foreground(hwnd) {
            unsafe { let _ = SetForegroundWindow(hwnd); }
        }
    } else if !studio && dock_changed {
        let scale = window.scale_factor().unwrap_or(1.0);
        let target_area = target.and_then(|target| target_rect(target).map(|area| (target, area)));
        if let Some(bounds) = placement(mode, side, target_area, &window, scale) {
            set_bounds(hwnd, bounds)?;
        }
    }
    if previous.interactive && !interactive {
        emit_focus(app, false);
    }
    let _ = app.emit(
        "lumine:window-mode",
        json!({
            "mode": mode.label(),
            "side": side,
            "targetHwnd": target.map(|value| value.hwnd),
        }),
    );
    Ok(WindowModeReply {
        mode,
        side,
        target_hwnd: target.map(|value| value.hwnd as i64),
    })
}

pub fn foreground_window() -> isize {
    unsafe { GetForegroundWindow().0 as isize }
}

fn owns_foreground(hwnd: HWND) -> bool {
    unsafe {
        let foreground = GetForegroundWindow();
        foreground == hwnd || (!foreground.0.is_null() && GetAncestor(foreground, GA_ROOTOWNER) == hwnd)
    }
}

fn emit_focus(app: &AppHandle, active: bool) {
    let _ = app.emit("lumine:overlay-focus", json!({ "active": active }));
}

pub fn focus_request(app: &AppHandle) -> Result<Option<isize>, String> {
    let state = app.state::<Arc<OverlayState>>();
    let snapshot = state.snapshot().ok_or("窗口状态锁已损坏")?;
    Ok((snapshot.mode == WindowMode::Overlay && !snapshot.interactive).then(foreground_window))
}

pub fn set_interactive(app: &AppHandle, expected_foreground: Option<isize>) -> Result<(), String> {
    let window = app.get_webview_window("main").ok_or("主窗口尚未创建")?;
    let state = app.state::<Arc<OverlayState>>();
    let snapshot = state.snapshot().ok_or("窗口状态锁已损坏")?;
    if snapshot.mode != WindowMode::Overlay || snapshot.interactive == expected_foreground.is_some() {
        return Ok(());
    }
    let hwnd = window.hwnd().map_err(stringify)?;
    if let Some(expected) = expected_foreground {
        if foreground_window() != expected {
            return Ok(());
        }
        window.set_focusable(true).map_err(stringify)?;
        if !owns_foreground(hwnd) && !unsafe { SetForegroundWindow(hwnd).as_bool() } {
            window.set_focusable(false).map_err(stringify)?;
            return Err("Windows 未将焦点交给浮窗".into());
        }
        state.inner.lock().map_err(|_| "窗口状态锁已损坏")?.interactive = true;
        emit_focus(app, true);
    } else {
        state.inner.lock().map_err(|_| "窗口状态锁已损坏")?.interactive = false;
        restore_target(hwnd, snapshot.target);
        window.set_focusable(false).map_err(stringify)?;
        emit_focus(app, false);
    }
    Ok(())
}

pub fn on_blur(window: &Window) {
    let app = window.app_handle();
    let Some(state) = app.try_state::<Arc<OverlayState>>() else { return };
    let Ok(hwnd) = window.hwnd() else { return };
    if owns_foreground(hwnd) {
        return;
    }
    {
        let Ok(mut inner) = state.inner.lock() else { return };
        if !inner.interactive {
            return;
        }
        inner.interactive = false;
    }
    // The OS has already moved foreground to the game or another application.
    let _ = window.set_focusable(false);
    emit_focus(app, false);
}

pub fn restore_on_exit(app: &AppHandle) {
    let Some(state) = app.try_state::<Arc<OverlayState>>() else { return };
    let Some(snapshot) = state.snapshot() else { return };
    let Some(window) = app.get_webview_window("main") else { return };
    if snapshot.interactive {
        if let Ok(hwnd) = window.hwnd() {
            restore_target(hwnd, snapshot.target);
        }
    }
}

/// Follow the bound game window while an overlay/pill is active. Polling keeps
/// the panel glued across move, resize, borderless and DPI transitions without
/// installing a global WinEvent hook.
pub fn start_monitor(app: AppHandle, window: WebviewWindow, state: Arc<OverlayState>) {
    thread::spawn(move || {
        let mut lost = None;
        loop {
            thread::sleep(Duration::from_millis(120));
            let Some(snapshot) = state.snapshot() else {
                break;
            };
            let Some(target) = snapshot.target.filter(|_| snapshot.mode != WindowMode::Studio) else {
                lost = None;
                continue;
            };
            let Some(area) = target_rect(target) else {
                if lost != Some(target) {
                    lost = Some(target);
                    let _ = app.emit(
                        "lumine:target-lost",
                        json!({"hwnd": target.hwnd, "pid": target.pid}),
                    );
                }
                continue;
            };
            lost = None;
            let scale = window.scale_factor().unwrap_or(1.0);
            let Some(bounds) = placement(snapshot.mode, snapshot.side, Some((target, area)), &window, scale) else {
                continue;
            };
            let Ok(hwnd) = window.hwnd() else { continue };
            if window_bounds(hwnd) == Some(bounds) {
                continue;
            }
            let state = state.clone();
            let window = window.clone();
            let _ = app.run_on_main_thread(move || {
                let Some(current) = state.snapshot() else { return };
                if current.mode == snapshot.mode && current.side == snapshot.side && current.target == Some(target) {
                    if let Ok(hwnd) = window.hwnd() {
                        let _ = set_bounds(hwnd, bounds);
                    }
                }
            });
        }
    });
}

fn placement(
    mode: WindowMode,
    side: DockSide,
    target: Option<(TargetWindow, Area)>,
    window: &WebviewWindow,
    scale: f64,
) -> Option<Bounds> {
    let scale = if scale.is_finite() && scale > 0.0 {
        scale
    } else {
        1.0
    };
    let (reference, work) = match target {
        Some((target, area)) => (area, work_area(target.hwnd, area)),
        None => monitor_area(window)?,
    };
    let work_height = (work.bottom - work.top).max(1);
    match mode {
        WindowMode::Studio => None,
        WindowMode::Overlay => {
            let width = (OVERLAY_WIDTH * scale).round().max(1.0) as i32;
            let height = (reference.bottom - reference.top)
                .max((240.0 * scale).round() as i32)
                .min(work_height);
            let y = clamp(reference.top, work.top, work.bottom - height);
            let x = match side {
                DockSide::Left => clamp(
                    reference.left - width,
                    work.left,
                    work.right - width,
                ),
                DockSide::Right => clamp(reference.right, work.left, work.right - width),
            };
            Some(Bounds {
                x,
                y,
                width: width as u32,
                height: height as u32,
            })
        }
        WindowMode::Pill => {
            let width = (PILL_WIDTH * scale).round().max(1.0) as i32;
            let height = (PILL_HEIGHT * scale).round().max(1.0) as i32;
            let y = clamp(
                reference.top + (PILL_TOP_GAP * scale).round() as i32,
                work.top,
                work.bottom - height,
            );
            let x = match side {
                DockSide::Left => clamp(
                    reference.left - width,
                    work.left,
                    work.right - width,
                ),
                DockSide::Right => clamp(reference.right, work.left, work.right - width),
            };
            Some(Bounds {
                x,
                y,
                width: width as u32,
                height: height as u32,
            })
        }
    }
}

fn monitor_area(window: &WebviewWindow) -> Option<(Area, Area)> {
    let monitor = window.current_monitor().ok().flatten()?;
    let work = monitor.work_area();
    let area = Area {
        left: work.position.x,
        top: work.position.y,
        right: work.position.x + work.size.width as i32,
        bottom: work.position.y + work.size.height as i32,
    };
    Some((area, area))
}

fn work_area(hwnd: isize, fallback: Area) -> Area {
    unsafe {
        let monitor = MonitorFromWindow(hwnd_of(hwnd), MONITOR_DEFAULTTONEAREST);
        let mut info = MONITORINFO {
            cbSize: std::mem::size_of::<MONITORINFO>() as u32,
            ..Default::default()
        };
        if GetMonitorInfoW(monitor, &mut info).as_bool() {
            Area {
                left: info.rcWork.left,
                top: info.rcWork.top,
                right: info.rcWork.right,
                bottom: info.rcWork.bottom,
            }
        } else {
            fallback
        }
    }
}

fn clamp(value: i32, min: i32, max: i32) -> i32 {
    value.max(min).min(max.max(min))
}

fn studio_constraints() -> WindowSizeConstraints {
    WindowSizeConstraints {
        min_width: Some(PixelUnit::Logical(LogicalUnit(860.0))),
        min_height: Some(PixelUnit::Logical(LogicalUnit(620.0))),
        ..Default::default()
    }
}

fn dock_constraints(mode: WindowMode) -> WindowSizeConstraints {
    match mode {
        WindowMode::Pill => WindowSizeConstraints {
            min_width: Some(PixelUnit::Logical(LogicalUnit(120.0))),
            min_height: Some(PixelUnit::Logical(LogicalUnit(32.0))),
            ..Default::default()
        },
        _ => WindowSizeConstraints {
            min_width: Some(PixelUnit::Logical(LogicalUnit(320.0))),
            min_height: Some(PixelUnit::Logical(LogicalUnit(240.0))),
            ..Default::default()
        },
    }
}

fn identify_target(raw: i64) -> Option<TargetWindow> {
    if raw == 0 {
        return None;
    }
    let raw_isize = isize::try_from(raw).ok()?;
    unsafe {
        let hwnd = hwnd_of(raw_isize);
        if !IsWindow(Some(hwnd)).as_bool() {
            return None;
        }
        let mut pid = 0u32;
        GetWindowThreadProcessId(hwnd, Some(&mut pid as *mut u32));
        if pid == 0 {
            return None;
        }
        Some(TargetWindow {
            hwnd: raw_isize,
            pid,
        })
    }
}

fn target_rect(target: TargetWindow) -> Option<Area> {
    unsafe {
        let hwnd = hwnd_of(target.hwnd);
        if !IsWindow(Some(hwnd)).as_bool() || !IsWindowVisible(hwnd).as_bool() || IsIconic(hwnd).as_bool() {
            return None;
        }
        let mut pid = 0u32;
        GetWindowThreadProcessId(hwnd, Some(&mut pid as *mut u32));
        if pid != target.pid {
            return None;
        }
        let mut rect = RECT::default();
        let dwm = DwmGetWindowAttribute(
            hwnd,
            DWMWA_EXTENDED_FRAME_BOUNDS,
            &mut rect as *mut _ as *mut core::ffi::c_void,
            std::mem::size_of::<RECT>() as u32,
        );
        if dwm.is_err() && GetWindowRect(hwnd, &mut rect).is_err() {
            return None;
        }
        if rect.right <= rect.left || rect.bottom <= rect.top {
            return None;
        }
        Some(Area {
            left: rect.left,
            top: rect.top,
            right: rect.right,
            bottom: rect.bottom,
        })
    }
}

fn restore_target(owner: HWND, target: Option<TargetWindow>) {
    let Some(target) = target else { return };
    let hwnd = hwnd_of(target.hwnd);
    if target_rect(target).is_some() && owns_foreground(owner) {
        unsafe { let _ = SetForegroundWindow(hwnd); }
    }
}

fn hwnd_of(raw: isize) -> HWND {
    HWND(raw as *mut core::ffi::c_void)
}

fn window_bounds(hwnd: HWND) -> Option<Bounds> {
    let mut rect = RECT::default();
    unsafe { GetWindowRect(hwnd, &mut rect).ok()? };
    Some(Bounds {
        x: rect.left,
        y: rect.top,
        width: (rect.right - rect.left) as u32,
        height: (rect.bottom - rect.top) as u32,
    })
}

fn set_bounds(hwnd: HWND, bounds: Bounds) -> Result<(), String> {
    if window_bounds(hwnd) == Some(bounds) {
        return Ok(());
    }
    unsafe {
        SetWindowPos(
            hwnd, None, bounds.x, bounds.y, bounds.width as i32, bounds.height as i32,
            SWP_NOACTIVATE | SWP_NOOWNERZORDER | SWP_NOZORDER,
        ).map_err(stringify)
    }
}

fn stringify(error: impl std::fmt::Display) -> String {
    error.to_string()
}
