"""Exercise the Windows session worker without attaching to the developer's desktop."""
import io
import json
from itertools import repeat
import queue
import sys
from pathlib import Path
import tempfile
import threading
import time
import unittest
from unittest.mock import patch

from PIL import Image

import main as runtime
from native_win import windows_input
from input_arbiter import InputArbiter
from local_events import LocalEventDetector
from test_input_driver import InputDriverTest
from test_semantic_actions import GameContextTests, SemanticActionTests


ACTIVE = ("<|thought_start|>Follow the path<|thought_end|><|action_start|>0 0 0"
          + "<|action_sep|>W" * 6 + "<|action_end|>")
EMPTY = "<|action_start|>0 0 0<|action_sep|><|action_end|>"
GRANT_ID = "ab" * 16

GEOMETRY = {"client_screen_origin": [-10, 20], "client_size": [40, 30],
            "dpi_scale": 1.75, "dpi_awareness": "per_monitor_v2"}

class SessionTest(unittest.TestCase):
    def setUp(self):
        with patch.object(threading.Thread, "start"):
            self.studio = runtime.Studio()
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.folder = Path(temporary.name) / ("12" * 16)
        self.folder.mkdir()
        self.studio.directory = self.folder
        self.studio.target = {"title": "Game"}
        self.studio.profile = {"lumine_prompt": "Use the keyboard and mouse."}
        self.studio.origin = time.monotonic()
        self.focused = True
        self.studio.foreground = lambda: self.focused
        self.events = queue.Queue()
        self.steps = []
        self.api_calls = []
        self.key_changes = []
        self.replies = iter(())
        self.frame_image = b"jpeg"
        self.on_request = lambda: None
        self.studio.api = self.api
        patcher = patch.object(runtime, "emit", side_effect=self.emit)
        patcher.start()
        self.addCleanup(patcher.stop)
        key_patcher = patch.object(windows_input, "set_key", side_effect=self.key)
        key_patcher.start()
        self.addCleanup(key_patcher.stop)
        self.recording = threading.Thread(target=self.publish_frames, daemon=True)
        self.recording.start()
        self.addCleanup(self.close)
        self.arm()

    def close(self):
        self.studio.closed.set()
        self.recording.join(timeout=1)
        self.await_condition(lambda: not self.studio.inflight)

    def emit(self, **record):
        if record["type"] == "result":
            self.events.put(record["result"])
        elif record["type"] == "decision":
            self.steps.append(record)

    def key(self, key, pressed):
        if pressed:
            self.assertTrue(self.focused)
        self.key_changes.append((key.lower(), pressed))
        return True

    def publish_frames(self):
        frame_id = 0
        while not self.studio.closed.wait(0.015):
            with self.studio.lock:
                frame_id += 1
                self.studio.latest = {"frame_id": frame_id, "elapsed": self.studio.elapsed(),
                                      "file": f"frames/{frame_id:08}.jpg", "image": self.frame_image, "width": 40, "height": 30}
                self.studio.semantic_frame.notify_all()

    def arm(self, **kwargs):
        record = {"session_id": self.folder.name, "grant_id": GRANT_ID, "mode": "delegate", "duration_ms": 30_000, **kwargs}
        armed = self.studio.arm_grant(record)
        self.assertEqual(armed["arm_ms"], 30_000)
        with self.studio.lock:
            self.studio.grant["state"] = "active"
            self.studio.granted = True
            if not self.studio.grant_expires:
                self.studio.grant_expires = time.monotonic() + 30
        return armed

    def api(self, path, payload=None, timeout=75, *, connection=None):
        self.api_calls.append((path, payload, timeout))
        if path == "/reset":
            return {}
        if path == "/models":
            return {"data": [{"id": "vision-model"}]}
        self.on_request()
        return {"choices": [{"message": {"content": next(self.replies)}}]}

    def execute(self, instruction, replies, *, diagnostic=False, **options):
        self.replies = iter(replies)
        identifier = f"request-{len(self.api_calls)}"
        self.studio.execute(identifier, {"session_id": self.folder.name, "instruction": instruction, **options}, diagnostic)
        decision = self.events.get(timeout=5)
        self.assertEqual(decision["request_id"], identifier)
        self.assertEqual(decision["submission_session_id"], self.folder.name)
        return decision

    def await_condition(self, predicate, timeout=5):
        deadline = time.monotonic() + timeout
        while not predicate() and time.monotonic() < deadline:
            time.sleep(0.01)
        self.assertTrue(predicate(), "Timed out waiting for session state")

    def game_call(self, operation, **args):
        return self.studio.command({"op": operation, "session_id": self.folder.name,
                                    "grant_id": GRANT_ID, **args})

    def test_continuous_runs_beyond_bounded_steps_and_keeps_manual_pause(self):
        self.replies = repeat(EMPTY)
        started = self.game_call("start_motor", motor_id="motor-a", instruction="Move")
        self.assertEqual((started["state"], started["request_id"], started["input_sent"]), ("running", "motor-a", False))
        self.await_condition(lambda: len(self.steps) >= 13)
        self.assertEqual(self.steps[-1]["source"], "motor_slice")
        self.assertEqual(self.game_call("pause_motor")["pause_reasons"], ["manual"])
        self.assertEqual(self.game_call("pause_motor", tactical=True)["pause_reasons"], ["manual", "tactical"])
        resumed = self.game_call("pause_motor", tactical=True, paused=False)
        self.assertEqual((resumed["state"], resumed["pause_reasons"]), ("paused", ["manual"]))
        self.assertEqual(self.game_call("get_game_context")["runtime"]["input_lease"]["owner"], "idle")
        self.assertEqual(self.game_call("pause_motor", paused=False)["state"], "running")
        self.assertEqual(self.game_call("stop_motor")["state"], "stopped")
        self.await_condition(lambda: not self.studio.inflight)
        self.assertEqual(self.key_changes, [])

    def test_goal_update_reuses_prefix_and_discards_late_slices(self):
        arrived, reply = threading.Event(), threading.Event()
        self.replies = iter([ACTIVE, *([ACTIVE.replace(">W", ">A")] * 10)])

        def wait_for_update():
            if not arrived.is_set():
                arrived.set()
                self.assertTrue(reply.wait(2))

        self.on_request = wait_for_update
        self.addCleanup(reply.set)
        current = self.game_call("get_game_context")["runtime"]["world_epoch"]
        self.game_call("start_motor", instruction="Move north", expected_epoch=current, motor_id="motor-a")
        self.assertTrue(arrived.wait(2))
        with self.studio.lock:
            self.studio.world_event("world_epoch_changed", "window_geometry_changed")
        stale = self.game_call("update_goal", instruction="Stale", expected_epoch=current)
        self.assertEqual((stale["code"], stale["input_sent"]), ("stale_world_epoch", False))
        updated = self.game_call("update_goal", instruction="Move west", expected_epoch=current + 1,
                                 motor_id="motor-a", source="strategic_brain")
        self.assertEqual(updated["goal_register"]["goal_epoch"], 2)
        denied = self.studio.stop({"session_id": self.folder.name, "grant_id": GRANT_ID,
                                   "motor_id": "motor-old", "expected_epoch": current + 1})
        self.assertEqual((denied["code"], denied["input_sent"]), ("stale_motor", False))
        reply.set()
        self.await_condition(lambda: ("a", True) in self.key_changes)
        self.game_call("stop_motor", motor_id="motor-a")
        self.assertFalse(self.studio.held)
        self.assertNotIn(("w", True), self.key_changes)
        turns = [payload["messages"] for path, payload, _ in self.api_calls if path.endswith("/chat/completions")]
        self.assertEqual(turns[0][0], turns[1][0])
        self.assertEqual([turns[index][1]["content"][1]["text"] for index in (0, 1)], ["Move north", "Move west"])
        self.assertEqual(sum(path == "/reset" for path, _, _ in self.api_calls), 1)

    def test_cursor_updates_context_and_invalidates_observed_epoch(self):
        signature = bytes(144)
        with self.studio.lock:
            self.studio.update_observation({"geometry": GEOMETRY, "cursor": {"visible": False, "position": None},
                                            "signature": signature}, 1)
        before = self.game_call("get_game_context")["runtime"]
        self.assertEqual(before["interaction_mode"], "3d_camera")
        with self.studio.lock:
            self.studio.update_observation({"geometry": GEOMETRY, "cursor": {"visible": True, "position": [10, 35]},
                                            "signature": signature}, 2)
        after = self.game_call("get_game_context")["runtime"]
        self.assertEqual(after["interaction_mode"], "ui_cursor_free")
        self.assertEqual(after["cursor_state"], {"visible": True, "pos_fraction": [0.5, 0.5]})
        self.assertGreater(after["world_epoch"], before["world_epoch"])
        stale = self.game_call("ui_click", expected_epoch=before["world_epoch"], target={"x": 0.5, "y": 0.5})
        self.assertEqual((stale["code"], stale["input_sent"], self.key_changes), ("stale_world_epoch", False, []))

    def test_semantic_lease_clears_motor_keys_and_discards_inflight_reply(self):
        def jpeg(color):
            with io.BytesIO() as output:
                Image.new("RGB", (40, 30), color).save(output, "JPEG")
                return output.getvalue()

        sent, reply = threading.Event(), threading.Event()
        self.replies = iter([ACTIVE, *repeat(EMPTY, 10)])
        self.frame_image = jpeg("navy")
        changed = jpeg("lime")
        self.studio.target["hwnd"] = 100
        self.studio.game.window_geometry = GEOMETRY
        self.studio.game.interaction_mode = "3d_camera"

        def block_model():
            if not sent.is_set():
                sent.set()
                self.assertTrue(reply.wait(3))

        def key(key, pressed):
            if key == "space" and pressed:
                self.assertEqual(self.studio.arbiter.snapshot()["owner"], "semantic_ui")
                self.assertEqual(self.studio.held, set())
                self.frame_image = changed
            return self.key(key, pressed)

        self.on_request = block_model
        self.addCleanup(reply.set)
        self.game_call("start_motor", instruction="Move", motor_id="motor-a")
        self.assertTrue(sent.wait(2))
        with patch.object(windows_input, "set_key", side_effect=key), \
             patch.object(self.studio.driver, "get_client_geometry", return_value=GEOMETRY):
            with self.studio.lock:
                self.studio.send_state({"a"})
            unauth = self.game_call("ui_tap_key", key="space", grant_id="wrong")
            self.assertEqual((unauth["code"], unauth["input_sent"], self.studio.held),
                             ("input_not_authorized", False, {"a"}))
            result = self.game_call("ui_tap_key", key="space", motor_id="motor-a")
        self.assertTrue(result["input_sent"], result)
        self.assertEqual(self.key_changes, [("a", True), ("a", False), ("space", True), ("space", False)])
        self.assertEqual(self.game_call("get_game_context")["runtime"]["input_lease"]["owner"], "motor")
        reply.set()
        self.await_condition(lambda: bool(self.steps))
        self.assertEqual(self.steps[0]["stop_reason"], "step_superseded")
        self.assertFalse(self.steps[0]["input_sent"])
        self.game_call("stop_motor", motor_id="motor-a")

    def test_emergency_hotkey_revokes_running_motor_and_releases_owned_key(self):
        request, reply = threading.Event(), threading.Event()
        self.replies = iter([ACTIVE])

        def slow_model():
            request.set()
            self.assertTrue(reply.wait(3))

        self.on_request = slow_model
        self.addCleanup(reply.set)
        self.game_call("start_motor", instruction="Move")
        self.assertTrue(request.wait(2))
        with self.studio.lock:
            self.studio.send_state({"a"})
        watcher = threading.Thread(target=self.studio.monitor)
        with patch.object(self.studio.driver, "physical_hotkey_pressed", return_value=True) as pressed:
            watcher.start()
            try:
                self.await_condition(lambda: not self.studio.granted)
                with self.studio.lock:
                    self.assertEqual(self.studio.arbiter.snapshot()["owner"], "idle")
                    self.assertIsNone(self.studio.suspended_grant)
                    self.assertFalse(self.studio.held)
                pressed.assert_called_with(0x11, 0x7B)
                reply.set()
                self.await_condition(lambda: not self.studio.inflight)
                self.assertEqual(self.key_changes, [("a", True), ("a", False)])
            finally:
                self.studio.closed.set()
                watcher.join(timeout=1)

    def test_legacy_ui_sentinel_cannot_send_even_the_first_slice(self):
        response = ACTIVE.replace("0 0 0", "9999 5001 105")
        result = self.execute("Move", [response])
        self.assertEqual((result["stop_reason"], result["input_sent"], self.key_changes), ("parse_error", False, []))

    def test_subgoals_keep_context_and_stop_after_two_empty_frames(self):
        def assert_keys_released():
            self.assertFalse(self.studio.held, "Keys stayed pressed between model calls")

        self.on_request = assert_keys_released
        first = self.execute("Follow the path", [ACTIVE, ACTIVE], max_steps=2)
        self.assertEqual(first["steps_executed"], 2)
        self.assertEqual(first["stop_reason"], "max_steps")
        self.assertEqual(first["thoughts"], ["Follow the path", "Follow the path"])
        self.assertEqual(len(first["slices"]), 12)
        self.assertTrue(first["input_sent"])
        self.assertEqual(self.key_changes, [("w", True), ("w", False)] * 2)
        self.assertEqual(first["after_image"], "anBlZw==")
        self.assertGreater(first["after_frame_id"], self.steps[-1]["frame_id"])
        self.assertEqual(sorted(row["elapsed"] for row in first["slices"]), [row["elapsed"] for row in first["slices"]])
        second = self.execute("Wait at the door", [EMPTY, EMPTY, ACTIVE])
        self.assertEqual((second["steps_executed"], second["stop_reason"], second["input_sent"]), (2, "no_input", False))
        prompts = [payload for path, payload, _ in self.api_calls if path.endswith("/chat/completions")]
        self.assertEqual(prompts[0]["messages"][0], prompts[-1]["messages"][0])
        self.assertEqual(prompts[0]["messages"][1]["content"][1]["text"], "Follow the path")
        self.assertEqual(prompts[-1]["messages"][1]["content"][1]["text"], "Wait at the door")
        self.assertTrue(all(not turn["action_only"] for turn in prompts))
        self.assertEqual(sum(path == "/reset" for path, _, _ in self.api_calls), 1)
        trace = [json.loads(line) for line in (self.folder / "decisions.jsonl").read_text(encoding="utf-8").splitlines()]
        self.assertEqual([item["phase"] for item in trace], ["step", "step", "response", "step", "step", "response"])
        self.assertTrue(all("after_image" not in item for item in trace))
        self.assertGreater(self.steps[1]["frame_id"], self.steps[0]["frame_id"])
        explicit = self.execute("Fresh context", [EMPTY], max_steps=1, reset=True, thinking_mode="instant")
        self.assertEqual(explicit["thoughts"], [])
        self.assertEqual(sum(path == "/reset" for path, _, _ in self.api_calls), 2)
        self.assertTrue(self.api_calls[-1][1]["action_only"])

    def test_focus_loss_drops_late_actions_and_only_suspended_grant_can_resume(self):
        expires_at = self.studio.grant_expires
        self.on_request = lambda: setattr(self, "focused", False)
        result = self.execute("Move", [ACTIVE])
        self.assertEqual((result["stop_reason"], result["input_sent"], result["steps_executed"]), ("focus_lost", False, 0))
        self.assertEqual(result["slices"], [])
        self.assertEqual(self.key_changes, [])
        self.assertEqual(self.studio.status()["suspended_grant_id"], GRANT_ID)
        self.focused = True
        self.assertEqual(self.arm(resume_grant_id=GRANT_ID)["grant_id"], GRANT_ID)
        self.assertEqual(self.studio.grant_expires, expires_at)
        self.studio.revoke("focus lost", focus_lost=True)
        self.studio.stop({"reason": "hotkey"})
        with self.assertRaisesRegex(ValueError, "授权已作废"):
            self.arm(resume_grant_id=GRANT_ID)

    def test_parse_failure_diagnostic_and_openai_compatible_path(self):
        malformed = self.execute("Move", ["invalid response", ACTIVE])
        self.assertEqual((malformed["stop_reason"], malformed["slices"]), ("parse_error", []))
        result = self.execute("ignored", [ACTIVE], diagnostic=True)
        self.assertEqual((result["steps_executed"], result["input_sent"], result["slices"]), (1, False, []))
        self.assertEqual(result["instruction"], "Observe only. Do not send input.")
        self.assertEqual(self.key_changes, [])
        self.studio.apply_endpoint({"endpoint": "https://api.example.com/v1", "protocol": "openai_compat"})
        self.arm()
        self.api_calls.clear()
        self.execute("Move", [ACTIVE], max_steps=1, reset=True)
        self.assertEqual([path for path, _, _ in self.api_calls], ["/models", "/chat/completions"])
        request = self.api_calls[-1][1]
        self.assertEqual(request["model"], "vision-model")
        self.assertNotIn("action_only", request)

    def test_reconfiguring_endpoint_drops_inflight_actions(self):
        def switch_endpoint():
            self.studio.apply_endpoint({"endpoint": "https://new.example.com", "protocol": "openai_compat"})

        self.on_request = switch_endpoint
        result = self.execute("Move", [ACTIVE])
        self.assertEqual((result["stop_reason"], result["input_sent"], result["slices"]), ("revoked", False, []))
        self.assertEqual(self.studio.endpoint, "https://new.example.com")
        self.assertIsNone(self.studio.model_generation)

    def test_deadline_cuts_off_late_actions(self):
        self.on_request = lambda: time.sleep(1.02)
        result = self.execute("Move", [ACTIVE], max_seconds=1)
        self.assertEqual((result["stop_reason"], result["input_sent"], result["slices"]), ("max_seconds", False, []))
        self.assertTrue(all(0 < timeout <= 1 for _, _, timeout in self.api_calls))

    def test_capture_prefers_wgc_then_foreground_bbox_before_window_grab(self):
        from PIL import Image
        import numpy as np

        wgc_buf = np.zeros((20, 30, 4), dtype=np.uint8)
        wgc_buf[:, :, 2] = 200  # red in BGRA
        class FakeWgc:
            def latest_image(self):
                return Image.fromarray(wgc_buf[:, :, [2, 1, 0]], mode="RGB")

        with patch.object(runtime.win32gui, "IsWindow", return_value=True), \
             patch.object(runtime.win32gui, "IsIconic", return_value=False), \
             patch.object(runtime.win32process, "GetWindowThreadProcessId", return_value=(1, 42)), \
             patch.object(runtime.psutil, "Process") as proc_cls, \
             patch.object(self.studio.driver, "get_client_geometry", return_value={
                 "client_screen_origin": [0, 0], "client_size": [30, 20],
                 "dpi_scale": 1.0, "dpi_awareness": "per_monitor_v2",
             }), \
             patch.object(runtime.win32gui, "GetForegroundWindow", return_value=999), \
             patch.object(runtime.ImageGrab, "grab") as grab_mock:
            proc_cls.return_value.create_time.return_value = 100.0
            jpg, w, h = self.studio.capture({"hwnd": 100, "pid": 42, "started": 100.0}, FakeWgc())
            self.assertGreater(len(jpg), 0)
            self.assertEqual((w, h), (30, 20))
            grab_mock.assert_not_called()

        with patch.object(runtime.win32gui, "IsWindow", return_value=True), \
             patch.object(runtime.win32gui, "IsIconic", return_value=False), \
             patch.object(runtime.win32process, "GetWindowThreadProcessId", return_value=(1, 42)), \
             patch.object(runtime.psutil, "Process") as proc_cls, \
             patch.object(runtime.win32gui, "GetForegroundWindow", return_value=100), \
             patch.object(runtime.win32gui, "GetClientRect", return_value=(0, 0, 40, 30)), \
             patch.object(runtime.win32gui, "ClientToScreen", side_effect=[(10, 20), (50, 50)]), \
             patch.object(runtime.win32gui, "GetCursorInfo", return_value=(0, 0, (0, 0))), \
             patch.object(runtime.ImageGrab, "grab", return_value=Image.new("RGB", (40, 30), (10, 20, 30))) as grab_mock:
            proc_cls.return_value.create_time.return_value = 100.0
            jpg, w, h = self.studio.capture({"hwnd": 100, "pid": 42, "started": 100.0}, None)
            self.assertEqual((w, h), (40, 30))
            grab_mock.assert_called_once_with(bbox=(10, 20, 50, 50), all_screens=True)

        with patch.object(runtime.win32gui, "IsWindow", return_value=True), \
             patch.object(runtime.win32gui, "IsIconic", return_value=False), \
             patch.object(runtime.win32process, "GetWindowThreadProcessId", return_value=(1, 42)), \
             patch.object(runtime.psutil, "Process") as proc_cls, \
             patch.object(self.studio.driver, "get_client_geometry", return_value={
                 "client_screen_origin": [0, 0], "client_size": [32, 18],
                 "dpi_scale": 1.0, "dpi_awareness": "per_monitor_v2",
             }), \
             patch.object(runtime.win32gui, "GetForegroundWindow", return_value=999), \
             patch.object(runtime, "print_window", return_value=Image.new("RGB", (32, 18), (40, 50, 60))) as pw_mock, \
             patch.object(runtime.ImageGrab, "grab") as grab_mock:
            proc_cls.return_value.create_time.return_value = 100.0
            jpg, w, h = self.studio.capture({"hwnd": 100, "pid": 42, "started": 100.0}, None)
            self.assertEqual((w, h), (32, 18))
            pw_mock.assert_called_once_with(100)
            grab_mock.assert_not_called()

    def test_native_frame_geometry_handshake_rejects_legacy_and_mismatched_rectangles(self):
        import base64

        client = runtime.NativeWinClient()
        bbox = (-10, 20, 30, 50)
        encoded = base64.b64encode(b"test-frame").decode()
        with patch.object(client, "call", return_value={"ok": True, "width": 40, "height": 30,
                                                       "jpeg_b64": encoded}) as call:
            self.assertIsNone(client.capture_jpeg(100, client_bbox=bbox))
            self.assertEqual(call.call_args.args[0]["client_bbox"], list(bbox))
            call.return_value["client_bbox"] = [0, 0, 40, 30]
            self.assertIsNone(client.capture_jpeg(100, client_bbox=bbox))
            call.return_value["client_bbox"] = list(bbox)
            self.assertEqual(client.capture_jpeg(100, client_bbox=bbox), (b"test-frame", 40, 30))

    def test_wgc_stream_retains_static_frame_until_closed(self):
        import numpy as np

        stream = object.__new__(runtime.WindowCaptureStream)
        stream.hwnd = 100
        stream._lock = threading.Lock()
        stream._buffer = np.full((12, 16, 4), 128, dtype=np.uint8)
        stream._captured_at = time.monotonic() - 10.0
        stream._control = None
        stream._closed = False
        image = stream.latest_image()
        self.assertIsNotNone(image)
        self.assertEqual(image.size, (16, 12))
        stream._closed = True
        self.assertIsNone(stream.latest_image())


class InputSchedulingTest(unittest.TestCase):
    def test_semantic_preempts_and_does_not_release_replacement_lease(self):
        released = []
        arbiter = InputArbiter(lambda: released.append(True) or True)
        self.assertTrue(arbiter.begin_motor("first"))
        lease = arbiter.begin_semantic()
        self.assertEqual(len(released), 1)
        self.assertFalse(arbiter.motor_writable("first"))
        self.assertEqual(arbiter.snapshot(), {"owner": "semantic_ui", "lease_id": lease})
        self.assertIsNone(arbiter.begin_semantic())
        self.assertTrue(arbiter.end_semantic(lease))
        self.assertTrue(arbiter.motor_writable("first"))
        self.assertTrue(arbiter.revoke())
        self.assertTrue(arbiter.begin_motor("new"))
        self.assertTrue(arbiter.end_semantic(lease))
        self.assertEqual(len(released), 3)
        self.assertTrue(arbiter.motor_writable("new"))

    def test_stall_signals_from_static_motion_and_consecutive_empty_turns(self):
        signature = bytes([6] * 144)
        detector = LocalEventDetector()
        self.assertEqual(detector.observe(signature, False, True), [])
        self.assertEqual(detector.observe(signature, True, True), [("cursor_visibility_changed", "cursor_visibility")])
        self.assertEqual(detector.observe(signature, True, True), [])
        self.assertEqual(detector.observe(signature, True, True), [("motor_stalled", "local_frame_delta")])
        self.assertEqual(detector.observe(signature, True, True), [])
        detector = LocalEventDetector()
        self.assertIsNone(detector.motor_step(True))
        self.assertEqual(detector.motor_step(True), ("motor_stalled", "no_input"))
        self.assertIsNone(detector.motor_step(True))


if __name__ == "__main__":
    unittest.main()
