//! OBS-inspired Windows window capture: WGC (D3D11) primary + PrintWindow/BitBlt fallbacks + WIC JPEG encoding.
//! Capture fallback architecture inspired by OBS Studio (https://github.com/obsproject/obs-studio); implemented via official `windows-rs` WinRT/Win32 APIs.

use std::ffi::c_void;
use std::mem::size_of;
use std::ptr;
use std::sync::{Arc, Condvar, Mutex};
use std::time::{Duration, Instant};

use windows::core::{Interface, Ref};
use windows::Foundation::TypedEventHandler;
use windows::Graphics::Capture::{
    Direct3D11CaptureFramePool, GraphicsCaptureItem, GraphicsCaptureSession,
};
use windows::Graphics::DirectX::Direct3D11::IDirect3DDevice;
use windows::Graphics::DirectX::DirectXPixelFormat;
use windows::Graphics::SizeInt32;
use windows::Win32::Foundation::{HGLOBAL, HWND, POINT, RECT};
use windows::Win32::Graphics::Direct3D::{
    D3D_DRIVER_TYPE, D3D_DRIVER_TYPE_HARDWARE, D3D_DRIVER_TYPE_WARP,
};
use windows::Win32::Graphics::Direct3D11::{
    D3D11CreateDevice, ID3D11Device, ID3D11DeviceContext, ID3D11Texture2D, D3D11_BOX,
    D3D11_CPU_ACCESS_READ, D3D11_CREATE_DEVICE_BGRA_SUPPORT, D3D11_MAPPED_SUBRESOURCE,
    D3D11_MAP_READ, D3D11_SDK_VERSION, D3D11_TEXTURE2D_DESC, D3D11_USAGE_STAGING,
};
use windows::Win32::Graphics::Dxgi::Common::{DXGI_FORMAT_B8G8R8A8_UNORM, DXGI_SAMPLE_DESC};
use windows::Win32::Graphics::Dxgi::IDXGIDevice;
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
    CoCreateInstance, CoInitializeEx, IStream, CLSCTX_INPROC_SERVER, COINIT_MULTITHREADED,
    STATFLAG_NONAME, STATSTG, STREAM_SEEK_SET,
};
use windows::Win32::System::WinRT::Direct3D11::{
    CreateDirect3D11DeviceFromDXGIDevice, IDirect3DDxgiInterfaceAccess,
};
use windows::Win32::System::WinRT::Graphics::Capture::IGraphicsCaptureItemInterop;
use windows::Win32::System::WinRT::{RoInitialize, RO_INIT_MULTITHREADED};
use windows::Win32::UI::WindowsAndMessaging::{
    GetClientRect, GetCursorInfo, GetForegroundWindow, GetWindowRect, IsIconic, IsWindow,
    CURSORINFO, CURSOR_SHOWING, PW_RENDERFULLCONTENT,
};

#[derive(Clone)]
pub struct BgraFrame {
    pub width: u32,
    pub height: u32,
    pub bytes: Vec<u8>,
}

pub struct EncodedFrame {
    pub width: u32,
    pub height: u32,
    pub jpeg: Vec<u8>,
    pub backend: &'static str,
}

#[derive(Clone)]
struct SendCom<T>(T);

unsafe impl<T> Send for SendCom<T> {}
unsafe impl<T> Sync for SendCom<T> {}

struct WgcShared {
    latest: Option<(BgraFrame, Option<RECT>)>,
    closed: bool,
    pool_size: SizeInt32,
    staging: Option<(u32, u32, SendCom<ID3D11Texture2D>)>,
}

pub struct WgcStream {
    shared: Arc<(Mutex<WgcShared>, Condvar)>,
    frame_pool: Direct3D11CaptureFramePool,
    session: GraphicsCaptureSession,
    _item: GraphicsCaptureItem,
    frame_token: i64,
    closed_token: i64,
}

impl WgcStream {
    pub fn start(hwnd_raw: isize) -> Result<Self, String> {
        Self::start_mode(hwnd_raw, false)
    }

    fn start_mode(hwnd_raw: isize, client_only: bool) -> Result<Self, String> {
        init_winrt();
        let hwnd = HWND(hwnd_raw as *mut c_void);
        let (device, context) = create_d3d11_device()?;
        let dxgi_device: IDXGIDevice = device
            .cast()
            .map_err(|e| format!("IDXGIDevice cast failed: {e}"))?;
        let winrt_device: IDirect3DDevice = unsafe { CreateDirect3D11DeviceFromDXGIDevice(&dxgi_device) }
            .map_err(|e| format!("CreateDirect3D11DeviceFromDXGIDevice failed: {e}"))?
            .cast()
            .map_err(|e| format!("IDirect3DDevice cast failed: {e}"))?;

        let interop: IGraphicsCaptureItemInterop =
            windows::core::factory::<GraphicsCaptureItem, IGraphicsCaptureItemInterop>()
                .map_err(|e| format!("IGraphicsCaptureItemInterop failed: {e}"))?;
        let item: GraphicsCaptureItem = unsafe { interop.CreateForWindow(hwnd) }
            .map_err(|e| format!("CreateForWindow failed: {e}"))?;
        let item_size = item
            .Size()
            .map_err(|e| format!("GraphicsCaptureItem.Size failed: {e}"))?;
        if item_size.Width <= 0 || item_size.Height <= 0 {
            return Err("目标窗口尺寸无效".to_string());
        }

        let frame_pool = Direct3D11CaptureFramePool::CreateFreeThreaded(
            &winrt_device,
            DirectXPixelFormat::B8G8R8A8UIntNormalized,
            2,
            item_size,
        )
        .map_err(|e| format!("CreateFreeThreaded failed: {e}"))?;

        let session = frame_pool
            .CreateCaptureSession(&item)
            .map_err(|e| format!("CreateCaptureSession failed: {e}"))?;
        if client_only {
            session.SetIsCursorCaptureEnabled(false)
                .map_err(|e| format!("禁用 WGC 光标捕获失败：{e}"))?;
        } else {
            let _ = session.SetIsCursorCaptureEnabled(true);
        }
        let _ = session.SetIsBorderRequired(false);

        let shared = Arc::new((
            Mutex::new(WgcShared {
                latest: None,
                closed: false,
                pool_size: item_size,
                staging: None,
            }),
            Condvar::new(),
        ));

        let shared_for_frame = shared.clone();
        let d3d_for_frame = SendCom(device.clone());
        let ctx_for_frame = SendCom(context.clone());
        let winrt_for_frame = SendCom(winrt_device.clone());

        let frame_token = frame_pool
            .FrameArrived(&TypedEventHandler::<Direct3D11CaptureFramePool, _>::new(
                move |pool_ref: Ref<Direct3D11CaptureFramePool>, _| {
                    let _ = &d3d_for_frame;
                    let _ = &ctx_for_frame;
                    let _ = &winrt_for_frame;
                    let Some(pool) = pool_ref.as_ref() else {
                        return Ok(());
                    };
                    // Drain queued frames so fast 60/120fps games stay fresh without stalling the pool.
                    let mut newest = None;
                    while let Ok(frame) = pool.TryGetNextFrame() {
                        newest = Some(frame);
                    }
                    let Some(frame) = newest else {
                        return Ok(());
                    };
                    let Ok(content_size) = frame.ContentSize() else {
                        return Ok(());
                    };
                    if content_size.Width <= 0 || content_size.Height <= 0 {
                        return Ok(());
                    }
                    let Ok(surface) = frame.Surface() else {
                        return Ok(());
                    };
                    let Ok(access) = surface.cast::<IDirect3DDxgiInterfaceAccess>() else {
                        return Ok(());
                    };
                    let Ok(src_tex) = (unsafe { access.GetInterface::<ID3D11Texture2D>() }) else {
                        return Ok(());
                    };

                    let (lock, cvar) = &*shared_for_frame;
                    let Ok(mut guard) = lock.lock() else {
                        return Ok(());
                    };
                    if guard.closed {
                        return Ok(());
                    }
                    if content_size.Width != guard.pool_size.Width
                        || content_size.Height != guard.pool_size.Height
                    {
                        if pool
                            .Recreate(
                                &winrt_for_frame.0,
                                DirectXPixelFormat::B8G8R8A8UIntNormalized,
                                2,
                                content_size,
                            )
                            .is_ok()
                        {
                            guard.pool_size = content_size;
                        }
                    }

                    let w = content_size.Width as u32;
                    let h = content_size.Height as u32;
                    let mut src_desc = D3D11_TEXTURE2D_DESC::default();
                    unsafe { src_tex.GetDesc(&mut src_desc) };
                    let full_w = w.min(src_desc.Width);
                    let full_h = h.min(src_desc.Height);
                    if full_w == 0 || full_h == 0 {
                        return Ok(());
                    }
                    let (src_box, geometry) = if client_only {
                        // A texture left over from a resize can contain only part of the new frame.
                        if (full_w, full_h) != (w, h) {
                            return Ok(());
                        }
                        let hwnd = HWND(hwnd_raw as *mut c_void);
                        let Some((source, client)) = wgc_client_rects(hwnd, w, h) else {
                            return Ok(());
                        };
                        let Some(region) = crop_box(source, client, w, h) else {
                            return Ok(());
                        };
                        (region, Some((source, client)))
                    } else {
                        (
                            D3D11_BOX {
                                left: 0,
                                top: 0,
                                front: 0,
                                right: full_w,
                                bottom: full_h,
                                back: 1,
                            },
                            None,
                        )
                    };
                    let copy_w = src_box.right - src_box.left;
                    let copy_h = src_box.bottom - src_box.top;
                    let need_new_staging = match &guard.staging {
                        Some((sw, sh, _)) => *sw != copy_w || *sh != copy_h,
                        None => true,
                    };
                    if need_new_staging {
                        if let Ok(tex) = create_staging_texture(&d3d_for_frame.0, copy_w, copy_h) {
                            guard.staging = Some((copy_w, copy_h, SendCom(tex)));
                        } else {
                            return Ok(());
                        }
                    }
                    let Some((_, _, SendCom(staging))) = guard.staging.as_ref() else {
                        return Ok(());
                    };

                    unsafe {
                        ctx_for_frame.0.CopySubresourceRegion(
                            staging,
                            0,
                            0,
                            0,
                            0,
                            &src_tex,
                            0,
                            Some(&src_box),
                        );
                    }
                    let mut mapped = D3D11_MAPPED_SUBRESOURCE::default();
                    if unsafe {
                        ctx_for_frame.0.Map(staging, 0, D3D11_MAP_READ, 0, Some(&mut mapped))
                    }
                    .is_ok()
                    {
                        let row_bytes = (copy_w * 4) as usize;
                        let pitch = mapped.RowPitch as usize;
                        if pitch < row_bytes {
                            unsafe { ctx_for_frame.0.Unmap(staging, 0) };
                            return Ok(());
                        }
                        let mut out = vec![0u8; row_bytes * copy_h as usize];
                        let src_base = mapped.pData as *const u8;
                        for y in 0..copy_h as usize {
                            unsafe {
                                ptr::copy_nonoverlapping(
                                    src_base.add(y * pitch),
                                    out.as_mut_ptr().add(y * row_bytes),
                                    row_bytes,
                                );
                            }
                        }
                        unsafe { ctx_for_frame.0.Unmap(staging, 0) };
                        let aligned = geometry.is_none()
                            || geometry == wgc_client_rects(HWND(hwnd_raw as *mut c_void), w, h);
                        if aligned && has_non_black_rgb(&out) {
                            guard.latest = Some((
                                BgraFrame { width: copy_w, height: copy_h, bytes: out },
                                geometry.map(|(_, client)| client),
                            ));
                            cvar.notify_all();
                        }
                    }
                    Ok(())
                },
            ))
            .map_err(|e| format!("FrameArrived subscribe failed: {e}"))?;

        let shared_for_close = shared.clone();
        let closed_token = item
            .Closed(&TypedEventHandler::<GraphicsCaptureItem, _>::new(
                move |_, _| {
                    let (lock, cvar) = &*shared_for_close;
                    if let Ok(mut guard) = lock.lock() {
                        guard.closed = true;
                        cvar.notify_all();
                    }
                    Ok(())
                },
            ))
            .map_err(|e| format!("Closed subscribe failed: {e}"))?;

        session
            .StartCapture()
            .map_err(|e| format!("StartCapture failed: {e}"))?;

        Ok(Self {
            shared,
            frame_pool,
            session,
            _item: item,
            frame_token,
            closed_token,
        })
    }

    pub fn is_closed(&self) -> bool {
        let (lock, _) = &*self.shared;
        lock.lock().map(|g| g.closed).unwrap_or(true)
    }

    pub fn latest_bgra(&self, wait_first_ms: u64) -> Option<BgraFrame> {
        self.latest_for_client(wait_first_ms, None)
    }

    fn latest_for_client(&self, wait_first_ms: u64, expected: Option<RECT>) -> Option<BgraFrame> {
        let matches_client = |shared: &WgcShared| {
            shared.latest.as_ref().is_some_and(|(_, client)| *client == expected)
        };
        let (lock, cvar) = &*self.shared;
        let mut guard = lock.lock().ok()?;
        if !matches_client(&guard) && !guard.closed && wait_first_ms > 0 {
            let deadline = Instant::now() + Duration::from_millis(wait_first_ms);
            while !matches_client(&guard) && !guard.closed {
                let now = Instant::now();
                if now >= deadline {
                    break;
                }
                let (next, _) = cvar.wait_timeout(guard, deadline - now).ok()?;
                guard = next;
            }
        }
        if guard.closed || !matches_client(&guard) {
            return None;
        }
        guard.latest.as_ref().map(|(frame, _)| frame.clone())
    }
}

impl Drop for WgcStream {
    fn drop(&mut self) {
        let (lock, cvar) = &*self.shared;
        if let Ok(mut guard) = lock.lock() {
            guard.closed = true;
            cvar.notify_all();
        }
        let _ = self.frame_pool.RemoveFrameArrived(self.frame_token);
        let _ = self._item.RemoveClosed(self.closed_token);
        let _ = self.session.Close();
        let _ = self.frame_pool.Close();
    }
}

pub struct CaptureManager {
    wgc: Option<WgcStream>,
    wgc_target: Option<(isize, bool)>,
    retry_after: Instant,
    last_wgc_error: Option<String>,
}

impl CaptureManager {
    pub fn new() -> Self {
        Self {
            wgc: None,
            wgc_target: None,
            retry_after: Instant::now(),
            last_wgc_error: None,
        }
    }

    pub fn attach(&mut self, hwnd: isize) -> Result<(), String> {
        self.start_wgc(hwnd, false)
    }

    fn start_wgc(&mut self, hwnd: isize, client_only: bool) -> Result<(), String> {
        self.wgc = None;
        self.wgc_target = Some((hwnd, client_only));
        self.retry_after = Instant::now();
        self.last_wgc_error = None;
        match WgcStream::start_mode(hwnd, client_only) {
            Ok(stream) => {
                self.wgc = Some(stream);
                Ok(())
            }
            Err(err) => {
                self.retry_after = Instant::now() + Duration::from_millis(1500);
                self.last_wgc_error = Some(err.clone());
                Err(err)
            }
        }
    }

    pub fn detach(&mut self) {
        self.wgc = None;
        self.wgc_target = None;
        self.last_wgc_error = None;
    }

    pub fn capture_jpeg(
        &mut self,
        hwnd_raw: isize,
        max_width: u32,
        max_height: u32,
    ) -> Result<EncodedFrame, String> {
        self.capture_inner(hwnd_raw, None, max_width, max_height)
    }

    pub fn capture_client_jpeg(
        &mut self,
        hwnd_raw: isize,
        client_bbox: [i32; 4],
        max_width: u32,
        max_height: u32,
    ) -> Result<EncodedFrame, String> {
        self.capture_inner(hwnd_raw, Some(client_bbox), max_width, max_height)
    }

    fn capture_inner(
        &mut self,
        hwnd_raw: isize,
        client_bbox: Option<[i32; 4]>,
        max_width: u32,
        max_height: u32,
    ) -> Result<EncodedFrame, String> {
        let hwnd = HWND(hwnd_raw as *mut c_void);
        if unsafe { !IsWindow(Some(hwnd)).as_bool() || IsIconic(hwnd).as_bool() } {
            return Err("目标窗口已关闭或最小化".to_string());
        }
        let expected = client_bbox.map(|[left, top, right, bottom]| RECT {
            left,
            top,
            right,
            bottom,
        });
        let client_only = expected.is_some();
        let verify_client = || {
            if client_only && (unsafe { IsIconic(hwnd).as_bool() } || client_rect_screen(hwnd) != expected) {
                return Err("捕获期间目标窗口客户区位置或尺寸变化".to_string());
            }
            Ok(())
        };
        verify_client()?;
        let encode = |frame: BgraFrame, backend| {
            verify_client()?;
            let (width, height, jpeg) = encode_bgra_to_jpeg(&frame, max_width, max_height)?;
            verify_client()?;
            Ok(EncodedFrame {
                width,
                height,
                jpeg,
                backend,
            })
        };

        let new_target = self.wgc_target != Some((hwnd_raw, client_only));
        if new_target
            || (Instant::now() >= self.retry_after
                && self.wgc.as_ref().map_or(true, WgcStream::is_closed))
        {
            let _ = self.start_wgc(hwnd_raw, client_only);
        }

        if let Some(stream) = &self.wgc {
            if let Some(frame) = stream.latest_for_client(300, expected) {
                return encode(frame, "wgc");
            }
        }

        let is_foreground = unsafe { GetForegroundWindow() == hwnd };
        if is_foreground {
            verify_client()?;
            let grabbed = expected
                .or_else(|| client_rect_screen(hwnd))
                .and_then(grab_screen_rect_bgra);
            if let Some(mut frame) = grabbed {
                let still_foreground = !client_only || unsafe { GetForegroundWindow() == hwnd };
                if still_foreground && has_non_black_rgb(&frame.bytes) {
                    if !client_only {
                        draw_cursor_on_client_bgra(hwnd, &mut frame);
                    }
                    return encode(frame, "bitblt");
                }
            }
        }

        for flags in [PW_RENDERFULLCONTENT, 0u32] {
            verify_client()?;
            let Some(source) = window_rect(hwnd) else {
                break;
            };
            if let Some(mut frame) = print_window_bgra(hwnd, flags, source) {
                if let Some(client) = expected {
                    verify_client()?;
                    if window_rect(hwnd) != Some(source)
                        || crop_bgra_frame(&mut frame, source, client).is_none()
                    {
                        continue;
                    }
                }
                if has_non_black_rgb(&frame.bytes) {
                    return encode(frame, "print_window");
                }
            }
        }

        verify_client()?;

        if let Some(err) = &self.last_wgc_error {
            Err(format!("目标窗口捕获失败（WGC: {err}，兼容取帧为空）"))
        } else {
            Err("目标窗口捕获到空画面".to_string())
        }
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

fn wgc_client_rects(hwnd: HWND, width: u32, height: u32) -> Option<(RECT, RECT)> {
    let client = client_rect_screen(hwnd)?;
    let mut extended = RECT::default();
    let dwm = unsafe {
        DwmGetWindowAttribute(
            hwnd,
            DWMWA_EXTENDED_FRAME_BOUNDS,
            (&mut extended as *mut RECT).cast(),
            size_of::<RECT>() as u32,
        )
    };
    if dwm.is_ok() && rect_size(extended) == Some((width, height)) {
        return Some((extended, client));
    }
    let source = window_rect(hwnd)?;
    (rect_size(source) == Some((width, height))).then_some((source, client))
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

fn init_winrt() {
    unsafe {
        let _ = RoInitialize(RO_INIT_MULTITHREADED);
    }
}

fn create_d3d11_device() -> Result<(ID3D11Device, ID3D11DeviceContext), String> {
    for driver in [D3D_DRIVER_TYPE_HARDWARE, D3D_DRIVER_TYPE_WARP] {
        let mut device = None;
        let mut context = None;
        let hr = unsafe {
            D3D11CreateDevice(
                None,
                D3D_DRIVER_TYPE(driver.0),
                Default::default(),
                D3D11_CREATE_DEVICE_BGRA_SUPPORT,
                None,
                D3D11_SDK_VERSION,
                Some(&mut device),
                None,
                Some(&mut context),
            )
        };
        if hr.is_ok() {
            if let (Some(d), Some(c)) = (device, context) {
                return Ok((d, c));
            }
        }
    }
    Err("D3D11CreateDevice failed".to_string())
}

fn create_staging_texture(
    device: &ID3D11Device,
    width: u32,
    height: u32,
) -> Result<ID3D11Texture2D, String> {
    let desc = D3D11_TEXTURE2D_DESC {
        Width: width,
        Height: height,
        MipLevels: 1,
        ArraySize: 1,
        Format: DXGI_FORMAT_B8G8R8A8_UNORM,
        SampleDesc: DXGI_SAMPLE_DESC {
            Count: 1,
            Quality: 0,
        },
        Usage: D3D11_USAGE_STAGING,
        BindFlags: 0,
        CPUAccessFlags: D3D11_CPU_ACCESS_READ.0 as u32,
        MiscFlags: 0,
    };
    let mut texture = None;
    unsafe { device.CreateTexture2D(&desc, None, Some(&mut texture)) }
        .map_err(|e| format!("CreateTexture2D staging failed: {e}"))?;
    texture.ok_or_else(|| "CreateTexture2D returned None".to_string())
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
    if lines <= 0 {
        return None;
    }
    Some(BgraFrame {
        width: width as u32,
        height: height as u32,
        bytes: buf,
    })
}

fn draw_cursor_on_client_bgra(hwnd: HWND, frame: &mut BgraFrame) {
    let mut info = CURSORINFO {
        cbSize: size_of::<CURSORINFO>() as u32,
        ..Default::default()
    };
    unsafe {
        if GetCursorInfo(&mut info).is_err() || (info.flags.0 & CURSOR_SHOWING.0) == 0 {
            return;
        }
        let mut client = RECT::default();
        if GetClientRect(hwnd, &mut client).is_err() {
            return;
        }
        let cw = client.right - client.left;
        let ch = client.bottom - client.top;
        if cw <= 0 || ch <= 0 {
            return;
        }
        let mut origin = POINT {
            x: client.left,
            y: client.top,
        };
        if !ClientToScreen(hwnd, &mut origin).as_bool() {
            return;
        }
        let cx = info.ptScreenPos.x - origin.x;
        let cy = info.ptScreenPos.y - origin.y;
        if cx < 0 || cy < 0 || cx >= cw || cy >= ch {
            return;
        }
        let px = (cx as i64 * frame.width as i64 / cw as i64) as i32;
        let py = (cy as i64 * frame.height as i64 / ch as i64) as i32;
        for dy in -4i32..=4 {
            for dx in -4i32..=4 {
                if dx.abs() + dy.abs() <= 4 {
                    let x = px + dx;
                    let y = py + dy;
                    if x >= 0 && y >= 0 && (x as u32) < frame.width && (y as u32) < frame.height {
                        let idx = ((y as u32 * frame.width + x as u32) * 4) as usize;
                        let is_border = dx.abs() + dy.abs() >= 3;
                        let val = if is_border { 0 } else { 255 };
                        frame.bytes[idx] = val;
                        frame.bytes[idx + 1] = val;
                        frame.bytes[idx + 2] = val;
                        frame.bytes[idx + 3] = 255;
                    }
                }
            }
        }
    }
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

pub fn encode_bgra_to_jpeg(
    frame: &BgraFrame,
    max_width: u32,
    max_height: u32,
) -> Result<(u32, u32, Vec<u8>), String> {
    if frame.width == 0 || frame.height == 0 {
        return Err("无效图像尺寸".to_string());
    }
    let (target_w, target_h) = fit_bounds(frame.width, frame.height, max_width, max_height);
    unsafe {
        let _ = CoInitializeEx(None, COINIT_MULTITHREADED);
        let factory: IWICImagingFactory =
            CoCreateInstance(&CLSID_WICImagingFactory, None, CLSCTX_INPROC_SERVER)
                .map_err(|e| format!("CoCreateInstance(WICImagingFactory) failed: {e}"))?;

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
