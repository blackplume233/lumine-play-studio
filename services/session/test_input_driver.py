"""Exercise Windows input primitives without sending input to a real desktop."""
import ctypes
from types import SimpleNamespace
import unittest
from unittest.mock import Mock, call, patch

import win32api
import win32clipboard
import win32con
import win32gui

import input_driver as native
from native_win import NativeWinClient


class InputDriverTest(unittest.TestCase):
    def setUp(self):
        self.driver = native.SendInputDriver()

    def test_profile_key_validation_tracks_native_scan_map(self):
        inputs = native._inputs()
        with patch.object(native, "_inputs", side_effect=AssertionError("profile validation loaded native input")):
            self.assertTrue(all(native.is_supported_key(key) for key in inputs.KEYBOARD_MAPPING))
            self.assertTrue(native.is_supported_key("LEFT"))
            self.assertTrue(native.is_supported_key("CtrlLeft"))
            for key in ("LMB", "key:123", "\\n", 12, None):
                self.assertFalse(native.is_supported_key(key))

    def test_scan_code_and_mouse_primitives_use_local_sendinput(self):
        inputs = native._inputs()
        observed = []

        def send(count, buffer, size):
            self.assertEqual((count, size), (1, ctypes.sizeof(inputs.Input)))
            event = ctypes.cast(buffer, ctypes.POINTER(inputs.Input)).contents
            if event.type == 1:
                key = event.ii.ki
                observed.append((1, key.wVk, key.wScan, key.dwFlags))
            else:
                mouse = event.ii.mi
                observed.append((0, mouse.dx, mouse.dy, mouse.mouseData, mouse.dwFlags))
            return int(len(observed) != 11)

        with patch.object(NativeWinClient, "call", side_effect=AssertionError("input reached native IPC")) as pipe, \
             patch.object(inputs, "SendInput", side_effect=send):
            self.assertTrue(inputs.set_key(" LCTRL ", True))
            self.assertTrue(inputs.set_key("RCTRL", False))
            self.assertTrue(inputs.set_key("RAlt", True))
            self.assertTrue(inputs.set_key("PRTSC", False))
            self.assertTrue(inputs.set_key("left", True))
            self.assertTrue(inputs.set_key("numpadenter", True))
            self.assertTrue(inputs.set_key("numpad4", False))
            self.assertTrue(inputs.set_key(" ", True))
            self.assertFalse(inputs.set_key("unknown", True))
            self.assertFalse(inputs.set_key("K", True))
            self.assertTrue(inputs.set_mouse_button(" LMB ", True))
            self.assertTrue(inputs.set_mouse_button("MMB", False))
            self.assertFalse(inputs.move_mouse(-37, 12))
            self.assertTrue(inputs.scroll(-2))
            self.assertTrue(inputs.scroll(1 << 30))
            self.assertTrue(inputs.move_mouse(0, 0))
            self.assertTrue(inputs.scroll(0))
            pipe.assert_not_called()

        self.assertEqual(observed, [
            (1, 0, 0x1D, 0x08), (1, 0, 0x1D, 0x0B), (1, 0, 0x38, 0x09),
            (1, 0, 0x37, 0x0B), (1, 0, 0x4B, 0x09), (1, 0, 0x1C, 0x09),
            (1, 0, 0x4B, 0x0A), (1, 0, 0x39, 0x08),
            (0, 0, 0, 0, 0x0002), (0, 0, 0, 0, 0x0040), (0, -37, 12, 0, 0x0001),
            (0, 0, 0, 0xFFFF_FF10, 0x0800), (0, 0, 0, 0x7FFF_FFFF, 0x0800),
        ])

    def test_capabilities_foreground_cursor_and_hotkey(self):
        self.assertEqual(self.driver.capabilities, {
            "backend_id": "sendinput", "requires_foreground": True,
            "supports_background_message": False, "supports_gamepad": False,
        })
        with patch.object(win32gui, "GetForegroundWindow", return_value=19):
            self.assertTrue(self.driver.input_ready(19))
            self.assertFalse(self.driver.input_ready(20))
        with patch.object(win32gui, "GetCursorInfo", return_value=(1, 0, (-30, 20))):
            self.assertEqual(self.driver.get_cursor_info(), {"visible": True, "position": [-30, 20]})
        with patch.object(win32gui, "GetCursorInfo", side_effect=OSError):
            self.assertEqual(self.driver.get_cursor_info(), {"visible": False, "position": None})
        with patch.object(win32api, "GetAsyncKeyState", side_effect=[-32768, 1]):
            self.assertFalse(self.driver.physical_hotkey_pressed(0x11, 0x7B))
        with patch.object(win32api, "GetAsyncKeyState", return_value=-32768):
            self.assertTrue(self.driver.physical_hotkey_pressed(0x11, 0x7B))

    def test_dpi_and_client_geometry_use_physical_screen_corners(self):
        user32 = Mock()
        user32.SetProcessDpiAwarenessContext.return_value = True
        user32.GetDpiForWindow.return_value = 168
        with patch.object(ctypes, "windll", SimpleNamespace(user32=user32)), \
             patch.object(native, "_USER_DPI_AWARENESS"), \
             patch.object(win32gui, "GetClientRect", return_value=(0, 0, 640, 480)), \
             patch.object(win32gui, "ClientToScreen", side_effect=[(-700, 50), (420, 890)]) as convert:
            native.enable_dpi_awareness()
            self.assertEqual(self.driver.get_client_geometry(19), {
                "client_screen_origin": [-700, 50], "client_size": [1120, 840],
                "dpi_scale": 1.75, "dpi_awareness": "per_monitor_v2",
            })
            self.assertEqual(convert.call_args_list, [call(19, (0, 0)), call(19, (640, 480))])
            self.assertEqual(user32.SetProcessDpiAwarenessContext.call_args.args[0].value,
                             ctypes.c_void_p(-4).value)
            user32.SetProcessDPIAware.assert_not_called()
        with patch.object(win32gui, "GetClientRect", return_value=(0, 0, 0, 0)):
            self.assertIsNone(native.get_client_geometry(19))

    def test_dpi_legacy_fallback(self):
        user32 = SimpleNamespace(SetProcessDPIAware=Mock(return_value=True))
        with patch.object(ctypes, "windll", SimpleNamespace(user32=user32)), \
             patch.object(native, "_USER_DPI_AWARENESS"):
            native.enable_dpi_awareness()
            user32.SetProcessDPIAware.assert_called_once_with()
            self.assertEqual(native._USER_DPI_AWARENESS, "system_aware")

    def test_absolute_move_and_jiggle_respect_negative_virtual_origin(self):
        left, top, width, height = -1920, -100, 4480, 1540
        metrics = {
            win32con.SM_XVIRTUALSCREEN: left, win32con.SM_YVIRTUALSCREEN: top,
            win32con.SM_CXVIRTUALSCREEN: width, win32con.SM_CYVIRTUALSCREEN: height,
        }
        inputs = native._inputs()
        with patch.object(win32api, "GetSystemMetrics", side_effect=metrics.__getitem__), \
             patch.object(inputs, "_send_mouse", return_value=True) as send:
            self.assertFalse(self.driver.move_abs_virtual(left - 1, top))
            self.assertTrue(self.driver.move_abs_virtual(left, top))
            self.assertTrue(self.driver.move_abs_virtual(left + width - 1, top + height - 1, jiggle=False))
        points = []
        for event in send.call_args_list:
            x, y, wheel, flags = event.args
            points.append((left + x * width // 65536, top + y * height // 65536))
            self.assertEqual((wheel, flags), (0, 0xE001))
        self.assertEqual(points, [(left + 1, top), (left, top), (left + width - 1, top + height - 1)])

    def test_scan_slices_account_for_keyboard_and_mouse_independently(self):
        inputs = native._inputs()
        with patch.object(inputs, "set_key", return_value=True) as key, \
             patch.object(inputs, "set_mouse_button", return_value=True) as button, \
             patch.object(inputs, "move_mouse", return_value=True) as move, \
             patch.object(inputs, "scroll", return_value=False) as scroll:
            results = self.driver.execute_scan_slices([
                ((1, 2, -1), ["LEFT", "LMB"]),
                ((0, 0, 0), ["left"]),
                ((0, 0, 0), ["left"]),
            ], can_press=lambda: True)
            self.assertEqual(results, [
                {"ok": False, "sent": True, "accepted": 2, "changes": 2, "failed": []},
                {"ok": True, "sent": True, "accepted": 1, "changes": 1, "failed": []},
                {"ok": True, "sent": False, "accepted": 0, "changes": 0, "failed": []},
            ])
            self.assertEqual(key.call_args_list, [call("left", True)])
            self.assertEqual(button.call_args_list, [call("left", True), call("left", False)])
            move.assert_called_once_with(1, 2)
            scroll.assert_called_once_with(-1)
        self.assertEqual(self.driver.held, {"left"})

    def test_revoked_press_still_releases_owned_keys_and_retries_failed_release(self):
        inputs = native._inputs()
        with patch.object(inputs, "set_key", side_effect=[True, False, True]) as set_key, \
             patch.object(inputs, "set_mouse_button", return_value=True) as set_button:
            self.assertTrue(self.driver.key_state("CtrlLeft", True))
            self.assertTrue(self.driver.mouse_button("right", True))
            self.assertFalse(self.driver.key_state("ctrl", True))
            self.assertFalse(self.driver.key_state("shift", False))
            result = self.driver.send_state({"w"}, lambda: False)
            self.assertEqual(result, {"ok": False, "sent": True, "accepted": 1,
                                      "changes": 3, "failed": ["ctrl", "w"]})
            self.assertEqual(self.driver.held, {"ctrl"})
            self.assertTrue(self.driver.release_all())
            self.assertEqual(set_key.call_args_list, [call("ctrl", True), call("ctrl", False), call("ctrl", False)])
            self.assertEqual(set_button.call_args_list, [call("right", True), call("right", False)])
        self.assertEqual(self.driver.held, set())

    def test_unicode_pairs_utf16_units_and_tracks_partial_native_release(self):
        inputs = native._inputs()
        observed = []

        def send(count, buffer, size):
            self.assertEqual(size, ctypes.sizeof(inputs.Input))
            events = ctypes.cast(buffer, ctypes.POINTER(inputs.Input))
            observed.append([(events[i].ii.ki.wVk, events[i].ii.ki.wScan, events[i].ii.ki.dwFlags)
                             for i in range(count)])
            return (3, 0, 1, 0, 2)[len(observed) - 1]

        with patch.object(inputs, "SendInput", side_effect=send):
            with self.assertRaises(native.PartialUnicodeInput):
                self.driver.send_unicode_text("中😀")
            self.assertTrue(self.driver.held)
            self.assertTrue(self.driver.release_all())
            self.assertFalse(self.driver.send_unicode_text("中"))
            self.assertTrue(self.driver.send_unicode_text("中"))
        self.assertEqual(self.driver.held, set())
        self.assertEqual(observed, [
            [(0, unit, flags) for unit in (0x4E2D, 0xD83D, 0xDE00) for flags in (4, 6)],
            [(0, 0xD83D, 6)], [(0, 0xD83D, 6)],
            [(0, 0x4E2D, 4), (0, 0x4E2D, 6)], [(0, 0x4E2D, 4), (0, 0x4E2D, 6)],
        ])

    def test_wheel_accepts_raw_signed_win32_units(self):
        inputs = native._inputs()
        with patch.object(inputs, "_send_mouse", return_value=True) as send:
            self.assertTrue(self.driver.wheel(-120))
            self.assertFalse(self.driver.wheel(0))
            self.assertFalse(self.driver.wheel(1 << 31))
            send.assert_called_once_with(0, 0, -120, inputs.MOUSEEVENTF_WHEEL)

    def test_clipboard_guards_only_the_chord_and_restores_all_memory_formats(self):
        inputs = native._inputs()
        for allow, replace in ((True, False), (False, False), (True, True)):
            with self.subTest(allow=allow, replaced=replace):
                self._check_clipboard_transaction(inputs, allow=allow, replace=replace)

    def _check_clipboard_transaction(self, inputs, *, allow, replace):
        clipboard_format = win32con.CF_UNICODETEXT
        previous = {clipboard_format: b"previous", 0xC000: b"rich data"}
        clipboard = dict(previous)
        owner = 20
        window = 19
        opened = False
        guarded = False

        def open_clipboard(hwnd):
            nonlocal opened
            self.assertFalse(guarded or opened)
            self.assertEqual(hwnd, window)
            opened = True

        def close_clipboard():
            nonlocal opened
            self.assertTrue(opened)
            opened = False

        def empty_clipboard():
            nonlocal owner
            self.assertTrue(opened)
            clipboard.clear()
            owner = window

        def guard(callback):
            nonlocal owner, guarded
            self.assertFalse(opened)
            self.assertEqual(clipboard, {clipboard_format: "中文"})
            if not allow:
                return False
            guarded = True
            try:
                return callback()
            finally:
                guarded = False
                if replace:
                    owner = 21
                    clipboard[clipboard_format] = "user copied new text"

        def set_key(key, down):
            self.assertTrue(guarded)
            return True

        def wait(delay):
            self.assertFalse(guarded or opened)

        with patch.object(win32gui, "CreateWindow", return_value=window), \
             patch.object(win32gui, "DestroyWindow") as destroy, \
             patch.object(win32clipboard, "OpenClipboard", side_effect=open_clipboard), \
             patch.object(win32clipboard, "CloseClipboard", side_effect=close_clipboard), \
             patch.object(win32clipboard, "EnumClipboardFormats", side_effect=[clipboard_format, 0xC000, 0]), \
             patch.object(win32clipboard, "GetClipboardDataHandle", side_effect=lambda fmt: fmt), \
             patch.object(win32clipboard, "GetGlobalMemory", side_effect=clipboard.__getitem__), \
             patch.object(win32clipboard, "GetClipboardOwner", side_effect=lambda: owner), \
             patch.object(win32clipboard, "EmptyClipboard", side_effect=empty_clipboard), \
             patch.object(win32clipboard, "SetClipboardText", side_effect=lambda text, fmt: clipboard.__setitem__(fmt, text)), \
             patch.object(win32clipboard, "SetClipboardData", side_effect=clipboard.__setitem__), \
             patch.object(native.time, "sleep", side_effect=wait), \
             patch.object(inputs, "set_key", side_effect=set_key) as key:
            self.assertEqual(self.driver.paste_text_via_clipboard("中文", guard=guard), allow)
            expected_keys = [call("ctrl", True), call("v", True), call("v", False), call("ctrl", False)] if allow else []
            self.assertEqual(key.call_args_list, expected_keys)
            destroy.assert_called_once_with(window)
        expected_clipboard = {clipboard_format: "user copied new text"} if replace else previous
        self.assertEqual(clipboard, expected_clipboard)
        self.assertEqual(self.driver.held, set())

    def test_clipboard_declines_a_format_it_cannot_restore(self):
        with patch.object(win32gui, "CreateWindow", return_value=19), \
             patch.object(win32gui, "DestroyWindow"), \
             patch.object(win32clipboard, "OpenClipboard"), \
             patch.object(win32clipboard, "CloseClipboard"), \
             patch.object(win32clipboard, "EnumClipboardFormats", return_value=win32con.CF_BITMAP), \
             patch.object(win32clipboard, "EmptyClipboard") as empty:
            guard = Mock()
            self.assertFalse(self.driver.paste_text_via_clipboard("text", guard=guard))
            empty.assert_not_called()
            guard.assert_not_called()
