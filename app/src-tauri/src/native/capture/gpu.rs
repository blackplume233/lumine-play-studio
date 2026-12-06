#[path = "scale.rs"]
mod scale;

use std::ptr;
use std::sync::Arc;
use std::time::{Duration, Instant};

use windows::core::Interface;
use windows::Foundation::{TimeSpan, TypedEventHandler};
use windows::Graphics::Capture::{Direct3D11CaptureFramePool, GraphicsCaptureItem, GraphicsCaptureSession};
use windows::Graphics::DirectX::Direct3D11::IDirect3DDevice;
use windows::Graphics::DirectX::DirectXPixelFormat;
use windows::Graphics::SizeInt32;
use windows::Win32::Foundation::{E_POINTER, HWND, RECT, S_OK};
use windows::Win32::Graphics::Direct3D::{
    D3D_DRIVER_TYPE, D3D_DRIVER_TYPE_HARDWARE, D3D_DRIVER_TYPE_UNKNOWN, D3D_DRIVER_TYPE_WARP,
};
use windows::Win32::Graphics::Direct3D11::{
    D3D11CreateDevice, ID3D11Device, ID3D11DeviceContext, ID3D11Texture2D, D3D11_BOX,
    D3D11_CPU_ACCESS_READ, D3D11_CREATE_DEVICE_BGRA_SUPPORT, D3D11_MAPPED_SUBRESOURCE,
    D3D11_MAP_FLAG_DO_NOT_WAIT, D3D11_MAP_READ, D3D11_SDK_VERSION, D3D11_TEXTURE2D_DESC,
    D3D11_USAGE_STAGING,
};
use windows::Win32::Graphics::Dxgi::Common::{
    DXGI_FORMAT_B8G8R8A8_UNORM, DXGI_MODE_ROTATION, DXGI_MODE_ROTATION_IDENTITY,
    DXGI_MODE_ROTATION_ROTATE90, DXGI_MODE_ROTATION_ROTATE180, DXGI_MODE_ROTATION_ROTATE270,
    DXGI_SAMPLE_DESC,
};
use windows::Win32::Graphics::Dxgi::{
    CreateDXGIFactory1, IDXGIAdapter, IDXGIDevice, IDXGIFactory1, IDXGIOutput1,
    IDXGIOutputDuplication, DXGI_ERROR_NOT_FOUND, DXGI_ERROR_WAIT_TIMEOUT,
    DXGI_ERROR_WAS_STILL_DRAWING, DXGI_OUTDUPL_FRAME_INFO,
};
use windows::Win32::Graphics::Gdi::HMONITOR;
use windows::Win32::System::Performance::{QueryPerformanceCounter, QueryPerformanceFrequency};
use windows::Win32::System::WinRT::Direct3D11::{
    CreateDirect3D11DeviceFromDXGIDevice, IDirect3DDxgiInterfaceAccess,
};
use windows::Win32::System::WinRT::Graphics::Capture::IGraphicsCaptureItemInterop;

use super::{crop_box, fit_bounds, rect_size, visual_rect, window_rect, BgraFrame, PixelBuffers};

const STAGING_SLOTS: usize = 3;
const DESKTOP_ACQUIRE_WAIT_MS: u32 = 8;

#[derive(Clone, Copy, PartialEq)]
enum Rotation {
    Identity,
    Right,
    Flip,
    Left,
}

impl Rotation {
    fn from_dxgi(rotation: DXGI_MODE_ROTATION) -> Result<Self, String> {
        match rotation {
            DXGI_MODE_ROTATION_IDENTITY => Ok(Self::Identity),
            DXGI_MODE_ROTATION_ROTATE90 => Ok(Self::Right),
            DXGI_MODE_ROTATION_ROTATE180 => Ok(Self::Flip),
            DXGI_MODE_ROTATION_ROTATE270 => Ok(Self::Left),
            _ => Err("DXGI desktop rotation is unknown".into()),
        }
    }

    fn source_crop(self, output: RECT, client: RECT, width: u32, height: u32) -> Option<D3D11_BOX> {
        let (logical_width, logical_height) = match self {
            Self::Right | Self::Left => (height, width),
            _ => (width, height),
        };
        let region = crop_box(output, client, logical_width, logical_height)?;
        let (left, top, right, bottom) = match self {
            Self::Identity => return Some(region),
            Self::Right => (region.top, height - region.right, region.bottom, height - region.left),
            Self::Flip => (width - region.right, height - region.bottom, width - region.left, height - region.top),
            Self::Left => (width - region.bottom, region.left, width - region.top, region.right),
        };
        Some(D3D11_BOX { left, top, right, bottom, ..region })
    }
}

struct SourceClock(u128);

impl SourceClock {
    fn new() -> windows::core::Result<Self> {
        let mut frequency = 0;
        unsafe { QueryPerformanceFrequency(&mut frequency) }?;
        Ok(Self(frequency as u128))
    }

    fn instant(&self, absolute_ns: u128) -> Instant {
        let mut counter = 0;
        let result = unsafe { QueryPerformanceCounter(&mut counter) };
        let now = Instant::now();
        if result.is_err() || absolute_ns == 0 {
            return now;
        }
        let current_ns = self.nanos(counter);
        let age = current_ns.saturating_sub(absolute_ns).min(u64::MAX as u128) as u64;
        now.checked_sub(Duration::from_nanos(age)).unwrap_or(now)
    }

    fn nanos(&self, counter: i64) -> u128 {
        counter.max(0) as u128 * 1_000_000_000 / self.0
    }
}

fn texture_desc(size: (u32, u32)) -> D3D11_TEXTURE2D_DESC {
    D3D11_TEXTURE2D_DESC {
        Width: size.0, Height: size.1, MipLevels: 1, ArraySize: 1,
        Format: DXGI_FORMAT_B8G8R8A8_UNORM,
        SampleDesc: DXGI_SAMPLE_DESC { Count: 1, Quality: 0 },
        ..Default::default()
    }
}

fn new_texture(device: &ID3D11Device, desc: &D3D11_TEXTURE2D_DESC) -> Result<ID3D11Texture2D, String> {
    let mut texture = None;
    unsafe { device.CreateTexture2D(desc, None, Some(&mut texture)) }
        .map_err(|e| format!("Create D3D11 capture texture: {e}"))?;
    texture.ok_or_else(|| "D3D11 returned no capture texture".into())
}

pub(super) struct GpuFrame {
    pub(super) image: BgraFrame,
    pub(super) client: RECT,
    pub(super) captured: Instant,
}

#[derive(Clone, Copy)]
struct Pending {
    sequence: u64,
    client: RECT,
    captured: Instant,
}

struct Slot {
    texture: ID3D11Texture2D,
    pending: Option<Pending>,
}

struct Readback {
    device: ID3D11Device,
    context: ID3D11DeviceContext,
    clock: SourceClock,
    bounds: (u32, u32),
    size: (u32, u32),
    slots: Vec<Slot>,
    sequence: u64,
    buffers: Arc<PixelBuffers>,
    scaler: Option<scale::Scaler>,
}

impl Readback {
    fn new(adapter: Option<&IDXGIAdapter>, driver: D3D_DRIVER_TYPE, bounds: (u32, u32)) -> windows::core::Result<Self> {
        let mut device = None;
        let mut context = None;
        unsafe {
            D3D11CreateDevice(
                adapter,
                driver,
                Default::default(),
                D3D11_CREATE_DEVICE_BGRA_SUPPORT,
                None,
                D3D11_SDK_VERSION,
                Some(&mut device),
                None,
                Some(&mut context),
            )?;
        }
        Ok(Self {
            device: device.ok_or_else(|| windows::core::Error::from_hresult(E_POINTER))?,
            context: context.ok_or_else(|| windows::core::Error::from_hresult(E_POINTER))?,
            clock: SourceClock::new()?, bounds, size: (0, 0), slots: Vec::with_capacity(STAGING_SLOTS),
            sequence: 0, scaler: None, buffers: Arc::default(),
        })
    }

    fn discard(&mut self) {
        for slot in &mut self.slots {
            slot.pending = None;
        }
    }

    fn has_pending(&self) -> bool {
        self.slots.iter().any(|slot| slot.pending.is_some())
    }

    fn submit(&mut self, texture: &ID3D11Texture2D, region: D3D11_BOX, client: RECT,
        rotation: Rotation, captured: Instant) -> Result<(), String> {
        let (width, height) = rect_size(client).ok_or("Capture client geometry is empty")?;
        let size = fit_bounds(width, height, self.bounds.0, self.bounds.1);
        if size != self.size {
            self.slots.clear();
            let mut desc = texture_desc(size);
            desc.Usage = D3D11_USAGE_STAGING;
            desc.CPUAccessFlags = D3D11_CPU_ACCESS_READ.0 as u32;
            for _ in 0..STAGING_SLOTS {
                self.slots.push(Slot { texture: new_texture(&self.device, &desc)?, pending: None });
            }
            self.size = size;
        }
        let Some(slot) = self.slots.iter_mut().find(|slot| slot.pending.is_none()) else { return Ok(()) };
        if rotation == Rotation::Identity && size == (width, height) {
            unsafe { self.context.CopySubresourceRegion(&slot.texture, 0, 0, 0, 0, texture, 0, Some(&region)) };
        } else {
            if self.scaler.is_none() {
                self.scaler = Some(scale::Scaler::new(&self.device)?);
            }
            let rendered = self.scaler.as_mut().unwrap().draw(&self.device, &self.context, texture, &region, rotation, size)?;
            unsafe { self.context.CopyResource(&slot.texture, rendered) };
        }
        // Submit before releasing the capture surface and before a non-blocking Map.
        unsafe { self.context.Flush() };
        self.sequence += 1;
        slot.pending = Some(Pending { sequence: self.sequence, client, captured });
        Ok(())
    }

    fn take(&mut self, client: RECT) -> Result<Option<GpuFrame>, String> {
        let mut ordered = [None; STAGING_SLOTS];
        for (index, slot) in self.slots.iter_mut().enumerate() {
            if let Some(pending) = slot.pending {
                if pending.client == client {
                    ordered[index] = Some((pending.sequence, index));
                } else {
                    slot.pending = None;
                }
            }
        }
        ordered.sort_unstable();
        for (_, index) in ordered.into_iter().rev().flatten() {
            let slot = &self.slots[index];
            let pending = slot.pending.unwrap();
            let mut mapped = D3D11_MAPPED_SUBRESOURCE::default();
            match unsafe { self.context.Map(&slot.texture, 0, D3D11_MAP_READ,
                D3D11_MAP_FLAG_DO_NOT_WAIT.0 as u32, Some(&mut mapped)) } {
                Err(e) if e.code() == DXGI_ERROR_WAS_STILL_DRAWING => continue,
                Err(e) => return Err(format!("D3D11 staging map: {e}")),
                Ok(()) => {}
            }
            let (width, height) = self.size;
            let row = width as usize * 4;
            let pitch = mapped.RowPitch as usize;
            if pitch < row || mapped.pData.is_null() {
                unsafe { self.context.Unmap(&slot.texture, 0) };
                return Err("D3D11 staging map returned invalid pixels".into());
            }
            let length = row * height as usize;
            let mut bytes = self.buffers.take(length);
            unsafe {
                let source = mapped.pData.cast::<u8>();
                if pitch == row {
                    ptr::copy_nonoverlapping(source, bytes.as_mut_ptr(), length);
                } else {
                    for y in 0..height as usize {
                        ptr::copy_nonoverlapping(source.add(y * pitch), bytes.as_mut_ptr().add(y * row), row);
                    }
                }
                bytes.set_len(length);
                self.context.Unmap(&slot.texture, 0);
            }
            for slot in &mut self.slots {
                if slot.pending.is_some_and(|previous| previous.sequence <= pending.sequence) {
                    slot.pending = None;
                }
            }
            let image = BgraFrame { width, height, bytes, buffers: Some(Arc::clone(&self.buffers)) };
            return Ok(Some(GpuFrame { image, client, captured: pending.captured }));
        }
        Ok(None)
    }
}

pub(super) struct WindowCapture {
    pool: Direct3D11CaptureFramePool,
    arrived: i64,
    session: GraphicsCaptureSession,
    _item: GraphicsCaptureItem,
    size: SizeInt32,
    winrt_device: IDirect3DDevice,
    gpu: Readback,
}

impl WindowCapture {
    pub(super) fn new(hwnd: HWND, bounds: (u32, u32), wake: Arc<dyn Fn() + Send + Sync>) -> Result<Self, String> {
        let gpu = Readback::new(None, D3D_DRIVER_TYPE_HARDWARE, bounds)
            .or_else(|_| Readback::new(None, D3D_DRIVER_TYPE_WARP, bounds))
            .map_err(|e| format!("WGC D3D11 device: {e}"))?;
        let dxgi: IDXGIDevice = gpu.device.cast().map_err(|e| format!("WGC DXGI device: {e}"))?;
        let winrt_device: IDirect3DDevice = unsafe { CreateDirect3D11DeviceFromDXGIDevice(&dxgi) }
            .and_then(|device| device.cast())
            .map_err(|e| format!("WGC WinRT device: {e}"))?;
        let interop = windows::core::factory::<GraphicsCaptureItem, IGraphicsCaptureItemInterop>()
            .map_err(|e| format!("WGC interop: {e}"))?;
        let item: GraphicsCaptureItem = unsafe { interop.CreateForWindow(hwnd) }
            .map_err(|e| format!("WGC window item: {e}"))?;
        let size = item.Size().map_err(|e| format!("WGC item size: {e}"))?;
        let pool = Direct3D11CaptureFramePool::CreateFreeThreaded(
            &winrt_device, DirectXPixelFormat::B8G8R8A8UIntNormalized, 2, size,
        ).map_err(|e| format!("WGC frame pool: {e}"))?;
        let session = pool.CreateCaptureSession(&item).map_err(|e| format!("WGC session: {e}"))?;
        session.SetIsCursorCaptureEnabled(false).map_err(|e| format!("WGC cursor suppression: {e}"))?;
        let _ = session.SetIsBorderRequired(false);
        // OBS owns the capture cadence. On Windows versions that expose this property,
        // let WGC deliver changes as soon as the compositor has them.
        let _ = session.SetMinUpdateInterval(TimeSpan { Duration: 0 });
        let handler = TypedEventHandler::new(move |_, _| { wake(); Ok(()) });
        let arrived = pool.FrameArrived(&handler).map_err(|e| format!("WGC frame notification: {e}"))?;
        let capture = Self { pool, arrived, session, _item: item, size, winrt_device, gpu };
        capture.session.StartCapture().map_err(|e| format!("WGC start: {e}"))?;
        Ok(capture)
    }

    pub(super) fn has_pending(&self) -> bool {
        self.gpu.has_pending()
    }

    pub(super) fn poll(&mut self, hwnd: HWND, client: RECT, submit: bool) -> Result<Option<GpuFrame>, String> {
        if !submit {
            return self.gpu.take(client);
        }
        let newest = drain_frames(|| self.pool.TryGetNextFrame())
            .map_err(|error| format!("WGC next frame: {error}"))?;
        let Some(frame) = newest else { return self.gpu.take(client) };
        let size = frame.ContentSize().map_err(|e| format!("WGC frame size: {e}"))?;
        if size.Width <= 0 || size.Height <= 0 {
            return Ok(None);
        }
        if size.Width != self.size.Width || size.Height != self.size.Height {
            self.gpu.discard();
            drop(frame);
            self.pool.Recreate(&self.winrt_device, DirectXPixelFormat::B8G8R8A8UIntNormalized, 2, size)
                .map_err(|e| format!("WGC resize: {e}"))?;
            self.size = size;
            return Ok(None);
        }
        let texture: ID3D11Texture2D = frame.Surface()
            .and_then(|surface| surface.cast::<IDirect3DDxgiInterfaceAccess>())
            .and_then(|access| unsafe { access.GetInterface() })
            .map_err(|e| format!("WGC D3D11 texture: {e}"))?;
        let (width, height) = (size.Width as u32, size.Height as u32);
        let mut desc = D3D11_TEXTURE2D_DESC::default();
        unsafe { texture.GetDesc(&mut desc) };
        if desc.Width >= width && desc.Height >= height {
            let region = visual_rect(hwnd).and_then(|rect| crop_box(rect, client, width, height))
                .or_else(|| window_rect(hwnd).and_then(|rect| crop_box(rect, client, width, height)));
            if let Some(region) = region {
                let relative = frame.SystemRelativeTime().map_err(|e| format!("WGC frame timestamp: {e}"))?;
                let captured = self.gpu.clock.instant(relative.Duration.max(0) as u128 * 100);
                self.gpu.submit(&texture, region, client, Rotation::Identity, captured)?;
            }
        }
        self.gpu.take(client)
    }
}

impl Drop for WindowCapture {
    fn drop(&mut self) {
        let _ = self.pool.RemoveFrameArrived(self.arrived);
        let _ = self.session.Close();
        let _ = self.pool.Close();
    }
}

/// Drains up to two queued WGC frames and keeps the newest. WGC reports an empty pool with a
/// success result and a null frame. windows-core 0.62.2 turns that null into `Error::empty()`,
/// whose `code()` is `S_OK`; older bindings exposed `E_POINTER`. Both mean no frame was queued,
/// so the drain stops without turning a normal idle interval into a capture failure or dropping
/// the frame dequeued just before it.
fn drain_frames<T>(
    mut next: impl FnMut() -> windows::core::Result<T>,
) -> windows::core::Result<Option<T>> {
    let mut newest = None;
    for _ in 0..2 {
        match next() {
            Ok(frame) => newest = Some(frame),
            Err(error) if error.code() == S_OK || error.code() == E_POINTER => break,
            Err(error) => return Err(error),
        }
    }
    Ok(newest)
}

pub(super) struct DesktopCapture {
    duplication: IDXGIOutputDuplication,
    output_rect: RECT,
    rotation: Rotation,
    gpu: Readback,
}

impl DesktopCapture {
    pub(super) fn new(monitor: HMONITOR, bounds: (u32, u32)) -> Result<Self, String> {
        let factory: IDXGIFactory1 = unsafe { CreateDXGIFactory1() }
            .map_err(|e| format!("DXGI factory: {e}"))?;
        for adapter_index in 0.. {
            let adapter = match unsafe { factory.EnumAdapters1(adapter_index) } {
                Ok(adapter) => adapter,
                Err(e) if e.code() == DXGI_ERROR_NOT_FOUND => break,
                Err(e) => return Err(format!("DXGI adapter enumeration: {e}")),
            };
            for output_index in 0.. {
                let output = match unsafe { adapter.EnumOutputs(output_index) } {
                    Ok(output) => output,
                    Err(e) if e.code() == DXGI_ERROR_NOT_FOUND => break,
                    Err(e) => return Err(format!("DXGI output enumeration: {e}")),
                };
                let desc = unsafe { output.GetDesc() }.map_err(|e| format!("DXGI output: {e}"))?;
                if desc.Monitor != monitor || !desc.AttachedToDesktop.as_bool() {
                    continue;
                }
                let rotation = Rotation::from_dxgi(desc.Rotation)?;
                let adapter: IDXGIAdapter = adapter.cast().map_err(|e| format!("DXGI adapter: {e}"))?;
                let gpu = Readback::new(Some(&adapter), D3D_DRIVER_TYPE_UNKNOWN, bounds)
                    .map_err(|e| format!("DXGI D3D11 device: {e}"))?;
                let output: IDXGIOutput1 = output.cast().map_err(|e| format!("DXGI output interface: {e}"))?;
                let duplication = unsafe { output.DuplicateOutput(&gpu.device) }
                    .map_err(|e| format!("DXGI DuplicateOutput: {e}"))?;
                return Ok(Self { duplication, output_rect: desc.DesktopCoordinates, rotation, gpu });
            }
        }
        Err("No DXGI output for the target display".into())
    }

    pub(super) fn discard(&mut self) {
        self.gpu.discard();
    }

    pub(super) fn has_pending(&self) -> bool {
        self.gpu.has_pending()
    }

    pub(super) fn poll(&mut self, client: RECT, safe_since: i64, submit: bool) -> Result<Option<GpuFrame>, String> {
        if !submit {
            return self.gpu.take(client);
        }
        // A desktop present just after a cadence tick can still fill it. Mouse-only
        // notifications do not spend that tick or extend this deadline.
        let deadline = Instant::now() + Duration::from_millis(u64::from(DESKTOP_ACQUIRE_WAIT_MS));
        loop {
            let mut info = DXGI_OUTDUPL_FRAME_INFO::default();
            let mut resource = None;
            let timeout = deadline.saturating_duration_since(Instant::now()).as_micros().div_ceil(1000) as u32;
            match unsafe { self.duplication.AcquireNextFrame(timeout, &mut info, &mut resource) } {
                Ok(()) => {}
                Err(e) if e.code() == DXGI_ERROR_WAIT_TIMEOUT => break,
                Err(e) => return Err(format!("DXGI AcquireNextFrame: {e}")),
            }
            let fresh = info.LastPresentTime >= safe_since && info.LastPresentTime > 0;
            let captured = (|| {
                if info.ProtectedContentMaskedOut.as_bool() {
                    return Err("DXGI output contains protected content".into());
                }
                // An image older than the window visibility check cannot be used for a crop.
                if fresh {
                    let texture: ID3D11Texture2D = resource.ok_or("DXGI returned no desktop image")?
                        .cast().map_err(|e| format!("DXGI desktop texture: {e}"))?;
                    let mut desc = D3D11_TEXTURE2D_DESC::default();
                    unsafe { texture.GetDesc(&mut desc) };
                    let region = self.rotation.source_crop(self.output_rect, client, desc.Width, desc.Height)
                        .ok_or("DXGI output geometry changed")?;
                    let captured = self.gpu.clock.instant(self.gpu.clock.nanos(info.LastPresentTime));
                    self.gpu.submit(&texture, region, client, self.rotation, captured)?;
                }
                Ok::<(), String>(())
            })();
            // Return the surface after submitting the copy, before sleeping for the next tick.
            let released = unsafe { self.duplication.ReleaseFrame() }.map_err(|e| format!("DXGI ReleaseFrame: {e}"));
            captured.and(released)?;
            if fresh || Instant::now() >= deadline {
                break;
            }
        }
        self.gpu.take(client)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use windows::Win32::Foundation::E_FAIL;

    #[test]
    fn gpu_scales_the_crop_and_readback_keeps_the_newest_completed_frame() {
        let mut readback = Readback::new(None, D3D_DRIVER_TYPE_WARP, (2, 1)).unwrap();
        let source = new_texture(&readback.device, &texture_desc((8, 4))).unwrap();
        let bounds = RECT { left: -8, top: 12, right: 0, bottom: 16 };
        let client = RECT { left: -6, top: 13, right: -2, bottom: 15 };
        let crop = crop_box(bounds, client, 8, 4).unwrap();
        let start = Instant::now();
        for sample in 0..=STAGING_SLOTS {
            let mut bgra = [0u8; 8 * 4 * 4];
            for (i, pixel) in bgra.chunks_exact_mut(4).enumerate() {
                let value = match (i % 8, i / 8) {
                    (2..=3, 1..=2) => 20 + sample as u8,
                    (4..=5, 1..=2) => 90 + sample as u8,
                    _ => 255,
                };
                pixel.copy_from_slice(&[value, 0, 0, 255]);
            }
            unsafe { readback.context.UpdateSubresource(&source, 0, None, bgra.as_ptr().cast(), 32, 0) };
            readback.submit(&source, crop, client, Rotation::Identity, start + Duration::from_millis(sample as u64)).unwrap();
        }
        let deadline = Instant::now() + Duration::from_secs(2);
        let mut latest = None;
        while readback.has_pending() {
            assert!(Instant::now() < deadline, "WARP readback did not complete");
            if let Some(frame) = readback.take(client).unwrap() {
                assert!(latest.as_ref().map_or(true, |previous: &GpuFrame| previous.captured < frame.captured));
                latest = Some(frame);
            } else {
                std::thread::sleep(Duration::from_millis(1));
            }
        }
        let frame = latest.unwrap();
        let sample = STAGING_SLOTS as u8 - 1;
        assert_eq!(frame.captured, start + Duration::from_millis(u64::from(sample)));
        assert_eq!((frame.image.width, frame.image.height), (2, 1));
        assert_eq!(frame.image.bytes, [20 + sample, 0, 0, 255, 90 + sample, 0, 0, 255]);
        readback.submit(&source, crop, client, Rotation::Identity, Instant::now()).unwrap();
        assert!(readback.take(bounds).unwrap().is_none());
        assert!(!readback.has_pending());
    }

    #[test]
    fn portrait_subregion_maps_to_the_unrotated_dxgi_surface() {
        let desktop = RECT { left: -4, top: 12, right: 0, bottom: 20 };
        let client = RECT { left: -3, top: 14, right: 0, bottom: 18 };
        let right = Rotation::Right.source_crop(desktop, client, 8, 4).unwrap();
        let left = Rotation::Left.source_crop(desktop, client, 8, 4).unwrap();
        assert_eq!([right.left, right.top, right.right, right.bottom], [2, 0, 6, 3]);
        assert_eq!([left.left, left.top, left.right, left.bottom], [2, 1, 6, 4]);
        assert!(Rotation::Right.source_crop(desktop, client, 4, 8).is_none());
    }

    #[test]
    fn empty_queue_keeps_the_dequeued_frame() {
        let mut calls = 0;
        let drained = drain_frames(|| {
            calls += 1;
            match calls {
                1 => Ok("frame"),
                // A successful WGC call with a null frame becomes Error::empty() in
                // windows-core 0.62.2, so its code() is S_OK.
                2 => Err(windows::core::Error::empty()),
                _ => panic!("drain stopped after the empty pool result"),
            }
        });
        assert_eq!(drained.expect("an idle pool is not a capture failure"), Some("frame"));
        assert_eq!(calls, 2);
    }

    #[test]
    fn empty_queue_without_a_frame_is_not_an_error() {
        let drained = drain_frames(|| Err::<&str, _>(windows::core::Error::empty()));
        assert_eq!(drained.expect("an idle pool is not a failure"), None);
    }

    #[test]
    fn real_frame_errors_propagate() {
        let error = drain_frames(|| Err::<&str, _>(windows::core::Error::from_hresult(E_FAIL)))
            .expect_err("a real WGC failure must propagate");
        assert_eq!(error.code(), E_FAIL);

        // E_POINTER is the empty-pool signal used before windows-core 0.62.2.
        let drained = drain_frames(|| Err::<&str, _>(windows::core::Error::from_hresult(E_POINTER)));
        assert_eq!(drained.expect("the legacy empty-pool signal is not a failure"), None);
    }
}
