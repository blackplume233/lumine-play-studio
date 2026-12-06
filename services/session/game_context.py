"""Game-specific input policy and a session's current interaction state."""
from __future__ import annotations

import re
from copy import deepcopy
from dataclasses import dataclass, field

from input_driver import is_supported_key


INTENT_IDENTIFIER = re.compile(r"[a-z][a-z0-9_]{0,63}\Z")
MAX_TIMING_MS = 1000


def normalize_intent(value):
    if not isinstance(value, str):
        raise ValueError("intent 必须是非空文本")
    name = re.sub(r"[\s-]+", "_", value.strip().lower())
    if not INTENT_IDENTIFIER.fullmatch(name):
        raise ValueError("intent 格式无效")
    return name


def normalize_key(value):
    key = value.strip().lower() if isinstance(value, str) else ""
    if not is_supported_key(key):
        raise ValueError("按键不受支持")
    return key


def _object(raw, fields, name):
    if not isinstance(raw, dict):
        raise ValueError(f"{name} 必须是对象")
    unknown = raw.keys() - fields
    if unknown:
        raise ValueError(f"{name} 包含未知字段：{', '.join(sorted(map(str, unknown)))}")
    return raw


def _section(raw, name, defaults):
    return defaults | _object(raw.get(name, {}), defaults.keys(), f"game_context.{name}")


def _option(value, choices, name):
    if not isinstance(value, str) or value not in choices:
        raise ValueError(f"game_context.{name} 的值无效")
    return value


def _timing(value, name):
    if type(value) is not int or not 0 <= value <= MAX_TIMING_MS:
        raise ValueError(f"game_context.{name} 必须是 0–{MAX_TIMING_MS} 的整数")
    return value


def _list(value, normalize, name):
    if not isinstance(value, list):
        raise ValueError(f"game_context.{name} 必须是数组")
    try:
        return [normalize(item) for item in value]
    except ValueError as error:
        raise ValueError(f"game_context.{name}：{error}") from error


@dataclass(frozen=True, slots=True)
class StaticGameContext:
    cursor_unlock: dict
    text_input: dict
    semantic_bindings: dict
    safety_fences: dict
    timing_hints: dict
    input_backend: str
    background_policy: str

    @classmethod
    def parse(cls, raw):
        """Normalize a partial manifest. None means the caller omitted game_context."""
        raw = _object({} if raw is None else raw, cls.__dataclass_fields__.keys(), "game_context")
        cursor = _section(raw, "cursor_unlock", {"mode": "none", "key": None, "settle_ms": 70})
        mode = _option(cursor["mode"], ("none", "hold", "toggle"), "cursor_unlock.mode")
        if mode == "none":
            if cursor["key"] is not None:
                raise ValueError("cursor_unlock.mode 为 none 时 key 必须为空")
        else:
            cursor["key"] = normalize_key(cursor["key"])
        _timing(cursor["settle_ms"], "cursor_unlock.settle_ms")

        text = _section(raw, "text_input", {"mode": "auto", "clear_chord": ["ctrl", "a"]})
        _option(text["mode"], ("auto", "unicode", "clipboard_paste"), "text_input.mode")
        text["clear_chord"] = _list(text["clear_chord"], normalize_key, "text_input.clear_chord")
        if len(text["clear_chord"]) > 4 or len(set(text["clear_chord"])) != len(text["clear_chord"]):
            raise ValueError("text_input.clear_chord 最多允许四个不同的按键")

        bindings = _section(raw, "semantic_bindings", {
            "dialogue_advance_keys": ["space"], "choice_keys": [],
            "confirm_keys": ["enter"], "cancel_keys": ["esc"],
        })
        for name, keys in bindings.items():
            bindings[name] = _list(keys, normalize_key, f"semantic_bindings.{name}")

        fences = _section(raw, "safety_fences", {"forbidden_intents": [
            "login", "payment", "purchase", "delete_account", "reset_settings",
        ]})
        fences["forbidden_intents"] = _list(
            fences["forbidden_intents"], normalize_intent, "safety_fences.forbidden_intents",
        )
        timings = _section(raw, "timing_hints", {
            "pre_hover_ms": 60, "click_hold_ms": 60, "post_action_settle_ms": 180,
        })
        for name, value in timings.items():
            _timing(value, f"timing_hints.{name}")

        backend = _option(raw.get("input_backend", "sendinput"),
                          ("sendinput", "post_message", "vigembus", "child_session", "gpu_p_proxy"),
                          "input_backend")
        policy = _option(raw.get("background_policy", "foreground"),
                         ("foreground", "action_ladder", "isolated_session"), "background_policy")
        return cls(cursor, text, bindings, fences, timings, backend, policy)

    def snapshot(self) -> dict:
        return {name: deepcopy(getattr(self, name)) for name in self.__dataclass_fields__}


@dataclass(slots=True)
class RuntimeGameContext:
    window_geometry: dict = field(default_factory=dict)
    interaction_mode: str = "unknown"
    cursor_state: dict = field(default_factory=lambda: {"visible": False, "pos_fraction": None})
    goal_register: dict = field(default_factory=lambda: {
        "instruction": "", "goal_epoch": 0, "updated_at": 0, "source": "user",
    })
    input_lease: dict = field(default_factory=lambda: {"owner": "idle", "lease_id": None})
    world_epoch: int = 0

    def snapshot(self) -> dict:
        return {name: deepcopy(getattr(self, name)) for name in self.__dataclass_fields__}
