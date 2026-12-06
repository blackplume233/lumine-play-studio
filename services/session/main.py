"""Windows session process. stdin/stdout carry JSON Lines, never input authority from Pi.

Third-party integrations:
- Integrates LumineResearch/Lumine2 (`lumine2_client.env.windows_input`,
  `lumine2_client.model.action_protocol`, and SASH server API/prompt; Apache-2.0).
  See ../../THIRD_PARTY_NOTICES.md.
"""
from __future__ import annotations

import base64
import ctypes
from ctypes import wintypes
import io
import ipaddress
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

from PIL import Image, ImageDraw, ImageGrab
import psutil
import win32gui
import win32process

from profiles import Library
from model_assets import inspect_assets
from model_runtime import ModelRuntime, SshTunnel

ROOT = Path(__file__).resolve().parents[2]
DATA = Path(os.environ.get("LUMINE_STUDIO_DATA", Path(os.environ["LOCALAPPDATA"]) / "LuminePlayStudio"))
_DEFAULT_CLIENT = ROOT / "vendor" / "Lumine2" / "client"
if not _DEFAULT_CLIENT.is_dir() and (ROOT.parent / "Lumine2" / "client").is_dir():
    _DEFAULT_CLIENT = ROOT.parent / "Lumine2" / "client"
CLIENT = Path(os.environ.get("LUMINE_CLIENT_ROOT", _DEFAULT_CLIENT))
DIRECT = urllib.request.build_opener(urllib.request.ProxyHandler({}))
EMIT_LOCK = threading.Lock()
FRAME_INTERVAL = 0.2
SEGMENT_FRAMES = 150
GRANT_ARM_SECONDS = 10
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


class Studio:
    def __init__(self):
        self.library = Library(ROOT / "extensions", DATA / "extensions")
        self.lock = threading.RLock()
        self.target = None
        self.profile = None
        self.directory = None
        self.origin = 0
        self.granted = False
        self.generation = 0
        self.epoch = 0
        self.execution = None
        self.held = set()
        self.inflight = False
        self.model_generation = None
        self.grant_until = 0
        self.grant_expires = 0
        self.grant = None
        self.closed = threading.Event()
        self.endpoint = "http://127.0.0.1:8000"
        self.endpoint_kind = "loopback"
        self.api_token = ""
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
        threading.Thread(target=self.monitor, daemon=True).start()
        threading.Thread(target=self.sash_loop, daemon=True).start()

    def elapsed(self):
        return round(time.monotonic() - self.origin, 4) if self.origin else 0

    def event(self, kind, **data):
        item = {"type": kind, "elapsed": self.elapsed()}
        if self.directory:
            item["session_id"] = self.directory.name
        item.update(data)
        if self.directory:
            try:
                jsonl(self.directory / "events.jsonl", item)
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
                    and win32gui.GetForegroundWindow() == hwnd and not win32gui.IsIconic(hwnd)
                    and win32process.GetWindowThreadProcessId(hwnd)[1] == target["pid"]
                    and psutil.Process(target["pid"]).create_time() == target["started"])
        except (psutil.Error, OSError):
            return False

    def send_state(self, desired):
        from lumine2_client.env import windows_input
        def apply(key, value):
            if key in windows_input.MOUSE_BUTTON_FLAGS:
                return windows_input.set_mouse_button(key, value)
            mouse = {"LMB": "left", "RMB": "right", "MMB": "middle"}.get(key)
            if mouse:
                return windows_input.set_mouse_button(mouse, value)
            return windows_input.set_key(key, value)
        accepted = 0
        changes = 0
        failed = []
        for key in sorted(self.held - desired):
            changes += 1
            if apply(key, False):
                self.held.remove(key)
                accepted += 1
            else:
                failed.append(key)
        for key in sorted(desired - self.held):
            changes += 1
            if apply(key, True):
                self.held.add(key)
                accepted += 1
            else:
                failed.append(key)
        return {"ok": not failed, "sent": accepted > 0, "accepted": accepted,
                "changes": changes, "failed": failed}

    def revoke(self, why, *, expired=False, consumed=False, emit_handoff=True):
        with self.lock:
            was_granted = self.granted
            execution_id = self.execution
            grant = self.grant
            grant_id = grant["id"] if grant else None
            self.granted = False
            self.grant_until = 0
            self.grant_expires = 0
            self.generation += 1
            self.epoch += 1
            self.execution = None
            self.grant = None
            released = self.send_state(set())["ok"]
        if grant:
            self.event("grant",
                       state="consumed" if consumed else ("expired" if expired else "revoked"),
                       grant_id=grant_id, mode=grant.get("mode"), session_id=grant.get("session_id"),
                       expired=expired, consumed=consumed, reason=why)
        if emit_handoff and (was_granted or not released):
            self.event("handoff", granted=False, reason=why, released=released,
                       grant_id=grant_id, mode=grant.get("mode") if grant else None,
                       expired=expired, consumed=consumed)
        if was_granted or grant or execution_id:
            self.live("telemetry", state="idle", request_id=execution_id, keys=[], held=[],
                      dx=0, dy=0, wheel=0, accepted=False, input_sent=False, sash=self.sash_snapshot())
        return released

    def monitor(self):
        user = ctypes.windll.user32
        was_pressed = False
        while not self.closed.wait(0.02):
            with self.lock:
                pressed = bool(user.GetAsyncKeyState(0x11) & user.GetAsyncKeyState(0x7B) & 0x8000)
                if pressed and not was_pressed and (self.granted or self.grant):
                    self.revoke("玩家按 Ctrl+F12 接管")
                elif self.granted and not self.foreground():
                    self.revoke("游戏窗口失去前台焦点")
                elif self.granted and self.grant_expires and time.monotonic() >= self.grant_expires:
                    self.revoke("授权已过期（时限已到）", expired=True)
                elif self.grant and self.grant.get("state") == "pending":
                    if time.monotonic() >= self.grant_until:
                        grant = self.grant
                        self.grant = None
                        self.grant_until = 0
                        self.event("grant", state="expired", grant_id=grant["id"],
                                   mode=grant.get("mode"), session_id=grant.get("session_id"),
                                   expired=True, consumed=False, reason="授权等待时间已到")
                    elif not self.held and self.foreground():
                        grant = self.grant
                        now = time.monotonic()
                        self.granted = True
                        grant["state"] = "active"
                        grant["activated_at"] = self.elapsed()
                        self.grant_expires = (now + grant["duration_ms"] / 1000
                                              if grant.get("duration_ms") else 0)
                        self.event("grant", state="active", grant_id=grant["id"],
                                   mode=grant.get("mode"), session_id=grant.get("session_id"),
                                   duration_ms=grant.get("duration_ms"), expired=False, consumed=False)
                        self.event("handoff", granted=True, reason="玩家授权并切回游戏",
                                   grant_id=grant["id"], mode=grant.get("mode"),
                                   duration_ms=grant.get("duration_ms"))
                elif self.held and not self.granted:
                    self.send_state(set())
                was_pressed = pressed

    def sash_snapshot(self):
        return dict(self.sash) if self.sash else None

    def refresh_sash(self, endpoint):
        try:
            health = self.api("/health", timeout=2)
        except Exception:
            health = None
        with self.lock:
            if endpoint != self.endpoint:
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
                endpoint = self.endpoint
                active = self.target is not None
            if not active:
                continue
            self.refresh_sash(endpoint)

    def api(self, path, payload=None, timeout=75):
        headers = {"Content-Type": "application/json"}
        if self.api_token:
            headers["Authorization"] = f"Bearer {self.api_token}"
        request = urllib.request.Request(
            self.endpoint + path,
            data=None if payload is None else json.dumps(payload).encode(),
            headers=headers,
        )
        opener = DIRECT if self.endpoint_kind in {"loopback", "lan"} else urllib.request.build_opener()
        with opener.open(request, timeout=timeout) as response:
            return json.load(response)

    def apply_endpoint(self, raw_endpoint, api_token=None):
        next_endpoint, next_kind = validate_endpoint(raw_endpoint)
        with self.lock:
            changed = next_endpoint != self.endpoint or (api_token is not None and api_token != self.api_token)
            if changed:
                if self.inflight:
                    raise ValueError("请等待在途推理完成")
                if next_endpoint != self.endpoint:
                    self.revoke("更换模型服务")
                    self.model_generation = None
                    self.sash = None
                    self.sash_signature = None
                self.endpoint = next_endpoint
                self.endpoint_kind = next_kind
                if api_token is not None:
                    self.api_token = str(api_token)
        return next_endpoint, next_kind

    def attach(self, extension, profile, hwnd):
        target = next((item for item in windows(profile) if item["hwnd"] == hwnd), None)
        if not target:
            raise ValueError("窗口不再匹配当前预设")
        self.revoke("切换会话")
        self.stop_recording()
        target = {**target, "extension_id": extension["extension_id"],
                  "profile_id": profile["profile_id"], "executable": profile["executable"]}
        with self.lock:
            self.target = target
            self.profile = profile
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
        return {"target": target, "session_id": self.directory.name,
                "extension_id": extension["extension_id"], "profile_id": profile["profile_id"],
                "manifest": manifest}

    def capture(self, target):
        hwnd = target["hwnd"]
        if not win32gui.IsWindow(hwnd) or win32gui.IsIconic(hwnd) or win32process.GetWindowThreadProcessId(hwnd)[1] != target["pid"] or psutil.Process(target["pid"]).create_time() != target["started"]:
            raise ValueError("目标窗口已关闭或最小化")
        frame = ImageGrab.grab(window=hwnd).convert("RGB")
        frame.thumbnail((1280, 720))
        if frame.getbbox() is None:
            raise ValueError("目标窗口捕获到空画面")
        if win32gui.GetForegroundWindow() == hwnd:
            flags, _, position = win32gui.GetCursorInfo()
            if flags & 1:
                x, y = win32gui.ScreenToClient(hwnd, position)
                _, _, width, height = win32gui.GetClientRect(hwnd)
                if 0 <= x < width and 0 <= y < height:
                    x = x * frame.width // width
                    y = y * frame.height // height
                    marker = [(x, y), (x + 4, y + 13), (x + 7, y + 8), (x + 13, y + 8)]
                    ImageDraw.Draw(frame).polygon(marker, fill="white", outline="black")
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
        frame_id = 0
        segment_number = 0
        segment_rows = []

        def flush_segment():
            nonlocal segment_number, segment_rows
            if not segment_rows:
                return
            segment_number += 1
            end = segment_rows[-1]["elapsed"] + FRAME_INTERVAL
            encoder_queue.put({"number": segment_number, "rows": list(segment_rows),
                               "start": segment_rows[0]["elapsed"], "end": end})
            segment_rows = []

        while not stop.is_set():
            started = time.monotonic()
            try:
                image, width, height = self.capture(target)
            except (ValueError, OSError, psutil.Error):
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
                with self.lock:
                    jsonl(folder / "frames.jsonl", row)
                    self.duration = elapsed
                    self.frame_count = frame_id
                    self.latest = {**row, "image": image}
            except OSError as error:
                self.revoke("录像写入失败")
                emit(type="error", error=str(error))
                break
            segment_rows.append(row)
            if len(segment_rows) >= SEGMENT_FRAMES:
                flush_segment()
            self.live("frame", elapsed=elapsed, session_id=folder.name, frame_id=frame_id,
                      file=relative, width=row["width"], height=row["height"], bytes=len(image))
            stop.wait(max(0, FRAME_INTERVAL - (time.monotonic() - started)))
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

    def observe(self):
        with self.lock:
            if self.latest is None or time.monotonic() - self.origin - self.latest["elapsed"] > 2:
                raise ValueError("没有新鲜的目标窗口画面")
            latest = self.latest
            target = self.target
            directory = self.directory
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
                if self.grant_expires and time.monotonic() >= self.grant_expires:
                    raise ValueError("授权已过期")
                if grant is None:
                    raise ValueError("游戏必须在前台且玩家已授权，当前不能执行")
                if grant.get("mode") == "once" and grant.get("admitted"):
                    raise ValueError("一次性授权已使用")
            instruction = "Observe only. Do not send input." if diagnostic else command["instruction"]
            if not isinstance(instruction, str) or not instruction.strip() or len(instruction) > 2000:
                raise ValueError("短时指令长度无效")
            if not diagnostic:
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
                         args=(identifier, generation, folder, profile, instruction, diagnostic, grant_id, grant_mode, sash),
                         daemon=True).start()

    def valid(self, identifier, generation):
        return (self.execution == identifier and self.generation == generation and self.granted
                and (not self.grant_expires or time.monotonic() < self.grant_expires)
                and self.foreground())

    def infer(self, identifier, generation, folder, profile, instruction, diagnostic, grant_id, grant_mode, sash):
        started = time.monotonic()
        result = {"request_id": identifier, "submission_session_id": folder.name, "instruction": instruction,
                  "submitted": False, "input_sent": False, "slices": [], "diagnostic": diagnostic,
                  "grant_id": grant_id, "grant_mode": grant_mode, "sash": sash}
        try:
            if not self.lock.acquire(timeout=1):
                raise ValueError("无法开始推理")
            try:
                if not diagnostic and not self.valid(identifier, generation):
                    raise ValueError("执行请求已取消")
                if diagnostic or self.model_generation != generation:
                    reset_required = True
                else:
                    reset_required = False
                before = self.observe()
            finally:
                self.lock.release()
            if reset_required:
                self.api("/reset", {})
                with self.lock:
                    if self.generation != generation or (not diagnostic and not self.valid(identifier, generation)):
                        raise ValueError("重置后执行请求已取消")
                    self.model_generation = None if diagnostic else generation
                    before = self.observe()
            base = CLIENT.parent / "server" / "sash" / "assets" / "default_prompt.txt"
            prompt = base.read_text(encoding="utf-8").replace("<thinking_mode>", "Instant").replace("<instruction>", f'{profile["lumine_prompt"]}\n{instruction}')
            result.update(frame=before["file"], frame_id=before["frame_id"], elapsed=before["elapsed"], prompt=prompt, action_only=True)
            jsonl(folder / "decisions.jsonl", {**result, "phase": "request"})
            response = self.api("/v1/chat/completions", {"messages": [{"role": "system", "content": prompt}, {"role": "user", "content": [{"type": "image_url", "image_url": {"url": "data:image/jpeg;base64," + before["image"]}}]}], "action_only": True, "max_tokens": 512})
            text = response["choices"][0]["message"]["content"]
            result.update(raw=text, submitted=True, finish_reason=response["choices"][0].get("finish_reason"),
                          usage=response.get("usage"), server_latency_ms=response.get("_latency_ms"))
            from lumine2_client.model.action_protocol import parse_output
            from lumine2_client.env import windows_input
            _, actions = parse_output(text)
            result["actions"] = actions
            if diagnostic:
                return
            for index, ((dx, dy, wheel), keys) in enumerate(actions):
                slice_started = time.monotonic()
                with self.lock:
                    if not self.valid(identifier, generation):
                        raise ValueError("已作废，迟到动作未发送")
                    desired = set(keys)
                    key_result = self.send_state(desired)
                    changes_keys = key_result["changes"] > 0
                    slice_sent = key_result["sent"] and changes_keys
                    accepted = key_result["ok"]
                    if dx or dy:
                        moved = windows_input.move_mouse(dx, dy)
                        slice_sent |= moved
                        accepted = accepted and moved
                    if wheel:
                        scrolled = windows_input.scroll(wheel)
                        slice_sent |= scrolled
                        accepted = accepted and scrolled
                    result["input_sent"] |= slice_sent
                    latest = self.latest
                    slice_record = {"elapsed": round(time.monotonic() - self.origin, 4),
                                    "accepted": accepted, "sent": slice_sent, "input_sent": slice_sent,
                                    "keys": keys, "held": sorted(self.held),
                                    "dx": dx, "dy": dy, "wheel": wheel,
                                    "key_accepted": key_result["accepted"],
                                    "key_changes": key_result["changes"],
                                    "failed": key_result["failed"]}
                    result["slices"].append(slice_record)
                    frame_id = latest["frame_id"] if latest else None
                    held = sorted(self.held)
                    telemetry_sash = self.sash_snapshot()
                self.live("telemetry", state="slice", request_id=identifier, slice=index,
                          frame_id=frame_id, keys=list(keys), held=held,
                          dx=dx, dy=dy, wheel=wheel, accepted=accepted,
                          input_sent=slice_sent, sash=telemetry_sash)
                if not accepted:
                    raise ValueError("系统没有接受完整动作")
                time.sleep(max(0, 1 / 30 - (time.monotonic() - slice_started)))
        except (OSError, ValueError, KeyError, IndexError, ImportError) as error:
            result["error"] = str(error)
        finally:
            with self.lock:
                self.inflight = False
                if self.held:
                    result["released"] = self.send_state(set())["ok"]
                if self.execution == identifier:
                    self.execution = None
                result["duration"] = round(time.monotonic() - started, 3)
                result["sash"] = self.sash_snapshot()
                held = sorted(self.held)
                telemetry_sash = self.sash_snapshot()
                current_grant = self.grant
                consume = (not diagnostic and grant_mode == "once" and grant_id
                           and current_grant is not None and current_grant.get("id") == grant_id)
            try:
                jsonl(folder / "decisions.jsonl", {**result, "phase": "response"})
            except OSError as error:
                result["error"] = str(error)
                self.revoke("决策记录写入失败")
            emit(type="result", id=identifier, result=result)
            if not diagnostic:
                self.live("telemetry", state="idle", request_id=identifier, keys=[], held=held,
                          dx=0, dy=0, wheel=0, accepted=False, input_sent=False, sash=telemetry_sash)
            if consume:
                self.revoke("一次性授权已用尽", consumed=True, emit_handoff=False)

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
            self.revoke("重新授权")
            grant = {"id": uuid.uuid4().hex, "session_id": self.directory.name, "mode": mode,
                     "duration_ms": duration_ms, "state": "pending",
                     "armed_at": self.elapsed(), "activated_at": None}
            self.grant = grant
            self.grant_until = time.monotonic() + GRANT_ARM_SECONDS
            self.grant_expires = 0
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
                    "grant": grant,
                    "latest": self.latest_public(),
                    "duration": self.duration,
                    "inflight": self.inflight,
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
        if record.get("session_id") and (not self.directory or record["session_id"] != self.directory.name):
            raise ValueError("停止请求已过期")
        released = self.revoke(str(record.get("reason", "玩家收回授权")))
        return {"granted": False, "released": released, "grant_pending": False}

    def focus(self):
        with self.lock:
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
            if record.get("session_id") and (not self.directory or record["session_id"] != self.directory.name):
                raise ValueError("观察请求已过期")
            return self.observe()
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
            if operation == "model_start" and status.get("endpoint"):
                next_endpoint = status["endpoint"]
                if next_endpoint != self.endpoint:
                    with self.lock:
                        if not self.inflight:
                            self.endpoint = next_endpoint
                            self.model_generation = None
                            self.sash = None
                            self.sash_signature = None
            return status
        if operation == "model_status":
            return self.runtime.status()
        if operation == "model_stop":
            self.revoke("停止执行模型")
            return self.runtime.stop()
        if operation == "tunnel_start":
            status = self.tunnel.start(record.get("ssh") or {})
            if status.get("endpoint"):
                self.apply_endpoint(status["endpoint"], record.get("api_token"))
            return status
        if operation == "tunnel_stop":
            self.revoke("断开远端 SSH 隧道")
            return self.tunnel.stop()
        if operation == "tunnel_status":
            return self.tunnel.status()
        if operation == "set_endpoint":
            next_endpoint, next_kind = self.apply_endpoint(record.get("endpoint", self.endpoint), record.get("api_token"))
            return {"endpoint": next_endpoint, "endpoint_kind": next_kind}
        if operation == "health":
            target_ep = record.get("endpoint", self.endpoint)
            next_endpoint, next_kind = self.apply_endpoint(target_ep, record.get("api_token"))
            t0 = time.monotonic()
            data = self.api("/health", timeout=10)
            rtt_ms = round((time.monotonic() - t0) * 1000, 1)
            if isinstance(data, dict):
                return {**data, "endpoint": next_endpoint, "endpoint_kind": next_kind, "rtt_ms": rtt_ms}
            return {"health": data, "endpoint": next_endpoint, "endpoint_kind": next_kind, "rtt_ms": rtt_ms}
        if operation == "grant":
            return self.arm_grant(record)
        if operation == "stop":
            return self.stop(record)
        if operation == "status":
            return self.status()
        if operation == "focus":
            return self.focus()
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
                self.held = set()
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
    if CLIENT.is_dir():
        sys.path.insert(0, str(CLIENT))
    sys.stdin.reconfigure(encoding="utf-8")
    sys.stdout.reconfigure(encoding="utf-8")
    ctypes.windll.user32.SetProcessDPIAware()
    studio = Studio()
    jobs = queue.Queue()

    def worker():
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

    threading.Thread(target=worker, daemon=True).start()
    try:
        for line in sys.stdin:
            record = {}
            try:
                record = json.loads(line)
                if not isinstance(record, dict):
                    raise ValueError("无效请求")
                operation = record.get("op")
                if operation in {"status", "stop", "preview"}:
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
                    jobs.put(record)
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
        jobs.join()
        studio.revoke("工作台连接已关闭")
        try:
            studio.runtime.shutdown()
            studio.tunnel.shutdown()
        except Exception as error:
            print(f"关闭工作台模型进程失败：{error}", file=sys.stderr)
        studio.stop_recording()


if __name__ == "__main__":
    main()
