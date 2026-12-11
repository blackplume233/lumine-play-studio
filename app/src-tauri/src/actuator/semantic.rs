use std::{collections::BTreeSet, sync::Arc, time::{Duration, Instant}};

use serde_json::{json, Value};

use super::{clipboard::Paste, context::{self, CursorMode, Mode, StaticContext, TextMode},
    evidence::{self, Frame}, keys::{self, Button, Held, Key, UnicodeBatch},
    state::{SemContext, SemGuard}, window::{self, Geometry, PointerCheck}, flag, Fault, Result, Shared};

const FRAME_WAIT: Duration = Duration::from_millis(950);
const HOVER_FRAME_WAIT: Duration = Duration::from_millis(250);
const MAX_ATTEMPTS: usize = 3;

#[derive(Clone, Copy)]
struct Point { fraction: [f64; 2], screen: [i32; 2] }

impl Point {
    fn parse(raw: &Value, geometry: Option<Geometry>) -> Result<Self> {
        let coordinate = |name| raw[name].as_f64().filter(|n| (0.0..=1.0).contains(n))
            .ok_or_else(|| Fault::invalid("target.x 和 target.y 必须是 0–1 的数字"));
        let fraction = [coordinate("x")?, coordinate("y")?];
        let geometry = geometry.ok_or_else(no_geometry)?;
        Ok(Self { screen: geometry.position(fraction), fraction })
    }

    fn nudge(self, geometry: Geometry) -> Self {
        let mut fraction = self.fraction;
        for (coordinate, span) in fraction.iter_mut().zip(geometry.size()) {
            let offset = if *coordinate < 0.5 { 2.0 } else { -2.0 };
            *coordinate = (*coordinate + offset / f64::from((span - 1).max(1)))
                .clamp(0.0, 1.0);
        }
        Self { screen: geometry.position(fraction), fraction }
    }
}

#[derive(Clone, Copy)]
struct Keyboard<'a> { key: Key, name: &'a str }

impl<'a> Keyboard<'a> {
    fn parse(name: &'a str) -> Result<Self> {
        let key = Key::keyboard(name).ok_or_else(|| Fault::invalid("按键不受支持"))?;
        if key.forbidden() { return Err(Fault::new("forbidden_key", "F12 属于全局急停组合键")); }
        Ok(Self { key, name })
    }
}

enum Step<'a> {
    Click(Point, Button, u8),
    Key(Keyboard<'a>, Option<Point>),
    Scroll(i32, Option<Point>),
    Text { point: Point, text: &'a str, clear: Option<Vec<Keyboard<'a>>>, submit: Option<Keyboard<'a>> },
}

impl Step<'_> {
    fn label(&self) -> &'static str {
        match self { Self::Click(..) => "click", Self::Key(..) => "key", Self::Scroll(..) => "scroll", Self::Text { .. } => "text" }
    }

    fn pointer(&self) -> bool {
        matches!(self, Self::Click(..) | Self::Scroll(_, Some(_)) | Self::Text { .. })
    }
}

fn no_geometry() -> Fault { Fault::new("geometry_unavailable", "无法确认游戏窗口的物理客户区坐标") }
fn no_frame() -> Fault { Fault::new("frame_unavailable", "操作前没有可核验的游戏画面") }
fn input_failed() -> Fault { Fault::new("input_failed", "输入驱动未接受动作") }

fn binding<'a>(intent: &str, policy: &'a StaticContext) -> Option<&'a [String]> {
    let bindings = &policy.semantic_bindings;
    match intent {
        "advance" | "advance_dialogue" => Some(&bindings.dialogue_advance_keys),
        "confirm" => Some(&bindings.confirm_keys),
        "cancel" => Some(&bindings.cancel_keys),
        _ => None,
    }
}

fn checked_intent(record: &Value, policy: &StaticContext) -> Result<String> {
    let intent = record.get("intent").map(|intent| intent.as_str()
        .ok_or_else(|| Fault::invalid("intent 必须是非空文本"))
        .and_then(context::intent)).transpose()?.unwrap_or_default();
    if policy.safety_fences.forbidden_intents.contains(&intent) {
        return Err(Fault::new("forbidden_intent", "当前游戏要求玩家接管此操作"));
    }
    Ok(intent)
}

fn click_button(record: &Value) -> Result<Button> {
    match record.get("button").map_or(Some("left"), Value::as_str) {
        Some("left") => Ok(Button::Left),
        Some("right") => Ok(Button::Right),
        Some("middle") => Ok(Button::Middle),
        _ => Err(Fault::invalid("button 或 click_type 无效")),
    }
}

fn shortcuts(keys: &[String], point: Option<Point>) -> Result<Vec<Step<'_>>> {
    let mut seen = BTreeSet::new();
    let keys = keys.iter().map(|key| Keyboard::parse(key)).collect::<Result<Vec<_>>>()?;
    Ok(keys.into_iter().filter(|key| seen.insert(key.key)).take(MAX_ATTEMPTS).map(|key| Step::Key(key, point)).collect())
}

fn clicks(point: Point, geometry: Geometry, button: Button, count: u8) -> Vec<Step<'static>> {
    let mut steps = vec![Step::Click(point, button, count)];
    let adjusted = point.nudge(geometry);
    if adjusted.screen != point.screen { steps.push(Step::Click(adjusted, button, count)); }
    steps
}

fn required_point(point: Option<Point>) -> Result<Point> { point.ok_or_else(|| Fault::invalid("target 为必填字段")) }

fn prepare<'a>(operation: &str, record: &'a Value, context: &'a SemContext, intent: &str) -> Result<Vec<Step<'a>>> {
    let target = record.get("target").map(|target| Point::parse(target, context.geometry)).transpose()?;
    let policy = &context.policy;
    match operation {
        "ui_click" => {
            let target = required_point(target)?;
            let button = click_button(record)?;
            let count = match record.get("click_type").map_or(Some("single"), Value::as_str) {
                Some("single") => 1,
                Some("double") => 2,
                _ => return Err(Fault::invalid("button 或 click_type 无效")),
            };
            let mut steps = clicks(target, context.geometry.ok_or_else(no_geometry)?, button, count);
            if let Some(keys) = binding(intent, policy) { steps.extend(shortcuts(keys, Some(target))?.into_iter().take(1)); }
            Ok(steps)
        }
        "ui_type_text" => {
            let point = required_point(target)?;
            let text = record["text"].as_str().filter(|text| !text.is_empty() && text.encode_utf16().count() <= 4096 && !text.chars().any(char::is_control))
                .ok_or_else(|| Fault::invalid("text 必须是非空且不含控制字符的文本，最多 4096 个 UTF-16 代码单元"))?;
            let clear = if flag(record, "clear_first", false)? { Some(policy.text_input.clear_chord.iter()
                .map(|key| Keyboard::parse(key)).collect::<Result<_>>()?) } else { None };
            let submit = if flag(record, "submit", false)? {
                let key = policy.semantic_bindings.confirm_keys.first().ok_or_else(|| Fault::new("missing_binding", "当前游戏没有配置提交键"))?;
                Some(Keyboard::parse(key)?)
            } else { None };
            Ok(vec![Step::Text { point, text, clear, submit }])
        }
        "ui_scroll" => {
            let delta = record["delta"].as_i64().and_then(|n| i32::try_from(n).ok()).filter(|n| *n != 0)
                .ok_or_else(|| Fault::invalid("delta 必须是非零的 32 位有符号整数"))?;
            Ok(vec![Step::Scroll(delta, target)])
        }
        "ui_tap_key" => {
            if let Some(key) = record.get("key") {
                if record.get("choice").is_some() { return Err(Fault::invalid("key 和 choice 不可同时提供")); }
                let key = key.as_str().ok_or_else(|| Fault::invalid("按键不受支持"))?;
                return Ok(vec![Step::Key(Keyboard::parse(key)?, target)]);
            }
            if record.get("choice").is_some() || intent == "select_choice" {
                let mut steps = Vec::new();
                if let Some(choice) = record.get("choice") {
                    let index = choice.as_u64().and_then(|n| n.checked_sub(1)).and_then(|n| usize::try_from(n).ok())
                        .ok_or_else(|| Fault::invalid("choice 必须是从 1 开始的整数"))?;
                    if let Some(key) = policy.semantic_bindings.choice_keys.get(index) {
                        steps.push(Step::Key(Keyboard::parse(key)?, target));
                    }
                }
                if let Some(point) = target { steps.extend(clicks(point, context.geometry.ok_or_else(no_geometry)?, Button::Left, 1)); }
                return Ok(steps);
            }
            let keys = binding(intent, policy).ok_or_else(|| Fault::new("unknown_intent", "无法根据 intent 确定要发送的按键"))?;
            let mut steps = shortcuts(keys, target)?;
            if let Some(point) = target.filter(|_| matches!(intent, "advance" | "advance_dialogue")) {
                steps.truncate(1);
                steps.extend(clicks(point, context.geometry.ok_or_else(no_geometry)?, Button::Left, 1));
            }
            Ok(steps)
        }
        _ => Err(Fault::invalid("语义操作无效")),
    }
}

struct Transaction<'a> {
    shared: &'a Shared,
    guard: &'a SemGuard,
    policy: &'a StaticContext,
    accepted: usize,
    needs_unlock: bool,
    toggled: Option<Keyboard<'a>>,
    primary_sent: bool,
    hover: Option<Value>,
}

impl Transaction<'_> {
    fn guarded(&self) -> Result<()> { self.shared.lock().semantic_guard(self.guard) }

    fn send(&mut self, pointer: Option<PointerCheck>, action: impl FnOnce(&mut Held) -> Result<bool>) -> Result<bool> {
        let result = self.shared.lock().semantic_write(self.guard, pointer, action);
        if matches!(&result, Ok(true)) || matches!(&result, Err(error) if error.code == "partial_text_input") { self.accepted += 1; }
        result
    }

    fn write(&mut self, pointer: Option<PointerCheck>, action: impl FnOnce(&mut Held) -> bool) -> Result<()> {
        if self.send(pointer, |held| Ok(action(held)))? { Ok(()) } else { Err(input_failed()) }
    }

    fn delay(&self, milliseconds: u64) -> Result<()> {
        self.wait_until(Instant::now() + Duration::from_millis(milliseconds))
    }

    fn wait_until(&self, until: Instant) -> Result<()> {
        let wake = self.guard.deadline.map_or(until, |deadline| until.min(deadline));
        let mut state = self.shared.lock();
        loop {
            state.semantic_guard(self.guard)?;
            let remaining = wake.saturating_duration_since(Instant::now());
            if remaining.is_zero() { return Ok(()); }
            state = self.shared.wait(state, remaining);
        }
    }

    fn frame(&self, after: Option<(u64, Instant)>) -> Result<Arc<Frame>> {
        self.frame_within(after, FRAME_WAIT)
    }

    fn frame_within(&self, after: Option<(u64, Instant)>, timeout: Duration) -> Result<Arc<Frame>> {
        let deadline = Instant::now() + timeout;
        let mut state = self.shared.lock();
        loop {
            state.semantic_guard(self.guard)?;
            if let Some(frame) = state.latest(self.guard) {
                if after.map_or(true, |(id, time)| frame.meta.frame_id > id && frame.fetched_at >= time) { return Ok(frame); }
            }
            let remaining = deadline.saturating_duration_since(Instant::now());
            if remaining.is_zero() {
                return Err(if after.is_some() { Fault::new("frame_unavailable", "动作后未取得新游戏画面") } else { no_frame() });
            }
            state = self.shared.wait(state, remaining);
        }
    }

    fn fresh_frame(&self, previous: &Frame, delay: u64) -> Result<Arc<Frame>> {
        self.fresh_frame_within(previous, delay, FRAME_WAIT)
    }

    fn fresh_frame_within(&self, previous: &Frame, delay: u64, timeout: Duration) -> Result<Arc<Frame>> {
        self.delay(delay)?;
        let threshold = self.shared.lock().latest(self.guard).map_or(previous.meta.frame_id,
            |frame| frame.meta.frame_id.max(previous.meta.frame_id));
        self.frame_within(Some((threshold, Instant::now())), timeout)
    }

    fn pressed<T>(&mut self, key: Key, name: &str, pointer: Option<PointerCheck>, action: impl FnOnce(&mut Self) -> Result<T>) -> Result<T> {
        self.write(pointer, |held| held.transition(key, name, true))?;
        let result = action(self);
        let release = self.write(None, |held| held.transition(key, name, false));
        match result { Ok(value) => { release?; Ok(value) }, Err(error) => Err(error) }
    }

    fn tap(&mut self, key: Keyboard<'_>, primary: bool) -> Result<()> {
        self.pressed(key.key, key.name, None, |this| {
            if primary { this.primary_sent = true; }
            this.delay(this.policy.timing_hints.click_hold_ms)
        })
    }

    fn pointer<T>(&mut self, action: impl FnOnce(&mut Self) -> Result<T>) -> Result<T> {
        if !self.needs_unlock { return action(self); }
        let policy = self.policy;
        let policy = &policy.cursor_unlock;
        let key = Keyboard::parse(policy.key.as_deref().ok_or_else(|| Fault::new("cursor_locked", "游戏光标未显示且未配置解锁方式"))?)?;
        let settle_ms = policy.settle_ms;
        match policy.mode {
            CursorMode::Hold => self.pressed(key.key, key.name, None, |this| { this.delay(settle_ms)?; action(this) }),
            CursorMode::Toggle => {
                self.tap(key, false)?;
                self.toggled = Some(key);
                self.needs_unlock = false;
                self.delay(settle_ms)?;
                action(self)
            }
            CursorMode::None => Err(Fault::new("cursor_locked", "游戏光标未显示且未配置解锁方式")),
        }
    }

    fn hover(&mut self, point: Point, before: &Arc<Frame>) -> Result<Arc<Frame>> {
        self.write(Some(PointerCheck::Destination(point.screen)), |_| keys::move_absolute(point.screen))?;
        match self.fresh_frame_within(before, self.policy.timing_hints.pre_hover_ms, HOVER_FRAME_WAIT) {
            Ok(hovered) => {
                self.hover = Some(evidence::compare(before, &hovered, Some(point.fraction))?);
                Ok(hovered)
            }
            Err(error) if error.code == "frame_unavailable" => Ok(Arc::clone(before)),
            Err(error) => Err(error),
        }
    }

    fn click(&mut self, point: Point, button: Button, count: u8, before: &Arc<Frame>) -> Result<(Arc<Frame>, Arc<Frame>)> {
        self.pointer(|this| {
            let base = this.hover(point, before)?;
            let hold = this.policy.timing_hints.click_hold_ms;
            for index in 0..count {
                if index > 0 { this.delay(hold)?; }
                this.pressed(Key::Mouse(button), button.label(), Some(PointerCheck::Current(point.screen)), |this| {
                    this.primary_sent = true;
                    this.delay(hold)
                })?;
            }
            let after = this.fresh_frame(&base, this.policy.timing_hints.post_action_settle_ms)?;
            Ok((base, after))
        })
    }

    fn chord(&mut self, keys: &[Keyboard<'_>]) -> Result<()> {
        let Some((last, rest)) = keys.split_last() else { return Ok(()); };
        if let Some(first) = rest.first() {
            self.pressed(first.key, first.name, None, |this| this.chord(&keys[1..]))
        } else { self.tap(*last, true) }
    }

    fn paste(&mut self, text: &str) -> Result<()> {
        self.guarded()?;
        let paste = Paste::stage(text)?;
        let ctrl = Keyboard::parse("ctrl")?;
        let v = Keyboard::parse("v")?;
        let outcome = self.pressed(ctrl.key, ctrl.name, None, |this| {
            if !paste.still_staged() { return Err(Fault::new("clipboard_changed", "剪贴板已由其他应用修改")); }
            this.tap(v, true)
        }).and_then(|_| self.delay(300));
        let restored = paste.restore();
        outcome.and(restored)
    }

    fn type_text(&mut self, point: Point, text: &str, clear: Option<&[Keyboard<'_>]>, submit: Option<Keyboard<'_>>,
                 before: &Arc<Frame>, mode: Mode) -> Result<(Arc<Frame>, Value)> {
        let (hovered, mut focused) = self.click(point, Button::Left, 1, before)?;
        if mode != Mode::TextInput && evidence::compare(&hovered, &focused, Some(point.fraction))?["changed"] != true {
            return Err(Fault::new("text_focus_unverified", "无法从游戏画面确认文本框获得焦点"));
        }
        let settle = self.policy.timing_hints.post_action_settle_ms;
        if let Some(clear) = clear {
            self.chord(clear)?;
            self.tap(Keyboard::parse("backspace")?, true)?;
            focused = self.fresh_frame(&focused, settle)?;
        }
        let text_mode = self.policy.text_input.mode;
        let unicode = if text_mode == TextMode::ClipboardPaste { false } else {
            let batch = UnicodeBatch::new(text);
            self.send(None, |held| held.unicode(&batch))?
        };
        if !unicode {
            if text_mode == TextMode::Unicode { return Err(input_failed()); }
            self.paste(text)?;
        }
        let typed = self.fresh_frame(&focused, settle)?;
        let verification = evidence::compare(&focused, &typed, Some(point.fraction))?;
        if let Some(key) = submit.filter(|_| verification["changed"] == true) {
            self.tap(key, true)?;
            let after = self.fresh_frame(&typed, settle)?;
            let verification = evidence::compare(&typed, &after, None)?;
            return Ok((after, verification));
        }
        Ok((typed, verification))
    }

    fn perform(&mut self, step: &Step<'_>, before: &Arc<Frame>, mode: Mode) -> Result<(Arc<Frame>, Value)> {
        self.hover = None;
        let settle = self.policy.timing_hints.post_action_settle_ms;
        match step {
            Step::Click(point, button, count) => {
                let (base, after) = self.click(*point, *button, *count, before)?;
                let verification = evidence::compare(&base, &after, Some(point.fraction))?;
                Ok((after, verification))
            }
            Step::Key(key, point) => {
                self.tap(*key, true)?;
                let after = self.fresh_frame(before, settle)?;
                let verification = evidence::compare(before, &after, point.map(|point| point.fraction))?;
                Ok((after, verification))
            }
            Step::Scroll(delta, Some(point)) => self.pointer(|this| {
                let base = this.hover(*point, before)?;
                this.write(Some(PointerCheck::Current(point.screen)), |_| keys::raw_wheel(*delta))?;
                this.primary_sent = true;
                let after = this.fresh_frame(&base, settle)?;
                let verification = evidence::compare(&base, &after, Some(point.fraction))?;
                Ok((after, verification))
            }),
            Step::Scroll(delta, None) => {
                self.write(Some(PointerCheck::Client), |_| keys::raw_wheel(*delta))?;
                self.primary_sent = true;
                let after = self.fresh_frame(before, settle)?;
                let verification = evidence::compare(before, &after, None)?;
                Ok((after, verification))
            }
            Step::Text { point, text, clear, submit } => self.type_text(*point, text, clear.as_deref(), *submit, before, mode),
        }
    }

    fn rollback_cursor(&mut self) {
        // Reverse only our own verified toggle before any click, scroll, typing or shortcut.
        if let Some(key) = self.toggled.filter(|_| !self.primary_sent) {
            if window::cursor(self.guard.bbox).is_some_and(|(visible, _)| visible) && self.guarded().is_ok() {
                let _ = self.tap(key, false);
            }
        }
    }
}

fn failure(error: Fault, action: Option<&str>, attempts: Option<Vec<Value>>, accepted: usize) -> Value {
    let code = if error.code == "invalid_argument" { "invalid_semantic_action" } else { error.code };
    let handoff = matches!(code, "forbidden_intent" | "elevation_required" | "revoked" | "input_failed" | "input_rejected");
    let mut response = json!({"code":code,"error":error.reason,"reason":error.reason,"input_sent":accepted > 0,"handoff":handoff});
    if let Some(action) = action { response["action"] = json!(action); }
    if let Some(attempts) = attempts {
        if let Some(verification) = attempts.last().and_then(|attempt| attempt.get("verification")) {
            response["after_frame_id"] = verification["after_frame_id"].clone();
            response["verification"] = verification.clone();
        }
        response["attempts"] = json!(attempts);
    }
    response
}

fn action_name(operation: &str, record: &Value, intent: &str, needs_unlock: bool) -> &'static str {
    match operation {
        "ui_click" => if needs_unlock { "unlock_cursor_and_click" } else { "click" },
        "ui_type_text" => "focus_and_input_text",
        "ui_scroll" => "scroll_panel",
        _ if record.get("key").is_some() => "tap_key",
        _ if record.get("choice").is_some() || intent == "select_choice" => "select_ui_choice",
        _ if matches!(intent, "advance" | "advance_dialogue") => "advance_dialogue",
        _ => "tap_key",
    }
}

fn hold_parameters(record: &Value) -> Result<(Vec<Keyboard<'_>>, u64)> {
    let duration = timed_duration(record)?;
    let values = record["keys"].as_array().filter(|keys| (1..=4).contains(&keys.len()))
        .ok_or_else(|| Fault::invalid("keys 必须包含 1–4 个游戏键"))?;
    let mut unique = BTreeSet::new();
    let mut keys = Vec::with_capacity(values.len());
    for value in values {
        let name = value.as_str().ok_or_else(|| Fault::invalid("keys 必须包含游戏键名称"))?;
        let key = game_key(name)?;
        if !unique.insert(name) { return Err(Fault::invalid("keys 不能重复")); }
        keys.push(key);
    }
    let alt = unique.contains("alt") || unique.contains("altright");
    let ctrl = unique.contains("ctrl") || unique.contains("ctrlright");
    if (alt && (unique.contains("tab") || unique.contains("f4") || unique.contains("esc")
        || unique.contains("space") || (ctrl && unique.contains("delete")))) || (ctrl && unique.contains("esc")) {
        return Err(Fault::invalid("keys 不允许系统快捷键"));
    }
    Ok((keys, duration))
}

fn timed_duration(record: &Value) -> Result<u64> {
    record["duration_ms"].as_u64().filter(|ms| (1..=3000).contains(ms))
        .ok_or_else(|| Fault::invalid("duration_ms 必须是 1–3000 的整数"))
}

fn game_key(name: &str) -> Result<Keyboard<'_>> {
    if (name.len() == 1 && name.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit()))
        || matches!(name, "up" | "down" | "left" | "right" | "space" | "shift" | "shiftright" |
            "ctrl" | "ctrlright" | "alt" | "altright" | "tab" | "esc" | "enter" | "backspace" |
            "insert" | "delete" | "home" | "end" | "pageup" | "pagedown" |
            "f1" | "f2" | "f3" | "f4" | "f5" | "f6" | "f7" | "f8" | "f9" | "f10" | "f11") {
        Keyboard::parse(name)
    } else {
        Err(Fault::invalid("不支持的游戏键"))
    }
}

enum SequenceStep<'a> {
    Click(Point, Button),
    Tap(Keyboard<'a>),
    Hold(Vec<Keyboard<'a>>, u64),
    Wait(u64),
}

fn prepare_sequence<'a>(record: &'a Value, context: &SemContext, budget: u64) -> Result<Vec<SequenceStep<'a>>> {
    let steps = record["steps"].as_array().filter(|steps| (1..=12).contains(&steps.len()))
        .ok_or_else(|| Fault::invalid("steps 必须包含 1–12 个步骤"))?;
    let mut total = 0;
    let mut prepared = Vec::with_capacity(steps.len());
    for step in steps {
        let fields = step.as_object().ok_or_else(|| Fault::invalid("步骤必须是对象"))?;
        checked_intent(step, &context.policy)?;
        let (step, allowed): (_, &[&str]) = match step["type"].as_str() {
            Some("click") => {
                let point = Point::parse(&step["target"], context.geometry)?;
                (SequenceStep::Click(point, click_button(step)?), &["target", "button", "intent"])
            }
            Some("tap") => {
                let name = step["key"].as_str().ok_or_else(|| Fault::invalid("key 必须是游戏键名称"))?;
                (SequenceStep::Tap(game_key(name)?), &["key", "intent"])
            }
            Some("hold") => {
                let (keys, duration) = hold_parameters(step)?;
                total += duration;
                (SequenceStep::Hold(keys, duration), &["keys", "duration_ms", "intent"])
            }
            Some("wait") => {
                let duration = timed_duration(step)?;
                total += duration;
                (SequenceStep::Wait(duration), &["duration_ms"])
            }
            _ => return Err(Fault::invalid("步骤 type 必须是 click、tap、hold 或 wait")),
        };
        if fields.keys().any(|field| field != "type" && !allowed.contains(&field.as_str())) {
            return Err(Fault::invalid("步骤含有无效字段"));
        }
        prepared.push(step);
    }
    if total > budget { return Err(Fault::invalid("hold 和 wait 的总时长超出 max_duration_ms")); }
    if prepared.iter().any(|step| matches!(step, SequenceStep::Click(..))) {
        if let Some(key) = &context.policy.cursor_unlock.key { Keyboard::parse(key)?; }
    }
    Ok(prepared)
}

impl Transaction<'_> {
    fn sequence_step(&mut self, step: &SequenceStep<'_>) -> Result<()> {
        match step {
            SequenceStep::Click(point, button) => {
                self.guarded()?;
                self.needs_unlock = !window::cursor(self.guard.bbox).is_some_and(|(visible, _)| visible);
                let unlocking = self.needs_unlock && self.policy.cursor_unlock.mode != CursorMode::None;
                if unlocking { self.shared.lock().sequence_cursor_unlocking(true); }
                let result = self.pointer(|this| {
                    this.write(Some(PointerCheck::Destination(point.screen)), |_| keys::move_absolute(point.screen))?;
                    this.delay(this.policy.timing_hints.pre_hover_ms)?;
                    this.pressed(Key::Mouse(*button), button.label(), Some(PointerCheck::Current(point.screen)), |this| {
                        this.primary_sent = true;
                        this.delay(this.policy.timing_hints.click_hold_ms)
                    })
                });
                if unlocking { self.shared.lock().sequence_cursor_unlocking(false); }
                result
            }
            SequenceStep::Tap(key) => self.tap(*key, true),
            SequenceStep::Hold(keys, duration) => {
                for key in keys {
                    self.write(None, |held| held.transition(key.key, key.name, true))?;
                }
                self.delay(*duration)?;
                for key in keys.iter().rev() {
                    self.write(None, |held| held.transition(key.key, key.name, false))?;
                }
                Ok(())
            }
            SequenceStep::Wait(duration) => self.delay(*duration),
        }
    }
}

fn sequence_receipt(record: &Value, started: Instant, steps: usize, sent: bool, released: bool, error: Option<Fault>) -> Value {
    let mut result = json!({"action":"ui_sequence","sequence_id":record["sequence_id"],"input_sent":sent,
        "released":released,"steps_executed":steps,"elapsed_ms":started.elapsed().as_millis() as u64,
        "stop_reason":error.as_ref().map_or("completed", |error| error.code)});
    if let Some(error) = error {
        result["code"] = json!(error.code);
        result["error"] = json!(error.reason);
        result["reason"] = result["error"].clone();
    }
    result
}

pub(super) fn sequence_failure(record: &Value, started: Instant, error: Fault) -> Value {
    sequence_receipt(record, started, 0, false, true, Some(error))
}

fn sequence_after_frame(shared: &Shared, guard: &SemGuard, after_id: u64, after_time: Instant) -> Option<Arc<Frame>> {
    let deadline = Instant::now() + FRAME_WAIT;
    let mut state = shared.lock();
    while state.sequence_evidence_available(guard) {
        if let Some(frame) = state.latest(guard).filter(|frame| frame.meta.frame_id > after_id && frame.fetched_at >= after_time) {
            return Some(frame);
        }
        let remaining = deadline.saturating_duration_since(Instant::now());
        if remaining.is_zero() { break; }
        state = shared.wait(state, remaining);
    }
    None
}

pub(super) fn run_sequence(shared: &Shared, record: &Value, generation: u64, started: Instant, budget: u64) -> Result<Value> {
    let context = shared.lock().semantic_context(record, generation)?;
    let steps = prepare_sequence(record, &context, budget)?;
    if context.mode == Mode::Unknown { return Err(Fault::new("unknown_interaction_mode", "当前游戏交互模式无法确认")); }
    let geometry = context.geometry.ok_or_else(no_geometry)?;
    let mut state = shared.lock();
    let guard = state.begin_semantic(record, context.generation, geometry)?;
    let before = state.latest(&guard);
    drop(state);
    shared.notify();

    let mut transaction = Transaction { shared, guard: &guard, policy: &context.policy, accepted: 0,
        needs_unlock: false, toggled: None, primary_sent: false, hover: None };
    let mut steps_executed = 0;
    let outcome = steps.iter().try_for_each(|step| {
        transaction.sequence_step(step)?;
        steps_executed += 1;
        Ok(())
    });
    let mut state = shared.lock();
    let outcome = outcome.and_then(|()| state.semantic_guard(&guard));
    let released = state.finish_sequence_input(&guard);
    let after_id = state.latest(&guard).as_ref().map_or(0, |frame| frame.meta.frame_id);
    let after_time = Instant::now();
    drop(state);
    let mut result = sequence_receipt(record, started, steps_executed, transaction.accepted != 0, released,
        outcome.err().or_else(|| (!released).then(input_failed)));
    let after = if released { sequence_after_frame(shared, &guard, after_id, after_time) } else { None };
    if let Some(after) = after {
        result["after_frame_id"] = json!(after.meta.frame_id);
        if let Some(verification) = before.as_ref().and_then(|before| evidence::compare(before, &after, None).ok()) {
            result["verification"] = verification;
        }
    } else {
        result["after_frame_error"] = json!("动作后未取得新游戏画面");
    }
    if let Err(error) = shared.lock().publish_semantic(record, context.generation, Some(&guard), &result, transaction.accepted) {
        if result.get("code").is_none() {
            result["stop_reason"] = json!(error.code);
            result["code"] = json!(error.code);
            result["error"] = json!(error.reason);
            result["reason"] = result["error"].clone();
        }
    }
    shared.notify();
    Ok(result)
}

fn run_hold(shared: &Shared, record: &Value, generation: u64) -> Result<Value> {
    let scene_button = record["keys"].as_array().and_then(|keys| match keys.as_slice() {
        [key] => match key.as_str() {
            Some(name @ ("lmb" | "rmb" | "mmb")) => Button::parse(name),
            _ => None,
        },
        _ => None,
    });
    let (keys, duration) = match scene_button {
        Some(_) => (Vec::new(), timed_duration(record)?),
        None => hold_parameters(record)?,
    };
    let context = shared.lock().semantic_context(record, generation)?;
    checked_intent(record, &context.policy)?;
    if context.mode == Mode::Unknown { return Err(Fault::new("unknown_interaction_mode", "当前游戏交互模式无法确认")); }
    if scene_button.is_some() && (context.mode != Mode::Camera || context.visible) {
        return Err(Fault::new("scene_mouse_unavailable", "仅在光标隐藏的 3D 视角中支持大世界鼠标按键"));
    }
    let geometry = context.geometry.ok_or_else(no_geometry)?;
    let guard = shared.lock().begin_semantic(record, context.generation, geometry)?;
    let mut transaction = Transaction { shared, guard: &guard, policy: &context.policy, accepted: 0,
        needs_unlock: false, toggled: None, primary_sent: false, hover: None };
    let mut started = None;
    let mut sent = 0;
    let outcome: Result<Arc<Frame>> = (|| {
        let before = transaction.frame(None)?;
        let keyboard = keys.iter().map(|key| (key.key, key.name));
        let mouse = scene_button.map(|button| (Key::Mouse(button), button.label()));
        for (key, name) in keyboard.chain(mouse) {
            let pointer = matches!(key, Key::Mouse(_)).then_some(PointerCheck::Client);
            transaction.write(pointer, |held| held.transition(key, name, true))?;
            sent += 1;
        }
        let length = Duration::from_millis(duration);
        let start = shared.lock().arm_timed_hold(&guard, length)?;
        started = Some(start);
        transaction.wait_until(start + length)?;
        Ok(before)
    })();
    let mut state = shared.lock();
    let outcome = outcome.and_then(|before| state.semantic_guard(&guard).map(|()| before));
    let (released, released_at) = state.release_semantic_keys(&guard);
    let held_ms = started.map(|start| released_at.saturating_duration_since(start).as_millis() as u64);
    drop(state);
    let mut reply = json!({"action":"hold_keys", "input_sent":sent > 0, "released":released, "duration_ms":duration});
    let failure = match outcome {
        Ok(before) if released => {
            reply["held_ms"] = json!(held_ms);
            match transaction.fresh_frame(&before, context.policy.timing_hints.post_action_settle_ms) {
                Ok(after) => {
                    reply["after_frame_id"] = json!(after.meta.frame_id);
                    if let Ok(verification) = evidence::compare(&before, &after, None) { reply["verification"] = verification; }
                }
                Err(error) => reply["after_frame_error"] = json!(error.reason),
            }
            None
        }
        Ok(_) => Some(input_failed()),
        Err(error) => Some(error),
    };
    if let Some(error) = failure {
        reply["code"] = json!(error.code);
        reply["error"] = json!(error.reason);
        reply["reason"] = reply["error"].clone();
    }
    shared.lock().publish_semantic(record, context.generation, Some(&guard), &reply, sent)?;
    shared.notify();
    Ok(reply)
}

pub(super) fn run(shared: &Shared, operation: &str, record: &Value, generation: u64) -> Result<Value> {
    if operation == "ui_hold_keys" { return run_hold(shared, record, generation); }
    let context = shared.lock().semantic_context(record, generation)?;
    let prepared = (|| {
        let intent = checked_intent(record, &context.policy)?;
        let mut steps = prepare(operation, record, &context, &intent)?;
        steps.truncate(MAX_ATTEMPTS);
        if steps.is_empty() { return Err(Fault::new("missing_binding", "当前游戏没有配置可用的按键或点击目标")); }
        if context.mode == Mode::Unknown { return Err(Fault::new("unknown_interaction_mode", "当前游戏交互模式无法确认")); }
        let needs_unlock = context.mode == Mode::Camera || !context.visible;
        if needs_unlock && steps.iter().any(Step::pointer) {
            if context.policy.cursor_unlock.mode == CursorMode::None {
                if !matches!(steps.first(), Some(Step::Key(..))) { return Err(Fault::new("cursor_locked", "游戏光标未显示且未配置解锁方式")); }
                steps.retain(|step| matches!(step, Step::Key(..)));
            } else if let Some(key) = context.policy.cursor_unlock.key.as_deref() { Keyboard::parse(key)?; }
        }
        let geometry = context.geometry.ok_or_else(no_geometry)?;
        Ok((steps, needs_unlock, action_name(operation, record, &intent, needs_unlock), geometry))
    })();
    let (steps, needs_unlock, action, geometry) = match prepared {
        Ok(result) => result,
        Err(error) => {
            let reply = failure(error, None, None, 0);
            shared.lock().publish_semantic(record, context.generation, None, &reply, 0)?;
            return Ok(reply);
        }
    };
    let guard = shared.lock().begin_semantic(record, context.generation, geometry)?;
    shared.notify();
    let mut transaction = Transaction { shared, guard: &guard, policy: &context.policy, accepted:0,
        needs_unlock, toggled:None, primary_sent:false, hover:None };
    let mut attempts = Vec::new();
    let result = (|| {
        let mut current = transaction.frame(None)?;
        for step in &steps {
            attempts.push(json!({"action":step.label()}));
            let (after, verification) = transaction.perform(step, &current, context.mode)?;
            let attempt = attempts.last_mut().unwrap();
            attempt["verification"] = verification.clone();
            if let Some(hover) = transaction.hover.take() { attempt["hover"] = hover; }
            current = after;
            if verification["changed"] == true {
                transaction.guarded()?;
                return Ok((current.meta.frame_id, verification));
            }
        }
        Err(Fault::new("action_unverified", "未观察到语义操作引起的可见变化"))
    })();
    let mut state;
    let reply = match result {
        Ok((after_frame_id, verification)) => {
            state = shared.lock();
            match state.semantic_guard(&guard) {
                Ok(()) => json!({"input_sent":true,"after_frame_id":after_frame_id,"verification":verification,"action":action,"attempts":attempts}),
                Err(error) => failure(error, Some(action), Some(attempts), transaction.accepted),
            }
        }
        Err(error) => {
            if let Some(hover) = transaction.hover.take() {
                if let Some(attempt) = attempts.last_mut() { attempt["hover"] = hover; }
            }
            transaction.rollback_cursor();
            state = shared.lock();
            if (transaction.primary_sent || transaction.accepted > 0) && error.code == "frame_unavailable" {
                let mut reply = failure(error, Some(action), Some(attempts), transaction.accepted.max(1));
                reply["after_frame_error"] = reply["error"].clone();
                if let Some(latest) = state.latest(&guard) {
                    reply["frame_id"] = json!(latest.meta.frame_id);
                }
                reply
            } else {
                failure(error, Some(action), Some(attempts), transaction.accepted)
            }
        }
    };
    state.publish_semantic(record, context.generation, Some(&guard), &reply, transaction.accepted)?;
    drop(state);
    shared.notify();
    Ok(reply)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn context() -> SemContext {
        SemContext { policy:Arc::new(StaticContext::default()), geometry:Some(Geometry { bbox:[-300,-200,100,100],
            dpi:144, awareness:"per_monitor_v2" }), mode:Mode::UiCursorFree, visible:true, generation:0 }
    }

    #[test]
    fn recoverable_semantic_failures_keep_the_input_and_verification_receipt() {
        for action in ["unlock_cursor_and_click", "tap_key"] {
            let reply = failure(Fault::new("action_unverified", "画面未变化"), Some(action),
                Some(vec![json!({"verification":{"changed":false,"after_frame_id":17}})]), 2);
            assert_eq!(reply["action"], action);
            assert_eq!(reply["input_sent"], true);
            assert_eq!(reply["handoff"], false);
            assert_eq!(reply["after_frame_id"], 17);
            assert_eq!(reply["verification"]["changed"], false);
        }
        for code in ["stale_world_epoch", "cursor_locked", "missing_binding", "unknown_interaction_mode",
            "invalid_argument", "frame_unavailable", "geometry_unavailable"] {
            let reply = failure(Fault::new(code, "需要重新观察"), None, None, 0);
            assert_eq!(reply["handoff"], false, "{code}");
            assert_eq!(reply["input_sent"], false, "{code}");
        }
        let fenced = failure(Fault::new("forbidden_intent", "需要接管"), None, None, 0);
        assert_eq!(fenced["handoff"], true);
    }

    #[test]
    fn click_prepares_a_local_nudge_inside_physical_client() {
        let context = context();
        let record = json!({"target":{"x":1,"y":0}});
        let steps = prepare("ui_click", &record, &context, "").unwrap();
        assert!(matches!(&steps[0], Step::Click(Point { screen:[99,-200], .. }, _, 1)));
        assert!(matches!(&steps[1], Step::Click(Point { screen:[97,-198], .. }, _, 1)));
    }

    #[test]
    fn prevents_hotkey_and_rejects_invalid_text_before_input() {
        let context = context();
        let key = json!({"key":"F12"});
        let text = json!({"target":{"x":0,"y":0},"text":"hello\nworld"});
        assert!(matches!(prepare("ui_tap_key", &key, &context, ""), Err(error) if error.code == "forbidden_key"));
        assert!(matches!(prepare("ui_type_text", &text, &context, ""), Err(error) if error.code == "invalid_argument"));
    }

    #[test]
    fn timed_keys_require_a_bounded_duration_and_game_keyboard_chord() {
        let valid = json!({"keys":["shift", "w"],"duration_ms":1200});
        let (keys, duration) = hold_parameters(&valid).unwrap();
        assert_eq!(duration, 1200);
        assert_eq!(keys.iter().map(|key| key.name).collect::<Vec<_>>(), ["shift", "w"]);
        for record in [json!({"keys":["w"],"duration_ms":0}), json!({"keys":["w"],"duration_ms":3001}),
            json!({"keys":["ctrl","f12"],"duration_ms":100}), json!({"keys":["alt","tab"],"duration_ms":100}),
            json!({"keys":["w","w"],"duration_ms":100})] {
            assert!(hold_parameters(&record).is_err());
        }
    }

    #[test]
    fn sequence_prepares_all_steps_in_order_with_physical_coordinates() {
        let record = json!({"steps":[
            {"type":"click","target":{"x":1,"y":0},"button":"right"},
            {"type":"tap","key":"enter"},
            {"type":"hold","keys":["shift","w"],"duration_ms":1200},
            {"type":"wait","duration_ms":300}
        ]});
        let steps = prepare_sequence(&record, &context(), 1500).unwrap();
        assert!(matches!(steps.as_slice(), [
            SequenceStep::Click(Point { screen: [99, -200], .. }, Button::Right),
            SequenceStep::Tap(Keyboard { name: "enter", .. }),
            SequenceStep::Hold(keys, 1200),
            SequenceStep::Wait(300)
        ] if keys[0].name == "shift" && keys[1].name == "w"));
        assert!(prepare_sequence(&record, &context(), 1499).is_err());
    }

    #[test]
    fn sequence_rejects_an_invalid_or_protected_later_step() {
        for (step, code) in [
            (json!({"type":"tap","key":"enter","intent":"Reset Settings"}), "forbidden_intent"),
            (json!({"type":"tap","key":"f12"}), "invalid_argument"),
            (json!({"type":"hold","keys":["alt","tab"],"duration_ms":1}), "invalid_argument"),
            (json!({"type":"click","target":{"x":1.1,"y":0}}), "invalid_argument"),
            (json!({"type":"wait","duration_ms":3001}), "invalid_argument"),
        ] {
            let record = json!({"steps":[{"type":"tap","key":"enter"}, step]});
            assert!(matches!(prepare_sequence(&record, &context(), 8000), Err(error) if error.code == code));
        }
        for steps in [vec![], vec![json!({"type":"wait","duration_ms":1}); 13]] {
            let record = json!({"steps":steps});
            assert!(prepare_sequence(&record, &context(), 8000).is_err());
        }
    }

    struct InputTraceGuard;

    impl InputTraceGuard {
        fn start() -> Self {
            keys::TEST_TRANSITIONS.with(|trace| *trace.borrow_mut() = Some(Vec::new()));
            keys::TEST_MOVES.with(|trace| *trace.borrow_mut() = Some(Vec::new()));
            Self
        }
    }

    impl Drop for InputTraceGuard {
        fn drop(&mut self) {
            keys::TEST_TRANSITIONS.with(|trace| { *trace.borrow_mut() = None; });
            keys::TEST_MOVES.with(|trace| { *trace.borrow_mut() = None; });
        }
    }

    fn test_frame(frame_id: u64, bbox: [i32; 4], fill: u8, mark_center: bool) -> Arc<Frame> {
        let mut pixels = vec![fill; 80 * 60 * 3];
        if mark_center {
            for y in 27..33 {
                for x in 37..43 {
                    pixels[(y * 80 + x) * 3..(y * 80 + x + 1) * 3].fill(200);
                }
            }
        }
        Arc::new(Frame {
            meta: evidence::Metadata {
                frame_id, elapsed: frame_id as f64 * 0.1, captured_at: super::super::unix_seconds(),
                width: 80, height: 60, client_bbox: bbox, file: format!("frames/{frame_id:08}.jpg"),
            },
            fetched_at: Instant::now(),
            pixels,
        })
    }

    fn test_shared(bbox: [i32; 4], mode: Mode, pre_hover_ms: u64, click_hold_ms: u64, post_action_settle_ms: u64) -> (Arc<Shared>, u64) {
        use std::sync::{atomic::AtomicBool, mpsc, Condvar, Mutex};
        let (tx, _rx) = mpsc::channel();
        let mut state = super::super::state::State::new(tx);
        let mut policy = StaticContext::default();
        policy.timing_hints.pre_hover_ms = pre_hover_ms;
        policy.timing_hints.click_hold_ms = click_hold_ms;
        policy.timing_hints.post_action_settle_ms = post_action_settle_ms;
        let geometry = Geometry { bbox, dpi: 96, awareness: "per_monitor_v2" };
        state.seed_semantic_test("session", "grant", geometry, mode, mode == Mode::UiCursorFree, policy, test_frame(1, bbox, 10, false));
        let generation = state.input_generation();
        let shared = Arc::new(Shared {
            state: Mutex::new(state),
            changed: Condvar::new(),
            semantic_running: AtomicBool::new(false),
            output: mpsc::channel().0,
        });
        (shared, generation)
    }

    #[test]
    fn scene_mouse_hold_releases_without_moving_the_cursor_and_rejects_ui_mode() {
        let _trace = InputTraceGuard::start();
        let bbox = [0, 0, 100, 100];
        let mut record = json!({"op":"ui_hold_keys","session_id":"session","grant_id":"grant","keys":["lmb"],"duration_ms":20});
        let (ui, ui_generation) = test_shared(bbox, Mode::UiCursorFree, 0, 5, 0);
        record["expected_epoch"] = ui.lock().context(&record).unwrap()["runtime"]["world_epoch"].clone();
        let invalid = run(&ui, "ui_hold_keys", &record, ui_generation);
        assert!(matches!(invalid, Err(error) if error.code == "scene_mouse_unavailable"));
        assert!(keys::TEST_TRANSITIONS.with(|trace| trace.borrow().as_ref().unwrap().is_empty()));

        let (scene, generation) = test_shared(bbox, Mode::Camera, 0, 5, 0);
        record["expected_epoch"] = scene.lock().context(&record).unwrap()["runtime"]["world_epoch"].clone();
        let reply = run(&scene, "ui_hold_keys", &record, generation).unwrap();
        assert_eq!(reply["input_sent"], true);
        assert_eq!(reply["released"], true);
        assert!(keys::TEST_MOVES.with(|trace| trace.borrow().as_ref().unwrap().is_empty()));
        let transitions = keys::TEST_TRANSITIONS.with(|trace| trace.borrow().clone().unwrap());
        assert!(transitions == [(Key::Mouse(Button::Left), true), (Key::Mouse(Button::Left), false)]);
    }

    #[test]
    fn click_still_executes_and_uses_before_frame_when_hover_times_out() {
        let _trace = InputTraceGuard::start();
        let bbox = [0, 0, 100, 100];
        let (shared, generation) = test_shared(bbox, Mode::UiCursorFree, 0, 5, 10);
        let pusher = Arc::clone(&shared);
        let handle = std::thread::spawn(move || {
            // Let hover wait exceed HOVER_FRAME_WAIT (250ms) and click settle on Windows 15.6ms timer ticks,
            // then publish a changed post-click frame well within FRAME_WAIT (950ms).
            std::thread::sleep(Duration::from_millis(420));
            pusher.lock().push_test_frame(test_frame(2, bbox, 10, true));
            pusher.notify();
        });

        let record = json!({"op":"ui_click","session_id":"session","grant_id":"grant","target":{"x":0.5,"y":0.5}});
        let reply = run(&shared, "ui_click", &record, generation).unwrap();
        handle.join().unwrap();

        assert_eq!(reply["action"], "click");
        assert_eq!(reply["input_sent"], true);
        assert_eq!(reply["after_frame_id"], 2);
        assert_eq!(reply["verification"]["before_frame_id"], 1);
        assert_eq!(reply["verification"]["changed"], true);
        assert!(reply["attempts"][0].get("hover").is_none());

        let moves = keys::TEST_MOVES.with(|trace| trace.borrow().clone().unwrap());
        let transitions = keys::TEST_TRANSITIONS.with(|trace| trace.borrow().clone().unwrap());
        assert_eq!(moves, vec![[50, 50]]);
        assert!(transitions == [(Key::Mouse(Button::Left), true), (Key::Mouse(Button::Left), false)]);
    }

    #[test]
    fn click_proceeds_when_hover_frame_has_small_pixel_diff() {
        let _trace = InputTraceGuard::start();
        let bbox = [0, 0, 100, 100];
        let (shared, generation) = test_shared(bbox, Mode::UiCursorFree, 5, 5, 10);
        let pusher = Arc::clone(&shared);
        let handle = std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(50));
            pusher.lock().push_test_frame(test_frame(2, bbox, 10, false));
            pusher.notify();
            std::thread::sleep(Duration::from_millis(140));
            pusher.lock().push_test_frame(test_frame(3, bbox, 10, true));
            pusher.notify();
        });

        let record = json!({"op":"ui_click","session_id":"session","grant_id":"grant","target":{"x":0.5,"y":0.5}});
        let reply = run(&shared, "ui_click", &record, generation).unwrap();
        handle.join().unwrap();

        assert_eq!(reply["input_sent"], true);
        assert_eq!(reply["after_frame_id"], 3);
        assert_eq!(reply["attempts"][0]["hover"]["changed"], false);
        assert_eq!(reply["verification"]["before_frame_id"], 2);
        assert_eq!(reply["verification"]["changed"], true);
        let transitions = keys::TEST_TRANSITIONS.with(|trace| trace.borrow().clone().unwrap());
        assert!(transitions == [(Key::Mouse(Button::Left), true), (Key::Mouse(Button::Left), false)]);
    }

    #[test]
    fn post_action_frame_unavailable_returns_non_handoff_receipt_with_input_sent_and_frame_id() {
        let _trace = InputTraceGuard::start();
        let bbox = [0, 0, 100, 100];
        let (shared, generation) = test_shared(bbox, Mode::UiCursorFree, 10, 10, 20);
        let record = json!({"op":"ui_click","session_id":"session","grant_id":"grant","target":{"x":0.5,"y":0.5}});
        let reply = run(&shared, "ui_click", &record, generation).unwrap();

        assert_eq!(reply["action"], "click");
        assert_eq!(reply["input_sent"], true);
        assert_eq!(reply["code"], "frame_unavailable");
        assert_eq!(reply["error"], "动作后未取得新游戏画面");
        assert_eq!(reply["after_frame_error"], "动作后未取得新游戏画面");
        assert_eq!(reply["handoff"], false);
        assert_eq!(reply["frame_id"], 1);
        let transitions = keys::TEST_TRANSITIONS.with(|trace| trace.borrow().clone().unwrap());
        assert!(transitions == [(Key::Mouse(Button::Left), true), (Key::Mouse(Button::Left), false)]);
    }
}
