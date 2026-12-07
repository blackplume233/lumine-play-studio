"""Game-context and semantic action tests using in-memory frames and input."""
from __future__ import annotations

import io
import json
import tempfile
import unittest
from collections import deque
from contextlib import contextmanager
from pathlib import Path

from PIL import Image

from game_context import RuntimeGameContext, StaticGameContext
from input_driver import PartialUnicodeInput
from profiles import load_extension
from semantic_actions import SemanticActionExecutor


_EXTENSIONS = Path(__file__).resolve().parents[2] / "extensions"
_TARGET = {"x": 0.5, "y": 0.5}


def _jpeg(color):
    with Image.new("RGB", (101, 51), color) as image, io.BytesIO() as stream:
        image.save(stream, format="JPEG")
        return stream.getvalue()


class _FakeDriver:
    def __init__(self):
        self.events = []
        self.held = set()
        self.reject = None

    def _event(self, *event):
        self.events.append(event)
        return event != self.reject

    def _state(self, kind, name, down):
        accepted = self._event(kind, name, down)
        if accepted and down:
            self.held.add((kind, name))
        elif accepted:
            self.held.discard((kind, name))
        return accepted

    def key_state(self, key, down):
        return self._state("key", key, down)

    def mouse_button(self, button, down):
        return self._state("mouse", button, down)

    def move_abs_virtual(self, x, y):
        return self._event("move", x, y)

    def wheel(self, delta):
        return self._event("wheel", delta)

    def send_unicode_text(self, text):
        return self._event("unicode", text)

    def paste_text_via_clipboard(self, text):
        return self._event("paste", text)

    def release_all(self):
        self._event("release_all")
        self.held.clear()


class _Scenario:
    def __init__(self, colors, *, mode="ui_cursor_free"):
        self.driver = _FakeDriver()
        self.active = None
        self.admissions = 0
        self.frames = deque(map(_jpeg, colors))
        self.frame = {"frame_id": 1, "image": _jpeg("black")}
        self.runtime = RuntimeGameContext(
            window_geometry={"client_screen_origin": [-70, 1000], "client_size": [101, 51], "dpi_scale": 1.75},
            interaction_mode=mode, cursor_state={"visible": mode != "3d_camera", "pos_fraction": None},
        ).snapshot()
        self.executor = SemanticActionExecutor(
            self.driver, transaction=self.transaction, guarded_call=self.guarded_call,
            snapshot_frame=lambda: self.frame, wait_frame=self.wait_frame,
        )

    @contextmanager
    def transaction(self):
        self.admissions += 1
        self.active = object()
        try:
            yield self.active
        finally:
            self.active = None
            self.driver.release_all()

    def guarded_call(self, lease, callback, *args, **kwargs):
        if lease is None or lease is not self.active:
            raise AssertionError("input outside the lease")
        return callback(*args, **kwargs)

    def wait_frame(self, frame_id, timeout):
        if not self.frames:
            return None
        self.frame = {"frame_id": frame_id + 1, "image": self.frames.popleft()}
        return self.frame

    def run(self, operation, record, **config):
        cursor = config.get("cursor_unlock")
        if cursor is not None:
            cursor.setdefault("settle_ms", 0)
        static = StaticGameContext.parse({**config, "timing_hints": {
            "pre_hover_ms": 0, "click_hold_ms": 0, "post_action_settle_ms": 0,
        }})
        return self.executor.execute(operation, record, static, self.runtime)


class GameContextTests(unittest.TestCase):
    def test_legacy_profile_omission_and_explicit_null(self):
        data = json.loads((_EXTENSIONS / "samsara-room.json").read_text(encoding="utf-8"))
        with tempfile.TemporaryDirectory() as directory:
            source = Path(directory) / "manifest.json"
            source.write_text(json.dumps(data), encoding="utf-8")
            loaded = load_extension(source)["profiles"][0]["game_context"]
            self.assertEqual(loaded, StaticGameContext.parse(None).snapshot())
            self.assertEqual(loaded["text_input"], {"mode": "auto", "clear_chord": ["ctrl", "a"]})
            self.assertEqual(loaded["cursor_unlock"], {"mode": "none", "key": None, "settle_ms": 70})
            self.assertEqual(loaded["timing_hints"], {
                "pre_hover_ms": 60, "click_hold_ms": 60, "post_action_settle_ms": 180,
            })
            self.assertEqual((loaded["input_backend"], loaded["background_policy"]), ("sendinput", "foreground"))
            data["profiles"][0]["game_context"] = None
            source.write_text(json.dumps(data), encoding="utf-8")
            with self.assertRaisesRegex(ValueError, "game_context"):
                load_extension(source)

    def test_petit_planet_policy(self):
        data = load_extension(_EXTENSIONS / "petit-planet.json")["profiles"][0]["game_context"]
        self.assertEqual(data["cursor_unlock"], {"mode": "hold", "key": "alt", "settle_ms": 70})
        self.assertEqual(data["semantic_bindings"]["choice_keys"], ["1", "2", "3", "4"])
        self.assertIn("login", data["safety_fences"]["forbidden_intents"])

    def test_schema_and_snapshot_isolation(self):
        for overrides in (
                {"cursor_unlock": {"mode": "hold"}},
                {"cursor_unlock": {"mode": "none", "key": "ctrl"}},
                {"text_input": {"clear_chord": ["ctrl", "ctrl"]}},
                {"semantic_bindings": {"confirm_keys": ["ctrl+f12"]}},
                {"timing_hints": {"pre_hover_ms": True}},
                {"timing_hints": {"pre_hover_ms": 1001}},
                {"input_backend": "invented"},
                {"background_policy": "background"},
                {"safety_fences": None},
        ):
            with self.subTest(overrides=overrides), self.assertRaises(ValueError):
                StaticGameContext.parse(overrides)
        context = StaticGameContext.parse({"semantic_bindings": {"confirm_keys": [" Enter "]}})
        snapshot = context.snapshot()
        snapshot["semantic_bindings"]["confirm_keys"].append("f")
        self.assertEqual(context.snapshot()["semantic_bindings"]["confirm_keys"], ["enter"])
        runtime = RuntimeGameContext()
        snapshot = runtime.snapshot()
        self.assertEqual(snapshot["input_lease"], {"owner": "idle", "lease_id": None})
        self.assertEqual(snapshot["goal_register"], {"instruction": "", "goal_epoch": 0, "updated_at": 0, "source": "user"})
        snapshot["goal_register"]["instruction"] = "external mutation"
        self.assertEqual(runtime.goal_register["instruction"], "")
        runtime.world_epoch += 1
        self.assertEqual(runtime.snapshot()["world_epoch"], 1)


class SemanticActionTests(unittest.TestCase):
    def test_hold_ctrl_hover_then_double_click_and_release(self):
        scenario = _Scenario(["gray", "white"], mode="3d_camera")
        result = scenario.run("ui_click", {"target": _TARGET, "click_type": "double"},
                              cursor_unlock={"mode": "hold", "key": "ctrl"})
        self.assertEqual(scenario.driver.events, [
            ("key", "ctrl", True), ("move", -20, 1025),
            ("mouse", "left", True), ("mouse", "left", False),
            ("mouse", "left", True), ("mouse", "left", False),
            ("key", "ctrl", False), ("release_all",),
        ])
        self.assertTrue(result["input_sent"])
        self.assertTrue(result["attempts"][0]["hover"]["changed"])
        self.assertTrue(result["verification"]["changed"])

    def test_rejected_click_releases_modifier_and_lease(self):
        scenario = _Scenario(["black"], mode="3d_camera")
        scenario.driver.reject = ("mouse", "left", True)
        result = scenario.run("ui_click", {"target": _TARGET}, cursor_unlock={"mode": "hold", "key": "ctrl"})
        self.assertEqual(result["code"], "input_failed")
        self.assertFalse(result["input_sent"])
        self.assertEqual(scenario.driver.events[-2:], [("key", "ctrl", False), ("release_all",)])
        self.assertEqual(scenario.driver.held, set())
        self.assertIsNone(scenario.active)

    def test_no_retry_without_fresh_frame(self):
        scenario = _Scenario(["gray"])
        result = scenario.run("ui_click", {"target": _TARGET, "intent": "advance-dialogue"})
        self.assertEqual(result["code"], "frame_unavailable")
        self.assertTrue(result["handoff"])
        self.assertEqual(len(result["attempts"]), 1)
        self.assertEqual(scenario.driver.events[-1], ("release_all",))

    def test_fallback_is_bounded_to_click_nudge_and_key(self):
        scenario = _Scenario(["gray", "gray", "gray", "gray", "gray"], mode="3d_camera")
        result = scenario.run("ui_click", {"target": _TARGET, "intent": "Advance dialogue"},
                              cursor_unlock={"mode": "toggle", "key": "alt"})
        self.assertEqual(result["code"], "action_unverified")
        self.assertTrue(result["handoff"])
        self.assertEqual([step["action"] for step in result["attempts"]], ["click", "click", "key"])
        self.assertEqual([event for event in scenario.driver.events if event[0] == "move"],
                         [("move", -20, 1025), ("move", -22, 1023)])
        self.assertEqual([event for event in scenario.driver.events if event[0] == "key"], [
            ("key", "alt", True), ("key", "alt", False), ("key", "space", True), ("key", "space", False),
        ])

    def test_validation_and_forbidden_intents_precede_admission(self):
        cases = [
            ("ui_click", {"target": {"x": float("nan"), "y": 0}}, {}, "invalid_semantic_action"),
            ("ui_click", {"target": _TARGET, "button": "bad"}, {}, "invalid_semantic_action"),
            ("ui_click", {"target": _TARGET, "intent": "Reset Settings"}, {}, "forbidden_intent"),
            ("ui_tap_key", {"key": "ctrl+f12"}, {}, "invalid_semantic_action"),
            ("ui_tap_key", {"choice": True}, {}, "invalid_semantic_action"),
            ("ui_tap_key", {"intent": "purchase"}, {}, "forbidden_intent"),
            ("ui_type_text", {"target": _TARGET, "text": "word\n"}, {}, "invalid_semantic_action"),
            ("ui_type_text", {"target": _TARGET, "text": "word\x85"}, {}, "invalid_semantic_action"),
            ("ui_type_text", {"target": _TARGET, "text": "word\ud83d"}, {}, "invalid_semantic_action"),
            ("ui_type_text", {"target": _TARGET, "text": "word\ude00"}, {}, "invalid_semantic_action"),
            ("ui_type_text", {"target": _TARGET, "text": "word", "submit": True},
             {"semantic_bindings": {"confirm_keys": []}}, "missing_binding"),
            ("ui_scroll", {"delta": True}, {}, "invalid_semantic_action"),
        ]
        for operation, record, static, code in cases:
            with self.subTest(operation=operation, record=record):
                scenario = _Scenario([])
                result = scenario.run(operation, record, **static)
                self.assertEqual(result["code"], code)
                self.assertEqual(scenario.admissions, 0)
                self.assertEqual(scenario.driver.events, [])

    def test_unknown_interaction_mode_hands_off_without_input(self):
        scenario = _Scenario([], mode="unknown")
        result = scenario.run("ui_tap_key", {"key": "enter"})
        self.assertEqual(result["code"], "unknown_interaction_mode")
        self.assertEqual(scenario.admissions, 0)

    def test_keyed_choice_and_targeted_scroll(self):
        scenario = _Scenario(["white"])
        result = scenario.run("ui_tap_key", {"choice": 2}, semantic_bindings={"choice_keys": ["1", "2"]})
        self.assertTrue(result["input_sent"])
        self.assertEqual(scenario.driver.events[:2], [("key", "2", True), ("key", "2", False)])
        scenario = _Scenario(["black", "white"])
        result = scenario.run("ui_scroll", {"target": {"x": 1, "y": 0}, "delta": -2})
        self.assertTrue(result["input_sent"])
        self.assertEqual(scenario.driver.events, [("move", 30, 1000), ("wheel", -2), ("release_all",)])

    def test_text_focus_clear_unicode_clipboard_fallback_and_submit(self):
        scenario = _Scenario(["black", "gray", "black", "white", "blue"])
        text = "星布😀谷地"
        scenario.driver.reject = ("unicode", text)
        result = scenario.run("ui_type_text", {
            "target": _TARGET, "text": text, "clear_first": True, "submit": True,
        })
        self.assertTrue(result["input_sent"])
        self.assertEqual(scenario.driver.events, [
            ("move", -20, 1025), ("mouse", "left", True), ("mouse", "left", False),
            ("key", "ctrl", True), ("key", "a", True), ("key", "a", False), ("key", "ctrl", False),
            ("key", "backspace", True), ("key", "backspace", False),
            ("unicode", text), ("paste", text), ("key", "enter", True), ("key", "enter", False),
            ("release_all",),
        ])

    def test_partial_unicode_acceptance_cannot_trigger_paste_or_submit(self):
        scenario = _Scenario(["black", "gray"])

        def partial(text):
            scenario.driver.events.append(("unicode", text))
            raise PartialUnicodeInput("partial SendInput")

        scenario.driver.send_unicode_text = partial
        result = scenario.run("ui_type_text", {"target": _TARGET, "text": "hello", "submit": True})
        self.assertEqual(result["code"], "partial_text_input")
        self.assertFalse(result["input_sent"])
        self.assertEqual(scenario.driver.events[-2:], [("unicode", "hello"), ("release_all",)])

    def test_accepted_unicode_without_visual_change_is_not_replayed(self):
        scenario = _Scenario(["black", "gray", "gray"])
        result = scenario.run("ui_type_text", {"target": _TARGET, "text": "hello", "submit": True})
        self.assertEqual(result["code"], "action_unverified")
        self.assertEqual(scenario.driver.events[-2:], [("unicode", "hello"), ("release_all",)])

    def test_emergency_key_in_clear_chord_is_rejected_before_focus_click(self):
        scenario = _Scenario([])
        result = scenario.run("ui_type_text", {"target": _TARGET, "text": "hello", "clear_first": True},
                              text_input={"clear_chord": ["ctrl", "f12"]})
        self.assertEqual(result["code"], "forbidden_key")
        self.assertEqual(scenario.admissions, 0)
        self.assertEqual(scenario.driver.events, [])

    def test_unverified_focus_prevents_clear_or_text_input(self):
        scenario = _Scenario(["gray", "gray"])
        result = scenario.run("ui_type_text", {"target": _TARGET, "text": "hello", "clear_first": True})
        self.assertEqual(result["code"], "text_focus_unverified")
        self.assertEqual([event[0] for event in scenario.driver.events], ["move", "mouse", "mouse", "release_all"])


if __name__ == "__main__":
    unittest.main()
