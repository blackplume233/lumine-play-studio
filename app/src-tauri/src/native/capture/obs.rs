//! Windows window and display capture, independently implemented with Windows APIs.
//! The capture and GPU-processing boundaries are inspired by OBS Studio (GPL-2.0-or-later):
//! https://github.com/obsproject/obs-studio

use std::ffi::c_void;
use std::mem::size_of;
use std::ptr;
use std::sync::{Arc, Mutex};

use windows::core::Interface;
use windows::Win32::Foundation::{HGLOBAL, HWND, POINT, RECT};
use windows::Win32::Graphics::Direct3D11::D3D11_BOX;
use windows::Win32::Graphics::Dwm::{DwmGetWindowAttribute, DWMWA_EXTENDED_FRAME_BOUNDS};
use windows::Win32::Graphics::Gdi::{
    BitBlt, ClientToScreen, CreateCompatibleBitmap, CreateCompatibleDC, DeleteDC, DeleteObject,
    GetDC, GetDIBits, GetWindowDC, ReleaseDC, SelectObject, BITMAPINFO, BITMAPINFOHEADER, BI_RGB,
    DIB_RGB_COLORS, SRCCOPY,
};
use windows::Win32::Graphics::Imaging::{
    CLSID_WICImagingFactory, GUID_ContainerFormatJpeg, GUID_WICPixelFormat24bppBGR,
    GUID_WICPixelFormat32bppBGRA, IWICBitmapFrameEncode, IWICBitmapSource, IWICImagingFactory,
    WICBitmapEncoderNoCache, WICBitmapInterpolationModeFant,
};
use windows::Win32::Storage::Xps::PrintWindow;
use windows::Win32::System::Com::StructuredStorage::CreateStreamOnHGlobal;
use windows::Win32::System::Com::{
    CoCreateInstance, IStream, CLSCTX_INPROC_SERVER,
    STATFLAG_NONAME, STATSTG, STREAM_SEEK_SET,
};
use windows::Win32::UI::WindowsAndMessaging::{GetClientRect, GetWindowRect};

#[path = "gpu.rs"]
mod gpu;
#[path = "policy.rs"]
mod policy;
#[path = "targets.rs"]
mod targets;

pub use policy::{CaptureManager, CaptureSample};
pub use targets::{list_targets, CaptureTarget};

pub struct BgraFrame {
    pub width: u32,
    pub height: u32,
    pub bytes: Vec<u8>,
    buffers: Option<Arc<PixelBuffers>>,
}

impl BgraFrame {
    pub fn new(width: u32, height: u32, bytes: Vec<u8>) -> Self {
        Self { width, height, bytes, buffers: None }
    }
}

impl Drop for BgraFrame {
    fn drop(&mut self) {
        if let Some(pool) = &self.buffers {
            if let Some(slot) = pool.0.lock().unwrap().iter_mut().find(|slot| slot.is_none()) {
                *slot = Some(std::mem::take(&mut self.bytes));
            }
        }
    }
}

#[derive(Default)]
struct PixelBuffers(Mutex<[Option<Vec<u8>>; 3]>);

impl PixelBuffers {
    fn take(&self, capacity: usize) -> Vec<u8> {
        let mut pixels = self.0.lock().unwrap().iter_mut().find_map(Option::take).unwrap_or_default();
        pixels.clear();
        pixels.reserve_exact(capacity);
        pixels
    }
}


fn rect_size(rect: RECT) -> Option<(u32, u32)> {
    let width = rect.right.checked_sub(rect.left)?;
    let height = rect.bottom.checked_sub(rect.top)?;
    (width > 0 && height > 0).then_some((width as u32, height as u32))
}

fn client_rect_screen(hwnd: HWND) -> Option<RECT> {
    let mut client = RECT::default();
    unsafe { GetClientRect(hwnd, &mut client) }.ok()?;
    let mut origin = POINT {
        x: client.left,
        y: client.top,
    };
    let mut end = POINT {
        x: client.right,
        y: client.bottom,
    };
    if unsafe {
        !ClientToScreen(hwnd, &mut origin).as_bool() || !ClientToScreen(hwnd, &mut end).as_bool()
    } {
        return None;
    }
    let rect = RECT {
        left: origin.x,
        top: origin.y,
        right: end.x,
        bottom: end.y,
    };
    rect_size(rect)?;
    Some(rect)
}

fn window_rect(hwnd: HWND) -> Option<RECT> {
    let mut rect = RECT::default();
    unsafe { GetWindowRect(hwnd, &mut rect) }.ok()?;
    Some(rect)
}


fn crop_box(source: RECT, client: RECT, width: u32, height: u32) -> Option<D3D11_BOX> {
    if rect_size(source) != Some((width, height))
        || rect_size(client).is_none()
        || client.left < source.left
        || client.top < source.top
        || client.right > source.right
        || client.bottom > source.bottom
    {
        return None;
    }
    Some(D3D11_BOX {
        left: (client.left - source.left) as u32,
        top: (client.top - source.top) as u32,
        front: 0,
        right: (client.right - source.left) as u32,
        bottom: (client.bottom - source.top) as u32,
        back: 1,
    })
}

fn contains_rect(outer: RECT, inner: RECT) -> bool {
    inner.left >= outer.left && inner.top >= outer.top
        && inner.right <= outer.right && inner.bottom <= outer.bottom
}

fn visual_rect(hwnd: HWND) -> Option<RECT> {
    let mut rect = RECT::default();
    let result = unsafe {
        DwmGetWindowAttribute(
            hwnd,
            DWMWA_EXTENDED_FRAME_BOUNDS,
            (&mut rect as *mut RECT).cast(),
            size_of::<RECT>() as u32,
        )
    };
    if result.is_ok() && rect_size(rect).is_some() {
        Some(rect)
    } else {
        window_rect(hwnd)
    }
}

fn has_non_black_rgb(bgra: &[u8]) -> bool {
    // Sample every 17th pixel first for fast check, then full scan if needed.
    bgra.chunks_exact(4)
        .step_by(17)
        .any(|px| px[0] != 0 || px[1] != 0 || px[2] != 0)
        || bgra
            .chunks_exact(4)
            .any(|px| px[0] != 0 || px[1] != 0 || px[2] != 0)
}

fn grab_screen_rect_bgra(rect: RECT) -> Option<BgraFrame> {
    let (width, height) = rect_size(rect)?;
    let (width, height) = (width as i32, height as i32);
    unsafe {
        let screen_dc = GetDC(None);
        if screen_dc.is_invalid() {
            return None;
        }
        let mem_dc = CreateCompatibleDC(Some(screen_dc));
        let bmp = CreateCompatibleBitmap(screen_dc, width, height);
        let old = SelectObject(mem_dc, bmp.into());
        let ok = BitBlt(
            mem_dc,
            0,
            0,
            width,
            height,
            Some(screen_dc),
            rect.left,
            rect.top,
            SRCCOPY,
        )
        .is_ok();
        SelectObject(mem_dc, old);
        let frame = if ok {
            read_bitmap_bgra(mem_dc, bmp, width, height)
        } else {
            None
        };
        let _ = DeleteObject(bmp.into());
        let _ = DeleteDC(mem_dc);
        ReleaseDC(None, screen_dc);
        frame
    }
}

fn crop_bgra_frame(frame: &mut BgraFrame, source: RECT, client: RECT) -> Option<()> {
    let region = crop_box(source, client, frame.width, frame.height)?;
    let width = region.right - region.left;
    let height = region.bottom - region.top;
    if (width, height) != (frame.width, frame.height) {
        let source_stride = frame.width as usize * 4;
        let row_len = width as usize * 4;
        for y in 0..height as usize {
            let start = (y + region.top as usize) * source_stride + region.left as usize * 4;
            frame.bytes.copy_within(start..start + row_len, y * row_len);
        }
        frame.bytes.truncate(row_len * height as usize);
        frame.width = width;
        frame.height = height;
    }
    Some(())
}

fn print_window_bgra(hwnd: HWND, flags: u32, rect: RECT) -> Option<BgraFrame> {
    let (width, height) = rect_size(rect)?;
    let (width, height) = (width as i32, height as i32);
    unsafe {
        let win_dc = GetWindowDC(Some(hwnd));
        if win_dc.is_invalid() {
            return None;
        }
        let mem_dc = CreateCompatibleDC(Some(win_dc));
        let bmp = CreateCompatibleBitmap(win_dc, width, height);
        let old = SelectObject(mem_dc, bmp.into());
        let ok = PrintWindow(hwnd, mem_dc, windows::Win32::Storage::Xps::PRINT_WINDOW_FLAGS(flags))
            .as_bool();
        SelectObject(mem_dc, old);
        let frame = if ok {
            read_bitmap_bgra(mem_dc, bmp, width, height)
        } else {
            None
        };
        let _ = DeleteObject(bmp.into());
        let _ = DeleteDC(mem_dc);
        ReleaseDC(Some(hwnd), win_dc);
        frame
    }
}

unsafe fn read_bitmap_bgra(
    hdc: windows::Win32::Graphics::Gdi::HDC,
    bmp: windows::Win32::Graphics::Gdi::HBITMAP,
    width: i32,
    height: i32,
) -> Option<BgraFrame> {
    let mut bmi = BITMAPINFO {
        bmiHeader: BITMAPINFOHEADER {
            biSize: size_of::<BITMAPINFOHEADER>() as u32,
            biWidth: width,
            biHeight: -height, // top-down
            biPlanes: 1,
            biBitCount: 32,
            biCompression: BI_RGB.0,
            ..Default::default()
        },
        ..Default::default()
    };
    let mut buf = vec![0u8; (width as usize) * (height as usize) * 4];
    let lines = GetDIBits(
        hdc,
        bmp,
        0,
        height as u32,
        Some(buf.as_mut_ptr() as *mut c_void),
        &mut bmi,
        DIB_RGB_COLORS,
    );
    if lines != height {
        return None;
    }
    Some(BgraFrame::new(width as u32, height as u32, buf))
}

fn fit_bounds(width: u32, height: u32, max_w: u32, max_h: u32) -> (u32, u32) {
    if width <= max_w && height <= max_h {
        return (width, height);
    }
    let scale_w = max_w as f64 / width as f64;
    let scale_h = max_h as f64 / height as f64;
    let scale = scale_w.min(scale_h);
    let out_w = ((width as f64 * scale).round() as u32).max(1);
    let out_h = ((height as f64 * scale).round() as u32).max(1);
    (out_w, out_h)
}

pub struct JpegEncoder(IWICImagingFactory);

impl JpegEncoder {
    /// The calling thread must initialize its COM apartment first.
    pub fn new() -> Result<Self, String> {
        unsafe { CoCreateInstance(&CLSID_WICImagingFactory, None, CLSCTX_INPROC_SERVER) }
            .map(Self)
            .map_err(|e| format!("CoCreateInstance(WICImagingFactory) failed: {e}"))
    }

    pub fn encode(
        &self,
        frame: &BgraFrame,
        max_width: u32,
        max_height: u32,
    ) -> Result<(u32, u32, Vec<u8>), String> {
        let (target_w, target_h) = fit_bounds(frame.width, frame.height, max_width, max_height);
        let factory = &self.0;
        unsafe {
            let stride = frame.width * 4;
            let bitmap = factory
                .CreateBitmapFromMemory(
                    frame.width,
                    frame.height,
                    &GUID_WICPixelFormat32bppBGRA,
                    stride,
                    &frame.bytes,
                )
                .map_err(|e| format!("CreateBitmapFromMemory failed: {e}"))?;

            let source: IWICBitmapSource = if target_w != frame.width || target_h != frame.height {
                let scaler = factory
                    .CreateBitmapScaler()
                    .map_err(|e| format!("CreateBitmapScaler failed: {e}"))?;
                scaler
                    .Initialize(&bitmap, target_w, target_h, WICBitmapInterpolationModeFant)
                    .map_err(|e| format!("IWICBitmapScaler::Initialize failed: {e}"))?;
                scaler
                    .cast()
                    .map_err(|e| format!("scaler cast failed: {e}"))?
            } else {
                bitmap
                    .cast()
                    .map_err(|e| format!("bitmap cast failed: {e}"))?
            };

            let stream: IStream = CreateStreamOnHGlobal(HGLOBAL::default(), true)
                .map_err(|e| format!("CreateStreamOnHGlobal failed: {e}"))?;
            let encoder = factory
                .CreateEncoder(&GUID_ContainerFormatJpeg, ptr::null())
                .map_err(|e| format!("CreateEncoder(JPEG) failed: {e}"))?;
            encoder
                .Initialize(&stream, WICBitmapEncoderNoCache)
                .map_err(|e| format!("IWICBitmapEncoder::Initialize failed: {e}"))?;

            let mut frame_encode: Option<IWICBitmapFrameEncode> = None;
            encoder
                .CreateNewFrame(&mut frame_encode, ptr::null_mut())
                .map_err(|e| format!("CreateNewFrame failed: {e}"))?;
            let frame_encode =
                frame_encode.ok_or_else(|| "CreateNewFrame returned None".to_string())?;
            frame_encode
                .Initialize(None)
                .map_err(|e| format!("IWICBitmapFrameEncode::Initialize failed: {e}"))?;
            frame_encode
                .SetSize(target_w, target_h)
                .map_err(|e| format!("SetSize failed: {e}"))?;
            let mut pixel_format = GUID_WICPixelFormat24bppBGR;
            frame_encode
                .SetPixelFormat(&mut pixel_format)
                .map_err(|e| format!("SetPixelFormat failed: {e}"))?;
            frame_encode
                .WriteSource(&source, ptr::null())
                .map_err(|e| format!("WriteSource failed: {e}"))?;
            frame_encode
                .Commit()
                .map_err(|e| format!("Frame Commit failed: {e}"))?;
            encoder
                .Commit()
                .map_err(|e| format!("Encoder Commit failed: {e}"))?;

            let mut stat = STATSTG::default();
            stream
                .Stat(&mut stat, STATFLAG_NONAME)
                .map_err(|e| format!("IStream::Stat failed: {e}"))?;
            let size = stat.cbSize as usize;
            stream
                .Seek(0, STREAM_SEEK_SET, None)
                .map_err(|e| format!("IStream::Seek failed: {e}"))?;
            let mut jpeg = vec![0u8; size];
            let mut read = 0u32;
            stream
                .Read(jpeg.as_mut_ptr() as *mut c_void, size as u32, Some(&mut read))
                .ok()
                .map_err(|e| format!("IStream::Read failed: {e}"))?;
            jpeg.truncate(read as usize);
            Ok((target_w, target_h, jpeg))
        }
    }
}
