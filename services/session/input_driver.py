"""Native input primitives. Callers own input authorization, locking, and cadence."""
from __future__ import annotations

from collections.abc import Callable, Iterable
from contextlib import contextmanager
import ctypes
import logging
import time
from typing import Protocol, TypedDict

from native_win import windows_input


class InputCapabilities(TypedDict):
    backend_id: str
    requires_foreground: bool
    supports_background_message: bool
    supports_gamepad: bool


class ClientGeometry(TypedDict):
    client_screen_origin: list[int]
    client_size: list[int]
    dpi_scale: float
    dpi_awareness: str


class CursorInfo(TypedDict):
    visible: bool
    position: list[int] | None


class InputResult(TypedDict):
    ok: bool
    sent: bool
    accepted: int
    changes: int
    failed: list[str]


class PartialUnicodeInput(RuntimeError):
    """Windows accepted only part of the Unicode input batch."""


ScanSlice = tuple[tuple[int, int, int], Iterable[str]]
InputGuard = Callable[[Callable[[], bool]], bool]


class HardwareInputDriver(Protocol):
    held: set[str]

    @property
    def capabilities(self) -> InputCapabilities: ...

    def input_ready(self, hwnd: int) -> bool: ...
    def get_client_geometry(self, hwnd: int) -> ClientGeometry | None: ...
    def get_cursor_info(self) -> CursorInfo: ...
    def physical_hotkey_pressed(self, *virtual_keys: int) -> bool: ...
    def move_abs_virtual(self, px: int, py: int, jiggle: bool = True) -> bool: ...
    def mouse_button(self, button: str, down: bool) -> bool: ...
    def wheel(self, delta: int) -> bool: ...
    def key_state(self, key: str, down: bool) -> bool: ...
    def send_unicode_text(self, text: str) -> bool: ...
    def paste_text_via_clipboard(self, text: str, *, guard: InputGuard | None = None) -> bool: ...
    def send_state(self, desired: Iterable[str], can_press: Callable[[], bool]) -> InputResult: ...
    def execute_scan_slices(self, slices: Iterable[ScanSlice], *,
                            can_press: Callable[[], bool]) -> list[InputResult]: ...
    def release_all(self) -> bool: ...


_MOUSE_BUTTONS = {"LMB": "left", "RMB": "right", "MMB": "middle"}
_MOUSE_ALIASES = {button.casefold(): button for button in _MOUSE_BUTTONS}
_BUTTON_KEYS = {name: button for button, name in _MOUSE_BUTTONS.items()}
_UNICODE_RELEASE_PREFIX = "unicode:"
_ERR_ACCESS_DENIED = 5
_DPI_PER_MONITOR_V2 = ctypes.c_void_p(-4)
_USER_DPI_AWARENESS = "unknown"
_LOG = logging.getLogger(__name__)


def _canonical_key(key: str) -> str:
    name = key.casefold()
    return windows_input.KEY_ALIASES.get(name, name)


def is_supported_key(key: object) -> bool:
    """Validate a named keyboard scan key without consulting the desktop."""
    return isinstance(key, str) and _canonical_key(key) in windows_input.KEYBOARD_MAPPING


def _current_dpi_awareness(user32) -> str:
    try:
        user32.GetThreadDpiAwarenessContext.restype = ctypes.c_void_p
        context = ctypes.c_void_p(user32.GetThreadDpiAwarenessContext())
        if user32.AreDpiAwarenessContextsEqual(context, _DPI_PER_MONITOR_V2):
            return "per_monitor_v2"
        awareness = user32.GetAwarenessFromDpiAwarenessContext(context)
        return {0: "unaware", 1: "system_aware", 2: "per_monitor_aware"}.get(awareness, "unknown")
    except (AttributeError, OSError):
        return "unknown"


def enable_dpi_awareness() -> None:
    """Enable physical-pixel coordinates before starting window or input work."""
    global _USER_DPI_AWARENESS
    try:
        user32 = ctypes.windll.user32
    except AttributeError:
        return
    try:
        if user32.SetProcessDpiAwarenessContext(_DPI_PER_MONITOR_V2):
            _USER_DPI_AWARENESS = "per_monitor_v2"
            return
    except (AttributeError, OSError):
        pass
    try:
        if user32.SetProcessDPIAware():
            _USER_DPI_AWARENESS = "system_aware"
            return
    except (AttributeError, OSError):
        pass
    # The executable manifest or a dependency may already have chosen a context.
    _USER_DPI_AWARENESS = _current_dpi_awareness(user32)


def get_client_geometry(hwnd: int) -> ClientGeometry | None:
    """Return the same client rectangle in screen pixels for capture and input."""
    import win32gui

    try:
        left, top, right, bottom = win32gui.GetClientRect(hwnd)
        if left >= right or top >= bottom:
            return None
        x, y = win32gui.ClientToScreen(hwnd, (left, top))
        end_x, end_y = win32gui.ClientToScreen(hwnd, (right, bottom))
    except (OSError, win32gui.error):
        return None
    if end_x <= x or end_y <= y:
        return None
    try:
        dpi = ctypes.windll.user32.GetDpiForWindow(ctypes.c_void_p(hwnd)) or 96
    except (AttributeError, OSError):
        dpi = 96
    return {"client_screen_origin": [x, y], "client_size": [end_x - x, end_y - y],
            "dpi_scale": dpi / 96, "dpi_awareness": _USER_DPI_AWARENESS}


def _inputs():
    return windows_input


def _absolute_coordinate(pixel: int, start: int, span: int) -> int:
    # SendInput divides the normalized range into 65,536 positions. Aim at the
    # middle of the requested pixel to avoid rounding into its neighbor.
    return ((2 * (pixel - start) + 1) * 65_536) // (2 * span)


def _unicode_event(inputs, scan: int, down: bool):
    keyboard = inputs.KeyBdInput(0, scan, 0x0004 | (0 if down else inputs.KEYEVENTF_KEYUP), 0, None)
    return inputs.Input(1, inputs.Input_I(ki=keyboard))


@contextmanager
def _open_clipboard(hwnd: int, *, restore: bool = False):
    import win32clipboard

    # A consumer of Ctrl+V may briefly hold the clipboard while we restore it.
    for attempt in range(6 if restore else 1):
        try:
            win32clipboard.OpenClipboard(hwnd)
            break
        except win32clipboard.error as error:
            if not restore or attempt == 5 or error.winerror != _ERR_ACCESS_DENIED:
                raise
            time.sleep(0.01)
    try:
        yield
    finally:
        win32clipboard.CloseClipboard()


def _clipboard_snapshot() -> dict[int, bytes] | None:
    import win32clipboard as clipboard
    import win32con

    non_memory = (win32con.CF_BITMAP, win32con.CF_PALETTE, win32con.CF_METAFILEPICT,
                  win32con.CF_ENHMETAFILE, win32con.CF_OWNERDISPLAY, win32con.CF_DSPBITMAP,
                  win32con.CF_DSPMETAFILEPICT, win32con.CF_DSPENHMETAFILE)
    snapshot = {}
    format_id = clipboard.EnumClipboardFormats(0)
    while format_id:
        # These formats use owner-specific resources or handles that cannot be
        # restored from a memory copy. Preserve the clipboard by declining paste.
        if format_id in non_memory or win32con.CF_PRIVATEFIRST <= format_id <= win32con.CF_GDIOBJLAST:
            return None
        snapshot[format_id] = clipboard.GetGlobalMemory(clipboard.GetClipboardDataHandle(format_id))
        format_id = clipboard.EnumClipboardFormats(format_id)
    return snapshot


class SendInputDriver:
    """Win32 SendInput backend for the foreground window on the current desktop."""

    def __init__(self) -> None:
        self.held: set[str] = set()

    @property
    def capabilities(self) -> InputCapabilities:
        return {"backend_id": "sendinput", "requires_foreground": True,
                "supports_background_message": False, "supports_gamepad": False}

    get_client_geometry = staticmethod(get_client_geometry)

    @staticmethod
    def input_ready(hwnd: int) -> bool:
        import win32gui

        try:
            return bool(hwnd and win32gui.GetForegroundWindow() == hwnd)
        except (OSError, win32gui.error):
            return False

    @staticmethod
    def get_cursor_info() -> CursorInfo:
        import win32gui

        try:
            flags, _, (x, y) = win32gui.GetCursorInfo()
        except (OSError, win32gui.error):
            return {"visible": False, "position": None}
        return {"visible": bool(flags & 1), "position": [x, y]}

    @staticmethod
    def physical_hotkey_pressed(*virtual_keys: int) -> bool:
        import win32api

        return bool(virtual_keys) and all(win32api.GetAsyncKeyState(key) & 0x8000 for key in virtual_keys)

    def move_abs_virtual(self, px: int, py: int, jiggle: bool = True) -> bool:
        import win32api
        import win32con

        left = win32api.GetSystemMetrics(win32con.SM_XVIRTUALSCREEN)
        top = win32api.GetSystemMetrics(win32con.SM_YVIRTUALSCREEN)
        width = win32api.GetSystemMetrics(win32con.SM_CXVIRTUALSCREEN)
        height = win32api.GetSystemMetrics(win32con.SM_CYVIRTUALSCREEN)
        if not (left <= px < left + width and top <= py < top + height):
            return False
        inputs = _inputs()
        # MOVE | MOVE_NOCOALESCE | VIRTUALDESK | ABSOLUTE
        flags = inputs.MOUSEEVENTF_MOVE | 0x2000 | 0x4000 | 0x8000
        x, y = _absolute_coordinate(px, left, width), _absolute_coordinate(py, top, height)
        if jiggle:
            if width > 1:
                neighbor = px + (1 if px == left else -1)
                inputs._send_mouse(_absolute_coordinate(neighbor, left, width), y, 0, flags)
            elif height > 1:
                neighbor = py + (1 if py == top else -1)
                inputs._send_mouse(x, _absolute_coordinate(neighbor, top, height), 0, flags)
        return inputs._send_mouse(x, y, 0, flags)

    def _apply_state(self, key: str, down: bool) -> bool:
        if (key in self.held) == down:
            return False
        inputs = _inputs()
        button = _MOUSE_BUTTONS.get(key)
        if button:
            accepted = inputs.set_mouse_button(button, down)
        elif not down and key.startswith(_UNICODE_RELEASE_PREFIX):
            event = _unicode_event(inputs, int(key[len(_UNICODE_RELEASE_PREFIX):]), False)
            accepted = inputs.SendInput(1, ctypes.byref(event), ctypes.sizeof(event)) == 1
        else:
            accepted = inputs.set_key(key, down)
        if accepted:
            if down:
                self.held.add(key)
            else:
                self.held.remove(key)
        return accepted

    def mouse_button(self, button: str, down: bool) -> bool:
        name = button.casefold()
        key = _BUTTON_KEYS.get(name) or _MOUSE_ALIASES.get(name)
        return self._apply_state(key, down) if key else False

    def key_state(self, key: str, down: bool) -> bool:
        if not is_supported_key(key):
            return False
        return self._apply_state(_canonical_key(key), down)

    def wheel(self, delta: int) -> bool:
        """Inject a signed Win32 wheel delta of 120 units per detent."""
        if not delta or not -(1 << 31) <= delta < (1 << 31):
            return False
        inputs = _inputs()
        return inputs._send_mouse(0, 0, delta, inputs.MOUSEEVENTF_WHEEL)

    def send_unicode_text(self, text: str) -> bool:
        """Return false for zero events and raise on a partially accepted batch."""
        if not text:
            return False
        units = memoryview(text.encode("utf-16-le")).cast("H")
        inputs = _inputs()
        events = (inputs.Input * (2 * len(units)))()
        for index, unit in enumerate(units):
            events[2 * index] = _unicode_event(inputs, unit, True)
            events[2 * index + 1] = _unicode_event(inputs, unit, False)
        accepted = inputs.SendInput(len(events), events, ctypes.sizeof(inputs.Input))
        if accepted % 2:
            # A partial SendInput batch can end on a key-down. Track its release
            # with other held inputs so an emergency stop can retry it.
            key = f"{_UNICODE_RELEASE_PREFIX}{units[accepted // 2]}"
            self.held.add(key)
            self._apply_state(key, False)
        if 0 < accepted < len(events):
            raise PartialUnicodeInput("Windows accepted only part of the Unicode input")
        return accepted == len(events)

    def _paste_chord(self) -> bool:
        if "v" in self.held:
            return False
        owns_ctrl = "ctrl" not in self.held
        if owns_ctrl and not self.key_state("ctrl", True):
            return False
        try:
            return self.key_state("v", True)
        finally:
            if "v" in self.held:
                self.key_state("v", False)
            if owns_ctrl:
                self.key_state("ctrl", False)

    def paste_text_via_clipboard(self, text: str, *, guard: InputGuard | None = None) -> bool:
        """Stage clipboard text, guard the native chord, then restore prior formats."""
        import win32clipboard as clipboard
        import win32con
        import win32gui

        if not text or "\0" in text:
            return False
        try:
            window = win32gui.CreateWindow("Static", "", 0, 0, 0, 0, 0, win32con.HWND_MESSAGE,
                                           0, 0, None)
        except (OSError, win32gui.error):
            return False
        backup = None
        try:
            try:
                with _open_clipboard(window):
                    snapshot = _clipboard_snapshot()
                    if snapshot is None:
                        return False
                    clipboard.EmptyClipboard()
                    backup = snapshot
                    clipboard.SetClipboardText(text, win32con.CF_UNICODETEXT)
            except (OSError, clipboard.error):
                return False
            sent = guard(self._paste_chord) if guard else self._paste_chord()
            if sent:
                # SendInput queues events. Give the recipient time to read the data.
                time.sleep(0.3)
            return sent
        finally:
            try:
                if backup is not None:
                    with _open_clipboard(window, restore=True):
                        if clipboard.GetClipboardOwner() == window:
                            clipboard.EmptyClipboard()
                            for format_id, data in backup.items():
                                clipboard.SetClipboardData(format_id, data)
            except (OSError, clipboard.error):
                _LOG.warning("Could not restore the clipboard after a paste operation")
            finally:
                try:
                    win32gui.DestroyWindow(window)
                except (OSError, win32gui.error):
                    _LOG.warning("Could not destroy clipboard owner window after a paste operation")

    def send_state(self, desired: Iterable[str], can_press: Callable[[], bool]) -> InputResult:
        desired_keys = {_MOUSE_ALIASES.get(key.casefold()) or _canonical_key(key) for key in desired}
        accepted = 0
        changes = 0
        failed = []
        for key in sorted(self.held - desired_keys):
            changes += 1
            if self._apply_state(key, False):
                accepted += 1
            else:
                failed.append(key)
        for key in sorted(desired_keys - self.held):
            changes += 1
            if can_press() and self._apply_state(key, True):
                accepted += 1
            else:
                failed.append(key)
        return {"ok": not failed, "sent": accepted > 0, "accepted": accepted,
                "changes": changes, "failed": failed}

    def execute_scan_slices(self, slices: Iterable[ScanSlice], *,
                            can_press: Callable[[], bool]) -> list[InputResult]:
        results = []
        for (dx, dy, wheel), keys in slices:
            result = self.send_state(keys, can_press)
            move = bool(dx or dy)
            moved = bool(move and can_press() and _inputs().move_mouse(dx, dy))
            scrolled = bool(wheel and can_press() and _inputs().scroll(wheel))
            result["sent"] = result["sent"] or moved or scrolled
            result["ok"] = result["ok"] and (not move or moved) and (not wheel or scrolled)
            results.append(result)
        return results

    def release_all(self) -> bool:
        return self.send_state((), lambda: False)["ok"]
