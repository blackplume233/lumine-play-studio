//! Native Windows game capture (WGC/D3D11/PrintWindow/BitBlt) and SendInput worker.

use std::env;
use std::fs;
use std::io::{self, BufRead, Write};

use serde::Deserialize;
use serde_json::json;

#[cfg(windows)]
use lumine_play_studio_lib::native::{capture::CaptureManager, enable_dpi_awareness, input};

const BASE64_TABLE: &[u8; 64] =
    b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

fn encode_base64(bytes: &[u8]) -> String {
    let mut out = String::with_capacity(bytes.len().div_ceil(3) * 4);
    for chunk in bytes.chunks(3) {
        let b0 = chunk[0] as u32;
        let b1 = if chunk.len() > 1 { chunk[1] as u32 } else { 0 };
        let b2 = if chunk.len() > 2 { chunk[2] as u32 } else { 0 };
        let n = (b0 << 16) | (b1 << 8) | b2;
        out.push(BASE64_TABLE[((n >> 18) & 0x3F) as usize] as char);
        out.push(BASE64_TABLE[((n >> 12) & 0x3F) as usize] as char);
        out.push(if chunk.len() > 1 {
            BASE64_TABLE[((n >> 6) & 0x3F) as usize] as char
        } else {
            '='
        });
        out.push(if chunk.len() > 2 {
            BASE64_TABLE[(n & 0x3F) as usize] as char
        } else {
            '='
        });
    }
    out
}

#[derive(Deserialize)]
#[serde(tag = "op", rename_all = "snake_case")]
enum Command {
    Attach {
        hwnd: isize,
    },
    Detach,
    Capture {
        hwnd: isize,
        #[serde(default = "default_max_width")]
        max_width: u32,
        #[serde(default = "default_max_height")]
        max_height: u32,
        client_bbox: Option<[i32; 4]>,
    },
    SetKey {
        key: String,
        pressed: bool,
    },
    SetMouseButton {
        button: String,
        pressed: bool,
    },
    MoveMouse {
        dx: i32,
        dy: i32,
    },
    Scroll {
        delta: i32,
    },
}

fn default_max_width() -> u32 {
    1280
}

fn default_max_height() -> u32 {
    720
}

#[cfg(windows)]
fn run_daemon() -> Result<(), String> {
    enable_dpi_awareness();
    let mut manager = CaptureManager::new();
    let stdin = io::stdin();
    let stdout = io::stdout();
    let mut out = io::BufWriter::new(stdout.lock());

    for line in stdin.lock().lines() {
        let line = line.map_err(|e| format!("stdin error: {e}"))?;
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let reply = match serde_json::from_str::<Command>(trimmed) {
            Ok(Command::Attach { hwnd }) => match manager.attach(hwnd) {
                Ok(()) => json!({ "ok": true }),
                Err(err) => json!({ "ok": false, "error": err }),
            },
            Ok(Command::Detach) => {
                manager.detach();
                json!({ "ok": true })
            }
            Ok(Command::Capture {
                hwnd,
                max_width,
                max_height,
                client_bbox,
            }) => {
                let frame = match client_bbox {
                    Some(bbox) => manager.capture_client_jpeg(hwnd, bbox, max_width, max_height),
                    None => manager.capture_jpeg(hwnd, max_width, max_height),
                };
                match frame {
                    Ok(frame) => {
                        let mut result = json!({
                            "ok": true,
                            "width": frame.width,
                            "height": frame.height,
                            "backend": frame.backend,
                            "jpeg_b64": encode_base64(&frame.jpeg),
                        });
                        if let Some(bbox) = client_bbox {
                            result["client_bbox"] = json!(bbox);
                        }
                        result
                    }
                    Err(err) => json!({ "ok": false, "error": err }),
                }
            }
            Ok(Command::SetKey { key, pressed }) => {
                json!({ "ok": true, "accepted": input::set_key(&key, pressed) })
            }
            Ok(Command::SetMouseButton { button, pressed }) => {
                json!({ "ok": true, "accepted": input::set_mouse_button(&button, pressed) })
            }
            Ok(Command::MoveMouse { dx, dy }) => {
                json!({ "ok": true, "accepted": input::move_mouse(dx, dy) })
            }
            Ok(Command::Scroll { delta }) => {
                json!({ "ok": true, "accepted": input::scroll(delta) })
            }
            Err(err) => json!({ "ok": false, "error": format!("无效命令：{err}") }),
        };
        serde_json::to_writer(&mut out, &reply).map_err(|e| format!("stdout write error: {e}"))?;
        out.write_all(b"\n")
            .and_then(|_| out.flush())
            .map_err(|e| format!("stdout flush error: {e}"))?;
    }
    Ok(())
}

#[cfg(windows)]
fn run_capture_test(hwnd: isize, path: &str) -> Result<(), String> {
    enable_dpi_awareness();
    let mut manager = CaptureManager::new();
    let _ = manager.attach(hwnd);
    let frame = manager.capture_jpeg(hwnd, 1280, 720)?;
    fs::write(path, &frame.jpeg).map_err(|e| format!("写入文件失败：{e}"))?;
    println!(
        "{}",
        json!({
            "ok": true,
            "backend": frame.backend,
            "width": frame.width,
            "height": frame.height,
            "bytes": frame.jpeg.len(),
            "path": path,
        })
    );
    Ok(())
}

#[cfg(not(windows))]
fn run_daemon() -> Result<(), String> {
    Err("lumine-win 仅支持 Windows".to_string())
}

#[cfg(not(windows))]
fn run_capture_test(_hwnd: isize, _path: &str) -> Result<(), String> {
    Err("lumine-win 仅支持 Windows".to_string())
}

fn main() {
    let args: Vec<String> = env::args().collect();
    if args.len() == 4 && args[1] == "--capture-test" {
        let Ok(hwnd) = args[2].parse::<isize>() else {
            eprintln!("无效 hwnd");
            std::process::exit(2);
        };
        if let Err(err) = run_capture_test(hwnd, &args[3]) {
            eprintln!("{err}");
            std::process::exit(1);
        }
        return;
    }
    if let Err(err) = run_daemon() {
        eprintln!("{err}");
        std::process::exit(1);
    }
}
