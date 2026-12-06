use std::{mem::size_of, ptr, thread, time::Duration};

use windows::{
    core::{w, PCWSTR},
    Win32::{
        Foundation::{GlobalFree, HANDLE, HGLOBAL, HWND},
        System::{DataExchange::*, Memory::*},
        UI::WindowsAndMessaging::{CreateWindowExW, DestroyWindow, HWND_MESSAGE, WINDOW_EX_STYLE, WINDOW_STYLE},
    },
};

use super::{Fault, Result};

const CF_UNICODETEXT: u32 = 13;
const MAX_BACKUP: usize = 16 * 1024 * 1024;

struct ClipboardWindow(HWND);
impl Drop for ClipboardWindow {
    fn drop(&mut self) { unsafe { let _ = DestroyWindow(self.0); } }
}

struct Open;
impl Drop for Open {
    fn drop(&mut self) { unsafe { let _ = CloseClipboard(); } }
}

struct Memory(HGLOBAL);
impl Drop for Memory {
    fn drop(&mut self) {
        if !self.0.0.is_null() { unsafe { let _ = GlobalFree(Some(self.0)); } }
    }
}

impl Memory {
    fn copy(source: *const u8, bytes: usize) -> Option<Self> {
        let target = Self(unsafe { GlobalAlloc(GMEM_MOVEABLE, bytes).ok()? });
        let to = unsafe { GlobalLock(target.0) }.cast::<u8>();
        if to.is_null() { return None; }
        unsafe {
            ptr::copy_nonoverlapping(source, to, bytes);
            let _ = GlobalUnlock(target.0);
        }
        Some(target)
    }

    fn give(&mut self, format: u32) -> bool {
        if unsafe { SetClipboardData(format, Some(HANDLE(self.0.0))) }.is_err() { return false; }
        self.0 = HGLOBAL::default();
        true
    }
}

fn restorable(format: u32) -> bool {
    // Standard formats backed by global memory, plus registered formats. GDI,
    // owner-display and private handle formats require ownership-specific cleanup.
    matches!(format, 1 | 4..=8 | 11..=13 | 15..=17 | 0x81 | 0xc000..=0xffff)
}

fn snapshot() -> Option<Vec<(u32, Memory)>> {
    let count = unsafe { CountClipboardFormats() };
    if !(0..=64).contains(&count) { return None; }
    let mut formats = Vec::with_capacity(count as usize);
    let mut previous = 0;
    for _ in 0..count {
        previous = unsafe { EnumClipboardFormats(previous) };
        if !restorable(previous) || formats.contains(&previous) { return None; }
        formats.push(previous);
    }
    if unsafe { EnumClipboardFormats(previous) } != 0 { return None; }
    let mut buffers = Vec::with_capacity(formats.len());
    let mut remaining = MAX_BACKUP;
    for format in formats {
        let handle = HGLOBAL(unsafe { GetClipboardData(format).ok()? }.0);
        let bytes = unsafe { GlobalSize(handle) };
        if bytes == 0 || bytes > remaining { return None; }
        let pointer = unsafe { GlobalLock(handle) };
        if pointer.is_null() { return None; }
        let backup = Memory::copy(pointer.cast(), bytes);
        unsafe { let _ = GlobalUnlock(handle); }
        buffers.push((format, backup?));
        remaining -= bytes;
    }
    Some(buffers)
}

pub(super) struct Paste {
    owner: ClipboardWindow,
    backup: Vec<(u32, Memory)>,
    sequence: u32,
    restore: bool,
}

impl Paste {
    pub fn stage(text: &str) -> Result<Self> {
        let unavailable = || Fault::new("clipboard_unavailable", "无法安全暂存和恢复 Windows 剪贴板");
        let owner = ClipboardWindow(unsafe { CreateWindowExW(WINDOW_EX_STYLE(0), w!("STATIC"), PCWSTR::null(),
            WINDOW_STYLE(0), 0, 0, 0, 0, Some(HWND_MESSAGE), None, None, None) }.map_err(|_| unavailable())?);
        let units = text.encode_utf16().chain(std::iter::once(0)).collect::<Vec<_>>();
        let mut payload = Memory::copy(units.as_ptr().cast(), units.len() * size_of::<u16>()).ok_or_else(unavailable)?;
        unsafe { OpenClipboard(Some(owner.0)) }.map_err(|_| unavailable())?;
        let _open = Open;
        let mut backup = snapshot().ok_or_else(unavailable)?;
        unsafe { EmptyClipboard() }.map_err(|_| unavailable())?;
        if !payload.give(CF_UNICODETEXT) {
            save_formats(&mut backup);
            return Err(unavailable());
        }
        Ok(Self { owner, backup, sequence: unsafe { GetClipboardSequenceNumber() }, restore: true })
    }

    pub fn still_staged(&self) -> bool {
        unsafe { GetClipboardOwner() }.ok() == Some(self.owner.0)
            && unsafe { GetClipboardSequenceNumber() } == self.sequence
    }

    pub fn restore(mut self) -> Result<()> {
        self.restore = false;
        self.restore_entries()
    }

    fn restore_entries(&mut self) -> Result<()> {
        for _ in 0..6 {
            if unsafe { GetClipboardSequenceNumber() } != self.sequence { return Ok(()); }
            if unsafe { OpenClipboard(Some(self.owner.0)) }.is_ok() {
                let _open = Open;
                if unsafe { GetClipboardOwner() }.ok() != Some(self.owner.0)
                    || unsafe { GetClipboardSequenceNumber() } != self.sequence { return Ok(()); }
                if unsafe { EmptyClipboard() }.is_ok() && save_formats(&mut self.backup) { return Ok(()); }
                break;
            }
            thread::sleep(Duration::from_millis(10));
        }
        Err(Fault::new("clipboard_restore_failed", "系统没有恢复原剪贴板内容"))
    }
}

fn save_formats(formats: &mut [(u32, Memory)]) -> bool {
    let mut restored = true;
    for (format, data) in formats { restored &= data.give(*format); }
    restored
}

impl Drop for Paste {
    fn drop(&mut self) {
        if self.restore { let _ = self.restore_entries(); }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn declines_owner_and_graphics_handles() {
        assert!(restorable(CF_UNICODETEXT));
        assert!(restorable(0xc001));
        for format in [2, 3, 9, 14, 0x80, 0x82, 0x200, 0x300] { assert!(!restorable(format)); }
    }
}
