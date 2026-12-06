use std::mem::size_of;
use std::time::{Duration, Instant};

use serde::Deserialize;
use serde_json::{json, Value};
use windows::core::BOOL;
use windows::Win32::Foundation::{HWND, LPARAM, RECT};
use windows::Win32::Graphics::Gdi::{EnumDisplayMonitors, GetMonitorInfoW, HDC, HMONITOR, MONITORINFOEXW};
use windows::Win32::UI::WindowsAndMessaging::{
    EnumWindows, GetWindowTextLengthW, GetWindowTextW, IsIconic, IsWindowVisible, MONITORINFOF_PRIMARY,
};

use super::gpu::DesktopCapture;
use super::policy::{bbox, cloaked, unchanged, window_identity, CaptureSample};
use super::{client_rect_screen, contains_rect, rect_size};

#[derive(Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case", deny_unknown_fields)]
pub enum CaptureTarget {
    Window { hwnd: isize, pid: u32, started: f64 },
    Display { index: Option<usize>, device_name: Option<String>, region: Option<[i32; 4]> },
}

struct Display {
    index: usize,
    handle: HMONITOR,
    device_name: String,
    bounds: RECT,
    primary: bool,
}

impl Display {
    fn metadata(&self, region: RECT) -> Value {
        json!({
            "kind": "display", "index": self.index, "hmonitor": self.handle.0 as isize,
            "device_name": self.device_name, "bounds": bbox(self.bounds), "region": bbox(region),
            "primary": self.primary,
        })
    }

    fn still_attached(&self) -> bool {
        monitor_info(self.handle).is_some_and(|info| {
            info.monitorInfo.rcMonitor == self.bounds
                && self.device_name.encode_utf16().eq(device_name(&info).iter().copied())
        })
    }
}

fn monitor_info(handle: HMONITOR) -> Option<MONITORINFOEXW> {
    let mut info = MONITORINFOEXW::default();
    info.monitorInfo.cbSize = size_of::<MONITORINFOEXW>() as u32;
    unsafe { GetMonitorInfoW(handle, (&mut info as *mut MONITORINFOEXW).cast()) }.as_bool().then_some(info)
}

fn device_name(info: &MONITORINFOEXW) -> &[u16] {
    let end = info.szDevice.iter().position(|&unit| unit == 0).unwrap_or(info.szDevice.len());
    &info.szDevice[..end]
}

fn displays() -> Result<Vec<Display>, String> {
    unsafe extern "system" fn collect(handle: HMONITOR, _: HDC, _: *mut RECT, context: LPARAM) -> BOOL {
        if let Some(info) = monitor_info(handle) {
            let name = device_name(&info);
            if !name.is_empty() && rect_size(info.monitorInfo.rcMonitor).is_some() {
                // EnumDisplayMonitors invokes the callback synchronously with this stack context.
                let displays = unsafe { &mut *(context.0 as *mut Vec<Display>) };
                displays.push(Display {
                    index: 0, handle, device_name: String::from_utf16_lossy(name),
                    bounds: info.monitorInfo.rcMonitor,
                    primary: info.monitorInfo.dwFlags & MONITORINFOF_PRIMARY != 0,
                });
            }
        }
        true.into()
    }

    let mut displays = Vec::<Display>::new();
    let context = LPARAM((&mut displays as *mut Vec<Display>) as isize);
    if !unsafe { EnumDisplayMonitors(None, None, Some(collect), context) }.as_bool() {
        return Err(format!("Enumerate displays: {}", std::io::Error::last_os_error()));
    }
    displays.sort_unstable_by(|left, right| right.primary.cmp(&left.primary)
        .then_with(|| left.device_name.cmp(&right.device_name)));
    for (index, display) in displays.iter_mut().enumerate() {
        display.index = index;
    }
    Ok(displays)
}

pub fn list_targets() -> Result<Value, String> {
    unsafe extern "system" fn collect(hwnd: HWND, context: LPARAM) -> BOOL {
        if !unsafe { IsWindowVisible(hwnd).as_bool() } || cloaked(hwnd) {
            return true.into();
        }
        let length = unsafe { GetWindowTextLengthW(hwnd) };
        if length <= 0 {
            return true.into();
        }
        let Some((pid, started)) = window_identity(hwnd) else { return true.into() };
        let mut name = vec![0; length as usize + 1];
        let length = unsafe { GetWindowTextW(hwnd, &mut name) };
        if length > 0 {
            let windows = unsafe { &mut *(context.0 as *mut Vec<Value>) };
            windows.push(json!({
                "kind": "window", "hwnd": hwnd.0 as isize, "pid": pid, "started": started,
                "title": String::from_utf16_lossy(&name[..length as usize]),
                "client_bbox": client_rect_screen(hwnd).map(bbox),
                "minimized": unsafe { IsIconic(hwnd) }.as_bool(),
            }));
        }
        true.into()
    }

    let displays: Vec<_> = displays()?.into_iter().map(|display| display.metadata(display.bounds)).collect();
    let mut windows = Vec::<Value>::new();
    let context = LPARAM((&mut windows as *mut Vec<Value>) as isize);
    unsafe { EnumWindows(Some(collect), context) }.map_err(|e| format!("Enumerate windows: {e}"))?;
    Ok(json!({"displays": displays, "windows": windows}))
}

fn select_display(displays: Vec<Display>, index: Option<usize>, name: Option<&str>) -> Result<Display, String> {
    match (index, name) {
        (Some(index), None) => displays.into_iter().find(|display| display.index == index)
            .ok_or_else(|| format!("Display index {index} is not connected")),
        (None, Some(name)) if !name.is_empty() => displays.into_iter()
            .find(|display| display.device_name.eq_ignore_ascii_case(name))
            .ok_or_else(|| format!("Display {name} is not connected")),
        _ => Err("Display target requires exactly one index or nonempty device_name".into()),
    }
}

fn display_region(display: &Display, region: Option<[i32; 4]>) -> Result<RECT, String> {
    let Some([left, top, right, bottom]) = region else { return Ok(display.bounds) };
    let rect = RECT { left, top, right, bottom };
    if rect_size(rect).is_none() || !contains_rect(display.bounds, rect) {
        return Err("Display region must be nonempty and fully inside the selected display".into());
    }
    Ok(rect)
}

pub(super) struct DisplaySource {
    display: Display,
    requested_region: Option<[i32; 4]>,
    client: RECT,
    output_bounds: (u32, u32),
    duplication: Option<DesktopCapture>,
    has_image: bool,
    retry_at: Instant,
    error: Option<String>,
}

impl DisplaySource {
    pub(super) fn new(index: Option<usize>, name: Option<&str>, region: Option<[i32; 4]>, bounds: (u32, u32)) -> Result<Self, String> {
        let display = select_display(displays()?, index, name)?;
        let client = display_region(&display, region)?;
        Ok(Self {
            display, client, requested_region: region, output_bounds: bounds,
            duplication: None, has_image: false, retry_at: Instant::now(), error: None,
        })
    }

    pub(super) fn metadata(&self) -> Value {
        self.display.metadata(self.client)
    }

    pub(super) fn has_pending(&self) -> bool {
        self.duplication.as_ref().is_some_and(DesktopCapture::has_pending)
    }

    fn restart(&mut self) -> Result<(), String> {
        // An enumeration index can identify a different device after hotplug.
        self.display = select_display(displays()?, None, Some(&self.display.device_name))?;
        self.client = display_region(&self.display, self.requested_region)?;
        self.duplication = Some(DesktopCapture::new(self.display.handle, self.output_bounds)?);
        Ok(())
    }

    pub(super) fn poll(&mut self, now: Instant, submit: bool) -> Result<CaptureSample, String> {
        if self.duplication.is_some() && !self.display.still_attached() {
            self.duplication = None;
            self.has_image = false;
            self.retry_at = now;
            let error = "Selected display changed or disconnected".to_string();
            self.error = Some(error.clone());
            return Err(error);
        }
        if self.duplication.is_none() && submit && now >= self.retry_at {
            self.retry_at = now + Duration::from_secs(2);
            self.error = self.restart().err();
        }
        let Some(duplication) = self.duplication.as_mut() else {
            return Err(self.error.clone().unwrap_or_else(|| "Waiting to open selected display".into()));
        };
        match duplication.poll(self.client, 0, submit) {
            Ok(Some(frame)) => {
                self.has_image = true;
                Ok(CaptureSample::Frame {
                    image: frame.image, client_bbox: bbox(frame.client), backend: "dxgi", captured: frame.captured,
                })
            }
            Ok(None) if self.has_image => Ok(unchanged(self.client, "dxgi")),
            Ok(None) => Err("DXGI is waiting for the first display frame".into()),
            Err(error) => {
                self.duplication = None;
                self.has_image = false;
                self.retry_at = now + Duration::from_millis(250);
                self.error = Some(error.clone());
                Err(error)
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn fixture() -> Vec<Display> {
        [0, 1].map(|index| Display {
            index, handle: HMONITOR::default(), device_name: format!("DISPLAY{index}"),
            bounds: RECT { left: -1920, top: 0, right: 0, bottom: 1080 }, primary: index == 0,
        }).into()
    }

    #[test]
    fn display_selection_accepts_one_known_selector() {
        assert_eq!(select_display(fixture(), Some(1), None).unwrap().device_name, "DISPLAY1");
        assert_eq!(select_display(fixture(), None, Some("display0")).unwrap().index, 0);
        for (index, name) in [(Some(3), None), (None, Some("")), (None, None), (Some(1), Some("DISPLAY1"))] {
            assert!(select_display(fixture(), index, name).is_err());
        }
    }

    #[test]
    fn display_region_supports_negative_desktop_coordinates_and_rejects_crossing_edges() {
        let display = select_display(fixture(), Some(1), None).unwrap();
        assert_eq!(display_region(&display, None).unwrap(), display.bounds);
        assert_eq!(bbox(display_region(&display, Some([-1920, 1, -1, 1080])).unwrap()), [-1920, 1, -1, 1080]);
        for region in [[-1921, 0, 0, 1080], [-2, 1, 1, 1080], [-5, 1, -5, 100], [0, 0, -1920, 1080]] {
            assert!(display_region(&display, Some(region)).is_err());
        }
    }
}
