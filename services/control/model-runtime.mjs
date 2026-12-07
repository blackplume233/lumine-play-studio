import { execFile, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, open, readFile, realpath, stat, unlink } from 'node:fs/promises';
import { createConnection, isIP } from 'node:net';
import { constants, homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { inspectAssets } from './model-assets.mjs';

const execFileAsync = promisify(execFile);
const WSL = 'wsl.exe';
const SSH_HOST = /^[A-Za-z0-9][A-Za-z0-9._:\-\[\]]{0,252}$/;
const SSH_USER = /^[A-Za-z0-9_][A-Za-z0-9._\-]{0,63}$/;
const DEFAULT_LAUNCH_OPTIONS = {
  mode: 'reasoning',
  port: 8000,
  max_len: 32768,
  kv_cache_dtype: 'fp8',
  action_window_frames: 60,
  reasoning_history_rounds: 8,
  force_thinking_steps: 60,
  reasoning_temperature: 1.0,
  reasoning_top_p: 0.95,
  action_temperature: 1.0,
  action_top_p: 0.99,
  idle_reset_secs: 3600,
};

const START_SCRIPT = [
  'set -eu',
  'printf "%s\\n" "$$" > "$1"',
  'runtime="${XDG_DATA_HOME:-$HOME/.local/share}/lumine-play-studio/server"',
  'if [ "$2" = install ]; then',
  '    mkdir -p "$runtime"',
  '    cp -R "$3/." "$runtime/"',
  '    exec bash "$runtime/install.sh" --model-path "$4"',
  'fi',
  'if [ ! -x "$runtime/.venv/bin/python" ]; then',
  '    for candidate in "${LUMINE_WSL_SERVER_DIR:-}" "$HOME/lumine2-test/src/server"; do',
  '        if [ -n "$candidate" ] && [ -x "$candidate/.venv/bin/python" ] && [ -f "$candidate/start.sh" ]; then',
  '            runtime="$candidate"',
  '            break',
  '        fi',
  '    done',
  'fi',
  'if [ ! -x "$runtime/.venv/bin/python" ]; then',
  '    printf "%s\\n" "请先安装工作台管理的 WSL 模型运行环境。" >&2',
  '    exit 1',
  'fi',
  'args=(',
  '    --action-window-frames "$9"',
  '    --action-temperature "${14}"',
  '    --action-top-p "${15}"',
  '    --idle-reset-secs "${16}"',
  ')',
  'if [ "$8" = instant ]; then',
  '    args+=(--no-reasoning)',
  'else',
  '    args+=(',
  '        --reasoning',
  '        --reasoning-history-rounds "${10}"',
  '        --force-thinking-steps "${11}"',
  '        --reasoning-temperature "${12}"',
  '        --reasoning-top-p "${13}"',
  '    )',
  'fi',
  'exec env MODEL_PATH="$4" SERVER_HOST=127.0.0.1 PORT="$5" MAX_LEN="$6" KV_CACHE_DTYPE="$7" bash "$runtime/start.sh" "${args[@]}"',
].join('\n');

const STOP_SCRIPT = [
  'set -eu',
  'grep -zFxq -- "LUMINE_STUDIO_JOB=$2" "/proc/$1/environ"',
  'kill -TERM -- "-$1"',
].join('\n');

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function withinRange(value, name, minimum, maximum) {
  if (value < minimum || value > maximum) throw new Error(`启动参数 ${name} 超出范围（${minimum}..${maximum}）`);
  return value;
}

function integer(value, name, minimum, maximum) {
  if (!Number.isInteger(value)) throw new Error(`启动参数 ${name} 必须是整数`);
  return withinRange(value, name, minimum, maximum);
}

function decimal(value, name, minimum, maximum) {
  if (!Number.isFinite(value)) throw new Error(`启动参数 ${name} 必须是有效数值`);
  // Exact ties at four decimal places are odd multiples of 1/32.
  const rounded = Math.abs(value * 32 % 2) === 1
    ? Math.round(value * 5000) / 5000 : Number(value.toFixed(4));
  return withinRange(rounded, name, minimum, maximum);
}

function normalizeLaunchOptions(raw) {
  if (raw == null) return { ...DEFAULT_LAUNCH_OPTIONS };
  if (!isObject(raw)) throw new Error('launch_options 必须是对象');
  const options = { ...DEFAULT_LAUNCH_OPTIONS };
  for (const name of Object.keys(options)) if (raw[name] != null) options[name] = raw[name];
  if (options.mode !== 'reasoning' && options.mode !== 'instant') throw new Error('启动模式 mode 只能是 reasoning 或 instant');
  if (options.kv_cache_dtype !== 'fp8' && options.kv_cache_dtype !== 'bf16') throw new Error('KV 缓存类型 kv_cache_dtype 只能是 fp8 或 bf16');
  return {
    mode: options.mode,
    port: integer(options.port, 'port', 1024, 65535),
    max_len: integer(options.max_len, 'max_len', 8192, 131072),
    kv_cache_dtype: options.kv_cache_dtype,
    action_window_frames: integer(options.action_window_frames, 'action_window_frames', 15, 300),
    reasoning_history_rounds: integer(options.reasoning_history_rounds, 'reasoning_history_rounds', 0, 64),
    force_thinking_steps: integer(options.force_thinking_steps, 'force_thinking_steps', -1, 600),
    reasoning_temperature: decimal(options.reasoning_temperature, 'reasoning_temperature', 0.05, 2.0),
    reasoning_top_p: decimal(options.reasoning_top_p, 'reasoning_top_p', 0.05, 1.0),
    action_temperature: decimal(options.action_temperature, 'action_temperature', 0.05, 2.0),
    action_top_p: decimal(options.action_top_p, 'action_top_p', 0.05, 1.0),
    idle_reset_secs: integer(options.idle_reset_secs, 'idle_reset_secs', 30, 86400),
  };
}

function processEnvironment() {
  const env = { ...process.env };
  delete env.LUMINE_UI_TOKEN;
  return env;
}

function fileInfo(path) {
  return stat(path).catch((error) => {
    if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') throw error;
  });
}

async function normalizeSshConfig(raw) {
  if (!isObject(raw)) throw new Error('ssh 配置必须是对象');
  const host = String(raw.host ?? '').trim();
  if (!SSH_HOST.test(host)) throw new Error('SSH 主机地址无效（仅支持域名或 IP，不能以 - 开头）');
  const user = String(raw.user || 'root').trim();
  if (!SSH_USER.test(user)) throw new Error('SSH 用户名格式无效');
  const remote_host = String(raw.remote_host || '127.0.0.1').trim();
  if (!SSH_HOST.test(remote_host)) throw new Error('远端转发目标地址无效');
  const ssh_port = integer(Object.hasOwn(raw, 'ssh_port') ? raw.ssh_port : 22, 'ssh_port', 1, 65535);
  const remote_port = integer(Object.hasOwn(raw, 'remote_port') ? raw.remote_port : 8000, 'remote_port', 1, 65535);
  const local_port = integer(Object.hasOwn(raw, 'local_port') ? raw.local_port : 8000, 'local_port', 1024, 65535);
  let identity_file = String(raw.identity_file || '').trim();
  if (identity_file) {
    if (identity_file.startsWith('-')) throw new Error('私钥路径不能以 - 开头');
    if (/^~(?:[\\/]|$)/.test(identity_file)) identity_file = join(homedir(), identity_file.slice(1));
    identity_file = await realpath(identity_file);
    if (!(await fileInfo(identity_file))?.isFile()) throw new Error('指定的 SSH 私钥文件不存在');
  }
  return { host, ssh_port, user, remote_host, remote_port, local_port, identity_file };
}

function portOpen(port) {
  return new Promise((resolve) => {
    const socket = createConnection({ host: '127.0.0.1', port });
    function finish(open) {
      socket.destroy();
      resolve(open);
    }
    socket.setTimeout(250, () => finish(false));
    socket.once('error', () => finish(false));
    socket.once('connect', () => finish(true));
  });
}

async function startProcess(executable, args, log) {
  const output = await open(log, 'w');
  try {
    const child = spawn(executable, args, {
      windowsHide: true, env: processEnvironment(), stdio: ['ignore', output.fd, output.fd],
    });
    const started = once(child, 'spawn');
    child.on('error', () => {});
    await started;
    return child;
  } finally {
    await output.close();
  }
}

function exitCode(child) {
  if (child.exitCode !== null) return child.exitCode;
  return child.signalCode === null ? null : -(constants.signals[child.signalCode] ?? 1);
}

function running(job) {
  return Boolean(job && exitCode(job.child) === null);
}

async function waitForExit(child, timeout, message, cancel) {
  if (exitCode(child) !== null) return;
  const deadline = AbortSignal.timeout(timeout);
  const signal = cancel ? AbortSignal.any([deadline, cancel]) : deadline;
  try { await once(child, 'exit', { signal }); }
  catch (error) {
    cancel?.throwIfAborted();
    if (error.name === 'AbortError') throw new Error(message);
    throw error;
  }
}

async function readTail(log, limit) {
  const file = await open(log, 'r').catch((error) => {
    if (error.code !== 'ENOENT') throw error;
  });
  if (!file) return [];
  try {
    const { size } = await file.stat();
    if (!size) return [];
    const buffer = Buffer.alloc(Math.min(size, limit));
    const { bytesRead } = await file.read(buffer, 0, buffer.length, Math.max(0, size - limit));
    if (!bytesRead) return [];
    const lines = buffer.toString('utf8', 0, bytesRead).split(/\r\n|[\n\r\v\f\x1c-\x1e\x85\u2028\u2029]/);
    if (lines.at(-1) === '') lines.pop();
    return lines.slice(-8);
  } finally {
    await file.close();
  }
}

async function status(job, tailLimit) {
  if (!job) return { state: 'idle' };
  const code = exitCode(job.child);
  let state = 'running';
  if (code !== null) state = job.stopped ? 'stopped' : code === 0 ? 'exited' : 'failed';
  return { ...job.details, state, exit_code: code, log_tail: await readTail(job.details.log, tailLimit) };
}

async function wsl(args, { timeout = 10_000, signal } = {}) {
  const { stdout } = await execFileAsync(WSL, ['--exec', ...args], {
    windowsHide: true, env: processEnvironment(), encoding: 'utf8', timeout, signal,
  });
  return stdout.trim();
}

export class ModelServices {
  #model;
  #tunnel;
  #commands = Promise.resolve();
  #closing;
  #lifetime = new AbortController();
  #assetCommands = Promise.resolve();

  constructor(root, data) {
    this.root = resolve(root);
    this.jobs = resolve(data, 'model-jobs');
  }

  #enqueue(command) {
    const pending = this.#commands.then(() => {
      if (this.#closing) throw new Error('服务正在关闭');
      return command();
    });
    this.#commands = pending.catch(() => {});
    return pending;
  }

  async request(operation, fields = {}) {
    if (this.#closing) throw new Error('服务正在关闭');
    switch (operation) {
      case 'model_status': return status(this.#model, 8192);
      case 'model_install':
      case 'model_start': return this.#enqueue(() => this.#startModel(operation.slice(6), fields.model_dir, fields.launch_options));
      case 'model_stop': return this.#enqueue(() => this.#stopModel());
      case 'model_verify':
      case 'model_repair': {
        const { signal } = this.#lifetime;
        const pending = this.#assetCommands.then(() => {
          signal.throwIfAborted();
          return inspectAssets(fields.model_dir, fields.manifest || join(this.root, 'models', 'lumine2-checksums.sha256.json'), {
            repair: operation === 'model_repair', shard: fields.shard, signal,
          });
        });
        this.#assetCommands = pending.catch(() => {});
        return pending;
      }
      case 'tunnel_status': return status(this.#tunnel, 4096);
      case 'tunnel_start': return this.#enqueue(() => this.#startTunnel(fields.ssh || {}));
      case 'tunnel_stop': return this.#enqueue(() => this.#stopTunnel());
      default: throw new Error(`不支持的模型操作：${operation}`);
    }
  }

  async #startModel(phase, modelDir, options) {
    if (running(this.#model)) throw new Error('已有由工作台启动的模型进程');
    let server = join(this.root, 'vendor', 'Lumine2', 'server');
    if (process.env.LUMINE_CLIENT_ROOT) server = resolve(dirname(process.env.LUMINE_CLIENT_ROOT), 'server');
    else if (!(await fileInfo(server))?.isDirectory()) server = join(this.root, '..', 'Lumine2', 'server');
    if (!(await fileInfo(join(server, 'install.sh')))?.isFile() || !(await fileInfo(join(server, 'start.sh')))?.isFile()) {
      throw new Error('请先配置官方 Lumine 服务端目录');
    }
    const model = await realpath(modelDir);
    if (!(await fileInfo(join(model, 'config.json')))?.isFile()) throw new Error('模型目录缺少 config.json');
    const launch = normalizeLaunchOptions(options);
    await mkdir(this.jobs, { recursive: true });
    const token = randomUUID().replaceAll('-', '');
    const pidFile = join(this.jobs, `job-${token}.pid`);
    const log = join(this.jobs, `job-${token}.log`);
    const { signal } = this.#lifetime;
    const pidPath = await wsl(['wslpath', '-a', pidFile], { signal });
    const linuxServer = await wsl(['wslpath', '-a', server], { signal });
    const linuxModel = await wsl(['wslpath', '-a', model], { signal });
    signal.throwIfAborted();
    const child = await startProcess(WSL, [
      '--exec', 'setsid', '--fork', '--wait', 'env', `LUMINE_STUDIO_JOB=${token}`, 'bash', '-c', START_SCRIPT,
      'studio', pidPath, phase, linuxServer, linuxModel,
      String(launch.port), String(launch.max_len), launch.kv_cache_dtype, launch.mode,
      String(launch.action_window_frames), String(launch.reasoning_history_rounds), String(launch.force_thinking_steps),
      String(launch.reasoning_temperature), String(launch.reasoning_top_p), String(launch.action_temperature),
      String(launch.action_top_p), String(launch.idle_reset_secs),
    ], log);
    this.#model = { child, pidFile, token, stopped: false, details: {
      phase, log, model_dir: model, endpoint: `http://127.0.0.1:${launch.port}`, launch_options: launch,
    } };
    return status(this.#model, 8192);
  }

  async #signalModel(job, options) {
    const pid = await readFile(job.pidFile, 'ascii').then((value) => value.trim()).catch((error) => {
      if (error.code === 'ENOENT') throw new Error('正在启动，尚未获得 WSL 进程标识');
      throw error;
    });
    if (!/^[1-9][0-9]*$/.test(pid)) throw new Error('无效的 WSL 进程标识');
    await wsl(['bash', '-c', STOP_SCRIPT, 'studio', pid, job.token], options);
  }

  async #stopModel(closing = false) {
    const job = this.#model;
    if (!running(job)) throw new Error('当前没有可停止的工作台模型进程，已运行的外部服务由其所有者管理');
    const signal = closing ? undefined : this.#lifetime.signal;
    await this.#signalModel(job, { timeout: closing ? 2500 : 10_000, signal });
    await waitForExit(job.child, closing ? 1500 : 15_000, '等待 WSL 模型进程退出超时', signal);
    job.stopped = true;
    await unlink(job.pidFile).catch((error) => { if (error.code !== 'ENOENT') throw error; });
    return status(job, 8192);
  }

  async #startTunnel(raw) {
    if (running(this.#tunnel)) throw new Error('已有由工作台托管的 SSH 隧道正在运行，请先断开');
    const config = await normalizeSshConfig(raw);
    if (await portOpen(config.local_port)) throw new Error(`SSH 隧道建立失败：本地端口 ${config.local_port} 已被占用`);
    await mkdir(this.jobs, { recursive: true });
    const log = join(this.jobs, `tunnel-${randomUUID().replaceAll('-', '')}.log`);
    const remote = isIP(config.remote_host) === 6 ? `[${config.remote_host}]` : config.remote_host;
    const address = `${config.user}@${config.host}`;
    const forward = ['-L', `127.0.0.1:${config.local_port}:${remote}:${config.remote_port}`, '-p', String(config.ssh_port)];
    const args = [
      '-N', '-o', 'ExitOnForwardFailure=yes', '-o', 'ServerAliveInterval=15', '-o', 'ServerAliveCountMax=3',
      '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=10', '-o', 'StrictHostKeyChecking=accept-new', ...forward,
    ];
    const manual = ['ssh', '-N', ...forward];
    if (config.identity_file) {
      args.push('-i', config.identity_file);
      manual.push('-i', `"${config.identity_file}"`);
    }
    const { signal } = this.#lifetime;
    signal.throwIfAborted();
    const child = await startProcess(process.platform === 'win32' ? 'ssh.exe' : 'ssh', [...args, '--', address], log).catch((error) => {
      if (error.code === 'ENOENT') throw new Error('本机未找到 ssh.exe（请启用 Windows OpenSSH 客户端）');
      throw error;
    });
    const job = { child, stopped: false, details: {
      log, config, endpoint: `http://127.0.0.1:${config.local_port}`, manual_command: [...manual, address].join(' '),
    } };
    this.#tunnel = job;
    const deadline = performance.now() + 4_000;
    while (performance.now() < deadline) {
      if (!running(job)) {
        const { exit_code: code, log_tail: tail } = await status(job, 4096);
        const hint = '（如果云主机使用密码登录而非免密私钥，请复制 SSH 命令到本机终端执行一次）';
        throw new Error(`SSH 隧道建立失败（退出码 ${code}）：${tail.join(' | ') || '连接被拒绝'}${hint}`);
      }
      if (await portOpen(config.local_port)) break;
      await delay(150, undefined, { signal });
    }
    return status(job, 4096);
  }

  async #stopTunnel() {
    const job = this.#tunnel;
    if (!running(job)) throw new Error('当前没有正在运行的工作台 SSH 隧道');
    job.stopped = true;
    job.child.kill();
    try { await waitForExit(job.child, 5_000, '等待 SSH 隧道退出超时'); }
    catch {
      job.child.kill('SIGKILL');
      await waitForExit(job.child, 3_000, '等待 SSH 隧道退出超时');
    }
    return status(job, 4096);
  }

  async #shutdownModel() {
    const job = this.#model;
    if (!running(job)) return;
    try {
      // WSL writes the PID after the launcher starts. Give a just-started job time to publish it.
      const deadline = performance.now() + 1500;
      while (running(job) && performance.now() < deadline && !(await fileInfo(job.pidFile))?.size) await delay(50);
      if (running(job)) await this.#stopModel(true);
    } catch {
      if (!running(job)) return;
      job.child.kill('SIGKILL');
      await waitForExit(job.child, 1000, '等待 WSL 模型进程退出超时');
    }
  }

  close() {
    if (!this.#closing) {
      this.#lifetime.abort();
      this.#closing = this.#commands.then(() => Promise.allSettled([
        this.#shutdownModel(),
        running(this.#tunnel) ? this.#stopTunnel() : undefined,
        this.#assetCommands,
      ])).then(() => undefined);
    }
    return this.#closing;
  }
}
