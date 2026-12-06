"""Compose verified UI actions from hardware input primitives under a session lease."""
from __future__ import annotations

import io
import re
import time
from contextlib import ExitStack, contextmanager
from dataclasses import dataclass, replace

from PIL import Image, ImageChops

from game_context import StaticGameContext, normalize_intent, normalize_key
from input_driver import PartialUnicodeInput


_ACTIONS = {"ui_click", "ui_type_text", "ui_tap_key", "ui_scroll"}
_SEMANTIC_NAMES = {
    "ui_click": "unlock_cursor_and_click", "ui_type_text": "focus_and_input_text",
    "ui_tap_key": "tap_key", "ui_scroll": "scroll_panel",
}
_INTERACTION_MODES = {"3d_camera", "ui_cursor_free", "modal_dialogue", "text_input"}
_INTENT_BINDINGS = {
    "advance": "dialogue_advance_keys", "advance_dialogue": "dialogue_advance_keys",
    "confirm": "confirm_keys", "cancel": "cancel_keys",
}
_TEXT_CONTROL = re.compile(r"[\x00-\x1f\x7f-\x9f\ud800-\udfff]")
_FRAME_TIMEOUT = 0.65
_MAX_ATTEMPTS = 3


class _ActionFailure(Exception):
    def __init__(self, code, reason):
        super().__init__(reason)
        self.code = code


def _failure(code, reason, **details):
    return {"code": code, "error": reason, "input_sent": False, "handoff": True, "reason": reason, **details}


def _key(value):
    key = normalize_key(value)
    # Ctrl may also be physically held by the player.
    if key == "f12":
        raise _ActionFailure("forbidden_key", "F12 属于全局急停组合键")
    return key


def _bool(record, name, default=False):
    result = record.get(name, default)
    if type(result) is not bool:
        raise ValueError(f"{name} 必须是布尔值")
    return result


@dataclass(frozen=True, slots=True)
class _Point:
    fraction: tuple
    screen: tuple


def _point(raw, geometry):
    if not isinstance(raw, dict):
        raise ValueError("target 必须包含归一化 x 和 y")
    fraction = (raw.get("x"), raw.get("y"))
    if any(type(value) not in (int, float) or not 0 <= value <= 1 for value in fraction):
        raise ValueError("target.x 和 target.y 必须是 0–1 的数字")
    if not isinstance(geometry, dict):
        raise _ActionFailure("geometry_unavailable", "无法确认游戏窗口的物理客户区坐标")
    origin = geometry.get("client_screen_origin")
    size = geometry.get("client_size")
    if (not isinstance(origin, (list, tuple)) or len(origin) != 2
            or not isinstance(size, (list, tuple)) or len(size) != 2
            or any(type(value) is not int for value in (*origin, *size))
            or min(size) <= 0):
        raise _ActionFailure("geometry_unavailable", "无法确认游戏窗口的物理客户区坐标")
    return _Point(fraction, tuple(start + round(value * (length - 1))
                                  for start, value, length in zip(origin, fraction, size)))


def _nudge(point, geometry):
    size = geometry["client_size"]
    fraction = tuple(min(1, max(0, value + (2 if value < 0.5 else -2) / max(1, length - 1)))
                     for value, length in zip(point.fraction, size))
    return _point(dict(zip(("x", "y"), fraction)), geometry)


@dataclass(frozen=True, slots=True)
class _Step:
    action: str
    target: _Point | None = None
    key: str | None = None
    button: str = "left"
    clicks: int = 1
    text: str = ""
    clear_chord: tuple | None = None
    submit_key: str | None = None
    delta: int = 0


def _shortcut_steps(keys, target):
    # Validate the complete selected binding list before taking a lease.
    return [_Step("key", target, key) for key in dict.fromkeys(map(_key, keys))][:_MAX_ATTEMPTS]


def _click_steps(target, geometry, button="left", clicks=1):
    first = _Step("click", target, button=button, clicks=clicks)
    adjusted = _nudge(target, geometry)
    return [first, replace(first, target=adjusted)] if adjusted.screen != target.screen else [first]


def _prepare(operation, record, static, geometry, intent):
    target = _point(record["target"], geometry) if "target" in record else None
    if operation in {"ui_click", "ui_type_text"} and target is None:
        raise ValueError("target 为必填字段")
    bindings = static.semantic_bindings
    if operation == "ui_click":
        button = record.get("button", "left")
        click_type = record.get("click_type", "single")
        if button not in ("left", "right", "middle") or click_type not in ("single", "double"):
            raise ValueError("button 或 click_type 无效")
        steps = _click_steps(target, geometry, button, 2 if click_type == "double" else 1)
        return [*steps, *_shortcut_steps(bindings.get(_INTENT_BINDINGS.get(intent), ()), target)[:1]]
    if operation == "ui_type_text":
        text = record.get("text")
        if (not isinstance(text, str) or not text or len(text) > 4096 or _TEXT_CONTROL.search(text)
                or len(text.encode("utf-16-le")) > 8192):
            raise ValueError("text 必须是非空且不含控制字符的文本，最多 4096 个 UTF-16 代码单元")
        clear = tuple(map(_key, static.text_input["clear_chord"])) if _bool(record, "clear_first") else None
        submit_key = None
        if _bool(record, "submit"):
            keys = bindings["confirm_keys"]
            if not keys:
                raise _ActionFailure("missing_binding", "当前游戏没有配置提交键")
            submit_key = _key(keys[0])
        return [_Step("text", target, text=text, clear_chord=clear, submit_key=submit_key)]
    if operation == "ui_scroll":
        delta = record.get("delta")
        if type(delta) is not int or not -(2**31) <= delta < 2**31 or delta == 0:
            raise ValueError("delta 必须是非零的 32 位有符号整数")
        return [_Step("scroll", target, delta=delta)]
    if "key" in record:
        if "choice" in record:
            raise ValueError("key 和 choice 不可同时提供")
        return [_Step("key", target, _key(record["key"]))]
    if "choice" in record or intent == "select_choice":
        steps = []
        if "choice" in record:
            choice = record["choice"]
            if type(choice) is not int or choice < 1:
                raise ValueError("choice 必须是从 1 开始的整数")
            keys = bindings["choice_keys"]
            if choice <= len(keys):
                steps = [_Step("key", target, _key(keys[choice - 1]))]
        return [*steps, *(_click_steps(target, geometry) if target else [])]
    binding = _INTENT_BINDINGS.get(intent)
    if binding is None:
        raise _ActionFailure("unknown_intent", "无法根据 intent 确定要发送的按键")
    shortcuts = _shortcut_steps(bindings[binding], target)
    if binding == "dialogue_advance_keys" and target:
        return [*shortcuts[:1], *_click_steps(target, geometry)]
    return shortcuts


def _frame_id(frame):
    frame_id = frame.get("frame_id") if isinstance(frame, dict) else None
    return frame_id if type(frame_id) is int else None


def _image(frame):
    image = frame.get("image") if isinstance(frame, dict) else None
    if not isinstance(image, bytes):
        raise _ActionFailure("frame_unavailable", "无法取得可核验的游戏画面")
    try:
        with Image.open(io.BytesIO(image)) as source:
            return source.convert("RGB")
    except (OSError, ValueError, Image.DecompressionBombError) as error:
        raise _ActionFailure("frame_unavailable", "无法读取用于核验的游戏画面") from error


def _compare(before, after, target):
    with _image(before) as left, _image(after) as right:
        if left.size != right.size:
            raise _ActionFailure("geometry_changed", "游戏画面尺寸在动作期间发生变化")
        if target:
            width, height = left.size
            x = round(target.fraction[0] * (width - 1))
            y = round(target.fraction[1] * (height - 1))
            rx, ry = max(1, round(width * 0.08)), max(1, round(height * 0.12))
            region = (max(0, x - rx), max(0, y - ry), min(width, x + rx + 1), min(height, y + ry + 1))
        else:
            region = (0, 0, *left.size)
        with left.crop(region) as base, right.crop(region) as current:
            bounds = (640, 480) if target else (192, 108)
            base.thumbnail(bounds)
            current.thumbnail(bounds)
            with ImageChops.difference(base, current).convert("L") as diff:
                histogram = diff.histogram()
                ratio = sum(histogram[12:]) / (diff.width * diff.height)
    # A small field border or glyph can change a few dozen pixels at the target.
    strong_local_change = target is not None and sum(histogram[40:]) >= 24
    return {"changed": ratio >= 0.015 or strong_local_change, "changed_fraction": round(ratio, 4),
            "scope": "target" if target else "frame", "before_frame_id": _frame_id(before),
            "after_frame_id": _frame_id(after)}


class _Transaction:
    def __init__(self, executor, lease, static, needs_unlock):
        self.executor = executor
        self.driver = executor.driver
        self.lease = lease
        self.static = static
        self.needs_unlock = needs_unlock
        self.hover = None

    def _send(self, callback, *args):
        if not self.executor.guarded_call(self.lease, callback, *args):
            raise _ActionFailure("input_failed", "输入驱动未接受动作")

    def _delay(self, name):
        time.sleep(self.static.timing_hints[name] / 1000)

    def _fresh_frame(self, before, timing):
        self._delay(timing)
        latest = _frame_id(self.executor.snapshot_frame())
        reference = _frame_id(before)
        threshold = max(latest, reference) if latest is not None else reference
        after = self.executor.wait_frame(threshold, _FRAME_TIMEOUT)
        if _frame_id(after) is None or _frame_id(after) <= threshold:
            raise _ActionFailure("frame_unavailable", "动作后未取得新游戏画面")
        return after

    @contextmanager
    def _pressed(self, callback, name):
        self._send(callback, name, True)
        try:
            yield
        except BaseException:
            # Preserve the original failure. Studio releases tracked input even after revocation.
            try:
                self._send(callback, name, False)
            except Exception:
                pass
            raise
        else:
            self._send(callback, name, False)

    def _tap(self, key):
        with self._pressed(self.driver.key_state, key):
            self._delay("click_hold_ms")

    @contextmanager
    def _pointer(self):
        policy = self.static.cursor_unlock
        unlocking = self.needs_unlock
        with ExitStack() as stack:
            if unlocking and policy["mode"] == "hold":
                stack.enter_context(self._pressed(self.driver.key_state, policy["key"]))
            elif unlocking and policy["mode"] == "toggle":
                self._tap(policy["key"])
                self.needs_unlock = False
            if unlocking:
                time.sleep(policy["settle_ms"] / 1000)
            yield

    def _point_at(self, target, before):
        self._send(self.driver.move_abs_virtual, *target.screen)
        hovered = self._fresh_frame(before, "pre_hover_ms")
        self.hover = _compare(before, hovered, target)
        return hovered

    def _click(self, step, before):
        with self._pointer():
            hovered = self._point_at(step.target, before)
            for index in range(step.clicks):
                if index:
                    self._delay("click_hold_ms")
                with self._pressed(self.driver.mouse_button, step.button):
                    self._delay("click_hold_ms")
            return hovered, self._fresh_frame(hovered, "post_action_settle_ms")

    def _type_text(self, step, before, interaction_mode):
        hovered, focused = self._click(step, before)
        if interaction_mode != "text_input" and not _compare(hovered, focused, step.target)["changed"]:
            raise _ActionFailure("text_focus_unverified", "无法从游戏画面确认文本框获得焦点")
        if step.clear_chord is not None:
            if step.clear_chord:
                with ExitStack() as stack:
                    for key in step.clear_chord[:-1]:
                        stack.enter_context(self._pressed(self.driver.key_state, key))
                    self._tap(step.clear_chord[-1])
            self._tap("backspace")
            focused = self._fresh_frame(focused, "post_action_settle_ms")

        mode = self.static.text_input["mode"]
        if mode != "clipboard_paste":
            if self.executor.guarded_call(self.lease, self.driver.send_unicode_text, step.text):
                typed = self._fresh_frame(focused, "post_action_settle_ms")
                return self._finish_text(step, typed, _compare(focused, typed, step.target))
            if mode == "unicode":
                raise _ActionFailure("input_failed", "输入驱动未接受 Unicode 文本")
        self._send(self.driver.paste_text_via_clipboard, step.text)
        typed = self._fresh_frame(focused, "post_action_settle_ms")
        return self._finish_text(step, typed, _compare(focused, typed, step.target))

    def _finish_text(self, step, typed, verification):
        if step.submit_key is None or not verification["changed"]:
            return typed, verification
        self._tap(step.submit_key)
        after = self._fresh_frame(typed, "post_action_settle_ms")
        return after, _compare(typed, after, None)

    def perform(self, step, before, interaction_mode):
        reference = before
        if step.action == "text":
            return self._type_text(step, before, interaction_mode)
        if step.action == "key":
            self._tap(step.key)
        elif step.action == "click":
            reference, after = self._click(step, before)
            return after, _compare(reference, after, step.target)
        elif step.target is not None:
            with self._pointer():
                reference = self._point_at(step.target, before)
                self._send(self.driver.wheel, step.delta)
                after = self._fresh_frame(reference, "post_action_settle_ms")
                return after, _compare(reference, after, step.target)
        else:
            self._send(self.driver.wheel, step.delta)
        after = self._fresh_frame(reference, "post_action_settle_ms")
        return after, _compare(reference, after, step.target)


class SemanticActionExecutor:
    def __init__(self, driver, *, transaction, guarded_call, snapshot_frame, wait_frame):
        self.driver = driver
        self.transaction = transaction
        self.guarded_call = guarded_call
        self.snapshot_frame = snapshot_frame
        self.wait_frame = wait_frame

    def execute(self, operation, record, static, runtime_snapshot) -> dict:
        try:
            if (not isinstance(operation, str) or operation not in _ACTIONS
                    or not isinstance(record, dict) or not isinstance(runtime_snapshot, dict)):
                raise ValueError("语义操作无效")
            if not isinstance(static, StaticGameContext):
                static = StaticGameContext.parse(static)
            intent = normalize_intent(record["intent"]) if "intent" in record else None
            if intent in static.safety_fences["forbidden_intents"]:
                raise _ActionFailure("forbidden_intent", "当前游戏要求玩家接管此操作")
            mode = runtime_snapshot.get("interaction_mode", "unknown")
            geometry = runtime_snapshot.get("window_geometry") or {}
            steps = _prepare(operation, record, static, geometry, intent)[:_MAX_ATTEMPTS]
            if not steps:
                raise _ActionFailure("missing_binding", "当前游戏没有配置可用的按键或点击目标")
            if not isinstance(mode, str) or mode not in _INTERACTION_MODES:
                raise _ActionFailure("unknown_interaction_mode", "当前游戏交互模式无法确认")
            cursor = runtime_snapshot.get("cursor_state") or {}
            needs_unlock = mode == "3d_camera" or cursor.get("visible") is False
            if needs_unlock and any(step.action != "key" and step.target for step in steps):
                if static.cursor_unlock["mode"] == "none":
                    if steps[0].action != "key":
                        raise _ActionFailure("cursor_locked", "游戏光标未显示且未配置解锁方式")
                    steps = [step for step in steps if step.action == "key"]
                else:
                    _key(static.cursor_unlock["key"])
        except ValueError as error:
            return _failure("invalid_semantic_action", str(error))
        except _ActionFailure as error:
            return _failure(error.code, str(error))

        semantic_name = _SEMANTIC_NAMES[operation]
        if operation == "ui_tap_key" and "key" not in record:
            if "choice" in record or intent == "select_choice":
                semantic_name = "select_ui_choice"
            elif _INTENT_BINDINGS.get(intent) == "dialogue_advance_keys":
                semantic_name = "advance_dialogue"
        details = {"action": semantic_name, "attempts": []}
        try:
            with self.transaction() as lease:
                current = self.snapshot_frame()
                if _frame_id(current) is None:
                    raise _ActionFailure("frame_unavailable", "操作前没有可核验的游戏画面")
                _image(current).close()
                action = _Transaction(self, lease, static, needs_unlock)
                for step in steps:
                    action.hover = None
                    attempt = {"action": step.action}
                    details["attempts"].append(attempt)
                    current, verification = action.perform(step, current, mode)
                    attempt["verification"] = verification
                    if action.hover is not None:
                        attempt["hover"] = action.hover
                    if verification["changed"]:
                        return {"input_sent": True, "after_frame_id": _frame_id(current),
                                "verification": verification, **details}
            return _failure("action_unverified", "未观察到语义操作引起的可见变化", **details)
        except _ActionFailure as error:
            return _failure(error.code, str(error), **details)
        except PartialUnicodeInput:
            return _failure("partial_text_input", "系统仅接受了部分文本，请由玩家检查输入框", **details)

    def unlock_cursor_and_click(self, target, button, click_type, game_ctx, *, intent=None):
        record = {"target": target, "button": button, "click_type": click_type}
        if intent is not None:
            record["intent"] = intent
        return self.execute("ui_click", record, game_ctx["static"], game_ctx["runtime"])

    def focus_and_input_text(self, target, text, clear_first, submit, game_ctx, *, intent=None):
        record = {"target": target, "text": text, "clear_first": clear_first, "submit": submit}
        if intent is not None:
            record["intent"] = intent
        return self.execute("ui_type_text", record, game_ctx["static"], game_ctx["runtime"])

    def advance_dialogue(self, game_ctx, candidate_target=None):
        record = {"intent": "advance_dialogue"}
        if candidate_target is not None:
            record["target"] = candidate_target
        return self.execute("ui_tap_key", record, game_ctx["static"], game_ctx["runtime"])

    def select_ui_choice(self, index_or_target, game_ctx):
        field = "target" if isinstance(index_or_target, dict) else "choice"
        record = {"intent": "select_choice", field: index_or_target}
        return self.execute("ui_tap_key", record, game_ctx["static"], game_ctx["runtime"])

    def scroll_panel(self, target, delta, game_ctx, *, intent=None):
        record = {"delta": delta}
        if target is not None:
            record["target"] = target
        if intent is not None:
            record["intent"] = intent
        return self.execute("ui_scroll", record, game_ctx["static"], game_ctx["runtime"])
