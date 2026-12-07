use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use super::{keys::Key, window::Geometry, Fault, Result};

#[derive(Clone, Deserialize, Serialize, Default)]
#[serde(default, deny_unknown_fields)]
pub(super) struct StaticContext {
    pub cursor_unlock: CursorUnlock,
    pub text_input: TextInput,
    pub semantic_bindings: Bindings,
    pub safety_fences: Fences,
    pub timing_hints: Timings,
    pub input_backend: Backend,
    pub background_policy: BackgroundPolicy,
}

#[derive(Clone, Copy, Deserialize, Serialize, PartialEq, Eq, Default)]
#[serde(rename_all = "snake_case")]
pub(super) enum CursorMode { #[default] None, Hold, Toggle }

#[derive(Clone, Deserialize, Serialize)]
#[serde(default, deny_unknown_fields)]
pub(super) struct CursorUnlock {
    pub mode: CursorMode,
    pub key: Option<String>,
    pub settle_ms: u64,
}

impl Default for CursorUnlock {
    fn default() -> Self { Self { mode: CursorMode::None, key: None, settle_ms: 70 } }
}

#[derive(Clone, Copy, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub(super) enum TextMode { Auto, Unicode, ClipboardPaste }

#[derive(Clone, Deserialize, Serialize)]
#[serde(default, deny_unknown_fields)]
pub(super) struct TextInput { pub mode: TextMode, pub clear_chord: Vec<String> }

impl Default for TextInput {
    fn default() -> Self { Self { mode: TextMode::Auto, clear_chord: vec!["ctrl".into(), "a".into()] } }
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(default, deny_unknown_fields)]
pub(super) struct Bindings {
    pub dialogue_advance_keys: Vec<String>,
    pub choice_keys: Vec<String>,
    pub confirm_keys: Vec<String>,
    pub cancel_keys: Vec<String>,
}

impl Default for Bindings {
    fn default() -> Self {
        Self { dialogue_advance_keys: vec!["space".into()], choice_keys: Vec::new(),
            confirm_keys: vec!["enter".into()], cancel_keys: vec!["esc".into()] }
    }
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(default, deny_unknown_fields)]
pub(super) struct Fences { pub forbidden_intents: Vec<String> }

impl Default for Fences {
    fn default() -> Self {
        Self { forbidden_intents: ["login", "payment", "purchase", "delete_account", "reset_settings"]
            .into_iter().map(String::from).collect() }
    }
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(default, deny_unknown_fields)]
pub(super) struct Timings { pub pre_hover_ms: u64, pub click_hold_ms: u64, pub post_action_settle_ms: u64 }

impl Default for Timings {
    fn default() -> Self { Self { pre_hover_ms: 60, click_hold_ms: 60, post_action_settle_ms: 180 } }
}

#[derive(Clone, Deserialize, Serialize, PartialEq, Eq, Default)]
#[serde(rename_all = "snake_case")]
pub(super) enum Backend { #[default] Sendinput, PostMessage, Vigembus, ChildSession, GpuPProxy }

#[derive(Clone, Deserialize, Serialize, Default)]
#[serde(rename_all = "snake_case")]
pub(super) enum BackgroundPolicy { #[default] Foreground, ActionLadder, IsolatedSession }

pub(super) fn intent(value: &str) -> Result<String> {
    let mut result = String::new();
    let mut separator = false;
    for ch in value.trim().chars() {
        if ch == '-' || ch.is_whitespace() {
            if !separator { result.push('_'); }
            separator = true;
        } else {
            result.push(ch.to_ascii_lowercase());
            separator = false;
        }
    }
    if result.len() > 64 || !result.as_bytes().first().is_some_and(u8::is_ascii_lowercase)
        || result.bytes().any(|b| !b.is_ascii_lowercase() && !b.is_ascii_digit() && b != b'_') {
        return Err(Fault::invalid("intent 格式无效"));
    }
    Ok(result)
}

pub(super) fn keyboard_key(value: &mut String) -> Result<()> {
    let name = value.trim().to_ascii_lowercase();
    if Key::keyboard(&name).is_none() { return Err(Fault::invalid("按键不受支持")); }
    *value = name;
    Ok(())
}

impl StaticContext {
    pub fn validate(&mut self) -> Result<()> {
        if self.input_backend != Backend::Sendinput {
            return Err(Fault::new("unsupported_input_backend", "当前工作台未注册所选输入后端"));
        }
        match (&self.cursor_unlock.mode, &mut self.cursor_unlock.key) {
            (CursorMode::None, None) => (),
            (CursorMode::Hold | CursorMode::Toggle, Some(key)) => keyboard_key(key)?,
            _ => return Err(Fault::invalid("cursor_unlock.mode 与 key 不匹配")),
        }
        let mut chord = std::collections::BTreeSet::new();
        for key in &mut self.text_input.clear_chord {
            keyboard_key(key)?;
            if !chord.insert(Key::keyboard(key)) || chord.len() > 4 {
                return Err(Fault::invalid("text_input.clear_chord 最多允许四个不同的按键"));
            }
        }
        for keys in [&mut self.semantic_bindings.dialogue_advance_keys, &mut self.semantic_bindings.choice_keys,
            &mut self.semantic_bindings.confirm_keys, &mut self.semantic_bindings.cancel_keys] {
            for key in keys { keyboard_key(key)?; }
        }
        for name in &mut self.safety_fences.forbidden_intents { *name = intent(name)?; }
        for timing in [self.cursor_unlock.settle_ms, self.timing_hints.pre_hover_ms,
            self.timing_hints.click_hold_ms, self.timing_hints.post_action_settle_ms] {
            if timing > 1000 { return Err(Fault::invalid("操作延迟必须在 0–1000 毫秒之间")); }
        }
        Ok(())
    }
}

#[derive(Clone, Copy, PartialEq, Eq, Serialize, Default)]
#[serde(rename_all = "snake_case")]
pub(super) enum Mode {
    #[default]
    Unknown,
    #[serde(rename = "3d_camera")]
    Camera,
    UiCursorFree,
    ModalDialogue,
    TextInput,
}

#[derive(Default)]
pub(super) struct Runtime {
    pub geometry: Option<Geometry>,
    pub mode: Mode,
    pub visible: bool,
    pub pos_fraction: Option<[f64; 2]>,
    pub goal: Goal,
}

#[derive(Default, Serialize)]
pub(super) struct Goal {
    instruction: String,
    pub goal_epoch: u64,
    updated_at: f64,
    #[serde(serialize_with = "serialize_source")]
    source: String,
}

fn serialize_source<S: serde::Serializer>(source: &str, serializer: S) -> std::result::Result<S::Ok, S::Error> {
    serializer.serialize_str(if source.is_empty() { "user" } else { source })
}

impl Goal {
    pub fn next(&self, record: &Value) -> Result<Self> {
        let instruction = record["instruction"].as_str().filter(|value| !value.trim().is_empty() && value.chars().count() <= 2000)
            .ok_or_else(|| Fault::invalid("子目标指令长度无效"))?;
        let source = record.get("source").map_or(Some("user"), Value::as_str)
            .filter(|source| matches!(*source, "user" | "tactical_ui" | "strategic_brain"))
            .ok_or_else(|| Fault::invalid("目标来源无效"))?;
        Ok(Self { instruction: instruction.into(), source: source.into(), goal_epoch: self.goal_epoch + 1,
            updated_at: super::unix_seconds() })
    }
}

pub(super) fn capabilities() -> Value {
    json!({"backend_id":"sendinput","requires_foreground":true,"supports_background_message":false,"supports_gamepad":false})
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn profile_defaults_and_fences_match_the_session_contract() {
        let mut context: StaticContext = serde_json::from_value(json!({"safety_fences":{"forbidden_intents":["  Reset - Settings "]}})).unwrap();
        context.validate().unwrap();
        assert_eq!(context.safety_fences.forbidden_intents, ["reset_settings"]);
        assert_eq!(context.text_input.clear_chord, ["ctrl", "a"]);
    }

    #[test]
    fn invalid_and_duplicate_physical_bindings_are_rejected() {
        let mut context: StaticContext = serde_json::from_value(json!({"text_input":{"clear_chord":["ctrl", "lctrl"]}})).unwrap();
        assert!(context.validate().is_err());
        assert!(intent("9bad").is_err());
    }
}
