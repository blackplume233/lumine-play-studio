"""Assemble Lumine Play Studio Tauri v2 Windows resources and packages.

Staging collects Node services, native actuator and OBS executables, game
presets, and the optional Lumine 2 server under ``app/src-tauri/resources``.
Tauri bundles these paths as the application's resource root.

Examples:
    python tools/package-windows.py --stage-only
    python tools/package-windows.py --output .local/LuminePlayStudio-tauri
    python tools/package-windows.py --output .local/LuminePlayStudio-tauri --skip-npm
"""

from __future__ import annotations

import argparse
import hashlib
import json
import os
from pathlib import Path
import queue
import shutil
import stat
import subprocess
import tempfile
import threading
import uuid

ROOT = Path(__file__).resolve().parents[1]
APP = ROOT / "app"
SRC_TAURI = APP / "src-tauri"
RESOURCES = SRC_TAURI / "resources"
DEFAULT_LUMINE = ROOT.parent / "Lumine2"
RESOURCE_TARGETS = ("runtime", "services", "extensions", "models", "vendor")


def executable(name: str) -> str:
    found = shutil.which(name)
    if not found:
        raise SystemExit(f"找不到 {name}，请通过参数指定或在 PATH 中安装")
    return found


def copy_service(source: Path, destination: Path) -> None:
    shutil.copytree(
        source,
        destination,
        ignore=shutil.ignore_patterns("__pycache__", "*.pyc", "node_modules", ".git"),
    )


def remove_read_only(function, path, error):
    if not isinstance(error, PermissionError):
        raise error
    os.chmod(path, stat.S_IWRITE)
    function(path)


def reset(directory: Path) -> None:
    if directory.exists():
        shutil.rmtree(directory, onexc=remove_read_only)
    directory.mkdir(parents=True)


def require_package(directory: Path, expected: str) -> None:
    path = directory / "package.json"
    if not path.is_file():
        raise SystemExit(f"缺少 package.json：{path}（检查是否有并发暂存改写了 resources）")
    name = json.loads(path.read_text(encoding="utf-8")).get("name")
    if name != expected:
        raise SystemExit(f"{path} 的包名是 {name}，预期 {expected}；拒绝在父目录误执行 npm")


def npm_install(directory: Path, npm: str, *, with_dev: bool, expected: str) -> None:
    require_package(directory, expected)
    args = [npm, "ci", "--no-audit", "--no-fund"]
    if not with_dev:
        args += ["--omit=dev"]
    subprocess.run(args, cwd=directory, check=True)


def npm_build(directory: Path, npm: str, expected: str) -> None:
    require_package(directory, expected)
    subprocess.run([npm, "run", "build"], cwd=directory, check=True)


def npm_prune(directory: Path, npm: str, expected: str) -> None:
    require_package(directory, expected)
    subprocess.run(
        [npm, "prune", "--omit=dev", "--no-audit", "--no-fund"],
        cwd=directory,
        check=True,
    )


def stage_binaries(runtime: Path, node: Path, ffmpeg: Path) -> None:
    for source, name in ((node, "node.exe"), (ffmpeg, "ffmpeg.exe")):
        if not source.is_file():
            raise SystemExit(f"找不到运行时文件：{source}")
        shutil.copy2(source, runtime / name)
    binaries = ("lumine-win", "lumine-obs")
    subprocess.run(
        ["cargo", "build", "--release", "--no-default-features", "--manifest-path", str(SRC_TAURI / "Cargo.toml"),
         *(arg for name in binaries for arg in ("--bin", name))],
        check=True,
    )
    for name in binaries:
        binary = SRC_TAURI / "target" / "release" / f"{name}.exe"
        if not binary.is_file():
            raise SystemExit(f"找不到原生运行程序：{binary}")
        shutil.copy2(binary, runtime / binary.name)


def stage_vendor(lumine: Path, vendor: Path) -> None:
    if not lumine.is_dir():
        return
    vendor.mkdir(parents=True, exist_ok=True)
    if (lumine / "LICENSE").is_file():
        shutil.copy2(lumine / "LICENSE", vendor / "LICENSE")
    server = vendor / "server"
    if (lumine / "server").is_dir():
        shutil.copytree(
            lumine / "server",
            server,
            ignore=shutil.ignore_patterns(
                ".venv", ".install-cache", "__pycache__", "*.pyc", "tests", "docs", "*.so", "*.safetensors"
            ),
        )
        for script in server.rglob("*.sh"):
            source = script.read_bytes()
            if b"\r\n" in source:
                script.write_bytes(source.replace(b"\r\n", b"\n"))


def stage_resources(args: argparse.Namespace) -> Path:
    RESOURCES.mkdir(parents=True, exist_ok=True)
    for name in RESOURCE_TARGETS:
        reset(RESOURCES / name)
    runtime = RESOURCES / "runtime"
    stage_binaries(runtime, args.node, args.ffmpeg)

    print("暂存控制服务、规划服务与扩展", flush=True)
    planner = RESOURCES / "services" / "planner"
    copy_service(ROOT / "services" / "planner", planner)
    control = RESOURCES / "services" / "control"
    copy_service(ROOT / "services" / "control", control)
    mcp = RESOURCES / "services" / "mcp"
    copy_service(ROOT / "services" / "mcp", mcp)

    npm = args.npm
    if not args.skip_npm:
        print("安装 services/planner 依赖", flush=True)
        npm_install(planner, npm, with_dev=False, expected="lumine-play-studio-planner")
        print("安装 services/control 依赖", flush=True)
        npm_install(control, npm, with_dev=False, expected="@lumine-play-studio/control")
        print("安装 services/mcp 依赖并构建 CLI/MCP", flush=True)
        npm_install(mcp, npm, with_dev=True, expected="@lumine-play-studio/mcp")
        npm_build(mcp, npm, expected="@lumine-play-studio/mcp")
        npm_prune(mcp, npm, expected="@lumine-play-studio/mcp")
    else:
        require_package(planner, "lumine-play-studio-planner")
        require_package(control, "@lumine-play-studio/control")
        require_package(mcp, "@lumine-play-studio/mcp")
        for directory in (planner, control, mcp):
            installed = ROOT / "services" / directory.name / "node_modules"
            if not installed.is_dir():
                raise SystemExit(f"--skip-npm 但缺少已安装的依赖：{installed}")
            shutil.copytree(installed, directory / "node_modules")
        if not (mcp / "dist" / "cli.js").is_file():
            raise SystemExit("--skip-npm 但 services/mcp/dist 未构建")

    # Node runs the compiled modules directly. Source maps can exceed NSIS's Windows path limit.
    for directory in (planner, control, mcp):
        for path in (directory / "node_modules").rglob("*.map"):
            if path.name.endswith((".js.map", ".mjs.map", ".cjs.map", ".ts.map", ".mts.map", ".cts.map")):
                path.unlink()

    shutil.copytree(ROOT / "extensions", RESOURCES / "extensions", dirs_exist_ok=True)
    shutil.copytree(ROOT / "models", RESOURCES / "models", dirs_exist_ok=True)
    print("暂存可选的 Lumine2 服务端", flush=True)
    stage_vendor(args.lumine.resolve(), RESOURCES / "vendor" / "Lumine2")
    return RESOURCES


def wait_line(process: subprocess.Popen, timeout: float) -> str:
    result: queue.Queue[str] = queue.Queue()

    def read() -> None:
        line = process.stdout.readline() if process.stdout else ""
        result.put(line)

    threading.Thread(target=read, daemon=True).start()
    return result.get(timeout=timeout)


def check_control(resources: Path) -> None:
    runtime = resources / "runtime" / "node.exe"
    script = resources / "services" / "control" / "main.mjs"
    with tempfile.TemporaryDirectory(prefix="lumine-control-") as data:
        environment = {
            **os.environ,
            "LUMINE_UI_TOKEN": str(uuid.uuid4()),
            "LUMINE_CONTROL_PARENT": "1",
            "LUMINE_STUDIO_ROOT": str(resources),
            "LUMINE_STUDIO_DATA": data,
            "LUMINE_CONTROL_LOCK": str(Path(data) / "runtime.json"),
        }
        environment.pop("LUMINE_CONTROL_URL", None)
        environment.pop("LUMINE_CONTROL_TOKEN", None)
        process = subprocess.Popen(
            [str(runtime), str(script)],
            cwd=resources,
            env=environment,
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
            encoding="utf-8",
            creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
        )
        stderr: queue.Queue[str] = queue.Queue()

        def read_stderr() -> None:
            if process.stderr:
                for line in process.stderr:
                    stderr.put(line)

        threading.Thread(target=read_stderr, daemon=True).start()
        try:
            line = wait_line(process, 45)
            try:
                info = json.loads(line)
            except json.JSONDecodeError:
                raise SystemExit(f"控制服务未输出有效就绪信息：{line!r}")
            if not (
                info.get("version") == 1
                and isinstance(info.get("pid"), int)
                and str(info.get("url", "")).startswith("http://127.0.0.1:")
                and isinstance(info.get("token"), str)
                and len(info["token"]) >= 32
            ):
                raise SystemExit(f"控制服务就绪信息无效：{line}")
            for args, check in (
                (["preset", "list"], lambda value: len(value.get("extensions", [])) >= 2),
                (["window", "list"], lambda value: isinstance(value, list)),
                (["diag"], lambda value: "obs" in value and "planner" in value),
            ):
                cli = resources / "services" / "mcp" / "dist" / "cli.js"
                reply = subprocess.run([str(runtime), str(cli), *args, "--json"], cwd=resources,
                                       env=environment, capture_output=True, encoding="utf-8", timeout=15)
                try:
                    record = json.loads(reply.stdout)
                    valid = reply.returncode == 0 and record.get("ok") and check(record.get("result"))
                except (TypeError, ValueError, AttributeError):
                    valid = False
                if not valid:
                    raise SystemExit(f"已打包的 CLI {' '.join(args)} 校验失败：{reply.stdout or reply.stderr}")
        except queue.Empty:
            process.kill()
            process.wait(timeout=5)
            details = []
            while not stderr.empty():
                details.append(stderr.get())
            raise SystemExit(f"控制服务在 45 秒内未就绪：{''.join(details[-20:])}")
        finally:
            if process.stdin:
                try:
                    process.stdin.close()
                except OSError:
                    pass
            try:
                process.wait(timeout=12)
            except subprocess.TimeoutExpired:
                process.kill()
                process.wait()


def check_mcp(resources: Path) -> None:
    for name in ("cli.js", "mcp.js"):
        if not (resources / "services" / "mcp" / "dist" / name).is_file():
            raise SystemExit(f"services/mcp/dist/{name} 缺失")


def run_checks(resources: Path) -> None:
    print("校验控制服务就绪握手", flush=True)
    check_control(resources)
    check_mcp(resources)
    print("资源校验通过", flush=True)


def tauri_version() -> str:
    config = json.loads((SRC_TAURI / "tauri.conf.json").read_text(encoding="utf-8"))
    return str(config["version"])


def build_app(args: argparse.Namespace) -> Path:
    npm = args.npm
    if not (APP / "node_modules" / "@tauri-apps" / "cli").is_dir():
        raise SystemExit("app/node_modules 缺少 Tauri CLI，请先执行：(cd app && npm ci)")
    print(f"构建 Tauri 安装包（bundles={args.bundles}）", flush=True)
    command = "bundle" if args.skip_build else "build"
    subprocess.run(
        [npm, "run", "tauri", "--", command, "--bundles", args.bundles],
        cwd=APP,
        check=True,
    )
    return SRC_TAURI / "target" / "release"


def locate_executable(release: Path) -> Path:
    preferred = release / "lumine-play-studio.exe"
    if preferred.is_file():
        return preferred
    candidates = sorted(release.glob("*.exe"))
    if not candidates:
        raise SystemExit(f"Tauri 未生成可执行文件：{release}")
    return candidates[0]


def copy_portable(release: Path, output: Path, version: str) -> tuple[Path, Path]:
    portable = output / f"LuminePlayStudio-{version}-win64"
    portable.mkdir(parents=True)
    executable = locate_executable(release)
    shutil.copy2(executable, portable / "Lumine Play Studio.exe")
    for name in RESOURCE_TARGETS:
        staged = RESOURCES / name
        if not staged.is_dir() or not any(staged.iterdir()):
            raise SystemExit(f"产品资源缺失：{name}")
        shutil.copytree(staged, portable / name)
    for dll in release.glob("*.dll"):
        shutil.copy2(dll, portable / dll.name)
    archive = shutil.make_archive(
        str(output / f"LuminePlayStudio-{version}-win64"),
        "zip",
        root_dir=portable.parent,
        base_dir=portable.name,
    )
    return portable, Path(archive)


def copy_installers(release: Path, output: Path, version: str, bundles: str) -> list[Path]:
    copied: list[Path] = []
    if "nsis" in bundles:
        matches = sorted((release / "bundle" / "nsis").glob("*.exe"))
        if not matches:
            raise SystemExit("未找到 NSIS 安装包")
        target = output / f"LuminePlayStudio-{version}-win64-setup.exe"
        shutil.copy2(matches[-1], target)
        copied.append(target)
    if "msi" in bundles:
        matches = sorted((release / "bundle" / "msi").glob("*.msi"))
        if not matches:
            raise SystemExit("未找到 MSI 安装包")
        target = output / f"LuminePlayStudio-{version}-win64.msi"
        shutil.copy2(matches[-1], target)
        copied.append(target)
    return copied


def write_manifest(output: Path, installers: list[Path], portable: Path) -> None:
    files = [path for path in portable.rglob("*") if path.is_file()] + installers
    manifest = {}
    for file in files:
        with file.open("rb") as stream:
            manifest[file.relative_to(output).as_posix()] = hashlib.file_digest(
                stream, "sha256"
            ).hexdigest()
    (output / "manifest.sha256.json").write_text(
        json.dumps(manifest, indent=2, sort_keys=True) + "\n", encoding="utf-8"
    )


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--output", type=Path, help="空的输出目录，用于安装包与便携包")
    parser.add_argument("--stage-only", action="store_true", help="只暂存并校验资源，不构建 Tauri")
    parser.add_argument("--skip-build", action="store_true", help="复用现有 Tauri release 程序，重新生成安装包")
    parser.add_argument("--skip-npm", action="store_true", help="使用源码目录已安装的依赖和已构建的 MCP dist")
    parser.add_argument("--no-checks", action="store_true", help="跳过资源启动校验")
    parser.add_argument("--bundles", default="nsis", help="传给 tauri build 的 bundle 目标（默认 nsis）")
    parser.add_argument("--lumine", type=Path, default=DEFAULT_LUMINE)
    parser.add_argument("--node", type=Path, default=Path(executable("node")))
    parser.add_argument("--ffmpeg", type=Path, default=Path(executable("ffmpeg")))
    parser.add_argument(
        "--npm",
        default=shutil.which("npm.cmd") or shutil.which("npm") or "npm",
    )
    args = parser.parse_args()
    if args.stage_only and args.output:
        parser.error("--stage-only 与 --output 不能同时使用")
    if not args.stage_only and not args.output:
        parser.error("打包需要 --output，或使用 --stage-only")

    resources = stage_resources(args)
    if not args.no_checks:
        run_checks(resources)
    if args.stage_only:
        print(resources)
        return

    output = args.output.resolve()
    if output.exists() and any(output.iterdir()):
        raise SystemExit("请选择空的输出路径")
    output.mkdir(parents=True, exist_ok=True)
    release = build_app(args)
    version = tauri_version()
    portable, archive = copy_portable(release, output, version)
    installers = copy_installers(release, output, version, args.bundles)
    write_manifest(output, installers, portable)
    print(output)
    print(archive)


if __name__ == "__main__":
    main()
