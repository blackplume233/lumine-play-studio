"""Load game profiles without executing content from extensions."""
from __future__ import annotations

import hashlib
import json
import os
import re
import tempfile
from pathlib import Path

from game_context import StaticGameContext


IDENTIFIER = re.compile(r"[a-z0-9][a-z0-9_-]{0,63}\Z")
VERSION = re.compile(r"[0-9]+\.[0-9]+\.[0-9]+\Z")
EXECUTABLE = re.compile(r"[^/\\:\x00-\x1f]+\.exe\Z", re.IGNORECASE)
PLAYNITE_ID = re.compile(r"[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\Z", re.IGNORECASE)


def _text(value, field):
    if not isinstance(value, str) or not value.strip():
        raise ValueError(f"{field} 必须是非空文本")
    return value


def _matching(value, pattern, field):
    if not pattern.fullmatch(_text(value, field)):
        raise ValueError(f"{field} 格式无效")
    return value


def load_extension(source: Path) -> dict:
    """Validate a self-contained JSON manifest and return its resolved contents."""
    with source.open("rb") as stream:
        raw = stream.read(256 * 1024 + 1)
    if len(raw) > 256 * 1024:
        raise ValueError("扩展清单超过 256 KiB")
    data = json.loads(raw)
    if not isinstance(data, dict) or type(data.get("schema_version")) is not int or data["schema_version"] != 1:
        raise ValueError("不支持的扩展格式")
    for field in ("extension_id", "target_id"):
        _matching(data.get(field), IDENTIFIER, field)
    _matching(data.get("version"), VERSION, "version")
    _text(data.get("label"), "label")
    profiles = data.get("profiles")
    if not isinstance(profiles, list) or not profiles:
        raise ValueError("至少需要一个游戏预设")
    seen = set()
    for profile in profiles:
        if not isinstance(profile, dict):
            raise ValueError("预设必须是对象")
        profile_id = _matching(profile.get("profile_id"), IDENTIFIER, "profile_id")
        if profile_id in seen:
            raise ValueError(f"预设标识重复：{profile_id}")
        seen.add(profile_id)
        for field in ("label", "pi_prompt", "lumine_prompt", "controls", "scenario"):
            _text(profile.get(field), field)
        _matching(profile.get("executable"), EXECUTABLE, "executable")
        if "steam_app_id" in profile:
            _matching(profile["steam_app_id"], re.compile(r"[1-9][0-9]{0,9}\Z"), "steam_app_id")
        if "playnite_id" in profile:
            _matching(profile["playnite_id"], PLAYNITE_ID, "playnite_id")
        if "window_title" in profile:
            _text(profile["window_title"], "window_title")
        if "game_context" in profile and profile["game_context"] is None:
            raise ValueError("game_context 必须是对象")
        profile["game_context"] = StaticGameContext.parse(profile.get("game_context")).snapshot()
    data["sha256"] = hashlib.sha256(raw).hexdigest()
    return data


class Library:
    def __init__(self, bundled: Path, installed: Path):
        self.bundled = bundled
        self.installed = installed

    def scan(self):
        enabled = {}
        errors = []
        seen = set()
        for directory in (self.bundled, self.installed):
            for path in sorted(directory.glob("*.json")):
                try:
                    extension = load_extension(path)
                    extension_id = extension["extension_id"]
                    version = extension["version"]
                    fingerprint = (extension_id, version)
                    if fingerprint in seen or path.name != f"{extension_id}.json":
                        raise ValueError("扩展版本冲突或文件名与标识不匹配")
                    previous = enabled.get(extension_id)
                    if previous and previous["target_id"] != extension["target_id"]:
                        raise ValueError("同一扩展不能更改目标标识")
                    seen.add(fingerprint)
                    enabled[extension_id] = extension
                except (ValueError, OSError) as error:
                    errors.append({"file": path.name, "error": str(error)})
        return {"extensions": list(enabled.values()), "errors": errors}

    def import_file(self, source: Path):
        extension = load_extension(source)
        current = next((item for item in self.scan()["extensions"] if item["extension_id"] == extension["extension_id"]), None)
        if current:
            if current["target_id"] != extension["target_id"]:
                raise ValueError("同一扩展不能更改目标标识")
            if current["version"] == extension["version"]:
                if current["sha256"] == extension["sha256"]:
                    return current
                raise ValueError("该版本已存在，修改内容后需提升版本")
        self.installed.mkdir(parents=True, exist_ok=True)
        with tempfile.NamedTemporaryFile(mode="wb", dir=self.installed, delete=False) as stream:
            pending = Path(stream.name)
        try:
            with source.open("rb") as stream:
                payload = stream.read(256 * 1024 + 1)
            if hashlib.sha256(payload).hexdigest() != extension["sha256"]:
                raise ValueError("清单在导入期间变化，请重新选择文件")
            pending.write_bytes(payload)
            os.replace(pending, self.installed / f'{extension["extension_id"]}.json')
        finally:
            pending.unlink(missing_ok=True)
        return extension
