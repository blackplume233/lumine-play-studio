"""Windows session process. stdin/stdout carry JSON Lines, never input authority from Pi.

Third-party integrations:
- Integrates LumineResearch/Lumine2 (`lumine2_client.env.windows_input`,
  `lumine2_client.model.action_protocol`, and SASH server API/prompt; Apache-2.0).
  See ../../THIRD_PARTY_NOTICES.md.
"""
from __future__ import annotations

from contextlib import contextmanager
import base64
import ctypes
from ctypes import wintypes
import io
import ipaddress
from itertools import count
import json
import os
from pathlib import Path
import queue
import subprocess
import sys
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
import uuid

from PIL import Image, ImageGrab
import psutil
import win32gui
import win32process
import win32ui

from action_protocol import parse_output
from game_context import RuntimeGameContext, StaticGameContext
from input_arbiter import InputArbiter
from input_driver import SendInputDriver, enable_dpi_awareness
from local_events import LocalEventDetector, center_signature
from motor_runner import MotorRunner
from native_win import NativeWinClient
from semantic_actions import SemanticActionExecutor
from profiles import Library
from model_assets import inspect_assets
from model_runtime import ModelRuntime, SshTunnel


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


class InferenceStopped(Exception):
    def __init__(self, reason, message=None):
        super().__init__(message or reason)
        self.reason = reason
        self.message = message


class GameOperationError(Exception):
    def __init__(self, code, message):
        super().__init__(message)
        self.code = code


SEMANTIC_OPS = {"ui_click", "ui_type_text", "ui_tap_key", "ui_scroll"}
MOTOR_OPS = {"start_motor", "update_goal", "pause_motor", "stop_motor"}


def bounded_option(command, field, default, low, high, *, integer=False):
    value = command.get(field, default)
    if type(value) not in ((int,) if integer else (int, float)) or not low <= value <= high:
        raise ValueError(f"{field} 必须在 {low} 到 {high} 之间")
    return value


def chat_prefix(endpoint):
    return "" if urllib.parse.urlsplit(endpoint).path.endswith("/v1") else "/v1"

ROOT = Path(__file__).resolve().parents[2]
DATA = Path(os.environ.get("LUMINE_STUDIO_DATA", Path(os.environ["LOCALAPPDATA"]) / "LuminePlayStudio"))
_DEFAULT_CLIENT = ROOT / "vendor" / "Lumine2" / "client"
if not _DEFAULT_CLIENT.is_dir() and (ROOT.parent / "Lumine2" / "client").is_dir():
    _DEFAULT_CLIENT = ROOT.parent / "Lumine2" / "client"
CLIENT = Path(os.environ.get("LUMINE_CLIENT_ROOT", _DEFAULT_CLIENT))
DIRECT = urllib.request.build_opener(urllib.request.ProxyHandler({}), NoRedirect())
REMOTE = urllib.request.build_opener(NoRedirect())
EMIT_LOCK = threading.Lock()
FRAME_INTERVAL = 0.2
SEGMENT_FRAMES = 150
GRANT_ARM_SECONDS = 30
GRANT_MAX_MS = 3_600_000
CONTROLLED = (os.environ.get("LUMINE_SESSION_MODE", "").casefold() == "controlled"
              or os.environ.get("LUMINE_CONTROLLED", "").casefold() in {"1", "true", "yes", "on"})
SASH_KEYS = (
    "engine", "kv_seq", "req_pos", "mtp_seq", "cached_turns", "rope_pos",
    "total_turns", "episode_turns", "steps_since_thinking", "force_thinking_steps",
    "reasoning", "reasoning_history_rounds", "reasoning_rounds",
    "reasoning_prefix_turns", "reasoning_refresh_every", "reasoning_new_thoughts",
    "action_frames", "action_window_frames", "max_len", "capacity_left",
)
SASH_CORE = tuple(key for key in SASH_KEYS if key != "engine")


def emit(**record):
    with EMIT_LOCK:
        print(json.dumps(record, ensure_ascii=False, separators=(",", ":")), flush=True)


def jsonl(path, record):
    with path.open("a", encoding="utf-8") as stream:
        stream.write(json.dumps(record, ensure_ascii=False) + "\n")


_ENUM_WINDOWS_PROC = ctypes.WINFUNCTYPE(wintypes.BOOL, wintypes.HWND, wintypes.LPARAM)


def windows(profile):
    matches = []
    user32 = ctypes.WinDLL("user32", use_last_error=True)
    user32.EnumWindows.argtypes = [_ENUM_WINDOWS_PROC, wintypes.LPARAM]
    user32.EnumWindows.restype = wintypes.BOOL

    def visit(hwnd, _):
        try:
            if not win32gui.IsWindowVisible(hwnd):
                return True
            title = win32gui.GetWindowText(hwnd)
            if not title:
                return True
            _, pid = win32process.GetWindowThreadProcessId(hwnd)
            process = psutil.Process(pid)
            if process.name().casefold() == profile["executable"].casefold() and profile.get("window_title", "").casefold() in title.casefold():
                matches.append({"hwnd": int(hwnd), "pid": pid, "started": process.create_time(), "title": title})
        except (OSError, psutil.Error, win32gui.error):
            return True
        return True

    callback = _ENUM_WINDOWS_PROC(visit)
    ctypes.set_last_error(0)
    ok = user32.EnumWindows(callback, 0)
    err = ctypes.get_last_error()
    if not ok and err not in (0, 18):  # 0=no windows, 18=ERROR_NO_MORE_FILES
        raise ctypes.WinError(err)
    return matches


_BLOCKED_METADATA_HOSTS = {"169.254.169.254", "169.254.170.2", "fd00:ec2::254", "metadata.google.internal"}


def validate_endpoint(raw: str):
    """Validate local loopback, LAN, or remote HTTP(S) model endpoints without SSRF metadata targets."""
    if not isinstance(raw, str) or not raw.strip():
        raise ValueError("服务地址不能为空")
    parsed = urllib.parse.urlsplit(raw.strip())
    if parsed.scheme not in {"http", "https"}:
        raise ValueError("服务地址只支持 http:// 或 https://")
    if not parsed.hostname or parsed.username or parsed.password or parsed.query or parsed.fragment:
        raise ValueError("服务地址不能包含内嵌凭据、查询参数或锚点")
    hostname = parsed.hostname.casefold()
    if hostname in _BLOCKED_METADATA_HOSTS:
        raise ValueError("拒绝访问云实例元数据地址")
    clean_path = parsed.path.rstrip("/")
    if ".." in clean_path.split("/"):
        raise ValueError("服务地址路径无效")
    kind = "remote_https" if parsed.scheme == "https" else "remote_http"
    if hostname in {"127.0.0.1", "localhost", "::1"}:
        kind = "loopback"
    else:
        try:
            ip = ipaddress.ip_address(hostname)
            if ip.is_loopback:
                kind = "loopback"
            elif ip.is_link_local:
                raise ValueError("拒绝访问链路本地地址")
            elif ip.is_private or ip in ipaddress.ip_network("100.64.0.0/10"):
                kind = "lan"
        except ValueError as err:
            if "拒绝访问" in str(err):
                raise
            if hostname.endswith(".local"):
                kind = "lan"
    normalized = f"{parsed.scheme}://{parsed.netloc}{clean_path}"
    return normalized, kind


def ffmpeg_command():
    bundled = ROOT / "runtime" / "ffmpeg.exe"
    return str(bundled) if bundled.is_file() else "ffmpeg"



def crop_client_frame(frame, client, window_bounds):
    left, top, right, bottom = client
    for x0, y0, x1, y1 in window_bounds:
        if (frame.size == (x1 - x0, y1 - y0)
                and x0 <= left < right <= x1 and y0 <= top < bottom <= y1):
            return frame.crop((left - x0, top - y0, right - x0, bottom - y0))
    return None


def print_window(hwnd):
    """Fallback DWM window capture using PrintWindow(PW_RENDERFULLCONTENT=2)."""
    left, top, right, bottom = win32gui.GetWindowRect(hwnd)
    width, height = right - left, bottom - top
    if width <= 0 or height <= 0:
        return None
    hwnd_dc = win32gui.GetWindowDC(hwnd)
    if not hwnd_dc:
        return None
    mfc_dc = save_dc = bmp = None
    try:
        mfc_dc = win32ui.CreateDCFromHandle(hwnd_dc)
        save_dc = mfc_dc.CreateCompatibleDC()
        bmp = win32ui.CreateBitmap()
        bmp.CreateCompatibleBitmap(mfc_dc, width, height)
        save_dc.SelectObject(bmp)
        if not ctypes.windll.user32.PrintWindow(hwnd, save_dc.GetSafeHdc(), 2):
            return None
        info = bmp.GetInfo()
        raw = bmp.GetBitmapBits(True)
        image = Image.frombuffer("RGB", (info["bmWidth"], info["bmHeight"]), raw, "raw", "BGRX", 0, 1)
        return image if image.getbbox() is not None else None
    except (OSError, win32gui.error, win32ui.error, ValueError):
        return None
    finally:
        if bmp is not None:
            try:
                win32gui.DeleteObject(bmp.GetHandle())
            except win32gui.error:
                pass
        if save_dc is not None:
            try:
                save_dc.DeleteDC()
            except win32ui.error:
                pass
        if mfc_dc is not None:
            try:
                mfc_dc.DeleteDC()
            except win32ui.error:
                pass
        try:
            win32gui.ReleaseDC(hwnd, hwnd_dc)
        except win32gui.error:
            pass


class WindowCaptureStream:
    """Capture live DX11/DX12/Vulkan window frames via Windows Graphics Capture."""

    def __init__(self, hwnd):
        self.hwnd = hwnd
        self._lock = threading.Lock()
        self._buffer = None
        self._captured_at = 0.0
        self._control = None
        self._closed = False
        self._start()

    def _start(self):
        from windows_capture import WindowsCapture
        for draw_border in (False, None):
            try:
                capture = WindowsCapture(cursor_capture=False, draw_border=draw_border, window_hwnd=self.hwnd)
                break
            except Exception:
                if draw_border is None:
                    raise

        @capture.event
        def on_frame_arrived(frame, control):
            buf = frame.frame_buffer
            if buf is None or getattr(buf, "ndim", 0) != 3 or buf.shape[0] <= 0 or buf.shape[1] <= 0 or buf.shape[2] < 3:
                return
            snapshot = buf.copy()
            now = time.monotonic()
            with self._lock:
                if self._closed:
                    control.stop()
                    return
                self._buffer = snapshot
                self._captured_at = now

        @capture.event
        def on_closed():
            with self._lock:
                self._closed = True

        self._control = capture.start_free_threaded()

    def is_closed(self):
        with self._lock:
            return self._closed

    def latest_image(self, max_age=None):
        with self._lock:
            if self._closed or self._buffer is None:
                return None
            if max_age is not None and time.monotonic() - self._captured_at > max_age:
                return None
            buf = self._buffer
        if buf.ndim == 3 and buf.shape[2] >= 3:
            rgb = buf[:, :, [2, 1, 0]]
            return Image.fromarray(rgb, mode="RGB")
        return None

    def stop(self):
        with self._lock:
            self._closed = True
            control = self._control
            self._control = None
        if control is not None:
            try:
                control.stop()
            except Exception:
                pass


class NativeCaptureStream:
    """Capture live window frames via native Rust lumine-win.exe (WGC + fallbacks)."""

    def __init__(self, client: NativeWinClient, hwnd: int):
        self.client = client
        self.hwnd = hwnd
        self._closed = False
        self.client.attach(hwnd)

    def is_closed(self):
        return self._closed

    def capture_jpeg(self, client_bbox):
        return None if self._closed else self.client.capture_jpeg(self.hwnd, client_bbox=client_bbox)

    def stop(self):
        self._closed = True
        self.client.detach()


class Studio:
    def __init__(self, input_backends=None):
        self.library = Library(ROOT / "extensions", DATA / "extensions")
        self.lock = threading.RLock()
        self.native_win = NativeWinClient(ROOT)
        self.input_backends = {"sendinput": SendInputDriver, **(input_backends or {})}
        self.driver = self.input_backends["sendinput"]()
        self.arbiter = InputArbiter(lambda: self.driver.release_all())
        self.motor = MotorRunner(self.lock)
        self.game = RuntimeGameContext()
        self.detector = LocalEventDetector()
        self.last_motion = 0.0
        self.semantic_frame = threading.Condition(self.lock)
        self.static_game = StaticGameContext.parse(None)
        self.events = queue.SimpleQueue()
        self.target = None
        self.profile = None
        self.directory = None
        self.origin = 0
        self.granted = False
        self.generation = 0
        self.epoch = 0
        self.execution = None
        self.inflight = False
        self.model_generation = None
        self.grant_until = 0
        self.grant_expires = 0
        self.grant = None
        self.suspended_grant = None
        self.closed = threading.Event()
        self.endpoint = "http://127.0.0.1:8000"
        self.endpoint_kind = "loopback"
        self.api_token = ""
        self.api_protocol = "lumine_sash"
        self.api_model = ""
        self.thinking_mode = "adaptive"
        self.resolved_api_model = None
        self.latest = None
        self.duration = 0
        self.frame_count = 0
        self.segment_count = 0
        self.recording_stop = None
        self.recording = None
        self.encoder = None
        self.encode_queue = None
        self.finalized = True
        self.sash = None
        self.sash_signature = None
        self.runtime = ModelRuntime(DATA / "model-jobs", CLIENT.parent)
        self.tunnel = SshTunnel(DATA / "model-jobs")
        self.event_writer = threading.Thread(target=self.event_loop, daemon=True)
        self.event_writer.start()
        threading.Thread(target=self.monitor, daemon=True).start()
        threading.Thread(target=self.sash_loop, daemon=True).start()

    def elapsed(self):
        return round(time.monotonic() - self.origin, 4) if self.origin else 0

    @property
    def held(self):
        return self.driver.held

    def event(self, kind, **data):
        item = {"type": kind, "elapsed": self.elapsed()}
        if self.directory:
            item["session_id"] = self.directory.name
        item.update(data)
        self.events.put((self.directory, item))

    def event_loop(self):
        while True:
            work = self.events.get()
            if work is None:
                return
            directory, item = work
            if directory:
                try:
                    jsonl(directory / "events.jsonl", item)
                except OSError as error:
                    emit(type="error", error=f"事件记录写入失败：{error}")
            emit(**item)

    def live(self, kind, **data):
        item = {"type": kind, "elapsed": self.elapsed()}
        if self.directory:
            item["session_id"] = self.directory.name
        item.update(data)
        emit(**item)

    def foreground(self):
        target = self.target
        if not target:
            return False
        hwnd = target["hwnd"]
        try:
            return (win32gui.IsWindow(hwnd) and win32gui.IsWindowVisible(hwnd)
                    and not win32gui.IsIconic(hwnd) and self.driver.input_ready(hwnd)
                    and win32process.GetWindowThreadProcessId(hwnd)[1] == target["pid"]
                    and psutil.Process(target["pid"]).create_time() == target["started"])
        except (psutil.Error, OSError, win32gui.error):
            return False

    def send_state(self, desired):
        return self.driver.send_state(desired, self.foreground)

    def revoke(self, why, *, expired=False, consumed=False, focus_lost=False, emit_handoff=True):
        with self.lock:
            was_granted = self.granted
            execution_id = self.execution
            grant = self.grant or self.suspended_grant
            grant_id = grant["id"] if grant else None
            suspended = focus_lost and grant is not None and grant["mode"] == "delegate"
            self.suspended_grant = ({**grant, "expires_at": self.grant_expires} if suspended else None)
            self.granted = False
            self.grant_until = 0
            self.grant_expires = 0
            self.generation += 1
            self.epoch += 1
            self.execution = None
            self.grant = None
            self.semantic_frame.notify_all()
            motor_id = self.motor.identifier
            self.motor.stop(why)
            released = self.arbiter.revoke()
            if motor_id:
                self.event("motor", motor_id=motor_id, **self.motor.snapshot())
            if focus_lost:
                self.game.interaction_mode = "unknown"
                self.game.cursor_state = {"visible": False, "pos_fraction": None}
                self.detector = LocalEventDetector()
                self.world_event("world_epoch_changed", "focus_lost")
            if grant:
                state = ("suspended" if suspended else "consumed" if consumed
                         else "expired" if expired else "revoked")
                self.event("grant", state=state, grant_id=grant_id, mode=grant["mode"],
                           session_id=grant["session_id"], expired=expired, consumed=consumed, reason=why)
        if emit_handoff and (was_granted or not released):
            self.event("handoff", granted=False, reason=why, released=released,
                       grant_id=grant_id, mode=grant.get("mode") if grant else None,
                       expired=expired, consumed=consumed)
        if was_granted or grant or execution_id:
            self.event("telemetry", state="idle", request_id=execution_id, keys=[], held=[],
                       dx=0, dy=0, wheel=0, accepted=False, input_sent=False, sash=self.sash_snapshot())
        return released

    def monitor(self):
        was_pressed = False
        while not self.closed.wait(0.02):
            with self.lock:
                pressed = self.driver.physical_hotkey_pressed(0x11, 0x7B)
                if pressed and not was_pressed and (self.grant or self.suspended_grant):
                    self.revoke("玩家按 Ctrl+F12 接管")
                elif self.granted and self.grant_expires and time.monotonic() >= self.grant_expires:
                    self.revoke("授权已过期（时限已到）", expired=True)
                elif self.granted and not self.foreground():
                    self.revoke("游戏窗口失去前台焦点", focus_lost=True)
                elif (self.suspended_grant and self.suspended_grant["expires_at"]
                      and time.monotonic() >= self.suspended_grant["expires_at"]):
                    self.revoke("授权已过期（时限已到）", expired=True)
                elif self.grant and self.grant.get("state") == "pending":
                    if time.monotonic() >= self.grant_until or (
                            self.grant_expires and time.monotonic() >= self.grant_expires):
                        self.revoke("授权等待时间已到", expired=True)
                    elif not self.held and self.foreground():
                        grant = self.grant
                        now = time.monotonic()
                        self.granted = True
                        grant["state"] = "active"
                        grant["activated_at"] = self.elapsed()
                        if not self.grant_expires and grant.get("duration_ms"):
                            self.grant_expires = now + grant["duration_ms"] / 1000
                        self.event("grant", state="active", grant_id=grant["id"],
                                   mode=grant.get("mode"), session_id=grant.get("session_id"),
                                   duration_ms=grant.get("duration_ms"), expired=False, consumed=False)
                        self.event("handoff", granted=True, reason="玩家授权并切回游戏",
                                   grant_id=grant["id"], mode=grant.get("mode"),
                                   duration_ms=grant.get("duration_ms"))
                elif self.held and not self.granted:
                    self.driver.release_all()
                was_pressed = pressed

    def sash_snapshot(self):
        return dict(self.sash) if self.sash else None

    def refresh_sash(self, connection):
        try:
            health = self.api("/health", timeout=2, connection=connection)
        except Exception:
            health = None
        with self.lock:
            if connection != self.connection() or self.api_protocol != "lumine_sash":
                return
            snapshot = self.normalise_sash(health) if self.target else None
            signature = tuple(snapshot.get(key) for key in SASH_KEYS) if snapshot else None
            changed = signature != self.sash_signature
            self.sash = snapshot
            self.sash_signature = signature
        if changed:
            self.live("sash", sash=snapshot)

    def normalise_sash(self, health):
        if not isinstance(health, dict) or not any(key in health for key in SASH_CORE):
            return None
        snapshot = {key: health.get(key) for key in SASH_KEYS}
        derived = {}
        episode = snapshot.get("reasoning_rounds")
        episode_max = snapshot.get("reasoning_history_rounds")
        if episode is not None and episode_max is not None:
            display = f"{episode}/{episode_max}"
            snapshot.update(episode=display, episode_index=episode, episode_max=episode_max)
            derived["episode"] = display
        recent = snapshot.get("action_frames")
        recent_max = snapshot.get("action_window_frames")
        if recent is not None and recent_max is not None:
            display = f"{recent}/{recent_max}"
            percent = round(100 * recent / recent_max, 1) if recent_max else None
            snapshot.update(recent=display, recent_index=recent, recent_max=recent_max, percent=percent)
            derived.update(recent=display, percent=percent)
        if derived:
            derived["basis"] = "upstream /health counters"
            snapshot["derived"] = derived
        snapshot["elapsed"] = self.elapsed()
        snapshot["sampled_at"] = round(time.time(), 3)
        return snapshot

    def sash_loop(self):
        while not self.closed.wait(1.5):
            with self.lock:
                connection = self.connection()
                active = self.target is not None and self.api_protocol == "lumine_sash"
            if active:
                self.refresh_sash(connection)

    def connection(self):
        with self.lock:
            return self.endpoint, self.endpoint_kind, self.api_token

    def api(self, path, payload=None, timeout=75, *, connection=None):
        endpoint, kind, token = connection if connection is not None else self.connection()
        headers = {"Content-Type": "application/json"}
        if token:
            headers["Authorization"] = f"Bearer {token}"
        request = urllib.request.Request(endpoint + path,
                                         data=None if payload is None else json.dumps(payload).encode(),
                                         headers=headers)
        opener = DIRECT if kind in {"loopback", "lan"} else REMOTE
        with opener.open(request, timeout=timeout) as response:
            return json.load(response)

    def apply_endpoint(self, record):
        with self.lock:
            endpoint, kind = validate_endpoint(record.get("endpoint", self.endpoint))
            token = record.get("api_token")
            if token is None:
                token = self.api_token if endpoint == self.endpoint else ""
            protocol = record.get("protocol", self.api_protocol)
            model = record.get("model", self.api_model)
            thinking = record.get("thinking_mode", self.thinking_mode)
            if protocol not in ("lumine_sash", "openai_compat") or thinking not in ("adaptive", "instant"):
                raise ValueError("推理 API 协议或思考模式无效")
            changed = (endpoint, token, protocol, model) != (self.endpoint, self.api_token, self.api_protocol, self.api_model)
            if changed:
                self.revoke("更换模型服务")
                self.model_generation = None
                self.sash = None
                self.sash_signature = None
                self.resolved_api_model = None
                self.endpoint, self.endpoint_kind, self.api_token = endpoint, kind, token
                self.api_protocol, self.api_model = protocol, model
            self.thinking_mode = thinking
        return {"endpoint": endpoint, "endpoint_kind": kind, "protocol": protocol, "thinking_mode": thinking}

    def attach(self, extension, profile, hwnd):
        target = next((item for item in windows(profile) if item["hwnd"] == hwnd), None)
        if not target:
            raise ValueError("窗口不再匹配当前预设")
        static_game = StaticGameContext.parse(profile.get("game_context"))
        factory = self.input_backends.get(static_game.snapshot()["input_backend"])
        if factory is None:
            raise ValueError("当前工作台未注册所选输入后端")
        driver = factory()
        if not self.revoke("切换会话"):
            raise ValueError("系统没有释放全部输入，不能切换会话")
        self.stop_recording()
        target = {**target, "extension_id": extension["extension_id"],
                  "profile_id": profile["profile_id"], "executable": profile["executable"]}
        with self.lock:
            self.target = target
            self.profile = profile
            self.driver = driver
            self.static_game = static_game
            self.game = RuntimeGameContext(world_epoch=self.game.world_epoch)
            self.detector = LocalEventDetector()
            self.last_motion = 0.0
            self.origin = time.monotonic()
            self.directory = DATA / "sessions" / uuid.uuid4().hex
            self.directory.mkdir(parents=True)
            self.latest = None
            self.duration = 0
            self.frame_count = 0
            self.segment_count = 0
            self.finalized = False
            self.sash = None
            self.sash_signature = None
            manifest = {
                "schema_version": 1,
                "session_id": self.directory.name,
                "created_at": time.time(),
                "clock": "monotonic",
                "target": target,
                "extension_id": extension["extension_id"],
                "version": extension["version"],
                "profile_id": profile["profile_id"],
                "sha256": extension["sha256"],
                "model_endpoint": self.endpoint,
                "controlled": CONTROLLED,
                "recording": {"fps": round(1 / FRAME_INTERVAL, 3), "jpeg": True, "segments": True},
            }
            self.directory.joinpath("manifest.json").write_text(json.dumps(manifest, ensure_ascii=False, indent=2), encoding="utf-8")
            self.recording_stop = threading.Event()
            self.encode_queue = queue.Queue()
            stop = self.recording_stop
            encoder_queue = self.encode_queue
            self.recording = threading.Thread(target=self.record, args=(self.directory, target, stop, encoder_queue), daemon=True)
            self.encoder = threading.Thread(target=self.encode_loop, args=(self.directory, encoder_queue), daemon=True)
            self.recording.start()
            self.encoder.start()
            self.event("attached", title=target["title"], session_id=self.directory.name,
                       hwnd=target["hwnd"], pid=target["pid"],
                       extension_id=extension["extension_id"], profile_id=profile["profile_id"])
            self.world_event("world_epoch_changed", "window_attached")
        return {"target": target, "session_id": self.directory.name,
                "extension_id": extension["extension_id"], "profile_id": profile["profile_id"],
                "manifest": manifest}

    def update_observation(self, metadata, frame_id):
        geometry = metadata["geometry"]
        previous_geometry = self.game.window_geometry
        self.game.window_geometry = geometry
        cursor = metadata["cursor"]
        visible = None
        if cursor:
            visible = cursor["visible"]
            fraction = None
            if visible and cursor["position"] is not None:
                x, y = cursor["position"]
                left, top = geometry["client_screen_origin"]
                width, height = geometry["client_size"]
                x, y = x - left, y - top
                if 0 <= x < width and 0 <= y < height:
                    fraction = [x / width, y / height]
            self.game.cursor_state = {"visible": visible, "pos_fraction": fraction}
        events = self.detector.observe(metadata["signature"], visible,
                                       self.motor.identifier is not None and not self.motor.pauses
                                       and time.monotonic() - self.last_motion < 0.6)
        if previous_geometry and geometry != previous_geometry:
            self.world_event("world_epoch_changed", "window_geometry_changed", frame_id=frame_id)
        if self.arbiter.semantic:
            return
        if visible is not None:
            mode = self.game.interaction_mode
            new_mode = mode if visible and mode in {"modal_dialogue", "text_input"} else (
                "ui_cursor_free" if visible else "3d_camera")
            if new_mode != mode:
                self.game.interaction_mode = new_mode
                name = "ui_mode_entered" if visible else "world_epoch_changed"
                self.world_event(name, "interaction_mode_changed", frame_id=frame_id)
        for event, reason in events:
            self.world_event(event, reason, frame_id=frame_id)

    def world_event(self, event, reason, **fields):
        self.game.world_epoch += 1
        self.event("game_event", event=event, reason=reason, world_epoch=self.game.world_epoch,
                   interaction_mode=self.game.interaction_mode, motor=self.motor.snapshot(), **fields)

    def game_context(self, record):
        with self.lock:
            self.check_game_session(record)
            self.game.input_lease = self.arbiter.snapshot()
            return {"session_id": self.directory.name, "static": self.static_game.snapshot(),
                    "runtime": self.game.snapshot(), "capabilities": dict(self.driver.capabilities),
                    "motor": self.motor.snapshot()}

    def check_game_session(self, record):
        if not self.directory or record.get("session_id", self.directory.name) != self.directory.name:
            raise GameOperationError("stale_session", "当前会话与请求不符")

    def check_game_grant(self, record, *, delegate=False):
        self.check_game_session(record)
        if (self.closed.is_set() or record.get("_epoch", self.epoch) != self.epoch
                or not self.granted or not self.grant or record.get("grant_id") != self.grant["id"]
                or (delegate and self.grant["mode"] != "delegate")
                or (self.grant_expires and time.monotonic() >= self.grant_expires)
                or not self.foreground()):
            raise GameOperationError("input_not_authorized", "游戏必须在输入安全区内且玩家已授权")

    def check_world_epoch(self, record):
        expected = record.get("expected_epoch")
        if expected is None and record["op"] != "update_goal":
            return
        if type(expected) is not int or expected < 0:
            raise GameOperationError("invalid_argument", "expected_epoch 必须是非负整数")
        if expected != self.game.world_epoch:
            self.event("strategic_goal" if record["op"] in MOTOR_OPS else "semantic_ui",
                       operation=record["op"], world_epoch=self.game.world_epoch,
                       expected_epoch=expected, code="stale_world_epoch", input_sent=False)
            raise GameOperationError("stale_world_epoch", "游戏状态已变化，请重新观察")

    def check_motor_reference(self, record):
        if "motor_id" in record and record["motor_id"] != self.motor.identifier:
            raise GameOperationError("stale_motor", "连续执行已停止或切换")

    def motor_operation(self, record):
        operation = record["op"]
        with self.lock:
            self.check_game_grant(record, delegate=True)
            self.check_world_epoch(record)
            motor_id = self.motor.identifier
            if operation != "start_motor" and (not motor_id or record.get("motor_id", motor_id) != motor_id):
                raise GameOperationError("stale_motor", "连续执行已停止或切换")
            if operation in {"start_motor", "update_goal"}:
                goal = self.motor.goal(self.game.goal_register, record.get("instruction"), record.get("source", "user"))
                if operation == "start_motor":
                    thinking = record.get("thinking_mode", self.thinking_mode)
                    if thinking not in {"adaptive", "instant"}:
                        raise GameOperationError("invalid_argument", "thinking_mode 无效")
                    motor_id = record.get("motor_id", record.get("id")) or uuid.uuid4().hex
                    if self.inflight or not self.arbiter.begin_motor(motor_id):
                        raise GameOperationError("busy", "另一个执行请求仍在处理")
                    self.detector = LocalEventDetector()
                    self.last_motion = 0.0
                    self.motor.start(motor_id)
                    self.execution = motor_id
                    self.inflight = True
                    threading.Thread(target=self.infer, args=(motor_id, self.generation, self.directory,
                                     self.profile.copy(), goal["instruction"], False, self.grant["id"],
                                     "delegate", self.sash_snapshot(), 0, 25, thinking, False),
                                     kwargs={"continuous": True}, daemon=True).start()
                    self.event("motor", motor_id=motor_id, **self.motor.snapshot())
                    if self.game.interaction_mode in {"ui_cursor_free", "modal_dialogue", "text_input"}:
                        self.world_event("ui_mode_entered", "motor_started_in_ui")
                self.game.goal_register = goal
                self.event("strategic_goal", operation=operation, world_epoch=self.game.world_epoch,
                           request_id=motor_id, input_sent=False, **goal)
            elif operation == "pause_motor":
                paused, tactical = record.get("paused", True), record.get("tactical", False)
                if type(paused) is not bool or type(tactical) is not bool:
                    raise GameOperationError("invalid_argument", "暂停标志必须为布尔值")
                self.motor.pause("tactical" if tactical else "manual", paused)
                if not self.arbiter.park_motor(bool(self.motor.pauses)):
                    self.revoke("系统没有释放全部输入")
                    raise GameOperationError("input_rejected", "系统没有释放全部输入")
                self.event("motor", motor_id=motor_id, **self.motor.snapshot())
            else:
                self.stop_motor(motor_id, record.get("reason") or "stop_motor")
            return {"input_sent": False, "world_epoch": self.game.world_epoch,
                    "goal_register": dict(self.game.goal_register), **self.motor.snapshot()}

    def stop_motor(self, motor_id, reason):
        if self.motor.identifier != motor_id:
            return
        self.motor.stop(reason)
        self.execution = None
        if not self.arbiter.end_motor(motor_id):
            self.revoke("系统没有释放全部输入")
        self.event("motor", motor_id=motor_id, **self.motor.snapshot())

    def semantic_operation(self, record):
        operation = record["op"]
        with self.lock:
            self.check_game_grant(record)
            self.check_motor_reference(record)
            self.check_world_epoch(record)
            static, driver = self.static_game, self.driver
            runtime = self.game.snapshot()
            geometry = runtime["window_geometry"]
            folder = self.directory
        lease = None
        grant = None
        accepted_primitives = 0

        def check_geometry():
            if (not geometry or geometry != self.game.window_geometry
                    or geometry != driver.get_client_geometry(self.target["hwnd"])):
                raise GameOperationError("stale_world_epoch", "客户区已变化，请重新观察")

        @contextmanager
        def transaction():
            nonlocal lease, grant
            with self.lock:
                self.check_game_grant(record)
                self.check_motor_reference(record)
                self.check_world_epoch(record)
                check_geometry()
                grant = self.grant
                if grant["mode"] == "once" and grant.get("admitted"):
                    raise GameOperationError("input_not_authorized", "一次性授权已使用")
                try:
                    lease = self.arbiter.begin_semantic()
                except RuntimeError as error:
                    self.revoke(str(error))
                    raise GameOperationError("input_rejected", str(error)) from error
                if not lease:
                    raise GameOperationError("busy", "另一个 UI 动作仍在执行")
                if grant["mode"] == "once":
                    grant["admitted"] = True
            yield lease
            with self.lock:
                self.check_game_grant(record)
                self.check_motor_reference(record)
                check_geometry()

        def guarded_call(lease, action, *args, **kwargs):
            nonlocal accepted_primitives
            if action == driver.paste_text_via_clipboard and "guard" not in kwargs:
                return action(*args, guard=lambda inject: guarded_call(lease, inject), **kwargs)
            with self.lock:
                self.check_game_grant(record)
                self.check_motor_reference(record)
                if self.arbiter.semantic != lease:
                    raise GameOperationError("input_not_authorized", "UI 输入租约已撤销")
                check_geometry()
                accepted = action(*args, **kwargs)
                accepted_primitives += int(bool(accepted))
                return accepted

        def snapshot_frame():
            with self.lock:
                return self.latest if self.directory == folder else None

        def wait_frame(frame_id, timeout):
            with self.semantic_frame:
                self.semantic_frame.wait_for(lambda: self.directory != folder or self.closed.is_set()
                                             or self.arbiter.semantic != lease
                                             or (self.latest and self.latest["frame_id"] > frame_id), timeout)
                frame = snapshot_frame()
                return frame if frame and frame["frame_id"] > frame_id else None

        executor = SemanticActionExecutor(driver, transaction=transaction, guarded_call=guarded_call,
                                          snapshot_frame=snapshot_frame, wait_frame=wait_frame)
        try:
            result = executor.execute(operation, record, static, runtime)
            with self.lock:
                if self.directory == folder:
                    self.event("semantic_ui", operation=operation, world_epoch=self.game.world_epoch,
                               action=result.get("action"), intent=record.get("intent"), input_sent=result["input_sent"],
                               accepted_primitives=accepted_primitives,
                               reason=result.get("reason"), frame_id=result.get("after_frame_id"))
                    if result.get("handoff") and self.grant and self.grant["id"] == record["grant_id"]:
                        self.check_motor_reference(record)
                        self.revoke(result.get("reason") or "需要玩家接管")
                    elif result["input_sent"] and result.get("verification", {}).get("changed"):
                        if operation == "ui_type_text" and not record.get("submit"):
                            self.game.interaction_mode = "text_input"
                        elif self.game.interaction_mode in {"modal_dialogue", "text_input"}:
                            self.game.interaction_mode = ("ui_cursor_free" if self.game.cursor_state["visible"] else "3d_camera")
                        self.world_event("world_epoch_changed", "semantic_action_verified")
            return result
        finally:
            if lease:
                with self.lock:
                    if not self.arbiter.end_semantic(lease):
                        self.revoke("系统没有释放全部输入")
                        raise GameOperationError("input_rejected", "系统没有释放全部输入")
                    if grant["mode"] == "once" and self.grant is grant:
                        self.revoke("一次性授权已用尽", consumed=True, emit_handoff=False)
                    self.motor.changed.notify_all()

    def game_operation(self, record):
        try:
            if record["op"] == "get_game_context":
                return self.game_context(record)
            if record["op"] in MOTOR_OPS:
                return self.motor_operation(record)
            return self.semantic_operation(record)
        except GameOperationError as error:
            return {"code": error.code, "error": str(error), "input_sent": False}
        except (ValueError, TypeError) as error:
            return {"code": "invalid_argument", "error": str(error), "input_sent": False}
        except Exception as error:
            return {"code": "input_rejected", "error": str(error) or type(error).__name__, "input_sent": False}

    def capture(self, target, wgc_stream=None, *, metadata=None):
        hwnd = target["hwnd"]
        if not win32gui.IsWindow(hwnd) or win32gui.IsIconic(hwnd) or win32process.GetWindowThreadProcessId(hwnd)[1] != target["pid"] or psutil.Process(target["pid"]).create_time() != target["started"]:
            raise ValueError("目标窗口已关闭或最小化")
        geometry = self.driver.get_client_geometry(hwnd)
        if not geometry:
            raise ValueError("没有可用的物理客户区")
        x, y = geometry["client_screen_origin"]
        width, height = geometry["client_size"]
        bbox = (x, y, x + width, y + height)
        if isinstance(wgc_stream, NativeCaptureStream):
            try:
                captured = wgc_stream.capture_jpeg(bbox)
            except (ValueError, OSError, RuntimeError):
                captured = None
            if captured is not None:
                jpeg, out_w, out_h = captured
                if metadata is not None:
                    with Image.open(io.BytesIO(jpeg)) as decoded:
                        metadata.update(geometry=geometry, signature=center_signature(decoded),
                                        cursor=self.driver.get_cursor_info() if self.foreground() else None)
                return jpeg, out_w, out_h
            frame = None
        else:
            frame = wgc_stream.latest_image() if wgc_stream is not None else None
        if frame is not None and frame.size != (width, height):
            bounds = wintypes.RECT()
            try:
                native = ctypes.windll.dwmapi.DwmGetWindowAttribute(
                    wintypes.HWND(hwnd), 9, ctypes.byref(bounds), ctypes.sizeof(bounds))
            except (AttributeError, OSError):
                native = -1
            candidates = [(bounds.left, bounds.top, bounds.right, bounds.bottom)] if native == 0 else []
            candidates.append(win32gui.GetWindowRect(hwnd))
            frame = crop_client_frame(frame, bbox, candidates)
        host_foreground = win32gui.GetForegroundWindow() == hwnd
        if frame is None:
            if host_foreground:
                frame = ImageGrab.grab(bbox=bbox, all_screens=True).convert("RGB")
            else:
                frame = print_window(hwnd)
                if frame is None:
                    frame = ImageGrab.grab(window=hwnd).convert("RGB")
                if frame.size != (width, height):
                    frame = crop_client_frame(frame, bbox, [win32gui.GetWindowRect(hwnd)])
                if frame is None:
                    raise ValueError("无法将窗口画面映射到物理客户区")
        frame.thumbnail((1280, 720))
        if frame.getbbox() is None:
            raise ValueError("目标窗口捕获到空画面")
        if metadata is not None:
            metadata.update(geometry=geometry, signature=center_signature(frame),
                            cursor=self.driver.get_cursor_info() if self.foreground() else None)
        stream = io.BytesIO()
        frame.save(stream, format="JPEG", quality=85)
        return stream.getvalue(), frame.width, frame.height

    def record(self, folder, target, stop, encoder_queue):
        frames = folder / "frames"
        segments = folder / "segments"
        try:
            frames.mkdir(exist_ok=True)
            segments.mkdir(exist_ok=True)
            folder.joinpath("segments.jsonl").touch(exist_ok=True)
        except OSError as error:
            self.revoke("录像目录创建失败")
            emit(type="error", error=str(error))
            return
        wgc_stream = None
        wgc_retry_at = 0.0
        wgc_warned = False
        capture_failures = 0
        last_capture_error = None
        last_error_at = 0.0
        frame_id = 0
        segment_number = 0
        segment_rows = []

        def ensure_wgc(now):
            nonlocal wgc_stream, wgc_retry_at, wgc_warned
            if wgc_stream is not None and not wgc_stream.is_closed():
                return
            if now < wgc_retry_at:
                return
            if wgc_stream is not None:
                wgc_stream.stop()
                wgc_stream = None
            try:
                if self.native_win.available():
                    wgc_stream = NativeCaptureStream(self.native_win, target["hwnd"])
                else:
                    wgc_stream = WindowCaptureStream(target["hwnd"])
                wgc_warned = False
            except Exception as error:
                wgc_stream = None
                wgc_retry_at = now + 1.5
                if not wgc_warned:
                    wgc_warned = True
                    emit(type="error", error=f"WGC 窗口捕获初始化失败，将回退兼容取帧：{error}")

        def flush_segment(end_elapsed=None):
            nonlocal segment_number, segment_rows
            if not segment_rows:
                return
            segment_number += 1
            end = end_elapsed if end_elapsed is not None else segment_rows[-1]["elapsed"] + FRAME_INTERVAL
            encoder_queue.put({"number": segment_number, "rows": list(segment_rows),
                               "start": segment_rows[0]["elapsed"], "end": end})
            segment_rows = []

        try:
            while not stop.is_set():
                started = time.monotonic()
                ensure_wgc(started)
                try:
                    metadata = {}
                    image, width, height = self.capture(target, wgc_stream, metadata=metadata)
                    capture_failures = 0
                    last_capture_error = None
                except (ValueError, OSError, psutil.Error, win32gui.error) as error:
                    capture_failures += 1
                    message = str(error)
                    if capture_failures >= 4 and (message != last_capture_error or started - last_error_at >= 10):
                        last_capture_error = message
                        last_error_at = started
                        emit(type="error", error=f"目标窗口取帧失败：{message}")
                    stop.wait(0.25)
                    continue
                frame_id += 1
                relative = f"frames/{frame_id:08}.jpg"
                try:
                    (folder / relative).write_bytes(image)
                except OSError as error:
                    self.revoke("录像写入失败")
                    emit(type="error", error=str(error))
                    break
                elapsed = round(time.monotonic() - self.origin, 4)
                row = {"file": relative, "elapsed": elapsed, "frame_id": frame_id,
                       "width": width, "height": height, "bytes": len(image),
                       "captured_at": round(time.time(), 3)}
                try:
                    jsonl(folder / "frames.jsonl", row)
                    with self.lock:
                        if self.directory != folder or stop.is_set():
                            break
                        self.duration = elapsed
                        self.frame_count = frame_id
                        self.latest = {**row, "image": image}
                        self.update_observation(metadata, frame_id)
                        self.semantic_frame.notify_all()
                except OSError as error:
                    self.revoke("录像写入失败")
                    emit(type="error", error=str(error))
                    break
                if len(segment_rows) >= SEGMENT_FRAMES:
                    flush_segment(end_elapsed=elapsed)
                segment_rows.append(row)
                self.live("frame", elapsed=elapsed, session_id=folder.name, frame_id=frame_id,
                          file=relative, width=row["width"], height=row["height"], bytes=len(image))
                stop.wait(max(0, FRAME_INTERVAL - (time.monotonic() - started)))
        finally:
            if wgc_stream is not None:
                wgc_stream.stop()
        flush_segment()

    def encode_segment(self, folder, job):
        rows = job["rows"]
        if not rows:
            return
        number = job["number"]
        relative = f"segments/segment-{number:06}.mp4"
        playlist = folder / f"segment-{number:06}.txt"
        lines = []
        for index, row in enumerate(rows):
            end = rows[index + 1]["elapsed"] if index + 1 < len(rows) else job["end"]
            lines.extend([f"file '{row['file']}'", f"duration {max(.04, end - row['elapsed']):.6f}"])
        lines.append(f"file '{rows[-1]['file']}'")
        playlist.write_text("\n".join(lines) + "\n", encoding="utf-8")
        try:
            subprocess.run([ffmpeg_command(), "-nostdin", "-loglevel", "error", "-y", "-f", "concat", "-safe", "0",
                            "-i", playlist.name, "-vf", "scale=1280:720:force_original_aspect_ratio=decrease,pad=1280:720:(ow-iw)/2:(oh-ih)/2",
                            "-c:v", "libx264", "-preset", "veryfast", "-pix_fmt", "yuv420p",
                            "-movflags", "+faststart", relative],
                           cwd=folder, check=True, timeout=180)
        finally:
            playlist.unlink(missing_ok=True)
        entry = {"file": relative, "start": round(job["start"], 4), "end": round(job["end"], 4),
                 "duration": round(max(0, job["end"] - job["start"]), 4),
                 "frame_start": rows[0].get("frame_id"), "frame_end": rows[-1].get("frame_id")}
        jsonl(folder / "segments.jsonl", entry)
        with self.lock:
            self.segment_count = max(self.segment_count, number)

    def encode_loop(self, folder, jobs):
        while True:
            job = jobs.get()
            if job is None:
                return
            try:
                self.encode_segment(folder, job)
            except Exception as error:
                emit(type="error", error=f"录像分段编码失败，已保留逐帧记录：{error}")

    def encode(self, folder):
        index = folder / "frames.jsonl"
        if not index.exists():
            return
        rows = [json.loads(line) for line in index.read_text(encoding="utf-8").splitlines() if line.strip()]
        if not rows:
            return
        playlist = []
        for position, row in enumerate(rows):
            end = rows[position + 1]["elapsed"] if position + 1 < len(rows) else row["elapsed"] + FRAME_INTERVAL
            playlist.extend([f"file '{row['file']}'", f"duration {max(.04, end - row['elapsed']):.6f}"])
        playlist.append(f"file '{rows[-1]['file']}'")
        folder.joinpath("frames.txt").write_text("\n".join(playlist) + "\n", encoding="utf-8")
        try:
            subprocess.run([ffmpeg_command(), "-nostdin", "-loglevel", "error", "-y", "-f", "concat", "-safe", "1",
                            "-i", "frames.txt", "-vf", "scale=1280:720:force_original_aspect_ratio=decrease,pad=1280:720:(ow-iw)/2:(oh-ih)/2",
                            "-c:v", "libx264", "-pix_fmt", "yuv420p", "-movflags", "+faststart", "recording.mp4"],
                           cwd=folder, check=True, timeout=180)
        except (OSError, subprocess.SubprocessError) as error:
            emit(type="error", error=f"录像编码失败，已保留逐帧记录：{error}")

    def finalize(self, folder):
        segments = []
        try:
            source = folder / "segments.jsonl"
            if source.is_file():
                for line in source.read_text(encoding="utf-8").splitlines():
                    if not line.strip():
                        continue
                    row = json.loads(line)
                    path = folder / row.get("file", "")
                    if path.is_file() and path.resolve().is_relative_to(folder.resolve()):
                        segments.append(row)
        except (OSError, ValueError):
            segments = []
        video = folder / "recording.mp4"
        merged = False
        if segments:
            playlist = folder / "segments.txt"
            try:
                playlist.write_text("\n".join(f"file '{row['file']}'" for row in segments) + "\n", encoding="utf-8")
                subprocess.run([ffmpeg_command(), "-nostdin", "-loglevel", "error", "-y", "-f", "concat", "-safe", "0",
                                "-i", "segments.txt", "-c", "copy", "-movflags", "+faststart", "recording.mp4"],
                               cwd=folder, check=True, timeout=180)
                merged = True
            except (OSError, subprocess.SubprocessError) as error:
                emit(type="error", error=f"录像分段合并失败：{error}")
            finally:
                playlist.unlink(missing_ok=True)
        covered = max((row.get("end") for row in segments if isinstance(row.get("end"), (int, float))), default=0)
        if not merged or not video.is_file() or covered + 1 < self.duration:
            self.encode(folder)
        self.finalized = True

    def stop_recording(self):
        with self.lock:
            stop = self.recording_stop
            recording = self.recording
            encoder_queue = self.encode_queue
            encoder = self.encoder
            folder = self.directory
            finalized = self.finalized
        if stop:
            stop.set()
        if recording:
            recording.join()
        if encoder_queue:
            encoder_queue.put(None)
        if encoder:
            encoder.join()
        with self.lock:
            self.recording_stop = None
            self.recording = None
            self.encode_queue = None
            self.encoder = None
        if folder and not finalized:
            self.finalize(folder)

    def latest_public(self):
        if not self.latest:
            return None
        return {key: value for key, value in self.latest.items() if key != "image"}

    def observe(self, session_id=None):
        with self.lock:
            if session_id and (not self.directory or session_id != self.directory.name):
                raise ValueError("观察请求已过期")
            if self.latest is None or time.monotonic() - self.origin - self.latest["elapsed"] > 2:
                raise ValueError("没有新鲜的目标窗口画面")
            latest = self.latest
            target = self.target
            directory = self.directory
        return self.observation_payload(latest, target, directory)

    @staticmethod
    def observation_payload(latest, target, directory):
        return {"image": base64.b64encode(latest["image"]).decode(),
                "elapsed": latest["elapsed"], "file": latest["file"], "title": target["title"],
                "session_id": directory.name, "frame_id": latest["frame_id"],
                "width": latest["width"], "height": latest["height"]}

    def execute(self, identifier, command, diagnostic=False):
        with self.lock:
            if self.inflight or (not diagnostic and (not self.granted or not self.foreground())):
                raise ValueError("游戏必须在前台且玩家已授权，当前不能执行")
            if not self.directory or not self.target:
                raise ValueError("请附加目标游戏，执行请求可能已过期")
            if command.get("session_id") and command["session_id"] != self.directory.name:
                raise ValueError("请附加目标游戏，执行请求可能已过期")
            if not diagnostic and not command.get("session_id"):
                raise ValueError("请附加目标游戏，执行请求可能已过期")
            grant = self.grant
            if not diagnostic:
                if command.get("_epoch", self.epoch) != self.epoch or (
                        command.get("grant_id") and (not grant or command["grant_id"] != grant["id"])):
                    raise ValueError("授权请求已过期")
                if self.grant_expires and time.monotonic() >= self.grant_expires:
                    raise ValueError("授权已过期")
                if grant is None:
                    raise ValueError("游戏必须在前台且玩家已授权，当前不能执行")
                if grant.get("mode") == "once" and grant.get("admitted"):
                    raise ValueError("一次性授权已使用")
            instruction = "Observe only. Do not send input." if diagnostic else command["instruction"]
            if not isinstance(instruction, str) or not instruction.strip() or len(instruction) > 2000:
                raise ValueError("短时指令长度无效")
            max_steps = 1 if diagnostic else bounded_option(command, "max_steps", 12, 1, 40, integer=True)
            max_seconds = 75 if diagnostic else bounded_option(command, "max_seconds", 8, 1, 25)
            thinking = "instant" if diagnostic else command.get("thinking_mode", self.thinking_mode)
            reset = command.get("reset", False)
            if thinking not in ("adaptive", "instant") or type(reset) is not bool:
                raise ValueError("thinking_mode 或 reset 无效")
            if not diagnostic:
                if not self.arbiter.begin_motor(identifier):
                    raise ValueError("另一个输入事务仍在执行")
                grant["admitted"] = True
                grant["admitted_at"] = self.elapsed()
                grant["admitted_request"] = identifier
            self.execution = identifier
            self.inflight = True
            generation = self.generation
            folder = self.directory
            profile = self.profile.copy()
            grant_id = grant["id"] if grant else None
            grant_mode = grant.get("mode") if grant else None
            sash = self.sash_snapshot()
        threading.Thread(target=self.infer,
                         args=(identifier, generation, folder, profile, instruction, diagnostic, grant_id,
                               grant_mode, sash, max_steps, max_seconds, thinking, reset),
                         daemon=True).start()

    def valid(self, identifier, generation):
        return (self.execution == identifier and self.generation == generation and self.granted
                and (not self.grant_expires or time.monotonic() < self.grant_expires)
                and self.foreground())

    def check_inference(self, identifier, generation, diagnostic):
        if self.closed.is_set() or self.execution != identifier or self.generation != generation:
            reason = "focus_lost" if self.suspended_grant else "revoked"
            raise InferenceStopped(reason, "执行请求已取消，迟到动作未发送")
        if not diagnostic and not self.valid(identifier, generation):
            if self.granted and not self.foreground():
                self.revoke("游戏窗口失去前台焦点", focus_lost=True)
                raise InferenceStopped("focus_lost", "游戏窗口失去前台焦点")
            raise InferenceStopped("revoked", "执行请求已取消，迟到动作未发送")

    def inference_frame(self, deadline, *, newer_than=0, after_elapsed=0, check):
        while True:
            with self.lock:
                check()
                frame = self.latest
                if (frame and frame["frame_id"] > newer_than and frame["elapsed"] >= after_elapsed
                        and time.monotonic() - self.origin - frame["elapsed"] <= 2):
                    args = (frame, self.target, self.directory)
                    break
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                raise InferenceStopped("observation_unavailable", "没有新鲜的目标窗口画面")
            self.closed.wait(min(0.02, remaining))
        return self.observation_payload(*args)

    def apply_slices(self, actions, step, *, check, remaining):
        for index, ((dx, dy, wheel), keys) in enumerate(actions):
            started = time.monotonic()
            remaining()
            with self.lock:
                check()
                hardware = self.driver.execute_scan_slices([((dx, dy, wheel), keys)], can_press=self.foreground)[0]
                sent, accepted = hardware["sent"], hardware["ok"]
                if accepted and (dx or dy or any(key.lower() in {"w", "a", "s", "d", "up", "down", "left", "right"}
                                                for key in keys)):
                    self.last_motion = time.monotonic()
                row = {"elapsed": self.elapsed(), "keys": keys, "held": sorted(self.held),
                       "dx": dx, "dy": dy, "wheel": wheel, "accepted": accepted, "sent": sent, "input_sent": sent,
                       "key_accepted": hardware["accepted"], "key_changes": hardware["changes"],
                       "failed": hardware["failed"]}
                step["slices"].append(row)
                step["input_sent"] |= sent
                frame_id = self.latest["frame_id"] if self.latest else None
                sash = self.sash_snapshot()
            self.live("telemetry", state="slice", request_id=step["request_id"], step=step["step"],
                      slice=index, frame_id=frame_id, sash=sash, session_id=step["submission_session_id"], **row)
            if not accepted:
                with self.lock:
                    check()
                raise InferenceStopped("input_rejected", "系统没有接受完整动作")
            self.closed.wait(max(0, min(remaining(), 1 / 30 - (time.monotonic() - started))))

    def infer(self, identifier, generation, folder, profile, instruction, diagnostic, grant_id,
              grant_mode, sash, max_steps, max_seconds, thinking, reset, *, continuous=False):
        started = time.monotonic()
        deadline = started + max_seconds
        result = {"request_id": identifier, "submission_session_id": folder.name, "instruction": instruction,
                  "submitted": False, "input_sent": False, "slices": [], "diagnostic": diagnostic,
                  "grant_id": grant_id, "grant_mode": grant_mode, "sash": sash, "steps_executed": 0,
                  "thoughts": [], "stop_reason": "diagnostic" if diagnostic else "max_steps"}

        def remaining():
            seconds = deadline - time.monotonic()
            if seconds <= 0:
                raise InferenceStopped("max_seconds")
            return seconds

        def check():
            self.check_inference(identifier, generation, diagnostic)

        def turn_revision():
            return self.arbiter.revision, self.game.goal_register["goal_epoch"], self.game.world_epoch

        def check_writable():
            check()
            if not self.arbiter.motor_writable(identifier) or (continuous and revision != turn_revision()):
                raise InferenceStopped("step_superseded" if continuous else "input_preempted")

        last_frame = 0
        last_action_elapsed = self.elapsed()
        idle_steps = 0
        try:
            with self.lock:
                check()
                protocol, model = self.api_protocol, self.api_model or self.resolved_api_model
                connection = self.connection()
                prefix = chat_prefix(connection[0])
                reset_required = diagnostic or reset or self.model_generation != generation
            if protocol == "lumine_sash" and reset_required:
                self.api("/reset", {}, timeout=remaining(), connection=connection)
                with self.lock:
                    check()
                    self.model_generation = None if diagnostic else generation
            if protocol == "openai_compat" and not model:
                models = self.api(prefix + "/models", timeout=remaining(), connection=connection)
                model = next((entry.get("id") for entry in models.get("data", []) if entry.get("id")), None)
                if not model:
                    raise ValueError("推理 API 未提供可用模型，请在 API 配置中指定 model")
                with self.lock:
                    check()
                    self.resolved_api_model = model

            base = ROOT / "services" / "session" / "default_prompt.txt"
            if not base.is_file():
                base = CLIENT.parent / "server" / "sash" / "assets" / "default_prompt.txt"
            # SASH resets upstream history whenever the system prefix changes.
            prompt = base.read_text(encoding="utf-8").replace("<thinking_mode>", "Instant" if diagnostic else "Adaptive Thinking")
            prompt = prompt.replace("<instruction>", profile["lumine_prompt"] + "\nFollow the current subgoal in the latest user turn.")
            action_only = thinking == "instant"
            for number in count(1) if continuous else range(1, max_steps + 1):
                if continuous:
                    with self.motor.changed:
                        check()
                        while not self.arbiter.motor_writable(identifier):
                            self.motor.changed.wait(0.02)
                            check()
                        instruction = self.game.goal_register["instruction"]
                        revision = turn_revision()
                        deadline = time.monotonic() + max_seconds
                remaining()
                turn_instruction = instruction if not action_only else f"{instruction}\nOutput actions only (Instant mode)."
                step_started = time.monotonic()
                try:
                    before = self.inference_frame(min(deadline, step_started + 2), newer_than=last_frame,
                                                  after_elapsed=last_action_elapsed,
                                                  check=check_writable if continuous else check)
                except InferenceStopped as error:
                    if continuous and error.reason == "step_superseded":
                        continue
                    if error.reason == "observation_unavailable":
                        remaining()
                    raise
                last_frame = before["frame_id"]
                frame = {"frame": before["file"], "frame_id": last_frame, "elapsed": before["elapsed"]}
                if number == 1:
                    result.update(frame, prompt=prompt, action_only=action_only)
                step = {"request_id": identifier, "submission_session_id": folder.name, "instruction": instruction,
                        "step": number, **frame, "input_sent": False, "slices": [], "thoughts": []}
                if continuous:
                    step.update(request_id=f"{identifier}:{number}", motor_id=identifier,
                                source="motor_slice", goal_epoch=revision[1], world_epoch=revision[2])
                try:
                    payload = {"messages": [{"role": "system", "content": prompt},
                                            {"role": "user", "content": [
                                                {"type": "image_url", "image_url": {"url": "data:image/jpeg;base64," + before["image"]}},
                                                {"type": "text", "text": turn_instruction}]}], "max_tokens": 512}
                    if protocol == "lumine_sash":
                        payload["action_only"] = action_only
                    else:
                        payload["model"] = model
                    response = self.api(prefix + "/chat/completions", payload, timeout=remaining(), connection=connection)
                    choice = response["choices"][0]
                    raw = choice["message"]["content"]
                    result.update(raw=raw, submitted=True, finish_reason=choice.get("finish_reason"),
                                  usage=response.get("usage"), server_latency_ms=response.get("_latency_ms"))
                    step["raw"] = raw
                    try:
                        thought, actions = parse_output(raw)
                    except ValueError as error:
                        raise InferenceStopped("parse_error", str(error)) from error
                    step["actions"] = result["actions"] = actions
                    if thought and not action_only:
                        step["thoughts"].append(thought)
                    if not diagnostic:
                        self.apply_slices(actions, step, check=check_writable, remaining=remaining)
                        with self.lock:
                            if self.arbiter.motor_writable(identifier):
                                result["released"] = self.driver.release_all()
                                if not result["released"]:
                                    self.revoke("系统没有释放全部输入")
                                    raise InferenceStopped("input_rejected", "系统没有释放全部按键")
                        last_action_elapsed = self.elapsed()
                    result["steps_executed"] += 1
                    idle = not step["input_sent"] and not any(keys or any(motion) for motion, keys in actions)
                    idle_steps = idle_steps + 1 if idle else 0
                    if continuous:
                        with self.lock:
                            event = self.detector.motor_step(idle)
                            if event and self.motor.identifier == identifier:
                                if self.game.cursor_state["visible"] and self.game.interaction_mode == "ui_cursor_free":
                                    self.game.interaction_mode = "modal_dialogue"
                                    self.world_event("ui_mode_entered", "visible_cursor_and_no_input", frame_id=last_frame)
                                else:
                                    self.world_event(*event, frame_id=last_frame)
                except InferenceStopped as error:
                    if not continuous or error.reason != "step_superseded":
                        step["error"] = str(error)
                        if step["slices"]:
                            result["steps_executed"] += 1
                        raise
                    step["stop_reason"] = error.reason
                    with self.lock:
                        if self.arbiter.motor_writable(identifier) and not self.driver.release_all():
                            self.revoke("系统没有释放全部输入")
                    last_action_elapsed = self.elapsed()
                except Exception as error:
                    step["error"] = str(error)
                    if step["slices"]:
                        result["steps_executed"] += 1
                    raise
                finally:
                    result["input_sent"] |= step["input_sent"]
                    if not continuous:
                        result["slices"].extend(step["slices"])
                        result["thoughts"].extend(step["thoughts"])
                    step["duration"] = round(time.monotonic() - step_started, 3)
                    try:
                        jsonl(folder / "decisions.jsonl", {**step, "phase": "step"})
                    except OSError:
                        if self.directory == folder:
                            self.revoke("决策记录写入失败")
                        raise
                    self.live("decision", session_id=folder.name, **{key: step[key] for key in
                              ("request_id", "step", "instruction", "frame", "frame_id", "elapsed",
                               "thoughts", "input_sent", "duration", "error", "source", "motor_id", "goal_epoch",
                               "world_epoch", "stop_reason") if key in step})
                if not continuous and idle_steps >= 2:
                    result["stop_reason"] = "no_input"
                    break
        except InferenceStopped as error:
            result["stop_reason"] = error.reason
            if error.message:
                result["error"] = error.message
        except Exception as error:
            timeout = isinstance(getattr(error, "reason", error), TimeoutError)
            result["stop_reason"] = "max_seconds" if timeout and not diagnostic else "inference_error"
            result["error"] = str(error) or type(error).__name__
        finally:
            with self.lock:
                if not diagnostic and self.arbiter.motor == identifier:
                    if continuous:
                        self.stop_motor(identifier, result["stop_reason"])
                    else:
                        result["released"] = self.arbiter.end_motor(identifier)
                        if not result["released"]:
                            self.revoke("系统没有释放全部输入")
                after_elapsed = self.elapsed()

            def check_session():
                if self.closed.is_set() or self.directory != folder:
                    raise InferenceStopped("revoked")

            if last_frame and not continuous:
                try:
                    after = self.inference_frame(time.monotonic() + FRAME_INTERVAL * 2, newer_than=last_frame,
                                                 after_elapsed=after_elapsed, check=check_session)
                    result.update(after_frame=after["file"], after_frame_id=after["frame_id"],
                                  after_elapsed=after["elapsed"], after_image=after["image"])
                except InferenceStopped:
                    pass
            with self.lock:
                if self.execution == identifier:
                    self.execution = None
                result["duration"] = round(time.monotonic() - started, 3)
                result["sash"] = self.sash_snapshot()
                if grant_mode == "once" and self.grant and self.grant["id"] == grant_id:
                    self.revoke("一次性授权已用尽", consumed=True, emit_handoff=False)
            try:
                evidence = {key: value for key, value in result.items() if key != "after_image"}
                jsonl(folder / "decisions.jsonl", {**evidence, "phase": "response"})
            except OSError as error:
                result["error"] = str(error)
                if self.directory == folder:
                    self.revoke("决策记录写入失败")
            with self.lock:
                self.inflight = False
                if not diagnostic and self.directory == folder and not self.arbiter.semantic:
                    self.event("telemetry", state="idle", request_id=identifier, keys=[], held=sorted(self.held),
                               dx=0, dy=0, wheel=0, accepted=False, input_sent=False, sash=result["sash"])
            if not continuous:
                emit(type="result", id=identifier, result=result)

    def arm_grant(self, record):
        with self.lock:
            if record.get("_epoch") is not None and record["_epoch"] != self.epoch:
                raise ValueError("授权请求已过期")
            if not self.target or not self.directory:
                raise ValueError("请先附加游戏窗口")
            session_id = record.get("session_id")
            if CONTROLLED and not session_id:
                raise ValueError("受控模式需要当前会话标识")
            if session_id is not None and session_id != self.directory.name:
                raise ValueError("授权请求已过期")
            mode = record.get("mode") or "delegate"
            if mode not in {"once", "delegate"}:
                raise ValueError("授权模式无效")
            duration_ms = record.get("duration_ms")
            if duration_ms is not None:
                if isinstance(duration_ms, bool) or not isinstance(duration_ms, (int, float)):
                    raise ValueError("授权时限无效")
                duration_ms = int(duration_ms)
                if not 100 <= duration_ms <= GRANT_MAX_MS:
                    raise ValueError(f"授权时限必须在 100 到 {GRANT_MAX_MS} 毫秒之间")
            resume_id = record.get("resume_grant_id")
            if resume_id is not None:
                previous = self.suspended_grant
                if (mode != "delegate" or not previous or previous["id"] != resume_id
                        or previous["session_id"] != session_id
                        or (previous["expires_at"] and time.monotonic() >= previous["expires_at"])):
                    raise ValueError("前台授权已作废，请在工作台重新授权")
                grant_id = previous["id"]
                duration_ms = previous["duration_ms"]
                expires_at = previous["expires_at"]
                self.suspended_grant = None
            else:
                self.revoke("重新授权")
                grant_id = uuid.UUID(record["grant_id"]).hex if record.get("grant_id") else uuid.uuid4().hex
                expires_at = 0
            grant = {"id": grant_id, "session_id": self.directory.name, "mode": mode,
                     "duration_ms": duration_ms, "state": "pending",
                     "armed_at": self.elapsed(), "activated_at": None}
            self.grant = grant
            self.grant_until = time.monotonic() + GRANT_ARM_SECONDS
            self.grant_expires = expires_at
            self.event("grant", state="pending", grant_id=grant["id"], mode=mode,
                       session_id=grant["session_id"], duration_ms=duration_ms,
                       expired=False, consumed=False)
            active = self.granted
            pending = bool(self.grant and self.grant.get("state") == "pending")
        return {"armed": True, "granted": active, "grant_pending": pending,
                "grant_id": grant["id"], "session_id": grant["session_id"],
                "mode": mode, "duration_ms": duration_ms,
                "arm_ms": GRANT_ARM_SECONDS * 1000}

    def status(self):
        with self.lock:
            grant = dict(self.grant) if self.grant else None
            pending = bool(grant and grant.get("state") == "pending" and self.grant_until > time.monotonic())
            if grant:
                grant["pending"] = pending
                grant["active"] = self.granted
                grant["remaining_ms"] = (max(0, round((self.grant_expires - time.monotonic()) * 1000))
                                         if self.granted and self.grant_expires else None)
                grant["arm_remaining_ms"] = (max(0, round((self.grant_until - time.monotonic()) * 1000))
                                             if pending else None)
            return {"target": dict(self.target) if self.target else None,
                    "session_id": self.directory.name if self.directory else None,
                    "granted": self.granted,
                    "focused": self.foreground(),
                    "grant_pending": pending,
                    "suspended_grant_id": self.suspended_grant["id"] if self.suspended_grant else None,
                    "grant": grant,
                    "latest": self.latest_public(),
                    "duration": self.duration,
                    "inflight": self.inflight,
                    "motor": self.motor.snapshot(),
                    "execution": ({"request_id": self.execution, "generation": self.generation}
                                  if self.execution else None),
                    "held": sorted(self.held),
                    "recording": {"active": self.recording is not None,
                                  "finalized": self.finalized,
                                  "frames": self.frame_count,
                                  "segments": self.segment_count,
                                  "video": bool(self.directory and (self.directory / "recording.mp4").is_file())},
                    "sash": self.sash_snapshot(),
                    "endpoint": self.endpoint,
                    "controlled": CONTROLLED,
                    "capabilities": self.capabilities()}

    def capabilities(self):
        return {"telemetry_hz": 30, "slices_per_batch": 6,
                "slice_ms": round(1000 / 30, 3), "observation_hz": 5,
                "fresh_frame_ms": 2000, "grant_modes": ["once", "delegate"],
                "grant_arm_ms": GRANT_ARM_SECONDS * 1000, "grant_max_ms": GRANT_MAX_MS,
                "replay_segments": True, "focus": True, "sash": True,
                "status": True, "controlled": CONTROLLED}

    def stop(self, record):
        with self.lock:
            if "motor_id" in record or "expected_epoch" in record:
                try:
                    self.check_game_grant(record, delegate=True)
                    self.check_motor_reference(record)
                    self.check_world_epoch({**record, "op": "stop"})
                except GameOperationError as error:
                    return {"code": error.code, "error": str(error), "input_sent": False}
            elif record.get("session_id") and (not self.directory or record["session_id"] != self.directory.name):
                raise ValueError("停止请求已过期")
            released = self.revoke(str(record.get("reason", "玩家收回授权")))
        return {"granted": False, "released": released, "grant_pending": False}

    def focus(self, record):
        with self.lock:
            if record.get("session_id") and (not self.directory or record["session_id"] != self.directory.name
                                             or record.get("_epoch", self.epoch) != self.epoch):
                raise ValueError("聚焦请求已过期")
            target = dict(self.target) if self.target else None
        if not target:
            raise ValueError("请先附加游戏窗口")
        hwnd = target["hwnd"]
        try:
            if (not win32gui.IsWindow(hwnd)
                    or win32process.GetWindowThreadProcessId(hwnd)[1] != target["pid"]
                    or psutil.Process(target["pid"]).create_time() != target["started"]):
                raise ValueError("目标窗口已关闭")
            if win32gui.IsIconic(hwnd):
                win32gui.ShowWindow(hwnd, 9)
            try:
                win32gui.BringWindowToTop(hwnd)
                win32gui.SetForegroundWindow(hwnd)
            except Exception:
                pass
            time.sleep(0.02)
            focused = win32gui.GetForegroundWindow() == hwnd
        except (ValueError, OSError, psutil.Error):
            raise
        return {"hwnd": hwnd, "focused": focused, "requested": True,
                "native_required": not focused}

    def session_folder(self, identifier):
        try:
            name = uuid.UUID(str(identifier)).hex
        except (ValueError, AttributeError, TypeError):
            raise ValueError("会话标识无效") from None
        folder = DATA / "sessions" / name
        if not folder.is_dir():
            raise ValueError("会话不存在")
        return folder

    def read_log(self, folder, name):
        source = folder / name
        if not source.is_file():
            return []
        items = []
        for line in source.read_text(encoding="utf-8").splitlines():
            if not line.strip():
                continue
            try:
                items.append(json.loads(line))
            except ValueError:
                emit(type="error", error=f"{name} 存在截断记录")
        return items

    def history(self):
        return [{"id": p.name, "manifest": json.loads(p.joinpath("manifest.json").read_text(encoding="utf-8"))}
                for p in sorted((DATA / "sessions").glob("*"), key=lambda p: p.stat().st_mtime, reverse=True)
                if p.joinpath("manifest.json").is_file()]

    def manifest(self, record):
        folder = self.session_folder(record["session_id"])
        return {"session_id": folder.name,
                "manifest": json.loads(folder.joinpath("manifest.json").read_text(encoding="utf-8"))}

    def frame(self, record):
        folder = self.session_folder(record["session_id"])
        requested = record.get("frame_id")
        rows = self.read_log(folder, "frames.jsonl")
        row = None
        if isinstance(requested, str) and requested.startswith("frames/"):
            row = next((item for item in rows if item.get("file") == requested), None)
        else:
            try:
                wanted = int(requested)
            except (TypeError, ValueError):
                raise ValueError("帧标识无效") from None
            row = next((item for item in rows if item.get("frame_id") == wanted), None)
            if row is None and 1 <= wanted <= len(rows):
                row = rows[wanted - 1]
        if row is None:
            raise ValueError("帧不存在")
        relative = row.get("file", "")
        path = folder / relative
        if not relative.startswith("frames/") or not path.is_file() or not path.resolve().is_relative_to(folder.resolve()):
            raise ValueError("帧不存在")
        image = path.read_bytes()
        width = row.get("width")
        height = row.get("height")
        if width is None or height is None:
            try:
                with Image.open(io.BytesIO(image)) as decoded:
                    width, height = decoded.size
            except OSError:
                width = height = None
        return {"session_id": folder.name, "frame_id": row.get("frame_id"),
                "file": relative, "elapsed": row.get("elapsed"), "width": width,
                "height": height, "bytes": len(image),
                "image": base64.b64encode(image).decode()}

    def close_manifest(self, folder, reason):
        path = folder / "manifest.json"
        try:
            data = json.loads(path.read_text(encoding="utf-8"))
            data.update({"ended_at": time.time(), "end_reason": reason, "duration": self.duration})
            pending = path.with_suffix(".new")
            pending.write_text(json.dumps(data, ensure_ascii=False, indent=2), encoding="utf-8")
            os.replace(pending, path)
        except (OSError, ValueError) as error:
            emit(type="error", error=f"会话清单收尾失败：{error}")

    def replay(self, record):
        folder = self.session_folder(record["session_id"])
        frames = self.read_log(folder, "frames.jsonl")
        references = {row["file"]: (folder / row["file"]).as_uri() for row in frames
                      if row.get("file", "").startswith("frames/")
                      and (folder / row["file"]).is_file()
                      and (folder / row["file"]).resolve().is_relative_to(folder.resolve())}
        decisions = self.read_log(folder, "decisions.jsonl")
        for decision in decisions:
            decision["frame_url"] = references.get(decision.get("frame"))
        segments = []
        for row in self.read_log(folder, "segments.jsonl"):
            relative = row.get("file", "")
            path = folder / relative
            if not relative.startswith("segments/") or not path.is_file() or not path.resolve().is_relative_to(folder.resolve()):
                continue
            start = row.get("start")
            end = row.get("end")
            segments.append({"file": relative, "start": start, "end": end,
                             "duration": round(max(0, end - start), 4)
                             if isinstance(start, (int, float)) and isinstance(end, (int, float)) else None,
                             "frame_start": row.get("frame_start"), "frame_end": row.get("frame_end")})
        video = folder / "recording.mp4"
        poster = next(iter(references.values()), None)
        return {"video": video.as_uri() if video.is_file() else None,
                "video_file": "recording.mp4" if video.is_file() else None,
                "poster": poster,
                "poster_file": next(iter(references), None),
                "segments": segments,
                "start": frames[0]["elapsed"] if frames else 0,
                "duration": frames[-1]["elapsed"] if frames else 0,
                "events": self.read_log(folder, "events.jsonl"),
                "decisions": decisions}

    def resolve(self, command):
        for extension in self.library.scan()["extensions"]:
            if extension["extension_id"] == command.get("extension_id"):
                profile = next((item for item in extension["profiles"] if item["profile_id"] == command.get("profile_id")), None)
                if profile:
                    return extension, profile
        raise ValueError("找不到游戏预设")

    def command(self, record):
        operation = record["op"]
        if operation in SEMANTIC_OPS or operation in MOTOR_OPS or operation == "get_game_context":
            return self.game_operation(record)
        if operation == "library":
            return self.library.scan()
        if operation == "import":
            return self.library.import_file(Path(record["path"]))
        if operation in {"windows", "attach", "launch"}:
            extension, profile = self.resolve(record)
            if operation == "windows":
                return [{**item, "extension_id": extension["extension_id"],
                         "profile_id": profile["profile_id"], "executable": profile["executable"]}
                        for item in windows(profile)]
            if operation == "attach":
                return self.attach(extension, profile, int(record["hwnd"]))
            if "steam_app_id" in profile:
                os.startfile(f'steam://rungameid/{profile["steam_app_id"]}')
                return {"launched": True, "via": "steam"}
            if "playnite_id" in profile:
                os.startfile(f'playnite://playnite/start/{profile["playnite_id"]}')
                return {"launched": True, "via": "playnite"}
            executable = Path(record.get("path", ""))
            if not executable.is_absolute() or not executable.is_file() or executable.name.casefold() != profile["executable"].casefold():
                raise ValueError("请指定与预设匹配的游戏可执行文件")
            subprocess.Popen([str(executable)], cwd=executable.parent)
            return {"launched": True, "via": "executable"}
        if operation == "preview":
            with self.lock:
                if not self.latest or not self.directory or record.get("session_id") != self.directory.name:
                    return None
                latest = self.latest
                return {"elapsed": latest["elapsed"], "url": (self.directory / latest["file"]).as_uri(),
                        "file": latest["file"], "frame_id": latest["frame_id"],
                        "width": latest["width"], "height": latest["height"]}
        if operation == "observe":
            return self.observe(record.get("session_id"))
        if operation in {"model_verify", "model_repair"}:
            manifest = record.get("manifest") or ROOT / "models/lumine2-checksums.sha256.json"
            return inspect_assets(record["model_dir"], manifest, repair=operation == "model_repair",
                                  shard=record.get("shard"))
        if operation in {"model_install", "model_start"}:
            status = self.runtime.start(
                operation.removeprefix("model_"),
                record["model_dir"],
                record.get("launch_options"),
            )
            if not CONTROLLED and operation == "model_start" and status.get("endpoint"):
                self.apply_endpoint({"endpoint": status["endpoint"], "protocol": "lumine_sash"})
            return status
        if operation == "model_status":
            return self.runtime.status()
        if operation == "model_stop":
            self.revoke("停止执行模型")
            return self.runtime.stop()
        if operation == "tunnel_start":
            status = self.tunnel.start(record.get("ssh") or {})
            if not CONTROLLED and status.get("endpoint"):
                self.apply_endpoint({**record, "endpoint": status["endpoint"]})
            return status
        if operation == "tunnel_stop":
            self.revoke("断开远端 SSH 隧道")
            return self.tunnel.stop()
        if operation == "tunnel_status":
            return self.tunnel.status()
        if operation == "set_endpoint":
            return self.apply_endpoint(record)
        if operation == "health":
            endpoint, kind = validate_endpoint(record.get("endpoint", self.endpoint))
            protocol = record.get("protocol", self.api_protocol)
            token = record.get("api_token", self.api_token if endpoint == self.endpoint else "")
            t0 = time.monotonic()
            path = "/health" if protocol == "lumine_sash" else chat_prefix(endpoint) + "/models"
            data = self.api(path, timeout=10, connection=(endpoint, kind, token))
            rtt_ms = round((time.monotonic() - t0) * 1000, 1)
            return {**(data if isinstance(data, dict) else {"health": data}),
                    "endpoint": endpoint, "endpoint_kind": kind, "protocol": protocol, "rtt_ms": rtt_ms}
        if operation == "grant":
            return self.arm_grant(record)
        if operation == "stop":
            return self.stop(record)
        if operation == "status":
            return self.status()
        if operation == "focus":
            return self.focus(record)
        if operation == "finish":
            self.revoke("结束会话")
            self.stop_recording()
            with self.lock:
                folder = self.directory
                session_id = folder.name if folder else None
            if folder:
                self.close_manifest(folder, "finish")
            with self.lock:
                self.target = None
                self.profile = None
                self.directory = None
                self.latest = None
                self.duration = 0
                self.sash = None
                self.sash_signature = None
                self.finalized = True
            return {"finished": True, "session_id": session_id}
        if operation == "manifest":
            return self.manifest(record)
        if operation == "frame":
            return self.frame(record)
        if operation == "history":
            return self.history()
        if operation == "replay":
            return self.replay(record)
        raise ValueError(f"未知命令：{operation}")


def main():
    sys.stdin.reconfigure(encoding="utf-8")
    sys.stdout.reconfigure(encoding="utf-8")
    enable_dpi_awareness()
    studio = Studio()
    jobs = queue.Queue()
    semantic_jobs = queue.Queue()

    def worker(jobs):
        while True:
            record = jobs.get()
            try:
                if record is None:
                    return
                try:
                    if record["op"] in {"execute", "model_test"}:
                        studio.execute(record["id"], record, diagnostic=record["op"] == "model_test")
                    else:
                        emit(type="result", id=record.get("id"), result=studio.command(record))
                except (ValueError, TypeError, KeyError, OSError, RuntimeError, subprocess.SubprocessError,
                        urllib.error.URLError) as error:
                    emit(type="result", id=record.get("id"), error=str(error))
                except Exception as error:
                    emit(type="result", id=record.get("id"), error=str(error) or type(error).__name__)
            finally:
                jobs.task_done()

    for queue_for_worker in (jobs, semantic_jobs):
        threading.Thread(target=worker, args=(queue_for_worker,), daemon=True).start()
    try:
        for line in sys.stdin:
            record = {}
            try:
                record = json.loads(line)
                if not isinstance(record, dict):
                    raise ValueError("无效请求")
                operation = record.get("op")
                if operation in MOTOR_OPS or operation in {"status", "stop", "preview", "get_game_context", "observe"}:
                    try:
                        result = (studio.status() if operation == "status"
                                  else studio.stop(record) if operation == "stop"
                                  else studio.command(record))
                        emit(type="result", id=record.get("id"), result=result)
                    except Exception as error:
                        emit(type="result", id=record.get("id"), error=str(error) or type(error).__name__)
                else:
                    with studio.lock:
                        record["_epoch"] = studio.epoch
                    (semantic_jobs if operation in SEMANTIC_OPS else jobs).put(record)
            except (ValueError, TypeError) as error:
                emit(type="error", id=record.get("id") if isinstance(record, dict) else None,
                     error=str(error) if str(error) else "无效请求")
    finally:
        studio.closed.set()
        studio.revoke("工作台连接已关闭")
        try:
            studio.runtime.shutdown()
            studio.tunnel.shutdown()
        except Exception as error:
            print(f"关闭工作台模型进程失败：{error}", file=sys.stderr)
        jobs.put(None)
        semantic_jobs.put(None)
        jobs.join()
        semantic_jobs.join()
        studio.revoke("工作台连接已关闭")
        try:
            studio.runtime.shutdown()
            studio.tunnel.shutdown()
        except Exception as error:
            print(f"关闭工作台模型进程失败：{error}", file=sys.stderr)
        studio.stop_recording()
        studio.native_win.close()
        studio.events.put(None)
        studio.event_writer.join(timeout=1)


if __name__ == "__main__":
    main()
