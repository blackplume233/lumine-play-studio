mod clipboard;
mod context;
mod evidence;
mod keys;
mod semantic;
mod state;
mod window;

use std::{collections::BTreeMap, io::{self, BufRead, Write}, sync::{atomic::{AtomicBool, Ordering}, mpsc,
    Arc, Condvar, Mutex, MutexGuard}, thread, time::{Duration, Instant, SystemTime, UNIX_EPOCH}};

use serde_json::{json, Value};
use state::State;

const CHECK_PERIOD: Duration = Duration::from_millis(20);
const EVIDENCE_POLL: Duration = Duration::from_millis(90);

type Result<T, E = Fault> = std::result::Result<T, E>;

#[derive(Clone, Debug)]
struct Fault { code: &'static str, reason: String }

impl Fault {
    fn new(code: &'static str, reason: impl Into<String>) -> Self { Self { code, reason: reason.into() } }
    fn invalid(reason: impl Into<String>) -> Self { Self::new("invalid_argument", reason) }

    fn payload(&self) -> Value {
        json!({"code":self.code,"error":self.reason,"input_sent":false})
    }
}

fn unix_seconds() -> f64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map_or(0.0, |time| time.as_secs_f64())
}

fn id<'a>(record: &'a Value, field: &str) -> Result<&'a str> {
    record[field].as_str().filter(|value| !value.is_empty() && value.len() <= 256)
        .ok_or_else(|| Fault::invalid(format!("{field} 必须是非空的标识符")))
}

fn flag(record: &Value, field: &str, default: bool) -> Result<bool> {
    record.get(field).map_or(Some(default), Value::as_bool).ok_or_else(|| Fault::invalid(format!("{field} 必须是布尔值")))
}

struct Shared {
    state: Mutex<State>,
    changed: Condvar,
    semantic_running: AtomicBool,
    output: mpsc::Sender<Value>,
}

impl Shared {
    fn lock(&self) -> MutexGuard<'_, State> { self.state.lock().unwrap_or_else(|error| error.into_inner()) }

    fn notify(&self) { self.changed.notify_all(); }

    fn wait<'a>(&self, state: MutexGuard<'a, State>, timeout: Duration) -> MutexGuard<'a, State> {
        self.changed.wait_timeout(state, timeout).unwrap_or_else(|error| error.into_inner()).0
    }

    fn close(&self) { self.lock().close(); self.notify(); }

    fn reply(&self, id: &Value, result: Result<Value>) {
        let result = result.unwrap_or_else(|error| error.payload());
        let _ = self.output.send(json!({"type":"result","id":id,"result":result}));
    }

    fn protocol_error(&self, id: &Value, reason: impl Into<String>) {
        let _ = self.output.send(json!({"type":"result","id":id,"error":reason.into()}));
    }
}

fn writer(shared: Arc<Shared>, receiver: mpsc::Receiver<Value>) {
    let stdout = io::stdout();
    let mut output = io::BufWriter::new(stdout.lock());
    for record in receiver {
        if serde_json::to_writer(&mut output, &record).is_err()
            || output.write_all(b"\n").and_then(|_| output.flush()).is_err() {
            shared.close();
            break;
        }
    }
}

fn watchdog(shared: Arc<Shared>) {
    window::use_physical_coordinates();
    loop {
        thread::sleep(CHECK_PERIOD);
        let mut state = shared.lock();
        if state.closed { break; }
        state.watch();
        drop(state);
        shared.notify();
    }
}

fn evidence_worker(shared: Arc<Shared>) {
    let reader = match evidence::Reader::new() {
        Ok(reader) => reader,
        Err(error) => { eprintln!("OBS evidence unavailable: {}", error.reason); return; }
    };
    loop {
        let state = shared.lock();
        if state.closed { break; }
        let source = state.source();
        drop(state);
        if let Some(source) = source {
            if let Some(frame) = reader.fetch(&source.url, source.frame_id) {
                let signature = frame.signature();
                shared.lock().observe_frame(source.revision, frame, signature);
                shared.notify();
            }
        }
        thread::sleep(EVIDENCE_POLL);
    }
}

fn profile(record: &Value) -> Result<window::Profile> {
    let mut profile: window::Profile = serde_json::from_value(record["profile"].clone())
        .map_err(|error| Fault::invalid(format!("游戏预设无效：{error}")))?;
    if profile.executable.is_empty() { return Err(Fault::invalid("executable 不能为空")); }
    if profile.extension_id.is_none() { profile.extension_id = record["extension_id"].as_str().map(str::to_owned); }
    if profile.profile_id.is_none() { profile.profile_id = record["profile_id"].as_str().map(str::to_owned); }
    Ok(profile)
}

fn slice(shared: &Shared, record: &Value) -> Value {
    let mut state = None;
    let result = (|| {
        id(record, "session_id")?;
        let keys = record["keys"].as_array().filter(|keys| keys.len() <= 128)
            .ok_or_else(|| Fault::invalid("keys 必须是按键数组"))?;
        let mut desired = BTreeMap::new();
        for value in keys {
            let name = value.as_str().ok_or_else(|| Fault::invalid("按键不受支持"))?;
            let (key, label) = keys::Key::named(name).ok_or_else(|| Fault::invalid("按键不受支持"))?;
            if key.forbidden() { return Err(Fault::new("forbidden_key", "F12 属于全局急停组合键")); }
            desired.insert(key, label);
        }
        let position = |name| record[name].as_i64().and_then(|n| i32::try_from(n).ok())
            .ok_or_else(|| Fault::invalid(format!("{name} 必须是 32 位有符号整数")));
        let movement = [position("dx")?, position("dy")?, position("wheel")?];
        let state = state.insert(shared.lock());
        state.apply(record, &desired, movement)
    })();
    result.unwrap_or_else(|error| {
        let state = state.get_or_insert_with(|| shared.lock());
        state.rejected_slice(&error)
    })
}

fn dispatch(shared: Arc<Shared>, operation: &str, record: Value) {
    let request = &record["id"];
    if matches!(operation, "ui_click" | "ui_type_text" | "ui_tap_key" | "ui_hold_keys" | "ui_scroll" | "ui_sequence") {
        let sequence = operation == "ui_sequence";
        let started = Instant::now();
        if shared.semantic_running.swap(true, Ordering::AcqRel) {
            let error = Fault::new("busy", "另一个 UI 动作仍在执行");
            shared.reply(request, if sequence { Ok(semantic::sequence_failure(&record, started, error)) } else { Err(error) });
            return;
        }
        let budget = if sequence {
            let registered = shared.lock().register_sequence(&record, started);
            match registered {
                Ok(budget) => Some(budget),
                Err(error) => {
                    shared.semantic_running.store(false, Ordering::Release);
                    shared.reply(request, Ok(semantic::sequence_failure(&record, started, error)));
                    return;
                }
            }
        } else { None };
        let generation = shared.lock().input_generation();
        let operation = operation.to_owned();
        let worker = shared.clone();
        let id = request.clone();
        let asynchronous_id = id.clone();
        let sequence_id = record.get("sequence_id").cloned().unwrap_or(Value::Null);
        if let Err(error) = thread::Builder::new().name("semantic-ui".into()).spawn(move || {
            window::use_physical_coordinates();
            let result = if let Some(budget) = budget {
                let result = semantic::run_sequence(&worker, &record, generation, started, budget)
                    .unwrap_or_else(|error| semantic::sequence_failure(&record, started, error));
                worker.lock().forget_sequence();
                Ok(result)
            } else { semantic::run(&worker, &operation, &record, generation) };
            worker.semantic_running.store(false, Ordering::Release);
            worker.reply(&asynchronous_id, result);
        }) {
            if sequence { shared.lock().forget_sequence(); }
            shared.semantic_running.store(false, Ordering::Release);
            let error = Fault::new("input_rejected", error.to_string());
            shared.reply(&id, if sequence {
                Ok(semantic::sequence_failure(&json!({"sequence_id":sequence_id}), started, error))
            } else { Err(error) });
        }
        return;
    }
    if operation == "focus" {
        let result = shared.lock().focus_target(&record);
        let worker = shared.clone();
        let asynchronous_id = request.clone();
        if let Err(error) = thread::Builder::new().name("focus-request".into()).spawn(move || {
            let result = result.and_then(|target| {
                let focused = target.request_focus()?;
                Ok(json!({"hwnd":target.hwnd,"focused":focused,"requested":true,"native_required":!focused}))
            });
            worker.reply(&asynchronous_id, result);
        }) { shared.reply(request, Err(Fault::new("focus_failed", error.to_string()))); }
        return;
    }
    let result = match operation {
        "windows" => profile(&record).and_then(|profile| window::enumerate(&profile)).map(|windows| json!(windows)),
        "attach" => (|| {
            let session = id(&record, "session_id")?.to_owned();
            let hwnd = record["hwnd"].as_i64().and_then(|hwnd| isize::try_from(hwnd).ok())
                .filter(|hwnd| *hwnd != 0).ok_or_else(|| Fault::invalid("无效 hwnd"))?;
            let mut profile = profile(&record)?;
            let target = window::Target::bind(hwnd, &profile)?;
            let mut context = profile.game_context.take().unwrap_or_default();
            context.validate()?;
            shared.lock().attach(session, target, context)
        })(),
        "set_obs_source" => id(&record, "session_id").and_then(|_| shared.lock().set_source(&record)),
        "grant" => id(&record, "session_id").and_then(|_| shared.lock().grant(&record)),
        "status" => Ok(shared.lock().status()),
        "focus_transition" => shared.lock().focus_transition(&record),
        "stop" => shared.lock().stop(&record),
        "finish" => shared.lock().finish(&record),
        "get_game_context" => shared.lock().context(&record),
        "cancel_ui_sequence" => shared.lock().cancel_sequence(&record),
        "start_motor" | "update_goal" | "pause_motor" | "stop_motor" => shared.lock().motor(operation, &record),
        "begin_execution" => id(&record, "session_id").and_then(|_| shared.lock().begin(&record)),
        "apply_slice" => Ok(slice(&shared, &record)),
        "end_execution" => id(&record, "session_id").and_then(|_| shared.lock().end(&record)),
        _ => { shared.protocol_error(request, format!("未知命令：{operation}")); return; }
    };
    shared.notify();
    shared.reply(request, result);
}

pub(super) fn run() -> std::result::Result<(), String> {
    window::use_physical_coordinates();
    let (output, receiver) = mpsc::channel();
    let shared = Arc::new(Shared { state: Mutex::new(State::new(output.clone())), changed: Condvar::new(),
        semantic_running: AtomicBool::new(false), output });
    let out = shared.clone();
    thread::Builder::new().name("actuator-stdout".into()).spawn(move || writer(out, receiver)).map_err(|error| error.to_string())?;
    let watch = shared.clone();
    let safety = thread::Builder::new().name("input-watchdog".into()).spawn(move || watchdog(watch)).map_err(|error| error.to_string())?;
    let observe = shared.clone();
    thread::Builder::new().name("obs-evidence".into()).spawn(move || evidence_worker(observe)).map_err(|error| error.to_string())?;
    let stdin = io::stdin();
    let mut read_error = None;
    for line in stdin.lock().lines() {
        let line = match line { Ok(line) => line, Err(error) => { read_error = Some(error); break; } };
        if shared.lock().closed { break; }
        if line.trim().is_empty() { continue; }
        let request: Value = match serde_json::from_str(&line) {
            Ok(request) => request,
            Err(error) => { shared.protocol_error(&Value::Null, format!("无效 JSON：{error}")); continue; }
        };
        let Some(operation) = request["op"].as_str().map(str::to_owned) else {
            shared.protocol_error(&request["id"], "请求需要 op 字段"); continue;
        };
        if !matches!(request["id"], Value::String(_) | Value::Number(_)) {
            shared.protocol_error(&Value::Null, "请求需要 id 字段"); continue;
        }
        dispatch(shared.clone(), &operation, request);
    }
    shared.close();
    let _ = safety.join();
    let deadline = Instant::now() + Duration::from_millis(160);
    loop {
        let released = shared.lock().release_shutdown();
        if (released && !shared.semantic_running.load(Ordering::Acquire)) || Instant::now() >= deadline { break; }
        thread::sleep(CHECK_PERIOD);
    }
    read_error.map_or(Ok(()), |error| Err(format!("stdin error: {error}")))
}
