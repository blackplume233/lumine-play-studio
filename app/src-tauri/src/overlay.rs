//! Three-shape native window management: Studio, docked overlay and edge pill.
//!
//! The overlay uses Win32 `WS_EX_NOACTIVATE` + topmost positioning so clicking
//! the game never steals focus until the player explicitly interacts with the
//! panel. Entering Studio or interactive overlay focus first asks the control
//! service to pause keyboard/mouse output.

use serde::Serialize;
use serde_json::json;
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::Duration;
use tauri::{
    AppHandle, Emitter, LogicalUnit, Manager, PhysicalPosition, PhysicalSize, PixelUnit,
    WebviewWindow, Window, WindowSizeConstraints,
};
use windows::Win32::Foundation::{HWND, RECT};
use windows::Win32::Graphics::Dwm::{DwmGetWindowAttribute, DWMWA_EXTENDED_FRAME_BOUNDS};
use windows::Win32::Graphics::Gdi::{
    GetMonitorInfoW, MonitorFromWindow, MONITORINFO, MONITOR_DEFAULTTONEAREST,
};
use windows::Win32::UI::WindowsAndMessaging::{
    GetWindowLongPtrW, GetWindowRect, GetWindowThreadProcessId, IsIconic, IsWindow,
    IsWindowVisible, SetForegroundWindow, SetWindowLongPtrW, SetWindowPos, GWL_EXSTYLE,
    HWND_NOTOPMOST, HWND_TOPMOST, SWP_NOACTIVATE, SWP_NOMOVE, SWP_NOSIZE, WS_EX_NOACTIVATE,
};

const OVERLAY_WIDTH: f64 = 420.0;
const PILL_WIDTH: f64 = 300.0;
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

#[derive(Clone, Copy)]
struct Bounds {
    x: i32,
    y: i32,
    width: u32,
    height: u32,
}

#[derive(Clone, Copy)]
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
    window
        .set_size_constraints(studio_constraints())
        .map_err(stringify)?;
    let _ = window.set_decorations(false);
    let _ = window.set_shadow(true);
    window.set_focusable(true).map_err(stringify)?;
    if let Ok(hwnd) = window.hwnd() {
        unsafe {
            set_noactivate(hwnd, false);
            set_topmost(hwnd, false);
        }
    }
    Ok(())
}

pub fn set_mode(
    app: &AppHandle,
    mode: WindowMode,
    side: Option<&str>,
    target_hwnd: Option<i64>,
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
    let target = match target_hwnd {
        Some(raw) => Some(identify_target(raw).ok_or_else(|| "目标窗口句柄无效".to_string())?),
        None => previous.target,
    };
    let studio_bounds = if previous.mode == WindowMode::Studio && mode != WindowMode::Studio {
        window
            .outer_position()
            .ok()
            .zip(window.outer_size().ok())
            .map(|(position, size)| Bounds {
                x: position.x,
                y: position.y,
                width: size.width,
                height: size.height,
            })
            .or(previous.studio_bounds)
    } else {
        previous.studio_bounds
    };
    {
        let mut inner = state.inner.lock().map_err(|_| "窗口状态锁已损坏")?;
        inner.mode = mode;
        inner.side = side;
        inner.target = target;
        inner.interactive = false;
        inner.studio_bounds = studio_bounds;
    }
    match mode {
        WindowMode::Studio => {
            window
                .set_size_constraints(studio_constraints())
                .map_err(stringify)?;
            window.set_resizable(true).map_err(stringify)?;
            window.set_decorations(false).map_err(stringify)?;
            let _ = window.set_shadow(true);
            window.set_skip_taskbar(false).map_err(stringify)?;
            window.set_always_on_top(false).map_err(stringify)?;
            window.set_focusable(true).map_err(stringify)?;
            if let Ok(hwnd) = window.hwnd() {
                unsafe {
                    set_noactivate(hwnd, false);
                    set_topmost(hwnd, false);
                }
            }
            let _ = window.unmaximize();
            if let Some(bounds) = studio_bounds {
                window
                    .set_size(PhysicalSize::new(bounds.width, bounds.height))
                    .map_err(stringify)?;
                window
                    .set_position(PhysicalPosition::new(bounds.x, bounds.y))
                    .map_err(stringify)?;
            }
            window.show().map_err(stringify)?;
            let _ = window.unminimize();
            let _ = window.set_focus();
        }
        WindowMode::Overlay | WindowMode::Pill => {
            window
                .set_size_constraints(dock_constraints(mode))
                .map_err(stringify)?;
            window.set_resizable(false).map_err(stringify)?;
            window.set_decorations(false).map_err(stringify)?;
            let _ = window.set_shadow(false);
            window.set_skip_taskbar(true).map_err(stringify)?;
            window.set_always_on_top(true).map_err(stringify)?;
            window.set_focusable(false).map_err(stringify)?;
            if let Ok(hwnd) = window.hwnd() {
                unsafe {
                    set_noactivate(hwnd, true);
                    set_topmost(hwnd, true);
                }
            }
            let _ = window.unmaximize();
            let scale = window.scale_factor().unwrap_or(1.0);
            if let Some((x, y, width, height)) = placement(mode, side, target, &window, scale) {
                window
                    .set_size(PhysicalSize::new(width, height))
                    .map_err(stringify)?;
                window
                    .set_position(PhysicalPosition::new(x, y))
                    .map_err(stringify)?;
            }
            window.show().map_err(stringify)?;
        }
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

pub fn set_interactive(app: &AppHandle, active: bool) -> Result<(), String> {
    let window = app
        .get_webview_window("main")
        .ok_or_else(|| "主窗口尚未创建".to_string())?;
    let state = app
        .state::<Arc<OverlayState>>()
        .inner()
        .clone();
    let (mode, target) = {
        let mut inner = state.inner.lock().map_err(|_| "窗口状态锁已损坏")?;
        if inner.mode == WindowMode::Studio {
            return Err("完整工作台模式不需要切换浮窗焦点".to_string());
        }
        inner.interactive = active;
        (inner.mode, inner.target)
    };
    let hwnd = window.hwnd().map_err(stringify)?;
    if active {
        window.set_focusable(true).map_err(stringify)?;
        unsafe {
            set_noactivate(hwnd, false);
            set_topmost(hwnd, true);
        }
        let _ = window.unminimize();
        let _ = window.show();
        let _ = window.set_focus();
        unsafe {
            let _ = SetForegroundWindow(hwnd);
        }
        let _ = app.emit(
            "lumine:overlay-focus",
            json!({"active": true, "mode": mode.label()}),
        );
    } else {
        window.set_focusable(false).map_err(stringify)?;
        unsafe {
            set_noactivate(hwnd, true);
            set_topmost(hwnd, true);
        }
        let restored = restore_target(target);
        let _ = app.emit(
            "lumine:overlay-focus",
            json!({"active": false, "restored": restored, "mode": mode.label()}),
        );
    }
    Ok(())
}

/// Safety net for focus lost through Alt+Tab, a game click or window manager
/// focus changes: reapply `WS_EX_NOACTIVATE` and hand foreground back to the
/// bound game window when its identity and bounds still match.
pub fn on_blur(window: &Window) {
    let app = window.app_handle();
    let Some(state) = app.try_state::<Arc<OverlayState>>() else {
        return;
    };
    let state = state.inner().clone();
    let (target, active) = {
        let Ok(mut inner) = state.inner.lock() else {
            return;
        };
        if inner.mode == WindowMode::Studio || !inner.interactive {
            return;
        }
        inner.interactive = false;
        (inner.target, true)
    };
    if !active {
        return;
    }
    if let Ok(hwnd) = window.hwnd() {
        let _ = window.set_focusable(false);
        unsafe {
            set_noactivate(hwnd, true);
            set_topmost(hwnd, true);
        }
    }
    let restored = restore_target(target);
    let _ = app.emit(
        "lumine:overlay-focus",
        json!({"active": false, "restored": restored, "reason": "blur"}),
    );
}

pub fn restore_on_exit(app: &AppHandle) {
    let Some(state) = app.try_state::<Arc<OverlayState>>() else {
        return;
    };
    let state = state.inner().clone();
    let Some(snapshot) = state.snapshot() else {
        return;
    };
    if snapshot.mode != WindowMode::Studio {
        let _ = restore_target(snapshot.target);
    }
}

/// Follow the bound game window while an overlay/pill is active. Polling keeps
/// the panel glued across move, resize, borderless and DPI transitions without
/// installing a global WinEvent hook.
pub fn start_monitor(app: AppHandle, window: WebviewWindow, state: Arc<OverlayState>) {
    thread::spawn(move || {
        let mut lost = false;
        loop {
            thread::sleep(Duration::from_millis(120));
            let Some(snapshot) = state.snapshot() else {
                break;
            };
            if snapshot.mode == WindowMode::Studio {
                lost = false;
                continue;
            }
            let Some(target) = snapshot.target else {
                continue;
            };
            if target_rect(target).is_none() {
                if !lost {
                    lost = true;
                    let _ = app.emit(
                        "lumine:target-lost",
                        json!({"hwnd": target.hwnd, "pid": target.pid}),
                    );
                }
                continue;
            }
            lost = false;
            let scale = window.scale_factor().unwrap_or(1.0);
            let Some((x, y, width, height)) =
                placement(snapshot.mode, snapshot.side, Some(target), &window, scale)
            else {
                continue;
            };
            let position = PhysicalPosition::new(x, y);
            let size = PhysicalSize::new(width, height);
            if window.outer_position().ok() != Some(position)
                || window.outer_size().ok() != Some(size)
            {
                let _ = window.set_size(size);
                let _ = window.set_position(position);
            }
        }
    });
}

fn placement(
    mode: WindowMode,
    side: DockSide,
    target: Option<TargetWindow>,
    window: &WebviewWindow,
    scale: f64,
) -> Option<(i32, i32, u32, u32)> {
    let scale = if scale.is_finite() && scale > 0.0 {
        scale
    } else {
        1.0
    };
    let (reference, work) = match target {
        Some(target) => match target_rect(target) {
            Some(area) => (area, work_area(target.hwnd, area)),
            None => monitor_area(window)?,
        },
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
            Some((x, y, width as u32, height as u32))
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
            Some((x, y, width as u32, height as u32))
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
        if !IsWindow(Some(hwnd)).as_bool() || IsIconic(hwnd).as_bool() {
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

/// Foreground hand-back is guarded by handle identity, owning PID, visibility
/// and a sane non-empty rectangle. Returns whether the game was refocused.
fn restore_target(target: Option<TargetWindow>) -> bool {
    let Some(target) = target else {
        return false;
    };
    unsafe {
        let hwnd = hwnd_of(target.hwnd);
        if !IsWindow(Some(hwnd)).as_bool() {
            return false;
        }
        let mut pid = 0u32;
        GetWindowThreadProcessId(hwnd, Some(&mut pid as *mut u32));
        if pid != target.pid {
            return false;
        }
        if !IsWindowVisible(hwnd).as_bool() || IsIconic(hwnd).as_bool() {
            return false;
        }
        let mut rect = RECT::default();
        if GetWindowRect(hwnd, &mut rect).is_err()
            || rect.right <= rect.left
            || rect.bottom <= rect.top
        {
            return false;
        }
        SetForegroundWindow(hwnd).as_bool()
    }
}

fn hwnd_of(raw: isize) -> HWND {
    HWND(raw as *mut core::ffi::c_void)
}

unsafe fn set_noactivate(hwnd: HWND, enabled: bool) {
    let current = GetWindowLongPtrW(hwnd, GWL_EXSTYLE);
    let flag = WS_EX_NOACTIVATE.0 as isize;
    let wanted = if enabled { current | flag } else { current & !flag };
    if wanted != current {
        SetWindowLongPtrW(hwnd, GWL_EXSTYLE, wanted);
    }
}

unsafe fn set_topmost(hwnd: HWND, topmost: bool) {
    let insert_after = if topmost { HWND_TOPMOST } else { HWND_NOTOPMOST };
    let _ = SetWindowPos(
        hwnd,
        Some(insert_after),
        0,
        0,
        0,
        0,
        SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE,
    );
}

fn stringify(error: impl std::fmt::Display) -> String {
    error.to_string()
}
