use std::{collections::{BTreeMap, BTreeSet}, sync::{mpsc::Sender, Arc}, time::{Duration, Instant}};

use serde::Serialize;
use serde_json::{json, Value};

use super::{context::{self, Mode, Runtime, StaticContext}, evidence::Frame,
    keys::{Held, Key}, window::{self, Geometry, PointerCheck, Target}, flag, id, Fault, Result};

const ONCE_ARM: Duration = Duration::from_secs(30);
const ONCE_MAX_MS: u64 = 3_600_000;
const SLICE_TIMEOUT: Duration = Duration::from_millis(250);
const BRIDGE_GRACE: Duration = Duration::from_millis(66);
const COLD_IDLE_STEPS: usize = 20;
const ACTIVE_IDLE_STEPS: usize = 4;
const VISIBLE_UI_IDLE_STEPS: usize = 2;
const RELEASE_FAILED: &str = "系统没有释放全部输入";

#[derive(Clone, Copy, Serialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
enum GrantMode { Once, Delegate }

struct Grant {
    id: String,
    mode: GrantMode,
    duration_ms: Option<u64>,
    arm_until: Option<Instant>,
    expires: Option<Instant>,
    armed_at: f64,
    activated_at: Option<f64>,
    admitted: Option<String>,
}

impl Grant {
    fn new(id: String, mode: GrantMode, duration: &Value, now: Instant, armed_at: f64) -> Result<Self> {
        let duration_ms = if mode == GrantMode::Once {
            Some(match duration {
                Value::Null => 30_000,
                value => value.as_f64().map(|n| n as u64).filter(|n| (100..=ONCE_MAX_MS).contains(n))
                    .ok_or_else(|| Fault::invalid("单次授权时限必须在 100 到 3600000 毫秒之间"))?,
            })
        } else { None };
        Ok(Self { id, mode, duration_ms, arm_until: duration_ms.map(|_| now + ONCE_ARM),
            expires: None, armed_at, activated_at: None, admitted: None })
    }

    fn active(&self) -> bool { self.activated_at.is_some() }

    fn expired(&self, now: Instant) -> bool { self.expires.is_some_and(|expires| now >= expires) }

    fn snapshot(&self, session_id: Option<&str>, now: Instant) -> Value {
        let active = self.active();
        json!({"id":self.id,"session_id":session_id,"mode":self.mode,"duration_ms":self.duration_ms,
            "state":if active { "active" } else { "pending" },"armed_at":self.armed_at,
            "activated_at":self.activated_at,"pending":!active,"active":active,"admitted":self.admitted.is_some(),
            "admitted_request":self.admitted,"remaining_ms":self.expires.filter(|_| active).map(|expires| expires.saturating_duration_since(now).as_millis() as u64),
            "arm_remaining_ms":self.arm_until.filter(|_| !active).map(|until| until.saturating_duration_since(now).as_millis() as u64)})
    }
}

#[derive(Default)]
struct InputArbiter {
    motor: Option<String>,
    semantic: Option<u64>,
    parked: bool,
    revision: u64,
}

impl InputArbiter {
    fn snapshot(&self) -> Value {
        let (owner, lease) = if let Some(semantic) = self.semantic { ("semantic_ui", json!(semantic.to_string())) }
            else if let Some(motor) = self.motor.as_ref().filter(|_| !self.parked) { ("motor", json!(motor)) }
            else { ("idle", Value::Null) };
        json!({"owner":owner,"lease_id":lease,"revision":self.revision,"motor":self.motor,
            "semantic":self.semantic.map(|id| id.to_string()),"parked":self.parked})
    }

    fn begin_motor(&mut self, request: &str) -> Result<()> {
        if self.motor.is_some() || self.semantic.is_some() { return Err(Fault::new("busy", "另一个输入事务仍在执行")); }
        self.motor = Some(request.into());
        self.revision += 1;
        Ok(())
    }

    fn writable(&self, id: &str) -> Result<()> {
        if self.semantic.is_some() { return Err(Fault::new("lease_changed", "语义操作已接管输入租约")); }
        if self.parked { return Err(Fault::new("motor_paused", "连续执行已暂停")); }
        if self.motor.as_deref() != Some(id) { return Err(Fault::new("lease_changed", "输入租约已撤销")); }
        Ok(())
    }

    fn park(&mut self, park: bool) {
        if self.parked != park { self.parked = park; self.revision += 1; }
    }

    fn end_motor(&mut self) {
        self.motor = None;
        self.parked = false;
        self.revision += 1;
    }

    fn begin_semantic(&mut self) -> u64 {
        self.revision += 1;
        self.semantic = Some(self.revision);
        self.revision
    }

    fn end_semantic(&mut self) {
        self.semantic = None;
        self.revision += 1;
    }

    fn revoke(&mut self) { self.end_motor(); self.semantic = None; }
}

#[derive(Default)]
struct Motor {
    id: Option<String>,
    allow_ui: bool,
    pauses: BTreeSet<&'static str>,
    stop_reason: Option<String>,
    signature: Option<[u8; 144]>,
    static_frames: usize,
    idle_steps: usize,
    activity_seen: bool,
    stalled: bool,
    last_motion: Option<Instant>,
}

impl Motor {
    fn snapshot(&self) -> Value {
        let state = if self.id.is_none() { "stopped" } else if self.pauses.is_empty() { "running" } else { "paused" };
        json!({"state":state,"request_id":self.id,"pause_reasons":self.pauses,"stop_reason":self.stop_reason})
    }

    fn stop(&mut self, reason: &str) -> Option<String> {
        let id = self.id.take()?;
        *self = Self { stop_reason: Some(reason.into()), ..Default::default() };
        Some(id)
    }

    fn sample(&mut self, signature: [u8; 144]) -> bool {
        let fixed = self.signature.is_some_and(|previous| previous.iter().zip(signature)
            .map(|(&a, b)| u32::from(a.abs_diff(b))).sum::<u32>() <= 144);
        self.signature = Some(signature);
        let moving = self.id.is_some() && self.pauses.is_empty() && self.last_motion.is_some_and(|time| time.elapsed() < Duration::from_millis(600));
        self.static_frames = if moving && fixed { self.static_frames + 1 } else { 0 };
        if moving && !fixed { self.stalled = false; }
        if self.static_frames == 3 && !self.stalled { self.stalled = true; true } else { false }
    }

    fn step(&mut self, idle: bool, visible_ui: bool) -> bool {
        self.activity_seen |= !idle;
        self.idle_steps = if idle { self.idle_steps + 1 } else { 0 };
        let limit = if visible_ui { VISIBLE_UI_IDLE_STEPS }
            else if self.activity_seen { ACTIVE_IDLE_STEPS } else { COLD_IDLE_STEPS };
        if self.idle_steps == limit && !self.stalled { self.stalled = true; true } else { false }
    }
}

#[derive(Clone, Copy)]
struct Bridge {
    lease_revision: u64,
    world_epoch: u64,
    goal_epoch: u64,
    expires: Instant,
}

impl Bridge {
    fn live(&self, lease_revision: u64, world_epoch: u64, goal_epoch: u64, now: Instant) -> bool {
        now < self.expires && self.lease_revision == lease_revision
            && self.world_epoch == world_epoch && self.goal_epoch == goal_epoch
    }
}

struct TimedHold {
    deadline: Instant,
    world_epoch: u64,
    lease_revision: u64,
    released_at: Option<Instant>,
}

struct Sequence {
    id: uuid::Uuid,
    session: String,
    generation: u64,
    deadline: Instant,
    lease: Option<u64>,
    epoch: Option<u64>,
    stop: Option<Fault>,
    released: bool,
    input_finished: bool,
    cursor_unlocking: bool,
}

impl Sequence {
    fn check(&self, now: Instant, epoch: u64) -> Result<()> {
        if let Some(error) = &self.stop { return Err(error.clone()); }
        if self.epoch.is_some_and(|expected| epoch != expected) {
            return Err(Fault::new("stale_world_epoch", "游戏状态已变化，请重新观察"));
        }
        if now >= self.deadline { return Err(Fault::new("sequence_timeout", "动作序列已达到时限")); }
        Ok(())
    }
}

#[derive(Clone, Copy)]
struct BridgeRequest {
    requested: bool,
    continuous: bool,
    complete: bool,
    current: bool,
    environment: bool,
    movement_held: bool,
}

impl BridgeRequest {
    fn continues(self) -> bool {
        self.requested && self.continuous && !self.complete && self.current
            && self.environment && self.movement_held
    }
}

struct Execution {
    id: String,
    motor: Option<String>,
    diagnostic: bool,
    lease_revision: u64,
    world_epoch: u64,
    goal_epoch: u64,
    last_slice: Instant,
}

#[derive(Clone)]
pub(super) struct SemGuard {
    pub session: String,
    pub grant_id: String,
    pub lease: u64,
    pub bbox: Geometry,
    pub source_revision: u64,
    pub motor: Option<String>,
    world_epoch: Option<u64>,
    pub deadline: Option<Instant>,
}

pub(super) struct SemContext {
    pub policy: Arc<StaticContext>,
    pub geometry: Option<Geometry>,
    pub mode: Mode,
    pub visible: bool,
    pub generation: u64,
}

pub(super) struct Source {
    pub url: Arc<str>,
    pub revision: u64,
    pub frame_id: u64,
}

pub(super) struct State {
    events: Sender<Value>,
    pub closed: bool,
    session: Option<String>,
    target: Option<Target>,
    origin: Instant,
    grant: Option<Grant>,
    suspended: Option<Grant>,
    held: Held,
    bridge: Option<Bridge>,
    timed_hold: Option<TimedHold>,
    sequence: Option<Sequence>,
    arbiter: InputArbiter,
    motor: Motor,
    execution: Option<Execution>,
    generation: u64,
    world_epoch: u64,
    hard_epoch: u64,
    focused: bool,
    focus_transition: Option<Instant>,
    hotkey: bool,
    policy: Arc<StaticContext>,
    context: Runtime,
    ui_cursor_exact: Option<[f64; 2]>,
    source_url: Option<Arc<str>>,
    source_revision: u64,
    evidence_after: f64,
    frame: Option<Arc<Frame>>,
}

impl State {
    pub fn new(events: Sender<Value>) -> Self {
        // Give epochs from a new actuator a different namespace while keeping
        // them exact JavaScript integers throughout the session.
        let world_epoch = (uuid::Uuid::new_v4().as_u128() >> 80) as u64;
        Self { events, closed: false, session: None, target: None, origin: Instant::now(), grant: None, suspended: None,
            held: Held::default(), bridge: None, timed_hold: None, arbiter: InputArbiter::default(), motor: Motor::default(), execution: None,
            sequence: None,
            generation: 0, world_epoch, hard_epoch: world_epoch, focused: false, focus_transition: None, hotkey: false,
            policy: Arc::default(), context: Runtime::default(), ui_cursor_exact: None,
            source_url: None, source_revision: 0, evidence_after: 0.0, frame: None }
    }

    pub fn elapsed(&self) -> f64 {
        (self.origin.elapsed().as_secs_f64() * 10000.0).round() / 10000.0
    }

    pub fn emit(&self, kind: &str, mut fields: Value) {
        fields["type"] = json!(kind);
        fields["elapsed"] = json!(self.elapsed());
        if fields.get("session_id").is_none() { fields["session_id"] = json!(self.session); }
        let _ = self.events.send(fields);
    }

    fn world(&mut self, event: &str, reason: &str, frame_id: Option<u64>) {
        if !self.clear_bridge() { self.revoke(RELEASE_FAILED, "revoked"); }
        self.world_epoch += 1;
        // Soft frame deltas keep motor slices responsive for updates; only hard world transitions advance hard_epoch.
        if !(event == "motor_stalled" && reason == "local_frame_delta") {
            self.hard_epoch = self.world_epoch;
        }
        self.emit("game_event", json!({"event":event,"reason":reason,"world_epoch":self.world_epoch,
            "interaction_mode":self.context.mode,"motor":self.motor.snapshot(),"frame_id":frame_id}));
    }

    fn invalidate_evidence(&mut self) {
        self.frame = None;
        self.source_revision += 1;
        self.evidence_after = super::unix_seconds();
    }

    fn clear_bridge(&mut self) -> bool {
        if self.bridge.take().is_none() { return true; }
        self.held.release()
    }

    fn expire_bridge(&mut self, now: Instant) -> Result<()> {
        let stale = self.bridge.as_ref().is_some_and(|bridge| !bridge.live(
            self.arbiter.revision, self.world_epoch, self.context.goal.goal_epoch, now));
        if !stale { return Ok(()); }
        if self.clear_bridge() { Ok(()) } else {
            self.revoke(RELEASE_FAILED, "revoked");
            Err(Fault::new("input_rejected", RELEASE_FAILED))
        }
    }

    fn bridge_environment(&self, motor: &str) -> bool {
        !self.closed && self.arbiter.writable(motor).is_ok()
            && self.grant.as_ref().is_some_and(|grant| grant.active() && !grant.expired(Instant::now()))
            && self.target.as_ref().is_some_and(|target| target.foreground() && target.identity_valid() && target.integrity_ready())
            && self.context.geometry.is_some() && !window::takeover_pressed()
    }

    fn motor_event(&self, motor_id: &str) {
        let mut event = self.motor.snapshot();
        event["motor_id"] = json!(motor_id);
        self.emit("motor", event);
    }

    fn revoke(&mut self, reason: &str, status: &str) -> bool {
        self.bridge = None;
        self.timed_hold = None;
        self.ui_cursor_exact = None;
        let current = self.grant.take().or_else(|| self.suspended.take());
        self.suspended = None;
        self.generation += 1;
        let execution = self.execution.take();
        let stopped = self.motor.stop(reason);
        let semantic_lease = self.arbiter.semantic;
        self.arbiter.revoke();
        let released = self.held.release();
        if let Some(sequence) = self.sequence.as_mut().filter(|sequence|
            semantic_lease.is_some() && sequence.lease == semantic_lease && !sequence.input_finished) {
            sequence.stop.get_or_insert_with(|| if reason == "游戏窗口失去前台焦点" { focus_lost() }
                else { Fault::new("revoked", reason) });
            sequence.released = released;
        }
        if let Some(id) = stopped { self.motor_event(&id); }
        if status == "suspended" || reason == "游戏窗口失去前台焦点" {
            self.focused = false;
            self.context.mode = Mode::Unknown;
            self.context.visible = false;
            self.context.pos_fraction = None;
            self.invalidate_evidence();
            self.world("world_epoch_changed", "focus_lost", None);
        }
        if let Some(grant) = current {
            let suspend = status == "suspended" && grant.mode == GrantMode::Delegate && released;
            let status = if status == "suspended" && !suspend { "revoked" } else { status };
            self.emit("grant", json!({"state":status,"grant_id":grant.id,"mode":grant.mode,
                "expired":status == "expired","consumed":status == "consumed","reason":reason}));
            if (grant.active() && status != "consumed") || !released {
                self.emit("handoff", json!({"granted":false,"reason":reason,"released":released,
                    "grant_id":grant.id,"mode":grant.mode,"expired":status == "expired","consumed":status == "consumed"}));
            }
            if suspend { self.suspended = Some(grant); }
            self.idle(execution.as_ref().map(|state| state.id.as_str()));
        } else if execution.is_some() || !released {
            self.idle(execution.as_ref().map(|state| state.id.as_str()));
        }
        released
    }

    fn idle(&self, execution: Option<&str>) {
        self.emit("telemetry", json!({"state":"idle","request_id":execution,"keys":[],"held":self.held.names(),
            "dx":0,"dy":0,"wheel":0,"accepted":false,"input_sent":false}));
    }

    fn release_or_revoke(&mut self) -> Result<()> {
        self.bridge = None;
        if self.held.release() { return Ok(()); }
        self.revoke(RELEASE_FAILED, "revoked");
        Err(Fault::new("input_rejected", RELEASE_FAILED))
    }

    pub fn close(&mut self) {
        if !self.closed {
            self.closed = true;
            self.revoke("输入执行器已关闭", "revoked");
        }
    }

    pub fn release_shutdown(&mut self) -> bool { self.held.release() }

    pub fn watch(&mut self) {
        let focused = self.target.as_ref().is_some_and(Target::foreground);
        let has_grant = self.grant.is_some() || self.suspended.is_some();
        let identity_valid = !has_grant || focused || self.target.as_ref().is_some_and(Target::identity_valid);
        let integrity_ready = self.target.as_ref().is_some_and(Target::integrity_ready);
        self.watch_at(Instant::now(), window::takeover_pressed(), focused, identity_valid, integrity_ready);
    }

    fn watch_at(&mut self, now: Instant, hotkey: bool, focused: bool, identity_valid: bool, integrity_ready: bool) {
        let old_hotkey = self.hotkey;
        if self.focus_transition.is_some_and(|until| now >= until) { self.focus_transition = None; }
        self.hotkey = hotkey;
        let has_grant = self.grant.is_some() || self.suspended.is_some();
        if self.hotkey && !old_hotkey && has_grant {
            self.revoke("玩家按 Ctrl+F12 接管", "revoked");
        } else if has_grant && !identity_valid {
            self.revoke("目标窗口已关闭或身份已变化", "revoked");
        } else if has_grant && !integrity_ready {
            self.revoke("无法确认游戏进程与执行器的输入权限匹配", "revoked");
        } else if self.grant.as_ref().is_some_and(|g| g.expired(now)
            || (!g.active() && g.arm_until.is_some_and(|until| now >= until))) {
            self.revoke("授权已过期（时限已到）", "expired");
        } else if self.grant.as_ref().is_some_and(Grant::active) && !focused {
            self.revoke("游戏窗口失去前台焦点", "suspended");
        } else if (self.suspended.is_some() || self.grant.as_ref().is_some_and(|grant| !grant.active()))
            && focused && self.focus_transition.is_none() && !self.hotkey && self.held.empty() {
            let elapsed = self.elapsed();
            let mut grant = self.grant.take().or_else(|| self.suspended.take()).unwrap();
            grant.activated_at = Some(elapsed);
            grant.admitted = None;
            grant.expires = grant.duration_ms.map(|duration| now + Duration::from_millis(duration));
            let fields = json!({"grant_id":grant.id,"mode":grant.mode,"duration_ms":grant.duration_ms});
            self.grant = Some(grant);
            let mut active = fields.clone();
            active["state"] = json!("active");
            active["expired"] = json!(false);
            active["consumed"] = json!(false);
            self.emit("grant", active);
            let mut handoff = fields;
            handoff["granted"] = json!(true);
            handoff["reason"] = json!("玩家授权并切回游戏");
            self.emit("handoff", handoff);
        }
        let _ = self.expire_bridge(now);
        if self.timed_hold.as_ref().is_some_and(|hold| hold.released_at.is_none()
            && (now >= hold.deadline || self.world_epoch != hold.world_epoch || self.arbiter.revision != hold.lease_revision)) {
            let _ = self.release_timed_hold();
        }
        if !self.held.empty() {
            if !self.grant.as_ref().is_some_and(Grant::active) { let _ = self.held.release(); }
            else if self.arbiter.semantic.is_none() && self.execution.as_ref().is_some_and(|run| now.saturating_duration_since(run.last_slice) >= SLICE_TIMEOUT) {
                if self.release_or_revoke().is_ok() {
                    let execution = self.execution.take().unwrap();
                    if let Some(id) = self.motor.stop("slice_timeout") { self.motor_event(&id); }
                    self.arbiter.end_motor();
                    if self.grant.as_ref().is_some_and(|grant| grant.mode == GrantMode::Once) {
                        self.revoke("一次性授权已用尽", "consumed");
                    }
                    self.idle(Some(&execution.id));
                }
            }
        }
        if !focused {
            if self.focused {
                self.context.mode = Mode::Unknown;
                self.context.visible = false;
                self.context.pos_fraction = None;
                self.invalidate_evidence();
                self.world("world_epoch_changed", "focus_lost", None);
            }
        } else { self.observe_window(); }
        self.focused = focused;
        self.watch_sequence(now);
    }

    fn observe_window(&mut self) {
        let geometry = self.target.as_ref().and_then(Target::geometry);
        let frame_id = self.frame.as_ref().map(|frame| frame.meta.frame_id);
        if self.context.geometry.is_some() && self.context.geometry != geometry {
            // A geometry change always invalidates the coordinates prepared for this lease.
            if let Some(sequence) = self.sequence.as_ref().filter(|sequence| self.arbiter.semantic.is_some()
                && sequence.lease == self.arbiter.semantic) {
                if !sequence.input_finished {
                    self.interrupt_sequence(Fault::new("stale_world_epoch", "客户区已变化，请重新观察"));
                }
            } else {
                let _ = self.release_or_revoke();
            }
            self.invalidate_evidence();
            self.world("world_epoch_changed", "window_geometry_changed", frame_id);
        }
        self.context.geometry = geometry;
        #[cfg(test)]
        if self.target.as_ref().is_some_and(Target::is_mock) { return; }
        let Some((visible, fraction)) = geometry.and_then(window::cursor) else { return; };
        let previously_visible = self.context.visible;
        self.context.visible = visible;
        self.context.pos_fraction = if let (Some(geom), Some([ex, ey]), Some([fx, fy])) = (geometry, self.ui_cursor_exact, fraction) {
            let [w, h] = geom.size();
            if visible && ((fx - ex) * f64::from(w)).abs() <= 1.5 && ((fy - ey) * f64::from(h)).abs() <= 1.5 {
                Some([ex, ey])
            } else {
                self.ui_cursor_exact = None;
                Some([fx, fy])
            }
        } else {
            self.ui_cursor_exact = None;
            fraction
        };
        if self.arbiter.semantic.is_some() && !self.sequence.as_ref().is_some_and(|sequence|
            sequence.lease == self.arbiter.semantic && !sequence.cursor_unlocking) { return; }
        let previous_mode = self.context.mode;
        let next_mode = if !visible {
            Mode::Camera
        } else if matches!(previous_mode, Mode::ModalDialogue | Mode::TextInput) {
            previous_mode
        } else {
            Mode::UiCursorFree
        };
        if next_mode != previous_mode {
            self.context.mode = next_mode;
            if !visible { self.ui_cursor_exact = None; }
            if !(self.motor.id.is_some() && self.motor.allow_ui) {
                self.world(if visible { "ui_mode_entered" } else { "world_epoch_changed" }, "interaction_mode_changed", frame_id);
            }
        }
        if previous_mode != Mode::Unknown && previously_visible != visible
            && !(self.motor.id.is_some() && self.motor.allow_ui) {
            self.world("cursor_visibility_changed", "cursor_visibility", frame_id);
        }
    }

    pub fn attach(&mut self, session: String, target: Target, policy: StaticContext) -> Result<Value> {
        if !self.revoke("切换会话", "revoked") { return Err(Fault::new("input_rejected", RELEASE_FAILED)); }
        if !target.identity_valid() { return Err(Fault::new("target_closed", "目标窗口已关闭")); }
        self.origin = Instant::now();
        self.hard_epoch = self.world_epoch;
        self.ui_cursor_exact = None;
        self.context = Runtime { geometry: target.geometry(), ..Runtime::default() };
        self.focused = false;
        self.focus_transition = None;
        self.policy = Arc::new(policy);
        self.target = Some(target);
        self.session = Some(session);
        self.source_url = None;
        self.invalidate_evidence();
        self.watch();
        self.world("world_epoch_changed", "window_attached", None);
        Ok(json!({"target":self.target_snapshot(),"session_id": self.session}))
    }

    pub fn focus_target(&self, record: &Value) -> Result<Target> {
        self.check_session(record)?;
        self.target.clone().ok_or_else(stale_session)
    }

    pub fn finish(&mut self, record: &Value) -> Result<Value> {
        if present(record, "session_id") { self.check_session(record)?; }
        let released = self.revoke("结束会话", "revoked");
        self.target = None;
        self.focused = false;
        self.focus_transition = None;
        self.source_url = None;
        self.invalidate_evidence();
        self.context = Runtime::default();
        let session = self.session.take();
        Ok(json!({"finished":true,"session_id":session,"released":released}))
    }

    pub fn set_source(&mut self, record: &Value) -> Result<Value> {
        self.check_session(record)?;
        let url = match &record["snapshot_url"] {
            Value::Null => None,
            Value::String(url) if url.is_empty() => None,
            Value::String(url) if super::evidence::valid_url(url) => Some(Arc::<str>::from(url.as_str())),
            _ => return Err(Fault::invalid("OBS 画面地址必须是本机 HTTP 地址")),
        };
        if self.source_url != url {
            let replacing = self.source_url.is_some();
            self.source_url = url;
            self.invalidate_evidence();
            if replacing { self.world("world_epoch_changed", "observation_source_changed", None); }
        }
        Ok(json!({"session_id":self.session,"connected":self.source_url.is_some()}))
    }

    pub fn source(&self) -> Option<Source> {
        Some(Source { url: self.source_url.clone()?, revision: self.source_revision,
            frame_id: self.frame.as_ref().map_or(0, |frame| frame.meta.frame_id) })
    }

    pub fn observe_frame(&mut self, revision: u64, frame: Arc<Frame>, signature: [u8; 144]) {
        if self.closed || self.source_revision != revision || frame.meta.captured_at < self.evidence_after
            || self.context.geometry.is_some_and(|g| g.bbox != frame.meta.client_bbox) { return; }
        if self.frame.as_ref().is_some_and(|latest| latest.meta.frame_id >= frame.meta.frame_id) { return; }
        let frame_id = frame.meta.frame_id;
        self.frame = Some(frame);
        if self.focused && self.arbiter.semantic.is_none() && self.motor.sample(signature) {
            self.world("motor_stalled", "local_frame_delta", Some(frame_id));
        }
    }

    fn target_snapshot(&self) -> Option<Target> {
        let mut result = self.target.clone()?;
        result.input_ready = self.focused && result.integrity_ready() && self.context.geometry.is_some();
        Some(result)
    }

    fn check_session(&self, record: &Value) -> Result<()> {
        match (self.session.as_deref(), &record["session_id"]) {
            (Some(_), Value::Null) if !self.closed => Ok(()),
            (Some(current), Value::String(requested)) if !self.closed && current == requested => Ok(()),
            _ => Err(stale_session()),
        }
    }

    fn check_authority(&mut self, record: &Value, delegate: bool) -> Result<()> {
        self.check_session(record)?;
        self.authority(record["grant_id"].as_str(), delegate)
    }

    fn authority(&mut self, requested: Option<&str>, delegate: bool) -> Result<()> {
        if self.closed { return Err(Fault::new("revoked", "输入执行器已关闭")); }
        if window::takeover_pressed() {
            self.revoke("玩家按 Ctrl+F12 接管", "revoked");
            return Err(Fault::new("revoked", "玩家按 Ctrl+F12 接管"));
        }
        if let Some(grant) = self.grant.as_ref().filter(|grant| Some(grant.id.as_str()) == requested && grant.active()) {
            if delegate && grant.mode != GrantMode::Delegate { return Err(not_authorized()); }
            if grant.expired(Instant::now()) {
                self.revoke("授权已过期（时限已到）", "expired");
                return Err(Fault::new("revoked", "授权已过期（时限已到）"));
            }
            let target = self.target.as_ref().ok_or_else(stale_session)?;
            if !target.integrity_ready() {
                let reason = "无法确认游戏进程与执行器的输入权限匹配";
                self.revoke(reason, "revoked");
                return Err(Fault::new("elevation_required", reason));
            }
            if !target.foreground() {
                if target.identity_valid() {
                    self.revoke("游戏窗口失去前台焦点", "suspended");
                    return Err(focus_lost());
                }
                let reason = "目标窗口已关闭或身份已变化";
                self.revoke(reason, "revoked");
                return Err(Fault::new("target_closed", reason));
            }
            return Ok(());
        }
        if requested.is_some() && self.suspended.as_ref().is_some_and(|grant| Some(grant.id.as_str()) == requested) {
            Err(focus_lost())
        } else { Err(not_authorized()) }
    }

    fn check_epoch(&self, record: &Value, field: &str, epoch: u64, code: &'static str, required: bool) -> Result<()> {
        let raw = &record[field];
        if raw.is_null() && !required { return Ok(()); }
        let expected = raw.as_u64().ok_or_else(|| Fault::invalid(format!("{field} 必须是非负整数")))?;
        if expected == epoch { return Ok(()); }
        if field == "expected_epoch" {
            let op = record["op"].as_str().unwrap_or_default();
            if op.starts_with("ui_") || matches!(op, "start_motor" | "update_goal" | "pause_motor" | "stop_motor") {
                self.emit(if op.starts_with("ui_") { "semantic_ui" } else { "strategic_goal" },
                    json!({"operation":op,"world_epoch":epoch,"expected_epoch":expected,"code":code,"input_sent":false}));
            }
        }
        Err(Fault::new(code, "游戏状态已变化，请重新观察"))
    }

    fn motor_reference(&self, record: &Value) -> Result<()> {
        if let Some(reference) = record.get("motor_id") {
            let matches = match reference {
                Value::String(value) => self.motor.id.as_deref() == Some(value),
                Value::Null => self.motor.id.is_none(),
                _ => false,
            };
            if !matches { return Err(stale_motor()); }
        }
        Ok(())
    }

    pub fn grant(&mut self, record: &Value) -> Result<Value> {
        self.check_session(record)?;
        let target = self.target.as_ref().ok_or_else(stale_session)?;
        if !target.identity_valid() { return Err(Fault::new("target_closed", "目标窗口已关闭")); }
        if !target.integrity_ready() { return Err(Fault::new("elevation_required", "游戏进程的完整性级别高于执行器，或无法确认其级别")); }
        let mode = match record.get("mode").map_or(Some("delegate"), Value::as_str) {
            Some("delegate") => GrantMode::Delegate,
            Some("once") => GrantMode::Once,
            _ => return Err(Fault::invalid("授权模式无效")),
        };
        if present(record, "resume_grant_id") { return Err(Fault::invalid("委托授权在游戏恢复前台时自动激活")); }
        let grant_id = match &record["grant_id"] {
            Value::Null => uuid::Uuid::new_v4().simple().to_string(),
            Value::String(value) => uuid::Uuid::parse_str(value).map(|id| id.simple().to_string())
                .map_err(|_| Fault::invalid("grant_id 无效"))?,
            _ => return Err(Fault::invalid("grant_id 无效")),
        };
        let grant = Grant::new(grant_id, mode, &record["duration_ms"], Instant::now(), self.elapsed())?;
        if !self.revoke("重新授权", "revoked") { return Err(Fault::new("input_rejected", RELEASE_FAILED)); }
        self.emit("grant", json!({"state":"pending","grant_id":grant.id,"mode":grant.mode,"duration_ms":grant.duration_ms,
            "expired":false,"consumed":false}));
        let receipt = json!({"armed":true,"granted":false,"grant_pending":true,"grant_id":grant.id,
            "session_id":self.session,"mode":grant.mode,"duration_ms":grant.duration_ms,
            "arm_ms":grant.arm_until.map(|_| ONCE_ARM.as_millis() as u64)});
        self.grant = Some(grant);
        Ok(receipt)
    }

    pub(super) fn input_generation(&self) -> u64 { self.generation }

    pub fn stop(&mut self, record: &Value) -> Result<Value> {
        if present(record, "session_id") { self.check_session(record)?; }
        if flag(record, "preserve_delegate", false)? {
            id(record, "session_id")?;
            let grant_id = id(record, "grant_id")?;
            let valid = self.grant.as_ref().or(self.suspended.as_ref())
                .is_some_and(|grant| grant.mode == GrantMode::Delegate && grant.id == grant_id);
            if !valid { return Err(not_authorized()); }
            let reason = record["reason"].as_str().unwrap_or("停止当前执行");
            self.generation += 1;
            self.timed_hold = None;
            let execution = self.execution.take();
            let motor = self.motor.stop(reason);
            self.arbiter.revoke();
            let released = self.release_or_revoke();
            if let Some(sequence) = self.sequence.as_mut().filter(|sequence| !sequence.input_finished) {
                sequence.stop.get_or_insert_with(|| Fault::new("cancelled", reason));
                sequence.released = released.is_ok();
            }
            if let Some(id) = motor { self.motor_event(&id); }
            self.idle(execution.as_ref().map(|state| state.id.as_str()));
            released?;
            return Ok(json!({"granted":self.grant.as_ref().is_some_and(Grant::active),"released":true,
                "grant_pending":self.grant.as_ref().is_some_and(|grant| !grant.active()),"input_sent":false}));
        }
        if record.get("motor_id").is_some() || present(record, "expected_epoch") {
            self.check_authority(record, true)?;
            self.motor_reference(record)?;
            self.check_epoch(record, "expected_epoch", self.world_epoch, "stale_world_epoch", false)?;
        }
        let reason = record["reason"].as_str().unwrap_or("玩家收回授权");
        let released = self.revoke(reason, "revoked");
        Ok(json!({"granted":false,"released":released,"grant_pending":false}))
    }

    pub fn focus_transition(&mut self, record: &Value) -> Result<Value> {
        self.check_session(record)?;
        let active = flag(record, "active", true)?;
        // Bound the foreground handoff if the host fails to send its completion.
        self.focus_transition = active.then(|| Instant::now() + Duration::from_secs(5));
        let released = if active && (self.grant.as_ref().is_some_and(Grant::active) || self.execution.is_some()) {
            self.revoke("工作台切换焦点", "suspended")
        } else {
            self.watch();
            self.held.empty()
        };
        if !released && active { self.focus_transition = None; }
        Ok(json!({"released":released}))
    }

    pub fn status(&mut self) -> Value {
        self.watch();
        let grant = self.grant.as_ref();
        let active = grant.is_some_and(Grant::active);
        let execution = self.execution.as_ref().map(|run| run.id.as_str()).or(self.motor.id.as_deref());
        json!({"target":self.target_snapshot(),"session_id":self.session,"granted":active,"focused":self.focused,
            "grant_pending":grant.is_some() && !active,"grant":grant.map(|g| g.snapshot(self.session.as_deref(), Instant::now())),
            "focus_transition":self.focus_transition.is_some(),
            "suspended_grant_id":self.suspended.as_ref().map(|g| g.id.as_str()),"latest":self.frame.as_ref().map(|frame| &frame.meta),
            "duration":self.frame.as_ref().map_or(0.0, |frame| frame.meta.elapsed),"held":self.held.names(),"motor":self.motor.snapshot(),
            "inflight":execution.is_some(),"execution":execution.map(|id| json!({"request_id":id,"generation":self.generation})),
            "recording":{"active":self.source_url.is_some(),"finalized":false,"frames":self.frame.as_ref().map_or(0, |frame| frame.meta.frame_id),"segments":0,"video":false},
            "sash":null,"endpoint":null,"controlled":true,"capabilities":{"telemetry_hz":30,"slices_per_batch":6,"slice_ms":33.333,
                "observation_hz":5,"fresh_frame_ms":2000,"grant_modes":["once","delegate"],"once_grant_arm_ms":ONCE_ARM.as_millis() as u64,
                "supports_ui_sequence":true,
                "once_grant_max_ms":ONCE_MAX_MS,"replay_segments":true,"focus":true,"sash":true,"status":true,"controlled":true}})
    }

    pub fn context(&mut self, record: &Value) -> Result<Value> {
        self.check_session(record)?;
        self.watch();
        Ok(json!({"session_id":self.session,"static":*self.policy,"runtime":{
            "window_geometry":self.context.geometry.map(Geometry::public).unwrap_or(json!({})),
            "interaction_mode":self.context.mode,"cursor_state":{"visible":self.context.visible,"pos_fraction":self.context.pos_fraction},
            "goal_register":self.context.goal,"input_lease":self.arbiter.snapshot(),"world_epoch":self.world_epoch},
            "capabilities":context::capabilities(),"motor":self.motor.snapshot()}))
    }

    fn check_update_goal_epoch(&self, record: &Value) -> Result<()> {
        let expected = record["expected_epoch"].as_u64().ok_or_else(|| Fault::invalid("expected_epoch 必须是非负整数"))?;
        if (self.hard_epoch..=self.world_epoch).contains(&expected) { return Ok(()); }
        self.check_epoch(record, "expected_epoch", self.world_epoch, "stale_world_epoch", true)
    }

    pub fn motor(&mut self, op: &str, record: &Value) -> Result<Value> {
        self.check_authority(record, true)?;
        self.observe_window();
        if op == "update_goal" {
            self.check_update_goal_epoch(record)?;
        } else {
            self.check_epoch(record, "expected_epoch", self.world_epoch, "stale_world_epoch", false)?;
        }
        let motor = if op == "start_motor" {
            let goal = self.context.goal.next(record)?;
            let allow_ui = flag(record, "allow_ui", false)?;
            let thinking = record.get("thinking_mode").map_or(Some("adaptive"), Value::as_str);
            if !matches!(thinking, Some("adaptive" | "instant")) { return Err(Fault::invalid("thinking_mode 无效")); }
            let motor_id = record["motor_id"].as_str().or(record["id"].as_str()).filter(|id| !id.is_empty())
                .map(str::to_owned).unwrap_or_else(|| uuid::Uuid::new_v4().simple().to_string());
            if self.execution.is_some() || !self.held.empty() { return Err(Fault::new("busy", "另一个执行请求仍在处理")); }
            self.arbiter.begin_motor(&motor_id)?;
            self.motor = Motor { id: Some(motor_id.clone()), allow_ui, ..Motor::default() };
            self.bridge = None;
            self.context.goal = goal;
            self.motor_event(&motor_id);
            if !allow_ui && matches!(self.context.mode, Mode::UiCursorFree | Mode::TextInput) {
                self.world("ui_mode_entered", "motor_started_in_ui", None);
            }
            motor_id
        } else {
            self.motor_reference(record)?;
            self.motor.id.clone().ok_or_else(stale_motor)?
        };
        match op {
            "start_motor" | "update_goal" => {
                if op == "update_goal" {
                    let goal = self.context.goal.next(record)?;
                    if self.arbiter.semantic.is_none() { self.release_or_revoke()?; }
                    self.bridge = None;
                    self.motor.idle_steps = 0;
                    self.motor.activity_seen = false;
                    self.motor.stalled = false;
                    self.motor.static_frames = 0;
                    self.context.goal = goal;
                }
                let mut event = serde_json::to_value(&self.context.goal).unwrap();
                event["operation"] = json!(op);
                event["world_epoch"] = json!(self.world_epoch);
                event["request_id"] = json!(motor);
                event["input_sent"] = json!(false);
                self.emit("strategic_goal", event);
            }
            "pause_motor" => {
                let paused = flag(record, "paused", true)?;
                let reason = if flag(record, "tactical", false)? { "tactical" } else { "manual" };
                if paused { self.motor.pauses.insert(reason); } else { self.motor.pauses.remove(reason); }
                self.arbiter.park(!self.motor.pauses.is_empty());
                if self.arbiter.parked && self.arbiter.semantic.is_none() { self.release_or_revoke()?; }
                self.motor_event(&motor);
            }
            "stop_motor" => {
                self.motor.stop(record["reason"].as_str().filter(|text| !text.is_empty()).unwrap_or("stop_motor"));
                self.execution = None;
                self.arbiter.end_motor();
                if self.arbiter.semantic.is_none() { self.release_or_revoke()?; }
                self.motor_event(&motor);
            }
            _ => unreachable!(),
        }
        let mut receipt = self.motor.snapshot();
        receipt["input_sent"] = json!(false);
        receipt["world_epoch"] = json!(self.world_epoch);
        receipt["goal_register"] = json!(self.context.goal);
        Ok(receipt)
    }

    pub fn begin(&mut self, record: &Value) -> Result<Value> {
        self.check_session(record)?;
        self.expire_bridge(Instant::now())?;
        let request_id = id(record, "request_id")?;
        let diagnostic = flag(record, "diagnostic", false)?;
        let motor = record["motor_id"].as_str();
        if !diagnostic {
            self.check_authority(record, motor.is_some())?;
            self.observe_window();
        } else if motor.is_some() { return Err(Fault::invalid("诊断不能使用连续输入租约")); }
        self.check_epoch(record, "expected_epoch", self.world_epoch, "stale_world_epoch", false)?;
        if self.execution.is_some() { return Err(Fault::new("busy", "另一个执行请求仍在处理")); }
        if let Some(motor_id) = motor {
            if self.motor.id.as_deref() != Some(motor_id) { return Err(stale_motor()); }
            self.arbiter.writable(motor_id)?;
        } else if !diagnostic {
            let grant = self.grant.as_ref().ok_or_else(not_authorized)?;
            if grant.mode == GrantMode::Once && grant.admitted.is_some() { return Err(not_authorized()); }
            if !self.held.empty() { return Err(Fault::new("input_rejected", RELEASE_FAILED)); }
            self.arbiter.begin_motor(request_id)?;
            self.grant.as_mut().unwrap().admitted = Some(request_id.to_owned());
        }
        self.execution = Some(Execution { id:request_id.into(), motor:motor.map(str::to_owned), diagnostic,
            lease_revision:self.arbiter.revision, world_epoch:self.world_epoch, goal_epoch:self.context.goal.goal_epoch,
            last_slice:Instant::now() });
        Ok(self.execution_receipt(request_id))
    }

    fn execution_receipt(&self, request_id: &str) -> Value {
        let mut receipt = serde_json::to_value(&self.context.goal).unwrap();
        receipt["request_id"] = json!(request_id);
        receipt["world_epoch"] = json!(self.world_epoch);
        receipt["lease_revision"] = json!(self.arbiter.revision);
        receipt["elapsed"] = json!(self.elapsed());
        receipt
    }

    pub fn apply(&mut self, record: &Value, desired: &BTreeMap<Key, String>, [dx, dy, wheel]: [i32; 3]) -> Result<Value> {
        self.check_session(record)?;
        let request_id = id(record, "request_id")?;
        let motor_id = record["motor_id"].as_str();
        if self.execution.as_ref().is_some_and(|run| run.id == request_id && run.diagnostic) {
            return Err(Fault::new("diagnostic_read_only", "只读诊断不发送物理输入"));
        }
        self.check_authority(record, motor_id.is_some())?;
        self.observe_window();
        let run = self.execution.as_ref().filter(|run| run.id == request_id && run.motor.as_deref() == motor_id)
            .ok_or_else(|| Fault::new("revoked", "执行请求已取消，迟到动作未发送"))?;
        self.arbiter.writable(motor_id.unwrap_or(request_id))?;
        if run.lease_revision != self.arbiter.revision { return Err(Fault::new("lease_changed", "输入租约已变化")); }
        self.check_epoch(record, "lease_revision", self.arbiter.revision, "lease_changed", false)?;
        self.check_epoch(record, "world_epoch", self.world_epoch, "stale_world_epoch", false)?;
        self.check_epoch(record, "goal_epoch", self.context.goal.goal_epoch, "stale_goal_epoch", false)?;
        if motor_id.is_some() && run.world_epoch != self.world_epoch { return Err(Fault::new("stale_world_epoch", "游戏状态已变化，请重新观察")); }
        if motor_id.is_some() && run.goal_epoch != self.context.goal.goal_epoch { return Err(Fault::new("stale_goal_epoch", "连续执行目标已变化")); }
        let geometry = self.context.geometry.ok_or_else(|| Fault::new("geometry_unavailable", "无法确认游戏窗口的物理客户区坐标"))?;
        let now = Instant::now();
        if self.bridge.is_some_and(|bridge| bridge.live(self.arbiter.revision, self.world_epoch, self.context.goal.goal_epoch, now)) {
            self.bridge = None;
        } else {
            self.expire_bridge(now)?;
        }
        let target = self.target.as_ref().ok_or_else(stale_session)?;
        let ui_move = self.context.visible && self.context.mode == Mode::UiCursorFree && (dx != 0 || dy != 0);
        let ui_moved = if ui_move {
            let [w, h] = geometry.size();
            let [left, top, right, bottom] = geometry.bbox;
            let [fx0, fy0] = self.ui_cursor_exact.or(self.context.pos_fraction).unwrap_or([0.5, 0.5]);
            let fx1 = (fx0 + f64::from(dx) / 1280.0).clamp(0.0, 1.0);
            let fy1 = (fy0 + f64::from(dy) / 720.0).clamp(0.0, 1.0);
            let dst = [
                (left + (fx1 * f64::from(w)).round() as i32).clamp(left, right - 1),
                (top + (fy1 * f64::from(h)).round() as i32).clamp(top, bottom - 1),
            ];
            let moved = !window::takeover_pressed() && target.foreground() && target.geometry() == Some(geometry)
                && target.pointer_ready(geometry, PointerCheck::Destination(dst))
                && super::keys::move_absolute(dst);
            if moved {
                self.ui_cursor_exact = Some([fx1, fy1]);
                self.context.pos_fraction = Some([fx1, fy1]);
            }
            Some(moved)
        } else {
            if !self.context.visible || self.context.mode != Mode::UiCursorFree {
                self.ui_cursor_exact = None;
            }
            None
        };
        let mut result = self.held.slice(desired, if ui_move { 0 } else { dx }, if ui_move { 0 } else { dy }, wheel,
            |pointer| !window::takeover_pressed() && target.foreground() && target.geometry() == Some(geometry)
                && (!pointer || target.pointer_ready(geometry, PointerCheck::Client)));
        if let Some(moved) = ui_moved {
            result.sent |= moved;
            result.ok &= moved;
        }
        let run = self.execution.as_mut().unwrap();
        run.last_slice = Instant::now();
        if result.ok && (dx != 0 || dy != 0 || desired.keys().any(|key| key.movement())) {
            self.motor.last_motion = Some(Instant::now());
        }
        let mut receipt = serde_json::to_value(&result).unwrap();
        receipt["elapsed"] = json!(self.elapsed());
        receipt["held"] = json!(self.held.names());
        if !result.ok {
            self.watch();
            let _ = self.release_or_revoke();
        }
        Ok(receipt)
    }

    pub fn rejected_slice(&self, error: &Fault) -> Value {
        let mut receipt = error.payload();
        receipt["stop_reason"] = json!(if error.code == "input_not_authorized" { "revoked" } else { error.code });
        receipt["ok"] = json!(false);
        receipt["sent"] = json!(false);
        receipt["accepted"] = json!(0);
        receipt["changes"] = json!(0);
        receipt["failed"] = json!([]);
        receipt["elapsed"] = json!(self.elapsed());
        receipt["held"] = json!(self.held.names());
        receipt
    }

    pub fn end(&mut self, record: &Value) -> Result<Value> {
        self.check_session(record)?;
        let request_id = id(record, "request_id")?;
        let complete = flag(record, "complete", true)?;
        let idle = flag(record, "idle", false)?;
        let bridge_requested = flag(record, "bridge_movement", false)?;
        self.expire_bridge(Instant::now())?;
        let Some(run) = self.execution.as_ref().filter(|run| run.id == request_id && run.motor.as_deref() == record["motor_id"].as_str()) else {
            return Ok(self.execution_receipt(request_id));
        };
        let diagnostic = run.diagnostic;
        let continuous = run.motor.is_some();
        let motor_id = run.motor.clone();
        let (lease_revision, world_epoch, goal_epoch) = (run.lease_revision, run.world_epoch, run.goal_epoch);
        let current = lease_revision == self.arbiter.revision && world_epoch == self.world_epoch
            && goal_epoch == self.context.goal.goal_epoch;
        let bridge = BridgeRequest { requested: bridge_requested, continuous, complete, current,
            environment: !diagnostic && motor_id.as_deref().is_some_and(|id| self.bridge_environment(id)),
            movement_held: self.held.has_movement() }.continues();
        let mut bridged = false;
        if !diagnostic && self.arbiter.semantic.is_none() {
            if bridge {
                if !self.held.release_except(Key::movement) {
                    self.revoke(RELEASE_FAILED, "revoked");
                    return Err(Fault::new("input_rejected", RELEASE_FAILED));
                }
                bridged = self.held.movement_only();
            } else {
                self.release_or_revoke()?;
            }
        }
        if continuous || complete {
            self.execution = None;
            if !continuous && !diagnostic {
                self.arbiter.end_motor();
                if self.grant.as_ref().is_some_and(|grant| grant.mode == GrantMode::Once && grant.admitted.as_deref() == Some(request_id)) {
                    self.revoke("一次性授权已用尽", "consumed");
                }
            }
        } else if let Some(run) = self.execution.as_mut() {
            run.lease_revision = self.arbiter.revision;
        }
        let visible_ui = self.context.visible && self.context.mode == Mode::UiCursorFree;
        if continuous && current && record.get("idle").is_some() && self.motor.step(idle, visible_ui && !self.motor.allow_ui) {
            let frame_id = record["frame_id"].as_u64();
            if visible_ui && !self.motor.allow_ui {
                self.context.mode = Mode::ModalDialogue;
                self.world("ui_mode_entered", "visible_cursor_and_no_input", frame_id);
            } else {
                self.world("motor_stalled", "no_input", frame_id);
            }
        }
        if bridged {
            let current = lease_revision == self.arbiter.revision && world_epoch == self.world_epoch
                && goal_epoch == self.context.goal.goal_epoch;
            let environment = motor_id.as_deref().is_some_and(|id| self.bridge_environment(id));
            if current && environment {
                if self.bridge.is_none() {
                    self.bridge = Some(Bridge { lease_revision: self.arbiter.revision, world_epoch: self.world_epoch,
                        goal_epoch: self.context.goal.goal_epoch, expires: Instant::now() + BRIDGE_GRACE });
                }
            } else {
                self.release_or_revoke()?;
                bridged = false;
            }
        }
        let mut receipt = self.execution_receipt(request_id);
        receipt["released"] = json!(if bridged { false } else { self.held.empty() || self.arbiter.semantic.is_some() });
        if bridged { receipt["movement_bridged"] = json!(true); }
        Ok(receipt)
    }

    pub fn register_sequence(&mut self, record: &Value, started: Instant) -> Result<u64> {
        if self.sequence.is_some() { return Err(Fault::new("busy", "另一个 UI 动作仍在释放输入")); }
        // The dispatcher registers the identity before spawning the worker that can acquire a lease.
        let sequence_id = sequence_id(record)?;
        let session = id(record, "session_id")?;
        id(record, "grant_id")?;
        self.check_session(record)?;
        let budget = record.get("max_duration_ms").map_or(Some(8000), Value::as_u64)
            .filter(|ms| (1..=10_000).contains(ms))
            .ok_or_else(|| Fault::invalid("max_duration_ms 必须是 1–10000 的整数"))?;
        let expected = record["expected_epoch"].as_u64()
            .ok_or_else(|| Fault::invalid("expected_epoch 必须是非负整数"))?;
        let epoch = flag(record, "stop_on_epoch_change", true)?.then_some(expected);
        self.sequence = Some(Sequence { id: sequence_id, session: session.into(), generation: self.generation,
            deadline: started + Duration::from_millis(budget), lease: None, epoch, stop: None,
            released: true, input_finished: false, cursor_unlocking: false });
        Ok(budget)
    }

    pub fn forget_sequence(&mut self) {
        // Keep a lease fenced off if its release failed and the watchdog must retry it.
        if self.arbiter.semantic.is_none() || self.sequence.as_ref().and_then(|sequence| sequence.lease) != self.arbiter.semantic {
            self.sequence = None;
        }
    }

    pub fn cancel_sequence(&mut self, record: &Value) -> Result<Value> {
        let id = sequence_id(record)?;
        let session = super::id(record, "session_id")?;
        let Some(sequence) = self.sequence.as_ref().filter(|sequence|
            sequence.id == id && sequence.session == session && !sequence.input_finished) else {
            return Ok(json!({"cancelled":false,"input_sent":false}));
        };
        let error = sequence.check(Instant::now(), self.world_epoch).err()
            .unwrap_or_else(|| Fault::new("cancelled", "动作序列已取消"));
        let cancelled = error.code == "cancelled";
        let released = self.interrupt_sequence(error);
        Ok(json!({"cancelled":cancelled,"released":released,"input_sent":false}))
    }

    fn interrupt_sequence(&mut self, error: Fault) -> bool {
        let sequence = self.sequence.as_mut().unwrap();
        sequence.stop.get_or_insert(error);
        if sequence.lease.is_some() && sequence.lease == self.arbiter.semantic {
            sequence.released = self.held.release();
        }
        sequence.released
    }

    fn watch_sequence(&mut self, now: Instant) {
        let Some(sequence) = &self.sequence else { return; };
        if !sequence.input_finished {
            if let Err(error) = sequence.check(now, self.world_epoch) { self.interrupt_sequence(error); }
            return;
        }
        if sequence.released { return; }
        if sequence.lease.is_some() && self.arbiter.semantic == sequence.lease {
            if !self.held.release() { return; }
            self.arbiter.end_semantic();
            if self.grant.as_ref().is_some_and(|grant| grant.mode == GrantMode::Once) {
                self.revoke("一次性授权已用尽", "consumed");
            }
        }
        self.sequence = None;
    }

    pub fn sequence_cursor_unlocking(&mut self, unlocking: bool) {
        if let Some(sequence) = &mut self.sequence { sequence.cursor_unlocking = unlocking; }
    }

    pub fn finish_sequence_input(&mut self, guard: &SemGuard) -> bool {
        let sequence = self.sequence.as_mut().unwrap();
        if self.arbiter.semantic == Some(guard.lease) { sequence.released = self.held.release(); }
        sequence.input_finished = true;
        sequence.released
    }

    pub fn sequence_evidence_available(&self, guard: &SemGuard) -> bool {
        !self.closed && self.session.as_deref() == Some(guard.session.as_str())
            && self.source_revision == guard.source_revision && self.source_url.is_some()
    }

    pub fn semantic_context(&mut self, record: &Value, generation: u64) -> Result<SemContext> {
        if record["op"] == "ui_sequence" { self.check_pending_sequence()?; }
        if self.generation != generation { return Err(Fault::new("revoked", "UI 输入授权已变化")); }
        self.check_authority(record, false)?;
        self.observe_window();
        self.motor_reference(record)?;
        self.check_epoch(record, "expected_epoch", self.world_epoch, "stale_world_epoch",
            matches!(record["op"].as_str(), Some("ui_hold_keys" | "ui_sequence")))?;
        Ok(SemContext { policy: self.policy.clone(), geometry: self.context.geometry, mode: self.context.mode,
            visible: self.context.visible, generation: self.generation })
    }

    fn check_pending_sequence(&self) -> Result<()> {
        let sequence = self.sequence.as_ref().ok_or_else(|| Fault::new("revoked", "动作序列已结束"))?;
        sequence.check(Instant::now(), self.world_epoch)?;
        if sequence.generation != self.generation { return Err(Fault::new("revoked", "UI 输入授权已变化")); }
        Ok(())
    }

    pub fn begin_semantic(&mut self, record: &Value, generation: u64, geometry: Geometry) -> Result<SemGuard> {
        let sequence = record["op"] == "ui_sequence";
        if sequence { self.check_pending_sequence()?; }
        if self.generation != generation { return Err(Fault::new("revoked", "UI 输入授权已变化")); }
        self.check_authority(record, false)?;
        self.motor_reference(record)?;
        let timed = record["op"] == "ui_hold_keys";
        self.check_epoch(record, "expected_epoch", self.world_epoch, "stale_world_epoch", timed || sequence)?;
        self.check_geometry(geometry)?;
        if self.arbiter.semantic.is_some() { return Err(Fault::new("busy", "另一个 UI 动作仍在执行")); }
        if self.grant.as_ref().is_some_and(|grant| grant.mode == GrantMode::Once && grant.admitted.is_some()) { return Err(not_authorized()); }
        self.release_or_revoke()?;
        let lease = self.arbiter.begin_semantic();
        let grant = self.grant.as_mut().unwrap();
        if grant.mode == GrantMode::Once { grant.admitted = Some(lease.to_string()); }
        let deadline = if sequence {
            let sequence = self.sequence.as_mut().unwrap();
            sequence.lease = Some(lease);
            Some(sequence.deadline)
        } else { None };
        Ok(SemGuard { session: self.session.clone().unwrap(), grant_id: grant.id.clone(), lease, bbox: geometry,
            source_revision: self.source_revision, motor: record["motor_id"].as_str().map(str::to_owned),
            world_epoch: timed.then_some(self.world_epoch), deadline })
    }

    fn check_geometry(&self, geometry: Geometry) -> Result<()> {
        if self.context.geometry != Some(geometry) || self.target.as_ref().and_then(Target::geometry) != Some(geometry) {
            Err(Fault::new("stale_world_epoch", "客户区已变化，请重新观察"))
        } else { Ok(()) }
    }

    pub fn semantic_guard(&mut self, guard: &SemGuard) -> Result<()> {
        if self.session.as_deref() != Some(guard.session.as_str()) { return Err(stale_session()); }
        self.check_sequence_input(guard)?;
        self.authority(Some(&guard.grant_id), false)?;
        if guard.motor.is_some() && self.motor.id != guard.motor { return Err(stale_motor()); }
        if self.arbiter.semantic != Some(guard.lease) { return Err(Fault::new("revoked", "UI 输入租约已撤销")); }
        if let Some(epoch) = guard.world_epoch {
            if self.arbiter.revision != guard.lease { return Err(Fault::new("lease_changed", "输入租约已变化")); }
            if self.world_epoch != epoch { return Err(Fault::new("stale_world_epoch", "游戏状态已变化，请重新观察")); }
        }
        self.check_geometry(guard.bbox)?;
        if guard.deadline.is_none() && self.source_revision != guard.source_revision {
            return Err(Fault::new("frame_unavailable", "OBS 画面来源已变化"));
        }
        self.check_sequence_input(guard)
    }

    fn check_sequence_input(&self, guard: &SemGuard) -> Result<()> {
        if guard.deadline.is_none() { return Ok(()); }
        if let Some(sequence) = self.sequence.as_ref().filter(|sequence| sequence.lease == Some(guard.lease)) {
            sequence.check(Instant::now(), self.world_epoch)?;
        }
        Ok(())
    }

    pub fn arm_timed_hold(&mut self, guard: &SemGuard, duration: Duration) -> Result<Instant> {
        self.semantic_guard(guard)?;
        let start = Instant::now();
        self.timed_hold = Some(TimedHold { deadline: start + duration, world_epoch: self.world_epoch,
            lease_revision: guard.lease, released_at: None });
        Ok(start)
    }

    fn release_timed_hold(&mut self) -> (bool, Instant) {
        if let Some(at) = self.timed_hold.as_ref().and_then(|hold| hold.released_at) { return (true, at); }
        let released = self.release_or_revoke().is_ok();
        let time = Instant::now();
        if let Some(hold) = &mut self.timed_hold { hold.released_at = Some(time); }
        (released, time)
    }

    pub fn release_semantic_keys(&mut self, guard: &SemGuard) -> (bool, Instant) {
        if self.arbiter.semantic == Some(guard.lease) { self.release_timed_hold() }
        else { (self.held.empty(), Instant::now()) }
    }

    pub fn semantic_write<T>(&mut self, guard: &SemGuard, pointer: Option<PointerCheck>, send: impl FnOnce(&mut Held) -> Result<T>) -> Result<T> {
        self.semantic_guard(guard)?;
        if self.fresh_frame(guard).is_none() {
            return Err(Fault::new("frame_unavailable", "没有新鲜的目标窗口画面"));
        }
        if let Some(pointer) = pointer {
            let target = self.target.as_ref().ok_or_else(stale_session)?;
            if !target.pointer_ready(guard.bbox, pointer) {
                return Err(Fault::new("pointer_target_changed", "光标位置无法确认指向游戏客户区"));
            }
        }
        self.check_sequence_input(guard)?;
        send(&mut self.held)
    }

    pub fn latest(&self, guard: &SemGuard) -> Option<Arc<Frame>> {
        self.fresh_frame(guard).cloned()
    }

    #[cfg(test)]
    pub(super) fn seed_semantic_test(
        &mut self,
        session: &str,
        grant_id: &str,
        geometry: Geometry,
        mode: Mode,
        visible: bool,
        policy: StaticContext,
        frame: Arc<Frame>,
    ) {
        self.session = Some(session.into());
        self.target = Some(Target::for_test(geometry));
        self.focused = true;
        self.policy = Arc::new(policy);
        self.context = Runtime { geometry: Some(geometry), mode, visible, ..Runtime::default() };
        self.frame = Some(frame);
        let mut grant = Grant::new(grant_id.into(), GrantMode::Delegate, &Value::Null, Instant::now(), 0.0).unwrap();
        grant.activated_at = Some(0.0);
        self.grant = Some(grant);
    }

    #[cfg(test)]
    pub(super) fn push_test_frame(&mut self, frame: Arc<Frame>) {
        self.frame = Some(frame);
    }

    fn fresh_frame(&self, guard: &SemGuard) -> Option<&Arc<Frame>> {
        self.frame.as_ref().filter(|frame| frame.meta.client_bbox == guard.bbox.bbox && frame.fresh())
    }

    pub fn publish_semantic(&mut self, record: &Value, generation: u64, guard: Option<&SemGuard>, result: &Value, accepted: usize) -> Result<()> {
        if self.check_session(record).is_err() { return Ok(()); }
        if guard.is_some_and(|guard| self.session.as_deref() != Some(guard.session.as_str())) { return Ok(()); }
        let same_grant = self.generation == generation
            && self.grant.as_ref().is_some_and(|grant| Some(grant.id.as_str()) == record["grant_id"].as_str());
        let sequence = record["op"] == "ui_sequence";
        let same_lease = guard.is_some_and(|guard| self.arbiter.semantic == Some(guard.lease))
            && (!sequence || self.held.empty());
        if same_lease {
            self.timed_hold = None;
            self.arbiter.end_semantic();
            if !sequence { self.release_or_revoke()?; }
        }
        let mut event = json!({"operation":record["op"],"world_epoch":self.world_epoch,"action":result["action"],
            "intent":record["intent"],"input_sent":result["input_sent"],"accepted_primitives":accepted,
            "reason":result["reason"],"code":result["code"],"frame_id":result["after_frame_id"],
            "duration_ms":result["duration_ms"],"held_ms":result["held_ms"],"released":result["released"]});
        if sequence {
            for field in ["sequence_id", "steps_executed", "elapsed_ms", "stop_reason"] {
                event[field] = result[field].clone();
            }
        }
        self.emit("semantic_ui", event);
        if same_grant && result["handoff"] == true && self.motor_reference(record).is_ok() {
            self.revoke(result["reason"].as_str().unwrap_or("需要玩家接管"), "revoked");
        } else if same_lease && result["input_sent"] == true && result["verification"]["changed"] == true {
            if record["op"] == "ui_type_text" && record["submit"] != true { self.context.mode = Mode::TextInput; }
            else if !matches!(record["op"].as_str(), Some("ui_hold_keys" | "ui_sequence"))
                && matches!(self.context.mode, Mode::ModalDialogue | Mode::TextInput) {
                self.context.mode = if self.context.visible { Mode::UiCursorFree } else { Mode::Camera };
            }
            self.world("world_epoch_changed", "semantic_action_verified", result["after_frame_id"].as_u64());
        }
        if same_lease && self.grant.as_ref().is_some_and(|grant| grant.mode == GrantMode::Once) {
            self.revoke("一次性授权已用尽", "consumed");
        }
        Ok(())
    }
}

fn sequence_id(record: &Value) -> Result<uuid::Uuid> {
    let value = id(record, "sequence_id")?;
    if !matches!(value.len(), 32 | 36) { return Err(Fault::invalid("sequence_id 必须是 UUID 或 32 位十六进制")); }
    uuid::Uuid::parse_str(value).map_err(|_| Fault::invalid("sequence_id 必须是 UUID 或 32 位十六进制"))
}

fn present(record: &Value, key: &str) -> bool { !record[key].is_null() }
fn stale_session() -> Fault { Fault::new("stale_session", "当前会话与请求不符") }
fn stale_motor() -> Fault { Fault::new("stale_motor", "连续执行已停止或切换") }
fn not_authorized() -> Fault { Fault::new("input_not_authorized", "游戏必须在输入安全区内且玩家已授权") }
fn focus_lost() -> Fault { Fault::new("focus_lost", "游戏窗口失去前台焦点") }

#[cfg(test)]
mod tests {
    use std::sync::mpsc;

    use super::*;

    #[test]
    fn delegate_survives_old_limits_and_focus_loss_with_the_same_id() {
        let (events, receiver) = mpsc::channel();
        let mut state = State::new(events);
        let now = Instant::now();
        let hours = Duration::from_secs(7200);
        state.grant = Some(Grant::new("delegate".into(), GrantMode::Delegate, &json!(1_800_000), now, 0.0).unwrap());
        state.watch_at(now + hours, false, false, true, true);
        let pending = state.grant.as_ref().unwrap().snapshot(None, now + hours);
        assert_eq!(pending["state"], "pending");
        assert!(pending["arm_remaining_ms"].is_null() && pending["duration_ms"].is_null());

        state.watch_at(now + hours, false, true, true, true);
        let late = now + hours * 2;
        state.watch_at(late, false, true, true, true);
        let active = state.grant.as_ref().unwrap().snapshot(None, late);
        assert_eq!(active["state"], "active");
        assert!(active["remaining_ms"].is_null());

        state.watch_at(late, false, false, true, true);
        let generation = state.generation;
        state.watch_at(late + hours, false, false, true, true);
        assert!(state.grant.is_none());
        assert_eq!(state.suspended.as_ref().unwrap().id, "delegate");
        state.watch_at(late + hours, false, true, true, true);
        assert_eq!(state.grant.as_ref().unwrap().id, "delegate");
        assert_eq!(state.generation, generation);
        assert!(state.suspended.is_none());
        let transitions: Vec<_> = receiver.try_iter().filter(|event| event["type"] == "grant")
            .map(|event| event["state"].as_str().unwrap().to_owned()).collect();
        assert_eq!(transitions, ["active", "suspended", "active"]);
    }

    #[test]
    fn suspended_delegate_cannot_recover_after_takeover_window_loss_or_uipi() {
        for (hotkey, identity, integrity) in [(true, true, true), (false, false, true), (false, true, false)] {
            let (events, _) = mpsc::channel();
            let mut state = State::new(events);
            let now = Instant::now();
            state.grant = Some(Grant::new("delegate".into(), GrantMode::Delegate, &Value::Null, now, 0.0).unwrap());
            state.watch_at(now, false, true, true, true);
            state.watch_at(now, false, false, true, true);
            assert!(state.suspended.is_some());
            state.watch_at(now, hotkey, false, identity, integrity);
            state.watch_at(now, false, true, true, true);
            assert!(state.grant.is_none() && state.suspended.is_none());
        }
    }

    #[test]
    fn once_expires_while_waiting_for_foreground() {
        let (events, _) = mpsc::channel();
        let mut state = State::new(events);
        let now = Instant::now();
        state.grant = Some(Grant::new("once".into(), GrantMode::Once, &Value::Null, now, 0.0).unwrap());
        state.watch_at(now + ONCE_ARM, false, true, true, true);
        assert!(state.grant.is_none());
    }

    #[test]
    fn bridge_grace_expires_and_requires_unchanged_identity() {
        let now = Instant::now();
        let bridge = Bridge { lease_revision: 4, world_epoch: 9, goal_epoch: 2, expires: now + BRIDGE_GRACE };
        assert!(bridge.live(4, 9, 2, now));
        assert!(bridge.live(4, 9, 2, now + BRIDGE_GRACE - Duration::from_millis(1)));
        assert!(!bridge.live(4, 9, 2, now + BRIDGE_GRACE));
        assert!(!bridge.live(5, 9, 2, now));
        assert!(!bridge.live(4, 10, 2, now));
        assert!(!bridge.live(4, 9, 3, now));
    }

    #[test]
    fn bridge_continues_only_current_continuous_movement() {
        let ready = BridgeRequest { requested: true, continuous: true, complete: false, current: true,
            environment: true, movement_held: true };
        assert!(ready.continues());
        assert!(!BridgeRequest { requested: false, ..ready }.continues());
        assert!(!BridgeRequest { continuous: false, ..ready }.continues());
        assert!(!BridgeRequest { complete: true, ..ready }.continues());
        assert!(!BridgeRequest { current: false, ..ready }.continues());
        assert!(!BridgeRequest { environment: false, ..ready }.continues());
        assert!(!BridgeRequest { movement_held: false, ..ready }.continues());
    }

    #[test]
    fn stale_bridge_expiry_clears_native_state_without_held_input() {
        let (events, _) = mpsc::channel();
        let mut state = State::new(events);
        let now = Instant::now();
        state.bridge = Some(Bridge { lease_revision: state.arbiter.revision, world_epoch: state.world_epoch,
            goal_epoch: state.context.goal.goal_epoch, expires: now - Duration::from_millis(1) });
        state.expire_bridge(now).unwrap();
        assert!(state.bridge.is_none());
        state.bridge = Some(Bridge { lease_revision: state.arbiter.revision + 1, world_epoch: state.world_epoch,
            goal_epoch: state.context.goal.goal_epoch, expires: now + BRIDGE_GRACE });
        state.expire_bridge(now).unwrap();
        assert!(state.bridge.is_none());
        assert!(state.held.empty());
    }

    #[test]
    fn world_change_clears_bridge_without_input() {
        let (events, _) = mpsc::channel();
        let mut state = State::new(events);
        let previous = state.world_epoch;
        state.bridge = Some(Bridge { lease_revision: state.arbiter.revision, world_epoch: state.world_epoch,
            goal_epoch: state.context.goal.goal_epoch, expires: Instant::now() + BRIDGE_GRACE });
        state.world("test", "test", None);
        assert!(state.bridge.is_none());
        assert!(state.held.empty());
        assert_eq!(state.world_epoch, previous + 1);
    }

    #[test]
    fn begin_keeps_bridge_deadline_and_held_movement() {
        let (events, _) = mpsc::channel();
        let mut state = State::new(events);
        state.session = Some("session".into());
        let expires = Instant::now() + BRIDGE_GRACE;
        state.bridge = Some(Bridge { lease_revision: state.arbiter.revision, world_epoch: state.world_epoch,
            goal_epoch: state.context.goal.goal_epoch, expires });
        state.held = Held::for_test(&[(Key::Scan(0x11), "w")]);
        let receipt = state.begin(&json!({"session_id": null, "request_id": "next", "diagnostic": true})).unwrap();
        assert_eq!(receipt["request_id"], "next");
        assert_eq!(state.bridge.unwrap().expires, expires);
        assert_eq!(state.held.names(), vec!["w"]);
    }

    #[test]
    fn end_without_held_movement_returns_normal_release() {
        let (events, _) = mpsc::channel();
        let mut state = State::new(events);
        state.session = Some("session".into());
        state.arbiter.begin_motor("motor").unwrap();
        state.motor.id = Some("motor".into());
        state.execution = Some(Execution { id: "request".into(), motor: Some("motor".into()), diagnostic: false,
            lease_revision: state.arbiter.revision, world_epoch: state.world_epoch,
            goal_epoch: state.context.goal.goal_epoch, last_slice: Instant::now() });
        let receipt = state.end(&json!({"session_id": null, "request_id": "request", "motor_id": "motor",
            "complete": false, "bridge_movement": true})).unwrap();
        assert_eq!(receipt["released"], true);
        assert!(receipt.get("movement_bridged").is_none());
        assert!(state.bridge.is_none());
        assert!(state.held.empty());
    }

    #[test]
    fn semantic_preemption_and_park_each_invalidate_motor_revision() {
        let mut arbiter = InputArbiter::default();
        arbiter.begin_motor("motor").unwrap();
        let before = arbiter.revision;
        assert!(arbiter.writable("motor").is_ok());
        let semantic = arbiter.begin_semantic();
        assert_eq!(arbiter.writable("motor").unwrap_err().code, "lease_changed");
        assert_eq!(arbiter.snapshot()["lease_id"], semantic.to_string());
        arbiter.end_semantic();
        assert!(arbiter.revision > before);
        arbiter.park(true);
        assert_eq!(arbiter.writable("motor").unwrap_err().code, "motor_paused");
        arbiter.park(false);
        assert!(arbiter.writable("motor").is_ok());
        arbiter.revoke();
        assert!(arbiter.writable("motor").is_err());
    }

    #[test]
    fn timed_chord_is_released_on_deadline_loss_takeover_expiry_or_preemption() {
        use super::super::keys::TEST_TRANSITIONS;
        let now = Instant::now();
        let duration = Duration::from_millis(1200);
        let w = Key::keyboard("w").unwrap();
        let shift = Key::keyboard("shift").unwrap();
        for interrupted_by in ["deadline", "focus", "hotkey", "grant", "world", "lease"] {
            TEST_TRANSITIONS.with(|trace| *trace.borrow_mut() = Some(Vec::new()));
            let (events, _) = mpsc::channel();
            let mut state = State::new(events);
            let expires = now + if interrupted_by == "grant" { duration / 2 } else { duration * 2 };
            let mode = if interrupted_by == "grant" { GrantMode::Once } else { GrantMode::Delegate };
            let mut grant = Grant::new("grant".into(), mode, &json!(2400), now, 0.0).unwrap();
            grant.activated_at = Some(0.0);
            grant.expires = (mode == GrantMode::Once).then_some(expires);
            state.grant = Some(grant);
            state.arbiter.begin_motor("motor").unwrap();
            let lease = state.arbiter.begin_semantic();
            assert_eq!(state.arbiter.writable("motor").unwrap_err().code, "lease_changed");
            assert!(state.held.transition(shift, "shift", true));
            assert!(state.held.transition(w, "w", true));
            state.timed_hold = Some(TimedHold { deadline: now + duration, world_epoch: state.world_epoch,
                lease_revision: lease, released_at: None });
            state.watch_at(now + Duration::from_millis(100), false, true, true, true);
            assert_eq!(state.held.names(), ["shift", "w"]);
            if interrupted_by == "world" { state.world("test", "test", None); }
            if interrupted_by == "lease" { state.arbiter.park(true); }
            let at = if interrupted_by == "deadline" { now + duration } else { now + duration / 2 };
            state.watch_at(at, interrupted_by == "hotkey", interrupted_by != "focus", true, true);
            assert!(state.held.empty(), "{interrupted_by}");
            let sends = TEST_TRANSITIONS.with(|trace| trace.borrow_mut().take().unwrap());
            assert!(sends == [(shift, true), (w, true), (w, false), (shift, false)], "{interrupted_by}");
        }
    }

    const SEQUENCE_ID: &str = "00112233445566778899aabbccddeeff";

    fn sequence_record(state: &State, stop_on_epoch_change: bool) -> Value {
        json!({"op":"ui_sequence","session_id":"session","grant_id":"grant","sequence_id":SEQUENCE_ID,
            "expected_epoch":state.world_epoch,"stop_on_epoch_change":stop_on_epoch_change})
    }

    #[test]
    fn scoped_stop_releases_inputs_and_fences_old_workers_without_regranting() {
        use super::super::keys::TEST_TRANSITIONS;
        let (events, receiver) = mpsc::channel();
        let mut state = State::new(events);
        state.session = Some("session".into());
        let now = Instant::now();
        let mut grant = Grant::new("grant".into(), GrantMode::Delegate, &Value::Null, now, 0.0).unwrap();
        grant.activated_at = Some(0.0);
        state.grant = Some(grant);
        state.arbiter.begin_motor("motor").unwrap();
        state.motor.id = Some("motor".into());
        let record = sequence_record(&state, true);
        state.register_sequence(&record, now).unwrap();
        let lease = state.arbiter.begin_semantic();
        state.sequence.as_mut().unwrap().lease = Some(lease);
        state.execution = Some(Execution { id: "request".into(), motor: Some("motor".into()), diagnostic: false,
            lease_revision: lease, world_epoch: state.world_epoch,
            goal_epoch: state.context.goal.goal_epoch, last_slice: now });
        let key = Key::keyboard("w").unwrap();
        TEST_TRANSITIONS.with(|trace| *trace.borrow_mut() = Some(Vec::new()));
        assert!(state.held.transition(key, "w", true));

        let generation = state.input_generation();
        let stop = json!({"session_id":"session","grant_id":"grant","preserve_delegate":true});
        let receipt = state.stop(&stop).unwrap();
        assert_eq!(receipt, json!({"granted":true,"released":true,"grant_pending":false,"input_sent":false}));
        assert_eq!(state.grant.as_ref().unwrap().id, "grant");
        assert!(state.execution.is_none() && state.motor.id.is_none() && state.held.empty());
        assert!(state.arbiter.semantic.is_none() && state.arbiter.revision > lease);
        assert!(matches!(state.check_pending_sequence(), Err(error) if error.code == "cancelled"));
        let late = json!({"op":"ui_tap_key","session_id":"session","grant_id":"grant"});
        assert!(matches!(state.semantic_context(&late, generation), Err(error) if error.code == "revoked"));
        assert!(receiver.try_iter().all(|event| event["type"] != "grant"));
        let sends = TEST_TRANSITIONS.with(|trace| trace.borrow_mut().take().unwrap());
        assert!(sends.as_ref() == [(key, true), (key, false)]);

        state.revoke("游戏窗口失去前台焦点", "suspended");
        assert_eq!(state.stop(&stop).unwrap()["granted"], false);
        assert_eq!(state.suspended.as_ref().unwrap().id, "grant");
        state.stop(&json!({})).unwrap();
        assert_eq!(state.stop(&stop).unwrap_err().code, "input_not_authorized");
        assert!(state.grant.is_none() && state.suspended.is_none());
    }

    #[test]
    fn cancellation_before_sequence_admission_preserves_an_unrelated_lease() {
        let (events, _) = mpsc::channel();
        let mut state = State::new(events);
        state.session = Some("session".into());
        let record = sequence_record(&state, true);
        state.arbiter.begin_motor("motor").unwrap();
        state.held = Held::for_test(&[(Key::Scan(0x11), "w")]);
        state.register_sequence(&record, Instant::now()).unwrap();
        let mut cancel = json!({"session_id":"other","sequence_id":SEQUENCE_ID});
        assert_eq!(state.cancel_sequence(&cancel).unwrap()["cancelled"], false);
        cancel["session_id"] = json!("session");
        cancel["sequence_id"] = json!("ffeeddccbbaa99887766554433221100");
        assert_eq!(state.cancel_sequence(&cancel).unwrap()["cancelled"], false);
        cancel["sequence_id"] = json!("00112233-4455-6677-8899-aabbccddeeff");
        assert_eq!(state.cancel_sequence(&cancel).unwrap()["cancelled"], true);
        assert!(matches!(state.semantic_context(&record, state.input_generation()), Err(error) if error.code == "cancelled"));
        assert!(state.arbiter.writable("motor").is_ok());
        assert_eq!(state.held.names(), ["w"]);
    }

    #[test]
    fn exact_active_sequence_cancellation_releases_its_key_and_preserves_the_motor() {
        use super::super::keys::TEST_TRANSITIONS;
        let (events, _) = mpsc::channel();
        let mut state = State::new(events);
        state.session = Some("session".into());
        state.arbiter.begin_motor("motor").unwrap();
        let record = sequence_record(&state, true);
        state.register_sequence(&record, Instant::now()).unwrap();
        let lease = state.arbiter.begin_semantic();
        state.sequence.as_mut().unwrap().lease = Some(lease);
        let key = Key::keyboard("w").unwrap();
        TEST_TRANSITIONS.with(|trace| *trace.borrow_mut() = Some(Vec::new()));
        assert!(state.held.transition(key, "w", true));
        let receipt = state.cancel_sequence(&record).unwrap();
        assert_eq!(receipt["cancelled"], true);
        assert_eq!(receipt["released"], true);
        assert!(state.held.empty());
        assert_eq!(state.arbiter.semantic, Some(lease));
        assert_eq!(state.arbiter.motor.as_deref(), Some("motor"));
        let sends = TEST_TRANSITIONS.with(|trace| trace.borrow_mut().take().unwrap());
        assert!(sends == [(key, true), (key, false)]);
    }

    #[test]
    fn unverified_semantic_receipts_release_the_lease_without_revoking_delegate() {
        for operation in ["ui_click", "ui_tap_key"] {
            let (events, receiver) = mpsc::channel();
            let mut state = State::new(events);
            state.session = Some("session".into());
            let now = Instant::now();
            let mut grant = Grant::new("grant".into(), GrantMode::Delegate, &Value::Null, now, 0.0).unwrap();
            grant.activated_at = Some(0.0);
            state.grant = Some(grant);
            let lease = state.arbiter.begin_semantic();
            let guard = SemGuard { session: "session".into(), grant_id: "grant".into(), lease,
                bbox: Geometry { bbox: [0, 0, 100, 100], dpi: 96, awareness: "per_monitor_v2" },
                source_revision: 0, motor: None, world_epoch: None, deadline: None };
            let record = json!({"op":operation,"session_id":"session","grant_id":"grant"});
            let result = json!({"code":"action_unverified", "input_sent":true, "handoff":false,
                "verification":{"changed":false}, "after_frame_id":17});
            let generation = state.generation;
            state.publish_semantic(&record, generation, Some(&guard), &result, 2).unwrap();
            assert_eq!(state.generation, generation);
            assert!(state.grant.as_ref().is_some_and(Grant::active) && state.arbiter.semantic.is_none());
            let event = receiver.try_recv().unwrap();
            assert_eq!(event["operation"], operation);
            assert_eq!(event["input_sent"], true);
            assert_eq!(event["accepted_primitives"], 2);
            assert!(receiver.try_recv().is_err());
        }
    }

    #[test]
    fn sequence_watchdog_releases_at_deadline_or_on_enabled_epoch_change() {
        use super::super::keys::TEST_TRANSITIONS;
        for (check_epoch, advance_epoch, stop) in [
            (true, false, "sequence_timeout"),
            (true, true, "stale_world_epoch"),
            (false, true, "sequence_timeout"),
        ] {
            let (events, _) = mpsc::channel();
            let mut state = State::new(events);
            let now = Instant::now();
            state.session = Some("session".into());
            let mut grant = Grant::new("grant".into(), GrantMode::Delegate, &Value::Null, now, 0.0).unwrap();
            grant.activated_at = Some(0.0);
            state.grant = Some(grant);
            let record = sequence_record(&state, check_epoch);
            state.register_sequence(&record, now).unwrap();
            let lease = state.arbiter.begin_semantic();
            let sequence = state.sequence.as_mut().unwrap();
            sequence.lease = Some(lease);
            let deadline = sequence.deadline;
            let key = Key::keyboard("w").unwrap();
            TEST_TRANSITIONS.with(|trace| *trace.borrow_mut() = Some(Vec::new()));
            assert!(state.held.transition(key, "w", true));
            if advance_epoch { state.world("test", "test", None); }
            let before_deadline = deadline - Duration::from_millis(1);
            state.watch_at(before_deadline, false, true, true, true);
            assert_eq!(state.held.empty(), check_epoch && advance_epoch);
            state.watch_at(deadline, false, true, true, true);
            assert!(state.held.empty());
            assert_eq!(state.sequence.as_ref().unwrap().stop.as_ref().unwrap().code, stop);
            assert!(state.grant.as_ref().is_some_and(Grant::active));
            assert_eq!(state.arbiter.semantic, Some(lease));
            let sends = TEST_TRANSITIONS.with(|trace| trace.borrow_mut().take().unwrap());
            assert!(sends == [(key, true), (key, false)]);
        }
    }

    #[test]
    fn sequence_requires_initial_epoch_even_when_early_stopping_is_disabled() {
        let (events, _) = mpsc::channel();
        let mut state = State::new(events);
        state.session = Some("session".into());
        let mut record = sequence_record(&state, false);
        record.as_object_mut().unwrap().remove("expected_epoch");
        assert_eq!(state.register_sequence(&record, Instant::now()).unwrap_err().code, "invalid_argument");
    }

    #[test]
    fn motor_tolerates_cold_idle_batches_then_emits_one_stall() {
        let mut motor = Motor::default();
        for _ in 0..19 { assert!(!motor.step(true, false)); }
        assert!(motor.step(true, false));
        assert!(!motor.step(true, false));
    }

    #[test]
    fn motor_counts_four_consecutive_idle_batches_after_input() {
        let mut motor = Motor::default();
        for _ in 0..9 { assert!(!motor.step(true, false)); }
        assert!(!motor.step(false, false));
        for _ in 0..3 { assert!(!motor.step(true, false)); }
        assert!(!motor.step(false, false));
        for _ in 0..3 { assert!(!motor.step(true, false)); }
        assert!(motor.step(true, false));
        assert!(!motor.step(true, false));
    }

    #[test]
    fn motor_flags_visible_ui_earlier_during_cold_start() {
        let mut motor = Motor::default();
        assert!(!motor.step(true, true));
        assert!(motor.step(true, true));
        assert!(!motor.step(true, true));
    }

    fn dummy_frame(bbox: [i32; 4]) -> Arc<Frame> {
        Arc::new(Frame {
            meta: super::super::evidence::Metadata {
                frame_id: 1, elapsed: 0.5, captured_at: 100.0, width: 1280, height: 720,
                client_bbox: bbox, file: "frames/00000001.jpg".into(),
            },
            fetched_at: Instant::now(),
            pixels: Vec::new(),
        })
    }

    #[test]
    fn update_goal_tolerates_local_frame_delta_epochs_and_rejects_hard_transitions() {
        let (events, _) = mpsc::channel();
        let mut state = State::new(events);
        let geometry = Geometry { bbox: [0, 0, 3840, 2160], dpi: 168, awareness: "per_monitor_v2" };
        state.seed_semantic_test("session", "grant", geometry, Mode::Camera, false, StaticContext::default(),
            dummy_frame(geometry.bbox));
        let initial_epoch = state.world_epoch;
        state.motor("start_motor", &json!({"session_id":"session","grant_id":"grant","instruction":"Walk north"})).unwrap();

        state.world("motor_stalled", "local_frame_delta", Some(2));
        state.world("motor_stalled", "local_frame_delta", Some(3));
        assert_eq!(state.world_epoch, initial_epoch + 2);
        assert_eq!(state.hard_epoch, initial_epoch);

        state.motor("update_goal", &json!({
            "session_id":"session","grant_id":"grant","instruction":"Turn toward shrine","expected_epoch":initial_epoch
        })).unwrap();

        state.world("ui_mode_entered", "interaction_mode_changed", Some(4));
        assert_eq!(state.hard_epoch, state.world_epoch);
        let stale = state.motor("update_goal", &json!({
            "session_id":"session","grant_id":"grant","instruction":"Stale","expected_epoch":initial_epoch
        })).unwrap_err();
        assert_eq!(stale.code, "stale_world_epoch");
    }

    #[test]
    fn apply_scales_ui_cursor_deltas_from_frame_to_physical_geometry() {
        let (events, _) = mpsc::channel();
        let mut state = State::new(events);
        let geometry = Geometry { bbox: [100, 200, 3940, 2360], dpi: 168, awareness: "per_monitor_v2" };
        state.seed_semantic_test("session", "grant", geometry, Mode::UiCursorFree, true, StaticContext::default(),
            dummy_frame(geometry.bbox));
        state.context.pos_fraction = Some([0.5, 0.5]);
        state.motor("start_motor", &json!({"session_id":"session","grant_id":"grant","motor_id":"m1","instruction":"Click UI"})).unwrap();
        state.begin(&json!({"session_id":"session","grant_id":"grant","request_id":"r1","motor_id":"m1"})).unwrap();

        super::super::keys::TEST_MOVES.with(|trace| *trace.borrow_mut() = Some(Vec::new()));
        let receipt = state.apply(&json!({"session_id":"session","grant_id":"grant","request_id":"r1","motor_id":"m1"}), &BTreeMap::new(), [128, -72, 0]).unwrap();
        let moves = super::super::keys::TEST_MOVES.with(|trace| trace.borrow_mut().take().unwrap());

        assert_eq!(receipt["sent"], true);
        assert_eq!(receipt["ok"], true);
        // 0.5 + 128/1280 = 0.6 -> 100 + 0.6*3840 = 2404; 0.5 - 72/720 = 0.4 -> 200 + 0.4*2160 = 1064
        assert_eq!(moves, vec![[2404, 1064]]);
        let fraction = state.context.pos_fraction.unwrap();
        assert!((fraction[0] - 0.6).abs() < 1e-6 && (fraction[1] - 0.4).abs() < 1e-6);
    }
}
