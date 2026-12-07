use std::{collections::{BTreeMap, BTreeSet}, mem::size_of};

use lumine_play_studio_lib::native::input;
use serde::Serialize;
use windows::Win32::UI::{
    Input::KeyboardAndMouse::*,
    WindowsAndMessaging::{GetSystemMetrics, SM_CXVIRTUALSCREEN, SM_CYVIRTUALSCREEN, SM_XVIRTUALSCREEN, SM_YVIRTUALSCREEN},
};

use super::{Fault, Result};

#[derive(Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub(super) enum Key { Scan(u16), Mouse(Button), Unicode(u16) }

#[derive(Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub(super) enum Button { Left, Middle, Right }

impl Button {
    pub fn parse(name: &str) -> Option<Self> {
        Some(match name { "left" | "lmb" => Self::Left, "middle" | "mmb" => Self::Middle,
            "right" | "rmb" => Self::Right, _ => return None })
    }

    pub fn label(self) -> &'static str {
        match self { Self::Left => "LMB", Self::Middle => "MMB", Self::Right => "RMB" }
    }
}

#[cfg(test)]
thread_local! {
    pub(super) static TEST_TRANSITIONS: std::cell::RefCell<Option<Vec<(Key, bool)>>> = const { std::cell::RefCell::new(None) };
    pub(super) static TEST_MOVES: std::cell::RefCell<Option<Vec<[i32; 2]>>> = const { std::cell::RefCell::new(None) };
}

impl Key {
    pub fn keyboard(name: &str) -> Option<Self> { input::scan_code(name).map(Self::Scan) }

    pub fn named(name: &str) -> Option<(Self, String)> {
        let name = name.trim().to_ascii_lowercase();
        if matches!(name.as_str(), "lmb" | "mmb" | "rmb") {
            let button = Button::parse(&name)?;
            return Some((Self::Mouse(button), button.label().into()));
        }
        Self::keyboard(&name).map(|key| (key, name))
    }

    pub fn forbidden(self) -> bool { self == Self::Scan(0x58) }

    pub fn movement(self) -> bool {
        matches!(self, Self::Scan(0x11 | 0x1e | 0x1f | 0x20 | 0x448 | 0x44b | 0x44d | 0x450))
    }

    fn send(self, pressed: bool) -> bool {
        #[cfg(test)]
        if TEST_TRANSITIONS.with(|trace| {
            let mut trace = trace.borrow_mut();
            let Some(events) = trace.as_mut() else { return false; };
            events.push((self, pressed));
            true
        }) { return true; }
        match self {
            Self::Scan(code) => input::set_scan_code(code, pressed),
            Self::Mouse(button) => input::set_mouse_button(button.label(), pressed),
            Self::Unicode(unit) => send(&[unicode_event(unit, pressed)]) == 1,
        }
    }
}

fn send(events: &[INPUT]) -> usize {
    unsafe { SendInput(events, size_of::<INPUT>() as i32) as usize }
}

fn unicode_event(unit: u16, pressed: bool) -> INPUT {
    INPUT { r#type: INPUT_KEYBOARD, Anonymous: INPUT_0 { ki: KEYBDINPUT {
        wScan: unit, dwFlags: if pressed { KEYEVENTF_UNICODE } else { KEYEVENTF_UNICODE | KEYEVENTF_KEYUP },
        ..Default::default()
    } } }
}

pub(super) struct UnicodeBatch(Vec<INPUT>);

impl UnicodeBatch {
    pub fn new(text: &str) -> Self {
        Self(text.encode_utf16().flat_map(|unit| [unicode_event(unit, true), unicode_event(unit, false)]).collect())
    }
}

fn mouse_event(dx: i32, dy: i32, data: u32, flags: MOUSE_EVENT_FLAGS) -> INPUT {
    INPUT { r#type: INPUT_MOUSE, Anonymous: INPUT_0 { mi: MOUSEINPUT {
        dx, dy, mouseData: data, dwFlags: flags, ..Default::default()
    } } }
}

fn absolute(pixel: i32, start: i32, span: i32) -> i32 {
    (((2 * (i64::from(pixel) - i64::from(start)) + 1) * 65_536) / (2 * i64::from(span))) as i32
}

pub(super) fn move_absolute([x, y]: [i32; 2]) -> bool {
    #[cfg(test)]
    if TEST_MOVES.with(|trace| {
        let mut trace = trace.borrow_mut();
        let Some(moves) = trace.as_mut() else { return false; };
        moves.push([x, y]);
        true
    }) { return true; }
    let (left, top, width, height) = unsafe { (GetSystemMetrics(SM_XVIRTUALSCREEN), GetSystemMetrics(SM_YVIRTUALSCREEN),
        GetSystemMetrics(SM_CXVIRTUALSCREEN), GetSystemMetrics(SM_CYVIRTUALSCREEN)) };
    if x < left || x >= left.saturating_add(width) || y < top || y >= top.saturating_add(height) { return false; }
    let flags = MOUSEEVENTF_MOVE | MOUSEEVENTF_MOVE_NOCOALESCE | MOUSEEVENTF_VIRTUALDESK | MOUSEEVENTF_ABSOLUTE;
    send(&[mouse_event(absolute(x, left, width), absolute(y, top, height), 0, flags)]) == 1
}

pub(super) fn raw_wheel(delta: i32) -> bool {
    send(&[mouse_event(0, 0, delta as u32, MOUSEEVENTF_WHEEL)]) == 1
}

#[derive(Default)]
pub(super) struct Held(BTreeMap<Key, String>);

#[derive(Serialize, Default)]
pub(super) struct SliceResult {
    pub sent: bool,
    pub ok: bool,
    pub accepted: usize,
    pub changes: usize,
    pub failed: Vec<String>,
}

impl Held {
    pub fn empty(&self) -> bool { self.0.is_empty() }

    pub fn names(&self) -> Vec<&str> {
        let mut names = self.0.values().map(String::as_str).collect::<Vec<_>>();
        names.sort_unstable();
        names
    }

    pub fn has_movement(&self) -> bool { self.0.keys().any(|key| key.movement()) }

    pub fn movement_only(&self) -> bool { !self.0.is_empty() && self.0.keys().all(|key| key.movement()) }

    pub fn unicode(&mut self, batch: &UnicodeBatch) -> Result<bool> {
        let accepted = send(&batch.0);
        if accepted == 0 { return Ok(false); }
        if accepted % 2 != 0 {
            let unit = unsafe { batch.0[accepted - 1].Anonymous.ki.wScan };
            let key = Key::Unicode(unit);
            if !key.send(false) { self.0.insert(key, format!("unicode:{unit}")); }
        }
        if accepted < batch.0.len() {
            return Err(Fault::new("partial_text_input", "系统仅接受了部分文本，请由玩家检查输入框"));
        }
        Ok(true)
    }

    pub fn transition(&mut self, key: Key, name: &str, pressed: bool) -> bool {
        if self.0.contains_key(&key) == pressed || (pressed && key.forbidden()) || !key.send(pressed) { return false; }
        if pressed { self.0.insert(key, name.to_owned()); } else { self.0.remove(&key); }
        true
    }

    pub fn release(&mut self) -> bool {
        self.0.retain(|key, _| !key.send(false));
        self.0.is_empty()
    }

    pub fn release_except(&mut self, keep: impl Fn(Key) -> bool) -> bool {
        let mut failed = false;
        self.0.retain(|key, _| {
            if keep(*key) { true } else if key.send(false) { false } else { failed = true; true }
        });
        !failed
    }

    pub fn slice(&mut self, desired: &BTreeMap<Key, String>, dx: i32, dy: i32, wheel: i32,
                 mut ready: impl FnMut(bool) -> bool) -> SliceResult {
        let mut result = SliceResult { ok: true, ..Default::default() };
        let mut released = BTreeSet::new();
        for (&key, name) in &self.0 {
            if !desired.contains_key(&key) {
                result.changes += 1;
                if key.send(false) { released.insert(key); result.accepted += 1; }
                else { result.failed.push(name.clone()); }
            }
        }
        self.0.retain(|key, _| !released.contains(key));
        for (&key, name) in desired {
            if !self.0.contains_key(&key) {
                result.changes += 1;
                if ready(matches!(key, Key::Mouse(_))) && self.transition(key, name, true) { result.accepted += 1; }
                else { result.failed.push(name.clone()); }
            }
        }
        let movement = dx != 0 || dy != 0;
        let moved = movement && ready(false) && input::move_mouse(dx, dy);
        let scrolled = wheel != 0 && ready(true) && input::scroll(wheel);
        result.sent = result.accepted != 0 || moved || scrolled;
        result.ok = result.failed.is_empty() && (!movement || moved) && (wheel == 0 || scrolled);
        result
    }
}

#[cfg(test)]
impl Held {
    pub(super) fn for_test(keys: &[(Key, &str)]) -> Self {
        Self(keys.iter().map(|(key, name)| (*key, (*name).to_owned())).collect())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn movement_classification_is_scan_code_only() {
        for name in ["w", "a", "s", "d", "up", "left", "right", "down"] {
            assert!(Key::keyboard(name).unwrap().movement(), "{name}");
        }
        for name in ["space", "l", "alt", "shift", "f12"] {
            assert!(!Key::keyboard(name).unwrap().movement(), "{name}");
        }
        assert!(!Key::Mouse(Button::Left).movement());
        assert!(!Key::Unicode(u16::from(b'w')).movement());
    }

    #[test]
    fn partial_release_selection_keeps_only_movement() {
        let mixed = Held::for_test(&[(Key::Scan(0x11), "w"), (Key::Mouse(Button::Left), "LMB")]);
        assert!(mixed.has_movement());
        assert!(!mixed.movement_only());
        let movement = Held::for_test(&[(Key::Scan(0x11), "w"), (Key::Scan(0x448), "up")]);
        assert!(movement.has_movement());
        assert!(movement.movement_only());
        assert!(!Held::default().has_movement());
        assert!(!Held::default().movement_only());
    }

    #[test]
    fn maps_negative_origin_and_edge_pixels_to_virtual_range() {
        assert_eq!(absolute(-1920, -1920, 3840), 8);
        assert_eq!(absolute(1919, -1920, 3840), 65527);
    }

    #[test]
    fn normalizes_aliases_and_detects_emergency_key() {
        assert!(Key::keyboard("f12").unwrap().forbidden());
        assert!(Key::keyboard("esc") == Key::keyboard("escape"));
        assert_eq!(Key::named("rmb").unwrap().1, "RMB");
    }
}
