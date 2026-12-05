//! Native Windows global hotkey: Ctrl+F12 is registered on a dedicated thread
//! with a message-only queue, so it also fires while a game owns the foreground.

use serde_json::json;
use std::sync::Arc;
use tauri::{AppHandle, Emitter};
use windows::Win32::UI::Input::KeyboardAndMouse::{
    RegisterHotKey, UnregisterHotKey, MOD_CONTROL, MOD_NOREPEAT, VK_F12,
};
use windows::Win32::UI::WindowsAndMessaging::{
    DispatchMessageW, GetMessageW, TranslateMessage, MSG, WM_HOTKEY,
};

use crate::control::ControlState;

const HOTKEY_ID: i32 = 0x4C50;
const REASON: &str = "玩家按下 Ctrl+F12 接管";

pub fn register(app: AppHandle, control: Arc<ControlState>) {
    std::thread::spawn(move || unsafe {
        match RegisterHotKey(None, HOTKEY_ID, MOD_CONTROL | MOD_NOREPEAT, VK_F12.0 as u32) {
            Ok(()) => {
                let _ = app.emit(
                    "lumine:hotkey",
                    json!({"ok": true, "shortcut": "ctrl+f12"}),
                );
            }
            Err(error) => {
                let _ = app.emit(
                    "lumine:hotkey",
                    json!({
                        "ok": false,
                        "shortcut": "ctrl+f12",
                        "message": format!("无法注册 Ctrl+F12：{error}")
                    }),
                );
                return;
            }
        }
        let mut message = MSG::default();
        loop {
            let result = GetMessageW(&mut message, None, 0, 0);
            if result.0 <= 0 {
                break;
            }
            if message.message == WM_HOTKEY && message.wParam.0 as i32 == HOTKEY_ID {
                let app = app.clone();
                let control = control.clone();
                std::thread::spawn(move || {
                    let outcome = control.stop_execution(REASON);
                    let _ = app.emit(
                        "lumine:shortcut",
                        json!({
                            "ok": outcome.is_ok(),
                            "shortcut": "ctrl+f12",
                            "operation": "stop_execution",
                            "reason": REASON,
                            "message": outcome.err()
                        }),
                    );
                });
            }
            let _ = TranslateMessage(&message);
            let _ = DispatchMessageW(&message);
        }
        let _ = UnregisterHotKey(None, HOTKEY_ID);
    });
}
