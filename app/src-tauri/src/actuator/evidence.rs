use std::{io::Read, sync::Arc, time::{Duration, Instant}};

use serde::{Deserialize, Serialize};
use serde_json::Value;
use windows::Win32::{
    Graphics::Imaging::{CLSID_WICImagingFactory, GUID_WICPixelFormat24bppBGR, IWICImagingFactory,
        WICBitmapDitherTypeNone, WICBitmapPaletteTypeCustom, WICDecodeMetadataCacheOnLoad},
    System::Com::{CoCreateInstance, CoInitializeEx, CoUninitialize, CLSCTX_INPROC_SERVER, COINIT_MULTITHREADED},
};

use super::{unix_seconds, Fault, Result};

const MAX_JPEG: usize = 8 * 1024 * 1024;
const MAX_PIXELS: usize = 8_294_400;
pub(super) const FRESH_SECONDS: f64 = 2.0;

#[derive(Clone, Deserialize, Serialize)]
pub(super) struct Metadata {
    pub frame_id: u64,
    pub elapsed: f64,
    pub captured_at: f64,
    pub width: u32,
    pub height: u32,
    pub client_bbox: [i32; 4],
    pub file: String,
}

pub(super) struct Frame {
    pub meta: Metadata,
    pub fetched_at: Instant,
    pub(super) pixels: Vec<u8>,
}

impl Frame {
    pub fn fresh(&self) -> bool { (-0.25..=FRESH_SECONDS).contains(&(unix_seconds() - self.meta.captured_at)) }

    fn pixel(&self, x: u32, y: u32) -> [u8; 3] {
        let offset = (y as usize * self.meta.width as usize + x as usize) * 3;
        [self.pixels[offset], self.pixels[offset + 1], self.pixels[offset + 2]]
    }

    pub fn signature(&self) -> [u8; 144] {
        let mut result = [0; 144];
        let start_x = self.meta.width / 4;
        let start_y = self.meta.height / 4;
        let w = self.meta.width - 2 * start_x;
        let h = self.meta.height - 2 * start_y;
        for row in 0..9 {
            for column in 0..16 {
                let x = start_x + (2 * column + 1) * w / 32;
                let y = start_y + (2 * row + 1) * h / 18;
                let [b, g, r] = self.sample([x, y, x + (w / 48).max(1), y + (h / 27).max(1)]);
                result[(row * 16 + column) as usize] = luminance(b, g, r) as u8;
            }
        }
        result
    }

    fn sample(&self, [left, top, right, bottom]: [u32; 4]) -> [u32; 3] {
        let right = right.min(self.meta.width);
        let bottom = bottom.min(self.meta.height);
        let mut sums = [0; 3];
        for y in top..bottom {
            for x in left..right {
                let [b, g, r] = self.pixel(x, y);
                sums[0] += u32::from(b);
                sums[1] += u32::from(g);
                sums[2] += u32::from(r);
            }
        }
        let count = (right - left) * (bottom - top);
        sums.map(|sum| (sum + count / 2) / count)
    }
}

pub(super) fn valid_url(value: &str) -> bool {
    let Ok(uri) = value.parse::<ureq::http::Uri>() else { return false; };
    uri.scheme_str() == Some("http") && uri.host() == Some("127.0.0.1") && uri.port_u16().is_some()
        && uri.authority().is_some_and(|a| !a.as_str().contains('@'))
}

struct Apartment;

impl Drop for Apartment {
    fn drop(&mut self) { unsafe { CoUninitialize(); } }
}

pub(super) struct Reader {
    factory: IWICImagingFactory,
    client: ureq::Agent,
    _apartment: Apartment,
}

impl Reader {
    pub fn new() -> Result<Self> {
        unsafe { CoInitializeEx(None, COINIT_MULTITHREADED).ok() }.map_err(|e| failed(e.to_string()))?;
        let apartment = Apartment;
        let factory = unsafe { CoCreateInstance(&CLSID_WICImagingFactory, None, CLSCTX_INPROC_SERVER) }
            .map_err(|e| failed(e.to_string()))?;
        let client = ureq::Agent::config_builder().timeout_global(Some(Duration::from_millis(450)))
            .max_redirects(0).proxy(None).build().new_agent();
        Ok(Self { factory, client, _apartment: apartment })
    }

    pub fn fetch(&self, url: &str, after: u64) -> Option<Arc<Frame>> {
        let mut response = self.client.get(url).call().ok()?;
        if response.status().as_u16() != 200 { return None; }
        let header = response.headers().get("X-Lumine-Frame")?.to_str().ok()?;
        let meta: Metadata = serde_json::from_str(header).ok()?;
        let width = meta.width as usize;
        let height = meta.height as usize;
        let [left, top, right, bottom] = meta.client_bbox;
        if meta.frame_id <= after || !meta.elapsed.is_finite() || meta.elapsed < 0.0
            || !(-0.25..=FRESH_SECONDS).contains(&(unix_seconds() - meta.captured_at))
            || !(1..=4096).contains(&width) || !(1..=4096).contains(&height)
            || width * height > MAX_PIXELS || right <= left || bottom <= top {
            return None;
        }
        let mut jpeg = Vec::new();
        response.body_mut().as_reader().take((MAX_JPEG + 1) as u64).read_to_end(&mut jpeg).ok()?;
        if !jpeg.starts_with(&[0xff, 0xd8]) || jpeg.len() > MAX_JPEG { return None; }
        self.decode(meta, &jpeg).ok().map(Arc::new)
    }

    fn decode(&self, meta: Metadata, jpeg: &[u8]) -> windows::core::Result<Frame> {
        unsafe {
            let stream = self.factory.CreateStream()?;
            stream.InitializeFromMemory(jpeg)?;
            let decoder = self.factory.CreateDecoderFromStream(&stream, std::ptr::null(), WICDecodeMetadataCacheOnLoad)?;
            let frame = decoder.GetFrame(0)?;
            let (mut w, mut h) = (0, 0);
            frame.GetSize(&mut w, &mut h)?;
            if w != meta.width || h != meta.height { return Err(windows::core::Error::from_hresult(windows::Win32::Foundation::E_INVALIDARG)); }
            let converter = self.factory.CreateFormatConverter()?;
            converter.Initialize(&frame, &GUID_WICPixelFormat24bppBGR, WICBitmapDitherTypeNone,
                None, 0.0, WICBitmapPaletteTypeCustom)?;
            let mut pixels = vec![0; w as usize * h as usize * 3];
            converter.CopyPixels(std::ptr::null(), w * 3, &mut pixels)?;
            Ok(Frame { meta, fetched_at: Instant::now(), pixels })
        }
    }
}

fn failed(reason: impl Into<String>) -> Fault { Fault::new("frame_unavailable", reason) }

fn luminance(b: u32, g: u32, r: u32) -> u32 { (114 * b + 587 * g + 299 * r + 500) / 1000 }

pub(super) fn compare(before: &Frame, after: &Frame, target: Option<[f64; 2]>) -> Result<Value> {
    let (w, h) = (before.meta.width, before.meta.height);
    if (w, h, before.meta.client_bbox) != (after.meta.width, after.meta.height, after.meta.client_bbox) {
        return Err(Fault::new("geometry_changed", "游戏画面尺寸在动作期间发生变化"));
    }
    let ([left, top, right, bottom], max_w, max_h) = if let Some([fx, fy]) = target {
        let x = (fx * f64::from(w - 1)).round() as u32;
        let y = (fy * f64::from(h - 1)).round() as u32;
        let rx = ((f64::from(w) * 0.08).round() as u32).max(1);
        let ry = ((f64::from(h) * 0.12).round() as u32).max(1);
        ([x.saturating_sub(rx), y.saturating_sub(ry), w.min(x + rx + 1), h.min(y + ry + 1)], 640, 480)
    } else { ([0, 0, w, h], 192, 108) };
    let (rw, rh) = (right - left, bottom - top);
    let scale = 1.0_f64.min(f64::from(max_w) / f64::from(rw)).min(f64::from(max_h) / f64::from(rh));
    let cw = ((f64::from(rw) * scale).round() as u32).max(1);
    let ch = ((f64::from(rh) * scale).round() as u32).max(1);
    let (mut changed, mut strong) = (0, 0);
    for y in 0..ch {
        for x in 0..cw {
            let region = [left + x * rw / cw, top + y * rh / ch, left + (x + 1) * rw / cw, top + (y + 1) * rh / ch];
            let [b, g, r] = before.sample(region);
            let [bb, gg, rr] = after.sample(region);
            let difference = luminance(b.abs_diff(bb), g.abs_diff(gg), r.abs_diff(rr));
            changed += u32::from(difference >= 12);
            strong += u32::from(difference >= 40);
        }
    }
    let ratio = f64::from(changed) / f64::from(cw * ch);
    Ok(serde_json::json!({"changed": ratio >= 0.015 || (target.is_some() && strong >= 24),
        "changed_fraction": (ratio * 10000.0).round() / 10000.0,
        "scope": if target.is_some() { "target" } else { "frame" },
        "before_frame_id": before.meta.frame_id, "after_frame_id": after.meta.frame_id}))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn frame(frame_id: u64) -> Frame {
        Frame { meta: Metadata { frame_id, elapsed: 0.0, captured_at: 0.0, width: 80, height: 60,
            client_bbox: [-300, -200, -220, -140], file: String::new() }, fetched_at: Instant::now(), pixels: vec![0; 80 * 60 * 3] }
    }

    #[test]
    fn compares_changes_in_the_requested_client_region() {
        let before = frame(1);
        let mut after = frame(2);
        for y in 27..33 { for x in 37..43 { after.pixels[(y * 80 + x) * 3..(y * 80 + x + 1) * 3].fill(100); } }
        assert_eq!(compare(&before, &after, Some([0.5, 0.5])).unwrap()["changed"], true);
        assert_eq!(compare(&before, &after, Some([0.0, 0.0])).unwrap()["changed"], false);
        assert_eq!(compare(&before, &after, None).unwrap()["changed"], false);
        after.meta.client_bbox[0] += 1;
        assert_eq!(compare(&before, &after, None).unwrap_err().code, "geometry_changed");
    }

    #[test]
    fn requires_the_local_obs_authority() {
        assert!(valid_url("http://127.0.0.1:1234/latest.jpg?evidence=1&token=abc"));
        assert!(!valid_url("http://user@remote.example/latest.jpg"));
        assert!(!valid_url("https://127.0.0.1:1234/latest.jpg"));
    }
}
