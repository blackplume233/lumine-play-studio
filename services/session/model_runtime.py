"""Launch and stop only the WSL model jobs owned by this application."""
from pathlib import Path
import math
import re
import subprocess
import uuid


DEFAULT_LAUNCH_OPTIONS = {
    'mode': 'reasoning',
    'port': 8000,
    'max_len': 32768,
    'kv_cache_dtype': 'fp8',
    'action_window_frames': 60,
    'reasoning_history_rounds': 8,
    'force_thinking_steps': 60,
    'reasoning_temperature': 1.0,
    'reasoning_top_p': 0.95,
    'action_temperature': 1.0,
    'action_top_p': 0.99,
    'idle_reset_secs': 3600,
}


def _int_opt(raw, name, minimum, maximum):
    if isinstance(raw, bool) or not isinstance(raw, (int, float)) or not math.isfinite(raw) or int(raw) != raw:
        raise ValueError(f'启动参数 {name} 必须是整数')
    value = int(raw)
    if value < minimum or value > maximum:
        raise ValueError(f'启动参数 {name} 超出范围（{minimum}..{maximum}）')
    return value


def _float_opt(raw, name, minimum, maximum):
    if isinstance(raw, bool) or not isinstance(raw, (int, float)) or not math.isfinite(raw):
        raise ValueError(f'启动参数 {name} 必须是有效数值')
    value = round(float(raw), 4)
    if value < minimum or value > maximum:
        raise ValueError(f'启动参数 {name} 超出范围（{minimum}..{maximum}）')
    return value


def normalize_launch_options(raw=None):
    if raw is None:
        return dict(DEFAULT_LAUNCH_OPTIONS)
    if not isinstance(raw, dict):
        raise ValueError('launch_options 必须是对象')
    merged = {**DEFAULT_LAUNCH_OPTIONS, **{k: v for k, v in raw.items() if v is not None}}
    mode = merged['mode']
    if mode not in {'reasoning', 'instant'}:
        raise ValueError('启动模式 mode 只能是 reasoning 或 instant')
    kv_cache_dtype = merged['kv_cache_dtype']
    if kv_cache_dtype not in {'fp8', 'bf16'}:
        raise ValueError('KV 缓存类型 kv_cache_dtype 只能是 fp8 或 bf16')
    return {
        'mode': mode,
        'port': _int_opt(merged['port'], 'port', 1024, 65535),
        'max_len': _int_opt(merged['max_len'], 'max_len', 8192, 131072),
        'kv_cache_dtype': kv_cache_dtype,
        'action_window_frames': _int_opt(merged['action_window_frames'], 'action_window_frames', 15, 300),
        'reasoning_history_rounds': _int_opt(merged['reasoning_history_rounds'], 'reasoning_history_rounds', 0, 64),
        'force_thinking_steps': _int_opt(merged['force_thinking_steps'], 'force_thinking_steps', -1, 600),
        'reasoning_temperature': _float_opt(merged['reasoning_temperature'], 'reasoning_temperature', 0.05, 2.0),
        'reasoning_top_p': _float_opt(merged['reasoning_top_p'], 'reasoning_top_p', 0.05, 1.0),
        'action_temperature': _float_opt(merged['action_temperature'], 'action_temperature', 0.05, 2.0),
        'action_top_p': _float_opt(merged['action_top_p'], 'action_top_p', 0.05, 1.0),
        'idle_reset_secs': _int_opt(merged['idle_reset_secs'], 'idle_reset_secs', 30, 86400),
    }


class ModelRuntime:
    def __init__(self, data: Path, checkout: Path):
        self.data = data
        self.checkout = checkout
        self.worker = None
        self.pid_file = None
        self.job = None
        self.stopped = False

    def _linux_path(self, path):
        return subprocess.check_output(['wsl.exe', '--exec', 'wslpath', '-a', str(path)], encoding='utf-8', timeout=10).strip()

    def start(self, phase, model_dir, options=None):
        if self.worker and self.worker.poll() is None:
            raise ValueError('已有由工作台启动的模型进程')
        server = self.checkout / 'server'
        if not (server / 'install.sh').is_file() or not (server / 'start.sh').is_file():
            raise ValueError('请先配置官方 Lumine 服务端目录')
        model = Path(model_dir).resolve(strict=True)
        if not (model / 'config.json').is_file():
            raise ValueError('模型目录缺少 config.json')
        launch_options = normalize_launch_options(options)
        self.data.mkdir(parents=True, exist_ok=True)
        self.pid_file = self.data / f'job-{uuid.uuid4().hex}.pid'
        log = self.pid_file.with_suffix('.log')
        pid_path = self._linux_path(self.pid_file)
        linux_server = self._linux_path(server)
        model_path = self._linux_path(model)
        command = ['wsl.exe', '--exec', 'setsid', '--fork', '--wait', 'bash', '-c',
                   'set -eu\n'
                   'printf "%s\\n" "$$" > "$1"\n'
                   'runtime="${XDG_DATA_HOME:-$HOME/.local/share}/lumine-play-studio/server"\n'
                   'if [ "$2" = install ]; then\n'
                   '    mkdir -p "$runtime"\n'
                   '    cp -R "$3/." "$runtime/"\n'
                   '    exec bash "$runtime/install.sh" --model-path "$4"\n'
                   'fi\n'
                   'if [ ! -x "$runtime/.venv/bin/python" ]; then\n'
                   '    for candidate in "${LUMINE_WSL_SERVER_DIR:-}" "$HOME/lumine2-test/src/server"; do\n'
                   '        if [ -n "$candidate" ] && [ -x "$candidate/.venv/bin/python" ] && [ -f "$candidate/start.sh" ]; then\n'
                   '            runtime="$candidate"\n'
                   '            break\n'
                   '        fi\n'
                   '    done\n'
                   'fi\n'
                   'if [ ! -x "$runtime/.venv/bin/python" ]; then\n'
                   '    printf "%s\\n" "请先安装工作台管理的 WSL 模型运行环境。" >&2\n'
                   '    exit 1\n'
                   'fi\n'
                   'args=(\n'
                   '    --action-window-frames "$9"\n'
                   '    --action-temperature "${14}"\n'
                   '    --action-top-p "${15}"\n'
                   '    --idle-reset-secs "${16}"\n'
                   ')\n'
                   'if [ "$8" = instant ]; then\n'
                   '    args+=(--no-reasoning)\n'
                   'else\n'
                   '    args+=(\n'
                   '        --reasoning\n'
                   '        --reasoning-history-rounds "${10}"\n'
                   '        --force-thinking-steps "${11}"\n'
                   '        --reasoning-temperature "${12}"\n'
                   '        --reasoning-top-p "${13}"\n'
                   '    )\n'
                   'fi\n'
                   'exec env MODEL_PATH="$4" SERVER_HOST=127.0.0.1 PORT="$5" MAX_LEN="$6" KV_CACHE_DTYPE="$7" bash "$runtime/start.sh" "${args[@]}"',
                   'studio', pid_path, phase, linux_server, model_path,
                   str(launch_options['port']),
                   str(launch_options['max_len']),
                   launch_options['kv_cache_dtype'],
                   launch_options['mode'],
                   str(launch_options['action_window_frames']),
                   str(launch_options['reasoning_history_rounds']),
                   str(launch_options['force_thinking_steps']),
                   str(launch_options['reasoning_temperature']),
                   str(launch_options['reasoning_top_p']),
                   str(launch_options['action_temperature']),
                   str(launch_options['action_top_p']),
                   str(launch_options['idle_reset_secs'])]
        with log.open('wb') as output:
            self.worker = subprocess.Popen(command, stdin=subprocess.DEVNULL, stdout=output, stderr=subprocess.STDOUT, creationflags=subprocess.CREATE_NO_WINDOW)
        self.job = {
            'phase': phase,
            'log': str(log),
            'model_dir': str(model),
            'endpoint': f"http://127.0.0.1:{launch_options['port']}",
            'launch_options': launch_options,
        }
        self.stopped = False
        return self.status()

    def status(self):
        if self.job is None:
            return {'state': 'idle'}
        code = self.worker.poll()
        if code is None:
            state = 'running'
        elif self.stopped:
            state = 'stopped'
        else:
            state = 'exited' if code == 0 else 'failed'
        log = Path(self.job['log'])
        with log.open('rb') as stream:
            stream.seek(max(0, log.stat().st_size - 8192))
            tail = stream.read(8192).decode('utf-8', errors='replace').splitlines()[-8:]
        return {**self.job, 'state': state, 'exit_code': code, 'log_tail': tail}

    def stop(self):
        if not self.worker or self.worker.poll() is not None:
            raise ValueError('当前没有可停止的工作台模型进程，已运行的外部服务由其所有者管理')
        try:
            pid = self.pid_file.read_text(encoding='ascii').strip()
        except FileNotFoundError:
            raise ValueError('正在启动，尚未获得 WSL 进程标识') from None
        if not re.fullmatch(r'[1-9][0-9]*', pid):
            raise ValueError('无效的 WSL 进程标识')
        subprocess.run(['wsl.exe', '--exec', 'kill', '-TERM', '--', f'-{pid}'], check=True, timeout=10)
        self.worker.wait(timeout=15)
        self.stopped = True
        self.pid_file.unlink(missing_ok=True)
        return self.status()

    def shutdown(self):
        """Best-effort stop of a job this product launched, used when the owning process exits."""
        if not self.worker or self.worker.poll() is not None:
            return False
        try:
            self.stop()
            return True
        except (OSError, ValueError, subprocess.SubprocessError):
            if self.pid_file:
                try:
                    pid = self.pid_file.read_text(encoding='ascii').strip()
                    if re.fullmatch(r'[1-9][0-9]*', pid):
                        subprocess.run(['wsl.exe', '--exec', 'kill', '-TERM', '--', f'-{pid}'],
                                       check=False, timeout=5)
                except (OSError, subprocess.SubprocessError):
                    pass
            try:
                self.worker.terminate()
                self.worker.wait(timeout=5)
            except (OSError, subprocess.SubprocessError):
                try:
                    self.worker.kill()
                except (OSError, subprocess.SubprocessError):
                    pass
            return False
