"""Win32 SendInput bindings used by the legacy actuator regression harness."""

from __future__ import annotations

import ctypes


_PUL = ctypes.POINTER(ctypes.c_ulong)


class KeyBdInput(ctypes.Structure):
    _fields_ = [
        ("wVk", ctypes.c_ushort),
        ("wScan", ctypes.c_ushort),
        ("dwFlags", ctypes.c_ulong),
        ("time", ctypes.c_ulong),
        ("dwExtraInfo", _PUL),
    ]


class HardwareInput(ctypes.Structure):
    _fields_ = [
        ("uMsg", ctypes.c_ulong),
        ("wParamL", ctypes.c_short),
        ("wParamH", ctypes.c_ushort),
    ]


class MouseInput(ctypes.Structure):
    _fields_ = [
        ("dx", ctypes.c_long),
        ("dy", ctypes.c_long),
        ("mouseData", ctypes.c_ulong),
        ("dwFlags", ctypes.c_ulong),
        ("time", ctypes.c_ulong),
        ("dwExtraInfo", _PUL),
    ]


class Input_I(ctypes.Union):
    _fields_ = [
        ("ki", KeyBdInput),
        ("mi", MouseInput),
        ("hi", HardwareInput),
    ]


class Input(ctypes.Structure):
    _fields_ = [
        ("type", ctypes.c_ulong),
        ("ii", Input_I),
    ]


class _WindowsInputBridge:
    """In-process SendInput primitives used while the session owns its safety lock."""

    _EXTENDED_KEY_OFFSET = 1024
    _WHEEL_DELTA = 120
    KEYEVENTF_EXTENDEDKEY = 0x0001
    KEYEVENTF_KEYUP = 0x0002
    KEYEVENTF_SCANCODE = 0x0008
    MOUSEEVENTF_MOVE = 0x0001
    MOUSEEVENTF_WHEEL = 0x0800
    MOUSE_BUTTON_FLAGS = {"left": (0x0002, 0x0004), "middle": (0x0020, 0x0040), "right": (0x0008, 0x0010)}
    _BUTTON_ALIASES = {"lmb": "left", "mmb": "middle", "rmb": "right"}
    KEY_ALIASES = {
        "escape": "esc", "return": "enter", "del": "delete", " ": "space",
        "ctrlleft": "ctrl", "lctrl": "ctrl", "rctrl": "ctrlright",
        "shiftleft": "shift", "lshift": "shift", "rshift": "shiftright",
        "altleft": "alt", "lalt": "alt", "ralt": "altright", "winleft": "win",
        "prntscrn": "printscreen", "prtsc": "printscreen", "prtscr": "printscreen",
    }
    # Match the independent native RPC in app/src-tauri/src/native/input.rs.
    KEYBOARD_MAPPING = {
        "esc": 0x01,
        "1": 0x02, "2": 0x03, "3": 0x04, "4": 0x05, "5": 0x06, "6": 0x07,
        "7": 0x08, "8": 0x09, "9": 0x0A, "0": 0x0B, "-": 0x0C, "=": 0x0D,
        "backspace": 0x0E, "tab": 0x0F,
        "q": 0x10, "w": 0x11, "e": 0x12, "r": 0x13, "t": 0x14, "y": 0x15,
        "u": 0x16, "i": 0x17, "o": 0x18, "p": 0x19, "[": 0x1A, "]": 0x1B,
        "enter": 0x1C, "ctrl": 0x1D,
        "a": 0x1E, "s": 0x1F, "d": 0x20, "f": 0x21, "g": 0x22, "h": 0x23,
        "j": 0x24, "k": 0x25, "l": 0x26, ";": 0x27, "'": 0x28, "`": 0x29,
        "shift": 0x2A, "\\": 0x2B,
        "z": 0x2C, "x": 0x2D, "c": 0x2E, "v": 0x2F, "b": 0x30, "n": 0x31,
        "m": 0x32, ",": 0x33, ".": 0x34, "/": 0x35,
        "shiftright": 0x36, "multiply": 0x37, "alt": 0x38, "space": 0x39, "capslock": 0x3A,
        "f1": 0x3B, "f2": 0x3C, "f3": 0x3D, "f4": 0x3E, "f5": 0x3F, "f6": 0x40,
        "f7": 0x41, "f8": 0x42, "f9": 0x43, "f10": 0x44, "f11": 0x57, "f12": 0x58,
        "numlock": 0x45, "scrolllock": 0x46,
        "numpad7": 0x47, "numpad8": 0x48, "numpad9": 0x49, "subtract": 0x4A,
        "numpad4": 0x4B, "numpad5": 0x4C, "numpad6": 0x4D, "add": 0x4E,
        "numpad1": 0x4F, "numpad2": 0x50, "numpad3": 0x51, "numpad0": 0x52, "decimal": 0x53,
        "pause": 0xC5,
        "numpadenter": _EXTENDED_KEY_OFFSET + 0x1C, "ctrlright": _EXTENDED_KEY_OFFSET + 0x1D,
        "divide": _EXTENDED_KEY_OFFSET + 0x35, "printscreen": _EXTENDED_KEY_OFFSET + 0x37,
        "altright": _EXTENDED_KEY_OFFSET + 0x38, "home": _EXTENDED_KEY_OFFSET + 0x47,
        "up": _EXTENDED_KEY_OFFSET + 0x48, "pageup": _EXTENDED_KEY_OFFSET + 0x49,
        "left": _EXTENDED_KEY_OFFSET + 0x4B, "right": _EXTENDED_KEY_OFFSET + 0x4D,
        "end": _EXTENDED_KEY_OFFSET + 0x4F, "down": _EXTENDED_KEY_OFFSET + 0x50,
        "pagedown": _EXTENDED_KEY_OFFSET + 0x51, "insert": _EXTENDED_KEY_OFFSET + 0x52,
        "delete": _EXTENDED_KEY_OFFSET + 0x53, "win": _EXTENDED_KEY_OFFSET + 0x5B,
        "winright": _EXTENDED_KEY_OFFSET + 0x5C, "apps": _EXTENDED_KEY_OFFSET + 0x5D,
    }
    Input = Input
    KeyBdInput = KeyBdInput
    MouseInput = MouseInput
    Input_I = Input_I

    def SendInput(self, count, events, size):
        return ctypes.windll.user32.SendInput(count, events, size)

    def _send_mouse(self, dx: int, dy: int, mouse_data: int, flags: int) -> bool:
        mouse = MouseInput(dx, dy, mouse_data & 0xFFFF_FFFF, flags, 0, None)
        event = Input(0, Input_I(mi=mouse))
        return self.SendInput(1, ctypes.byref(event), ctypes.sizeof(Input)) == 1

    def set_key(self, key: str, pressed: bool) -> bool:
        name = key if key == " " else key.strip()
        if not name.isascii():
            return False
        name = name.lower()
        scan = self.KEYBOARD_MAPPING.get(self.KEY_ALIASES.get(name, name))
        if scan is None:
            return False
        flags = self.KEYEVENTF_SCANCODE
        if scan >= self._EXTENDED_KEY_OFFSET:
            scan -= self._EXTENDED_KEY_OFFSET
            flags |= self.KEYEVENTF_EXTENDEDKEY
        if not pressed:
            flags |= self.KEYEVENTF_KEYUP
        keyboard = KeyBdInput(0, scan, flags, 0, None)
        event = Input(1, Input_I(ki=keyboard))
        return self.SendInput(1, ctypes.byref(event), ctypes.sizeof(Input)) == 1

    def set_mouse_button(self, button: str, pressed: bool) -> bool:
        name = button.strip().lower()
        flags = self.MOUSE_BUTTON_FLAGS.get(self._BUTTON_ALIASES.get(name, name))
        return self._send_mouse(0, 0, 0, flags[0 if pressed else 1]) if flags else False

    def move_mouse(self, dx: int, dy: int) -> bool:
        return self._send_mouse(dx, dy, 0, self.MOUSEEVENTF_MOVE) if dx or dy else True

    def scroll(self, delta: int) -> bool:
        if not delta:
            return True
        amount = max(-(1 << 31), min((1 << 31) - 1, delta * self._WHEEL_DELTA))
        return self._send_mouse(0, 0, amount, self.MOUSEEVENTF_WHEEL)


windows_input = _WindowsInputBridge()
