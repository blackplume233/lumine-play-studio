//! Owns the local control service subprocess and its trusted private bearer.
//!
//! The desktop is the trusted UI: it starts `services/control/main.mjs` with a
//! random `LUMINE_UI_TOKEN`, reads the one-line readiness handshake and forwards
//! privileged operations with that private token. Only the external read token
//! from the readiness record is handed to the React webview.

use serde::Serialize;
use serde_json::{json, Value};
use std::collections::VecDeque;
use std::io::{BufRead, BufReader};
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStderr, ChildStdin, ChildStdout, Command, Stdio};
use std::sync::{Arc, Condvar, Mutex};
use std::time::{Duration, Instant};
use tauri::{AppHandle, Emitter, Manager};
use uuid::Uuid;

#[cfg(windows)]
use windows::core::PCWSTR;
#[cfg(windows)]
use windows::Win32::Foundation::{CloseHandle, HANDLE};
#[cfg(windows)]
use windows::Win32::System::JobObjects::{
    AssignProcessToJobObject, CreateJobObjectW, JobObjectExtendedLimitInformation,
    SetInformationJobObject, JOBOBJECT_EXTENDED_LIMIT_INFORMATION,
    JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
};
#[cfg(windows)]
use windows::Win32::System::Threading::{OpenProcess, PROCESS_SET_QUOTA, PROCESS_TERMINATE};

const STARTUP_TIMEOUT: Duration = Duration::from_secs(35);
const CALL_WAIT: Duration = Duration::from_secs(12);
const RPC_TIMEOUT: Duration = Duration::from_secs(240);
const SHORT_RPC_TIMEOUT: Duration = Duration::from_secs(5);
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

/// External read credentials for the webview event/media channels.
#[derive(Clone, Serialize)]
pub struct Bootstrap {
    pub url: String,
    pub token: String,
}

#[derive(Clone)]
struct Ready {
    url: String,
    token: String,
}

struct Process {
    child: Child,
    stdin: Option<ChildStdin>,
}

struct Runtime {
    process: Option<Process>,
    ready: Option<Ready>,
    error: Option<String>,
    stderr: VecDeque<String>,
    shutdown: bool,
}

/// Shared control-service supervisor. One instance per desktop process.
pub struct ControlState {
    app: AppHandle,
    inner: Mutex<Runtime>,
    ready: Condvar,
    ui_token: String,
    root: PathBuf,
    agent: ureq::Agent,
    #[cfg(windows)]
    job: Option<JobHandle>,
}

impl ControlState {
    /// Spawn the service and immediately return; readiness is delivered by the
    /// pump thread so the global hotkey can be registered without waiting.
    pub fn start(app: AppHandle, root: PathBuf) -> Arc<Self> {
        let state = Arc::new(Self {
            app: app.clone(),
            inner: Mutex::new(Runtime {
                process: None,
                ready: None,
                error: None,
                stderr: VecDeque::new(),
                shutdown: false,
            }),
            ready: Condvar::new(),
            ui_token: Uuid::new_v4().to_string(),
            root,
            agent: agent(),
            #[cfg(windows)]
            job: make_job(),
        });
        spawn_control(state.clone(), app);
        state
    }

    /// State for a desktop whose resource root could not be resolved.
    pub fn failed(app: AppHandle, message: String) -> Arc<Self> {
        let state = Arc::new(Self {
            app: app.clone(),
            inner: Mutex::new(Runtime {
                process: None,
                ready: None,
                error: Some(message.clone()),
                stderr: VecDeque::new(),
                shutdown: false,
            }),
            ready: Condvar::new(),
            ui_token: Uuid::new_v4().to_string(),
            root: PathBuf::new(),
            agent: agent(),
            #[cfg(windows)]
            job: None,
        });
        let _ = app.emit(
            "lumine:control-state",
            json!({"state": "failed", "message": message}),
        );
        state
    }

    pub fn wait_ready(&self, timeout: Duration) -> Result<Bootstrap, String> {
        let deadline = Instant::now() + timeout;
        let mut inner = self.inner.lock().map_err(lock_error)?;
        loop {
            if inner.shutdown {
                return Err("控制服务已关闭".to_string());
            }
            if let Some(ready) = &inner.ready {
                return Ok(Bootstrap {
                    url: ready.url.clone(),
                    token: ready.token.clone(),
                });
            }
            if let Some(error) = &inner.error {
                return Err(error.clone());
            }
            let now = Instant::now();
            if now >= deadline {
                return Err("控制服务尚未就绪".to_string());
            }
            let (guard, _) = self
                .ready
                .wait_timeout(inner, deadline - now)
                .map_err(lock_error)?;
            inner = guard;
        }
    }

    /// Raw Control envelope for one operation. Transport failures are reported
    /// as Control failures instead of JS promise rejections so the UI can show
    /// `{ok:false,error:{code,message,input_sent:false}}` uniformly.
    pub fn call(&self, operation: &str, args: Value) -> Value {
        match self.wait_ready(CALL_WAIT) {
            Ok(boot) => {
                let ready = Ready {
                    url: boot.url,
                    token: boot.token,
                };
                self.rpc_ready(&ready, operation, args, RPC_TIMEOUT)
            }
            Err(error) => failure("control_unavailable", &error),
        }
    }

    /// Fence input while the overlay acquires focus, then let the watchdog track foreground normally.
    pub fn focus_transition(&self, active: bool) -> bool {
        let Some(ready) = self.try_ready() else {
            return false;
        };
        let value = self.rpc_ready(&ready, "focus_transition", json!({ "active": active }), Duration::from_secs(3));
        value["ok"] == true && value["result"]["released"] == true
    }

    /// Global Ctrl+F12 stop. Uses a short timeout so a wedged service cannot
    /// block the hotkey thread.
    pub fn stop_execution(&self, reason: &str) -> Result<(), String> {
        let Some(ready) = self.try_ready() else {
            return Err("控制服务尚未就绪".to_string());
        };
        let value = self.rpc_ready(
            &ready,
            "stop_execution",
            json!({ "reason": reason }),
            SHORT_RPC_TIMEOUT,
        );
        if value.get("ok").and_then(Value::as_bool) == Some(true) {
            Ok(())
        } else {
            Err(value
                .pointer("/error/message")
                .and_then(Value::as_str)
                .unwrap_or("停止执行失败")
                .to_string())
        }
    }

    /// Close stdin for graceful shutdown, wait, then terminate the whole tree.
    pub fn shutdown(&self, grace: Duration) {
        let mut child = {
            let Ok(mut inner) = self.inner.lock() else {
                return;
            };
            inner.shutdown = true;
            inner.ready = None;
            match inner.process.take() {
                Some(mut process) => {
                    process.stdin.take();
                    Some(process.child)
                }
                None => None,
            }
        };
        self.ready.notify_all();
        if let Some(child) = child.as_mut() {
            let deadline = Instant::now() + grace;
            loop {
                match child.try_wait() {
                    Ok(Some(_)) => break,
                    Ok(None) if Instant::now() < deadline => {
                        std::thread::sleep(Duration::from_millis(80));
                    }
                    _ => {
                        terminate_tree(child);
                        break;
                    }
                }
            }
            let _ = child.kill();
            let _ = child.wait();
        }
    }

    fn try_ready(&self) -> Option<Ready> {
        let inner = self.inner.lock().ok()?;
        if inner.shutdown {
            return None;
        }
        inner.ready.clone()
    }

    fn rpc_ready(&self, ready: &Ready, operation: &str, args: Value, timeout: Duration) -> Value {
        let url = format!("{}/rpc", ready.url.trim_end_matches('/'));
        let request = self
            .agent
            .post(&url)
            .config()
            .timeout_global(Some(timeout))
            .http_status_as_error(false)
            .build();
        let body = json!({"operation": operation, "args": args});
        match request
            .header("Authorization", format!("Bearer {}", self.ui_token))
            .send_json(&body)
        {
            Ok(mut response) => {
                let status = response.status();
                let text = response.body_mut().read_to_string().unwrap_or_default();
                match serde_json::from_str::<Value>(&text) {
                    Ok(value) if value.is_object() => value,
                    _ => failure(
                        "control_protocol",
                        &format!(
                            "控制服务返回无效响应（HTTP {status}）：{}",
                            truncate(&text, 400)
                        ),
                    ),
                }
            }
            Err(error) => failure("control_unavailable", &format!("无法连接控制服务：{error}")),
        }
    }

    fn mark_ready(&self, url: String, token: String) {
        {
            let Ok(mut inner) = self.inner.lock() else {
                return;
            };
            if inner.shutdown {
                return;
            }
            if inner.error.is_some() {
                return;
            }
            inner.ready = Some(Ready {
                url: url.clone(),
                token,
            });
        }
        self.ready.notify_all();
        let _ = self.app.emit(
            "lumine:control-state",
            json!({"state": "ready", "url": url}),
        );
    }

    fn mark_offline(&self) {
        let message = {
            let Ok(mut inner) = self.inner.lock() else {
                return;
            };
            inner.ready = None;
            if inner.shutdown {
                None
            } else {
                let message = inner
                    .error
                    .clone()
                    .unwrap_or_else(|| "控制服务已断开".to_string());
                inner.error = Some(message.clone());
                Some(message)
            }
        };
        self.ready.notify_all();
        if let Some(message) = message {
            let _ = self.app.emit(
                "lumine:control-state",
                json!({"state": "offline", "message": message}),
            );
        }
    }

    fn fail(&self, message: &str) {
        let message = {
            let Ok(mut inner) = self.inner.lock() else {
                return;
            };
            if inner.shutdown || inner.ready.is_some() {
                return;
            }
            let message = describe(&inner, message);
            if inner.error.is_none() {
                inner.error = Some(message.clone());
            }
            inner.error.clone().unwrap_or(message)
        };
        self.ready.notify_all();
        let _ = self.app.emit(
            "lumine:control-state",
            json!({"state": "failed", "message": message}),
        );
    }

    fn fail_if_starting(&self, message: &str) {
        let killed = {
            let Ok(mut inner) = self.inner.lock() else {
                return;
            };
            if inner.shutdown || inner.ready.is_some() {
                return;
            }
            if inner.error.is_none() {
                let described = describe(&inner, message);
                inner.error = Some(described);
            }
            if let Some(process) = inner.process.as_mut() {
                let _ = process.child.kill();
                true
            } else {
                false
            }
        };
        if killed {
            self.mark_offline();
        } else {
            self.ready.notify_all();
        }
    }
}

fn spawn_control(state: Arc<ControlState>, app: AppHandle) {
    std::thread::spawn(move || {
        let root = state.root.clone();
        let node = node_path(&root);
        let script = root.join("services").join("control").join("main.mjs");
        let mut command = Command::new(&node);
        command
            .arg(&script)
            .current_dir(&root)
            .env_remove("LUMINE_UI_TOKEN")
            .env("LUMINE_UI_TOKEN", &state.ui_token)
            .env("LUMINE_CONTROL_PARENT", "1")
            .env("LUMINE_STUDIO_ROOT", &root)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            command.creation_flags(CREATE_NO_WINDOW);
        }
        if let Some(data) = data_dir(&app) {
            if std::fs::create_dir_all(&data).is_ok() {
                command.env("LUMINE_STUDIO_DATA", data);
            }
        }
        let mut child = match command.spawn() {
            Ok(child) => child,
            Err(error) => {
                state.fail(&format!(
                    "无法启动控制服务 {}：{error}",
                    script.display()
                ));
                return;
            }
        };
        #[cfg(windows)]
        if let Some(job) = &state.job {
            assign_job(job, &child);
        }
        let stdout = child.stdout.take();
        let stderr = child.stderr.take();
        let stdin = child.stdin.take();
        {
            let Ok(mut inner) = state.inner.lock() else {
                let _ = child.kill();
                return;
            };
            if inner.shutdown {
                let _ = child.kill();
                return;
            }
            inner.process = Some(Process { child, stdin });
        }
        if let Some(stdout) = stdout {
            let pump = state.clone();
            std::thread::spawn(move || pump_stdout(pump, stdout));
        }
        if let Some(stderr) = stderr {
            let pump = state.clone();
            std::thread::spawn(move || pump_stderr(pump, stderr));
        }
        let timer = state.clone();
        std::thread::spawn(move || {
            std::thread::sleep(STARTUP_TIMEOUT);
            timer.fail_if_starting("控制服务启动超时，已终止托管子进程");
        });
        let _ = app.emit("lumine:control-state", json!({"state": "starting"}));
    });
}

fn pump_stdout(state: Arc<ControlState>, stdout: ChildStdout) {
    let mut reader = BufReader::new(stdout);
    let mut line = String::new();
    loop {
        line.clear();
        match reader.read_line(&mut line) {
            Ok(0) | Err(_) => break,
            Ok(_) => {
                let trimmed = line.trim();
                if trimmed.is_empty() || state.try_ready().is_some() {
                    continue;
                }
                if let Ok(value) = serde_json::from_str::<Value>(trimmed) {
                    if let (Some(url), Some(token)) = (
                        value.get("url").and_then(Value::as_str),
                        value.get("token").and_then(Value::as_str),
                    ) {
                        state.mark_ready(url.to_string(), token.to_string());
                    }
                }
            }
        }
    }
    state.mark_offline();
}

fn pump_stderr(state: Arc<ControlState>, stderr: ChildStderr) {
    let reader = BufReader::new(stderr);
    for line in reader.lines().map_while(Result::ok) {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let Ok(mut inner) = state.inner.lock() else {
            return;
        };
        if inner.stderr.len() >= 40 {
            inner.stderr.pop_front();
        }
        inner.stderr.push_back(truncate(trimmed, 500));
    }
}

fn describe(inner: &Runtime, message: &str) -> String {
    match inner.stderr.back() {
        Some(line) => format!("{message}（{line}）"),
        None => message.to_string(),
    }
}

fn failure(code: &str, message: &str) -> Value {
    json!({
        "ok": false,
        "error": {
            "code": code,
            "message": message,
            "input_sent": false
        }
    })
}

fn truncate(value: &str, limit: usize) -> String {
    if value.chars().count() <= limit {
        value.to_string()
    } else {
        value.chars().take(limit).collect()
    }
}

fn lock_error<T>(_: T) -> String {
    "控制服务状态锁已损坏".to_string()
}

fn agent() -> ureq::Agent {
    ureq::Agent::config_builder()
        .timeout_global(Some(RPC_TIMEOUT))
        .http_status_as_error(false)
        .build()
        .into()
}

fn data_dir_preference(app: &AppHandle) -> Result<PathBuf, String> {
    app.path().app_local_data_dir().map(|dir| dir.join("storage-directory.txt"))
        .map_err(|error| error.to_string())
}

pub(crate) fn storage_directory(app: &AppHandle, directory: Option<String>) -> Result<String, String> {
    let Some(directory) = directory else {
        return data_dir(app).map(|path| path.to_string_lossy().into_owned())
            .ok_or_else(|| "无法确定 Studio 数据目录".to_owned());
    };
    let directory = PathBuf::from(directory.trim());
    if !directory.is_absolute() {
        return Err("请输入绝对目录，例如 F:\\LuminePlayStudio".into());
    }
    std::fs::create_dir_all(&directory).map_err(|error| format!("无法创建数据目录：{error}"))?;
    let preference = data_dir_preference(app)?;
    if let Some(current) = data_dir(app) {
        let source = current.join("control-settings.json");
        let target = directory.join("control-settings.json");
        if source.is_file() && !target.exists() {
            std::fs::copy(source, target).map_err(|error| format!("无法复制控制设置：{error}"))?;
        }
    }
    std::fs::create_dir_all(preference.parent().expect("preference has a directory"))
        .map_err(|error| error.to_string())?;
    let path = directory.to_string_lossy().into_owned();
    std::fs::write(preference, &path).map_err(|error| error.to_string())?;
    Ok(path)
}

fn data_dir(app: &AppHandle) -> Option<PathBuf> {
    if let Some(path) = data_dir_preference(app).ok().and_then(|file| std::fs::read_to_string(file).ok()) {
        let path = PathBuf::from(path.trim());
        if path.is_absolute() {
            return Some(path);
        }
    }
    if let Some(data) = std::env::var_os("LUMINE_STUDIO_DATA").filter(|value| !value.is_empty()) {
        return Some(PathBuf::from(data));
    }
    if let Ok(home) = app.path().home_dir() {
        return Some(home.join(".lumine-play-studio"));
    }
    app.path()
        .local_data_dir()
        .ok()
        .map(|path| path.join("LuminePlayStudio"))
}

fn node_path(root: &Path) -> PathBuf {
    let bundled = root.join("runtime").join("node.exe");
    if bundled.is_file() {
        bundled
    } else {
        PathBuf::from("node.exe")
    }
}

pub fn run_headless() -> Result<std::process::ExitStatus, String> {
    let data = std::env::var_os("LUMINE_STUDIO_DATA")
        .filter(|value| !value.is_empty())
        .map(PathBuf::from)
        .filter(|path| path.is_absolute())
        .ok_or("--headless 需要通过 LUMINE_STUDIO_DATA 指定绝对数据目录")?;
    let root = find_root(None)?;
    let mut command = Command::new(node_path(&root));
    command.arg(root.join("services/control/main.mjs"))
        .current_dir(&root)
        .env_remove("LUMINE_UI_TOKEN")
        .env("LUMINE_CONTROL_PARENT", "1")
        .env("LUMINE_STUDIO_ROOT", &root)
        .env("LUMINE_STUDIO_DATA", data);
    #[cfg(windows)]
    use std::os::windows::process::CommandExt;
    #[cfg(windows)]
    command.creation_flags(CREATE_NO_WINDOW);
    let mut child = command.spawn().map_err(|error| format!("无法启动无头 Control：{error}"))?;
    #[cfg(windows)]
    let _job = make_job().inspect(|job| assign_job(job, &child));
    child.wait().map_err(|error| format!("等待无头 Control 退出失败：{error}"))
}

/// Resolve the repository root in development and the Tauri resource root in a
/// packaged install. `LUMINE_STUDIO_ROOT` is the explicit override.
pub fn resolve_root(app: &AppHandle) -> Result<PathBuf, String> {
    find_root(app.path().resource_dir().ok())
}

fn find_root(resource: Option<PathBuf>) -> Result<PathBuf, String> {
    let mut candidates = Vec::new();
    if let Some(root) = std::env::var_os("LUMINE_STUDIO_ROOT") {
        candidates.push(PathBuf::from(root));
    }
    // A release launched from this checkout must load the corresponding Control source.
    let build_root = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
    if let Ok(exe) = std::env::current_exe() {
        if let (Ok(bin), Ok(release)) = (exe.canonicalize(), build_root.join("target/release").canonicalize()) {
            if bin.parent() == Some(release.as_path()) {
                candidates.push(build_root.join("../.."));
            }
        }
    }
    #[cfg(debug_assertions)]
    candidates.push(
        PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("..")
            .join(".."),
    );
    if let Some(resource) = resource {
        candidates.push(resource);
    }
    if let Ok(exe) = std::env::current_exe() {
        if let Some(dir) = exe.parent() {
            candidates.push(dir.to_path_buf());
        }
    }
    if let Ok(cwd) = std::env::current_dir() {
        candidates.push(cwd);
    }
    for candidate in candidates {
        if candidate
            .join("services")
            .join("control")
            .join("main.mjs")
            .is_file()
        {
            return Ok(candidate);
        }
    }
    Err("无法定位产品资源根目录（需要 services/control/main.mjs）".to_string())
}

#[cfg(windows)]
fn terminate_tree(child: &Child) {
    use std::os::windows::process::CommandExt;
    let mut command = Command::new("taskkill");
    let pid = child.id().to_string();
    command
        .args(["/PID", pid.as_str(), "/T", "/F"])
        .creation_flags(CREATE_NO_WINDOW)
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    let _ = command.status();
}

#[cfg(not(windows))]
fn terminate_tree(child: &Child) {
    let _ = child.id();
}

#[cfg(windows)]
struct JobHandle(HANDLE);

#[cfg(windows)]
unsafe impl Send for JobHandle {}

#[cfg(windows)]
unsafe impl Sync for JobHandle {}

#[cfg(windows)]
impl Drop for JobHandle {
    fn drop(&mut self) {
        unsafe {
            let _ = CloseHandle(self.0);
        }
    }
}

#[cfg(windows)]
fn make_job() -> Option<JobHandle> {
    unsafe {
        let job = CreateJobObjectW(None, PCWSTR::null()).ok()?;
        let mut info = JOBOBJECT_EXTENDED_LIMIT_INFORMATION::default();
        info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
        let configured = SetInformationJobObject(
            job,
            JobObjectExtendedLimitInformation,
            &info as *const _ as *const core::ffi::c_void,
            std::mem::size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
        );
        if configured.is_err() {
            let _ = CloseHandle(job);
            return None;
        }
        Some(JobHandle(job))
    }
}

#[cfg(windows)]
fn assign_job(job: &JobHandle, child: &Child) {
    unsafe {
        let Ok(process) = OpenProcess(PROCESS_SET_QUOTA | PROCESS_TERMINATE, false, child.id())
        else {
            return;
        };
        let _ = AssignProcessToJobObject(job.0, process);
        let _ = CloseHandle(process);
    }
}
