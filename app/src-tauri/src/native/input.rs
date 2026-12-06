//! Native Win32 SendInput keyboard and relative mouse driver.

use std::mem::size_of;
use windows::Win32::UI::Input::KeyboardAndMouse::{
    SendInput, INPUT, INPUT_0, INPUT_KEYBOARD, INPUT_MOUSE, KEYBDINPUT, KEYBD_EVENT_FLAGS,
    KEYEVENTF_EXTENDEDKEY, KEYEVENTF_KEYUP, KEYEVENTF_SCANCODE, MOUSEEVENTF_LEFTDOWN,
    MOUSEEVENTF_LEFTUP, MOUSEEVENTF_MIDDLEDOWN, MOUSEEVENTF_MIDDLEUP, MOUSEEVENTF_MOVE,
    MOUSEEVENTF_RIGHTDOWN, MOUSEEVENTF_RIGHTUP, MOUSEEVENTF_WHEEL, MOUSEINPUT, MOUSE_EVENT_FLAGS,
    VIRTUAL_KEY,
};

const EXTENDED_KEY_OFFSET: u16 = 1024;
const WHEEL_DELTA: i32 = 120;

pub fn scan_code(key: &str) -> Option<u16> {
    let lower = key.trim().to_ascii_lowercase();
    let code = match lower.as_str() {
        "escape" | "esc" => 0x01,
        "1" => 0x02,
        "2" => 0x03,
        "3" => 0x04,
        "4" => 0x05,
        "5" => 0x06,
        "6" => 0x07,
        "7" => 0x08,
        "8" => 0x09,
        "9" => 0x0A,
        "0" => 0x0B,
        "-" => 0x0C,
        "=" => 0x0D,
        "backspace" => 0x0E,
        "tab" => 0x0F,
        "q" => 0x10,
        "w" => 0x11,
        "e" => 0x12,
        "r" => 0x13,
        "t" => 0x14,
        "y" => 0x15,
        "u" => 0x16,
        "i" => 0x17,
        "o" => 0x18,
        "p" => 0x19,
        "[" => 0x1A,
        "]" => 0x1B,
        "enter" | "return" => 0x1C,
        "ctrl" | "ctrlleft" | "lctrl" => 0x1D,
        "a" => 0x1E,
        "s" => 0x1F,
        "d" => 0x20,
        "f" => 0x21,
        "g" => 0x22,
        "h" => 0x23,
        "j" => 0x24,
        "k" => 0x25,
        "l" => 0x26,
        ";" => 0x27,
        "'" => 0x28,
        "`" => 0x29,
        "shift" | "shiftleft" | "lshift" => 0x2A,
        "\\" => 0x2B,
        "z" => 0x2C,
        "x" => 0x2D,
        "c" => 0x2E,
        "v" => 0x2F,
        "b" => 0x30,
        "n" => 0x31,
        "m" => 0x32,
        "," => 0x33,
        "." => 0x34,
        "/" => 0x35,
        "shiftright" | "rshift" => 0x36,
        "multiply" => 0x37,
        "alt" | "altleft" | "lalt" => 0x38,
        "space" | " " => 0x39,
        "capslock" => 0x3A,
        "f1" => 0x3B,
        "f2" => 0x3C,
        "f3" => 0x3D,
        "f4" => 0x3E,
        "f5" => 0x3F,
        "f6" => 0x40,
        "f7" => 0x41,
        "f8" => 0x42,
        "f9" => 0x43,
        "f10" => 0x44,
        "numlock" => 0x45,
        "scrolllock" => 0x46,
        "numpad7" => 0x47,
        "numpad8" => 0x48,
        "numpad9" => 0x49,
        "subtract" => 0x4A,
        "numpad4" => 0x4B,
        "numpad5" => 0x4C,
        "numpad6" => 0x4D,
        "add" => 0x4E,
        "numpad1" => 0x4F,
        "numpad2" => 0x50,
        "numpad3" => 0x51,
        "numpad0" => 0x52,
        "decimal" => 0x53,
        "f11" => 0x57,
        "f12" => 0x58,
        "numpadenter" => 0x1C + EXTENDED_KEY_OFFSET,
        "ctrlright" | "rctrl" => 0x1D + EXTENDED_KEY_OFFSET,
        "divide" => 0x35 + EXTENDED_KEY_OFFSET,
        "printscreen" | "prntscrn" | "prtsc" | "prtscr" => 0x37 + EXTENDED_KEY_OFFSET,
        "altright" | "ralt" => 0x38 + EXTENDED_KEY_OFFSET,
        "home" => 0x47 + EXTENDED_KEY_OFFSET,
        "up" => 0x48 + EXTENDED_KEY_OFFSET,
        "pageup" => 0x49 + EXTENDED_KEY_OFFSET,
        "left" => 0x4B + EXTENDED_KEY_OFFSET,
        "right" => 0x4D + EXTENDED_KEY_OFFSET,
        "end" => 0x4F + EXTENDED_KEY_OFFSET,
        "down" => 0x50 + EXTENDED_KEY_OFFSET,
        "pagedown" => 0x51 + EXTENDED_KEY_OFFSET,
        "insert" => 0x52 + EXTENDED_KEY_OFFSET,
        "delete" | "del" => 0x53 + EXTENDED_KEY_OFFSET,
        "win" | "winleft" => 0x5B + EXTENDED_KEY_OFFSET,
        "winright" => 0x5C + EXTENDED_KEY_OFFSET,
        "apps" => 0x5D + EXTENDED_KEY_OFFSET,
        "pause" => 0xC5,
        _ => return None,
    };
    Some(code)
}

fn send_one(input: INPUT) -> bool {
    unsafe { SendInput(&[input], size_of::<INPUT>() as i32) == 1 }
}

pub fn set_key(key: &str, pressed: bool) -> bool {
    let Some(code) = scan_code(key) else {
        return false;
    };
    set_scan_code(code, pressed)
}

pub fn set_scan_code(mut code: u16, pressed: bool) -> bool {
    let mut flags: KEYBD_EVENT_FLAGS = KEYEVENTF_SCANCODE;
    if code >= EXTENDED_KEY_OFFSET {
        code -= EXTENDED_KEY_OFFSET;
        flags |= KEYEVENTF_EXTENDEDKEY;
    }
    if !pressed {
        flags |= KEYEVENTF_KEYUP;
    }
    let input = INPUT {
        r#type: INPUT_KEYBOARD,
        Anonymous: INPUT_0 {
            ki: KEYBDINPUT {
                wVk: VIRTUAL_KEY(0),
                wScan: code,
                dwFlags: flags,
                time: 0,
                dwExtraInfo: 0,
            },
        },
    };
    send_one(input)
}

pub fn set_mouse_button(button: &str, pressed: bool) -> bool {
    let flag: MOUSE_EVENT_FLAGS = match button.trim().to_ascii_lowercase().as_str() {
        "left" | "lmb" => {
            if pressed {
                MOUSEEVENTF_LEFTDOWN
            } else {
                MOUSEEVENTF_LEFTUP
            }
        }
        "middle" | "mmb" => {
            if pressed {
                MOUSEEVENTF_MIDDLEDOWN
            } else {
                MOUSEEVENTF_MIDDLEUP
            }
        }
        "right" | "rmb" => {
            if pressed {
                MOUSEEVENTF_RIGHTDOWN
            } else {
                MOUSEEVENTF_RIGHTUP
            }
        }
        _ => return false,
    };
    let input = INPUT {
        r#type: INPUT_MOUSE,
        Anonymous: INPUT_0 {
            mi: MOUSEINPUT {
                dx: 0,
                dy: 0,
                mouseData: 0,
                dwFlags: flag,
                time: 0,
                dwExtraInfo: 0,
            },
        },
    };
    send_one(input)
}

pub fn move_mouse(dx: i32, dy: i32) -> bool {
    if dx == 0 && dy == 0 {
        return true;
    }
    let input = INPUT {
        r#type: INPUT_MOUSE,
        Anonymous: INPUT_0 {
            mi: MOUSEINPUT {
                dx,
                dy,
                mouseData: 0,
                dwFlags: MOUSEEVENTF_MOVE,
                time: 0,
                dwExtraInfo: 0,
            },
        },
    };
    send_one(input)
}

pub fn scroll(delta: i32) -> bool {
    if delta == 0 {
        return true;
    }
    let amount = delta.saturating_mul(WHEEL_DELTA);
    let input = INPUT {
        r#type: INPUT_MOUSE,
        Anonymous: INPUT_0 {
            mi: MOUSEINPUT {
                dx: 0,
                dy: 0,
                mouseData: amount as u32,
                dwFlags: MOUSEEVENTF_WHEEL,
                time: 0,
                dwExtraInfo: 0,
            },
        },
    };
    send_one(input)
}
