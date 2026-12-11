mod control;
mod hotkey;
#[cfg(windows)]
pub mod native;
mod overlay;

use serde_json::Value;
use std::sync::Arc;
use std::time::Duration;
use tauri::{Manager, RunEvent, WindowEvent};

async fn on_window_thread<T: Send + 'static>(
    app: &tauri::AppHandle,
    action: impl FnOnce(tauri::AppHandle) -> Result<T, String> + Send + 'static,
) -> Result<T, String> {
    let handle = app.clone();
    let (reply, mut result) = tauri::async_runtime::channel(1);
    app.run_on_main_thread(move || {
        let _ = reply.try_send(action(handle));
    }).map_err(|error| error.to_string())?;
    result.recv().await.ok_or_else(|| "原生窗口未响应".to_string())?
}

/// Trusted bootstrap for the webview: returns the loopback URL and the external
/// read token used for `/events` and `/media`. The private UI bearer never
/// leaves Rust.
#[tauri::command]
async fn control_bootstrap(
    state: tauri::State<'_, Arc<control::ControlState>>,
) -> Result<control::Bootstrap, String> {
    let control = state.inner().clone();
    tauri::async_runtime::spawn_blocking(move || control.wait_ready(Duration::from_secs(30)))
        .await
        .map_err(|error| error.to_string())?
}

/// Forward one privileged operation and return the raw Control envelope.
#[tauri::command]
async fn control_call(
    state: tauri::State<'_, Arc<control::ControlState>>,
    operation: String,
    args: Option<Value>,
) -> Result<Value, String> {
    let control = state.inner().clone();
    let args = args.unwrap_or_else(|| Value::Object(Default::default()));
    tauri::async_runtime::spawn_blocking(move || control.call(&operation, args))
        .await
        .map_err(|error| error.to_string())
}

#[tauri::command]
async fn storage_directory(app: tauri::AppHandle, directory: Option<String>) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || control::storage_directory(&app, directory))
        .await.map_err(|error| error.to_string())?
}

#[tauri::command]
async fn set_window_mode(
    app: tauri::AppHandle,
    mode: String,
    side: Option<String>,
    target_hwnd: Option<i64>,
) -> Result<overlay::WindowModeReply, String> {
    let parsed = overlay::WindowMode::parse(&mode)?;
    let foreground = overlay::foreground_window();
    let control = (parsed == overlay::WindowMode::Studio && overlay::current_mode(&app) != parsed)
        .then(|| app.state::<Arc<control::ControlState>>().inner().clone());
    if let Some(control) = &control {
        let control = control.clone();
        let _ = tauri::async_runtime::spawn_blocking(move || control.focus_transition(true)).await;
    }
    let result = on_window_thread(&app, move |app| overlay::set_mode(&app, parsed, side.as_deref(), target_hwnd, foreground)).await;
    if let Some(control) = control {
        let _ = tauri::async_runtime::spawn_blocking(move || control.focus_transition(false)).await;
    }
    result
}

/// Pause executor input before taking focus. Explicit release hands foreground
/// back only while Studio owns it, so a later OS focus switch takes precedence.
#[tauri::command]
async fn overlay_focus(app: tauri::AppHandle, active: bool) -> Result<(), String> {
    if !active { return on_window_thread(&app, move |app| overlay::set_interactive(&app, None)).await; }
    let Some(foreground) = overlay::focus_request(&app)? else { return Ok(()); };
    let control = app.state::<Arc<control::ControlState>>().inner().clone();
    let entering = control.clone();
    let paused = tauri::async_runtime::spawn_blocking(move || entering.focus_transition(true)).await;
    let result = match paused {
        Ok(true) => on_window_thread(&app, move |app| overlay::set_interactive(&app, Some(foreground))).await,
        Ok(false) => Err("无法暂停游戏键鼠，浮窗未获取焦点".into()),
        Err(error) => Err(error.to_string()),
    };
    let _ = tauri::async_runtime::spawn_blocking(move || control.focus_transition(false)).await;
    result
}

pub use control::run_headless;

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .setup(|app| {
            let handle = app.handle().clone();
            let control = match control::resolve_root(&handle) {
                Ok(root) => control::ControlState::start(handle.clone(), root),
                Err(error) => control::ControlState::failed(handle.clone(), error),
            };
            app.manage(control.clone());
            hotkey::register(handle.clone(), control);
            let window = app.get_webview_window("main").ok_or_else(|| {
                std::io::Error::new(std::io::ErrorKind::NotFound, "主窗口未创建")
            })?;
            let overlay = Arc::new(overlay::OverlayState::new());
            app.manage(overlay.clone());
            let _ = overlay::apply_initial(&window);
            overlay::start_monitor(handle, window, overlay);
            Ok(())
        })
        .on_window_event(|window, event| {
            if window.label() == "main" && matches!(event, WindowEvent::Focused(false)) {
                overlay::on_blur(window);
            }
        })
        .invoke_handler(tauri::generate_handler![
            control_bootstrap,
            control_call,
            storage_directory,
            set_window_mode,
            overlay_focus
        ])
        .build(tauri::generate_context!())
        .expect("Lumine Play Studio 启动失败")
        .run(|app, event| {
            if let RunEvent::Exit = event {
                overlay::restore_on_exit(app);
                if let Some(control) = app.try_state::<Arc<control::ControlState>>() {
                    control.inner().clone().shutdown(Duration::from_secs(32));
                }
            }
        });
}
