"""Launch and stop only the WSL model jobs and SSH tunnels owned by this application."""
from pathlib import Path
import math
import re
import shutil
import socket
import subprocess
import time
import uuid


_SSH_HOST_RE = re.compile(r'^[A-Za-z0-9][A-Za-z0-9._:\-\[\]]{0,252}$')
_SSH_USER_RE = re.compile(r'^[A-Za-z0-9_][A-Za-z0-9._\-]{0,63}$')


def normalize_ssh_config(raw):
    if not isinstance(raw, dict):
        raise ValueError('ssh 配置必须是对象')
    host = str(raw.get('host', '')).strip()
    if not host or not _SSH_HOST_RE.fullmatch(host):
        raise ValueError('SSH 主机地址无效（仅支持域名或 IP，不能以 - 开头）')
    user = str(raw.get('user', 'root') or 'root').strip()
    if not _SSH_USER_RE.fullmatch(user):
        raise ValueError('SSH 用户名格式无效')
    remote_host = str(raw.get('remote_host', '127.0.0.1') or '127.0.0.1').strip()
    if not _SSH_HOST_RE.fullmatch(remote_host):
        raise ValueError('远端转发目标地址无效')
    ssh_port = _int_opt(raw.get('ssh_port', 22), 'ssh_port', 1, 65535)
    remote_port = _int_opt(raw.get('remote_port', 8000), 'remote_port', 1, 65535)
    local_port = _int_opt(raw.get('local_port', 8000), 'local_port', 1024, 65535)
    identity_raw = str(raw.get('identity_file', '') or '').strip()
    identity_file = ''
    if identity_raw:
        if identity_raw.startswith('-'):
            raise ValueError('私钥路径不能以 - 开头')
        key_path = Path(identity_raw).expanduser().resolve(strict=True)
        if not key_path.is_file():
            raise ValueError('指定的 SSH 私钥文件不存在')
        identity_file = str(key_path)
    return {
        'host': host,
        'ssh_port': ssh_port,
        'user': user,
        'remote_host': remote_host,
        'remote_port': remote_port,
        'local_port': local_port,
        'identity_file': identity_file,
    }


def format_ssh_command(config):
    parts = [
        'ssh', '-N',
        '-L', f"127.0.0.1:{config['local_port']}:{config['remote_host']}:{config['remote_port']}",
        '-p', str(config['ssh_port']),
    ]
    if config.get('identity_file'):
        parts += ['-i', f'"{config["identity_file"]}"']
    parts.append(f"{config['user']}@{config['host']}")
    return ' '.join(parts)


class SshTunnel:
    """Manage one OpenSSH local port-forward tunnel owned by this application."""

    def __init__(self, data: Path):
        self.data = data
        self.worker = None
        self.job = None
        self.stopped = False

    def _port_open(self, port: int) -> bool:
        try:
            with socket.create_connection(('127.0.0.1', port), timeout=0.25):
                return True
        except OSError:
            return False

    def start(self, raw_config):
        if self.worker and self.worker.poll() is None:
            raise ValueError('已有由工作台托管的 SSH 隧道正在运行，请先断开')
        ssh_bin = shutil.which('ssh')
        if not ssh_bin:
            raise ValueError('本机未找到 ssh.exe（请启用 Windows OpenSSH 客户端）')
        config = normalize_ssh_config(raw_config)
        self.data.mkdir(parents=True, exist_ok=True)
        log = self.data / f'tunnel-{uuid.uuid4().hex}.log'
        cmd = [
            ssh_bin,
            '-N',
            '-o', 'ExitOnForwardFailure=yes',
            '-o', 'ServerAliveInterval=15',
            '-o', 'ServerAliveCountMax=3',
            '-o', 'BatchMode=yes',
            '-o', 'ConnectTimeout=10',
            '-o', 'StrictHostKeyChecking=accept-new',
            '-L', f"127.0.0.1:{config['local_port']}:{config['remote_host']}:{config['remote_port']}",
            '-p', str(config['ssh_port']),
        ]
        if config['identity_file']:
            cmd += ['-i', config['identity_file']]
        cmd += ['--', f"{config['user']}@{config['host']}"]
        with log.open('wb') as output:
            self.worker = subprocess.Popen(
                cmd,
                stdin=subprocess.DEVNULL,
                stdout=output,
                stderr=subprocess.STDOUT,
                creationflags=subprocess.CREATE_NO_WINDOW,
            )
        self.job = {
            'log': str(log),
            'config': config,
            'endpoint': f"http://127.0.0.1:{config['local_port']}",
            'manual_command': format_ssh_command(config),
        }
        self.stopped = False
        deadline = time.monotonic() + 4.0
        while time.monotonic() < deadline:
            code = self.worker.poll()
            if code is not None:
                st = self.status()
                tail = ' | '.join(st.get('log_tail') or [])
                hint = '（如果云主机使用密码登录而非免密私钥，请复制 SSH 命令到本机终端执行一次）'
                raise ValueError(f"SSH 隧道建立失败（退出码 {code}）：{tail or '连接被拒绝'}{hint}")
            if self._port_open(config['local_port']):
                break
            time.sleep(0.15)
        return self.status()

    def status(self):
        if self.job is None:
            return {'state': 'idle'}
        code = self.worker.poll() if self.worker else 0
        if code is None:
            state = 'running'
        elif self.stopped:
            state = 'stopped'
        else:
            state = 'exited' if code == 0 else 'failed'
        log = Path(self.job['log'])
        tail = []
        if log.is_file():
            with log.open('rb') as stream:
                stream.seek(max(0, log.stat().st_size - 4096))
                tail = stream.read(4096).decode('utf-8', errors='replace').splitlines()[-8:]
        return {**self.job, 'state': state, 'exit_code': code, 'log_tail': tail}

    def stop(self):
        if not self.worker or self.worker.poll() is not None:
            raise ValueError('当前没有正在运行的工作台 SSH 隧道')
        self.stopped = True
        self.worker.terminate()
        try:
            self.worker.wait(timeout=5)
        except subprocess.TimeoutExpired:
            self.worker.kill()
            self.worker.wait(timeout=3)
        return self.status()

    def shutdown(self):
        if not self.worker or self.worker.poll() is not None:
            return False
        try:
            self.stop()
            return True
        except (OSError, ValueError, subprocess.SubprocessError):
            try:
                self.worker.kill()
            except OSError:
                pass
            return False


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
