import { EventEmitter } from 'node:events';
import { randomUUID } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { basename, join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { AgentRun, EventType, redact } from './ag-ui.mjs';
import { StudioLogger } from './logger.mjs';
import { localMedia, SESSION_ID, sessionFile, sessionFrame } from './media.mjs';
import { Worker } from './worker.mjs';

const ZERO = { keys: [], dx: 0, dy: 0, wheel: 0, accepted: false };
const TOOLS = { observe_game: 'observe_game', execute_subgoal: 'execute_subgoal', stop_execution: 'stop_execution', request_handoff: 'request_handoff' };
const CONTROLLED = new Set(['set_autonomy', 'resolve_approval', 'focus_pause', 'resume', 'planner_config', 'finish_session', 'clear_logs']);
const QUIET_OPS = new Set(['state', 'get_logs', 'get_goal_status']);
export const CALLERS = new Set(['cli', 'mcp', 'browser']);

export class ControlError extends Error {
  constructor(code, message, status = 400) {
    super(message);
    this.code = code;
    this.status = status;
  }
}

function text(value, name, limit = 4096) {
  if (typeof value !== 'string' || !value.trim() || value.length > limit) throw new ControlError('invalid_argument', `${name} 无效`);
  return value;
}

function optional(value, name, limit) {
  return value === undefined ? undefined : text(value, name, limit);
}

function sessionId(value) {
  if (typeof value !== 'string' || !SESSION_ID.test(value)) throw new ControlError('invalid_argument', '会话标识无效');
  return value.toLowerCase();
}

function denied(message) {
  return new ControlError('input_not_authorized', message, 403);
}

const DEFAULT_LAUNCH_OPTIONS = Object.freeze({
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
});

function intOption(value, name, min, max) {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max) {
    throw new ControlError('invalid_argument', `启动参数 ${name} 必须是 ${min}..${max} 之间的整数`);
  }
  return value;
}

function floatOption(value, name, min, max) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < min || value > max) {
    throw new ControlError('invalid_argument', `启动参数 ${name} 必须在 ${min}..${max} 之间`);
  }
  return Math.round(value * 10000) / 10000;
}

function normalizeLaunchOptions(raw, base = DEFAULT_LAUNCH_OPTIONS) {
  if (raw === undefined || raw === null) return { ...base };
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    throw new ControlError('invalid_argument', 'launch_options 必须是对象');
  }
  const merged = { ...base };
  for (const key of Object.keys(DEFAULT_LAUNCH_OPTIONS)) {
    if (raw[key] !== undefined && raw[key] !== null) merged[key] = raw[key];
  }
  if (merged.mode !== 'reasoning' && merged.mode !== 'instant') {
    throw new ControlError('invalid_argument', '启动模式 mode 只能是 reasoning 或 instant');
  }
  if (merged.kv_cache_dtype !== 'fp8' && merged.kv_cache_dtype !== 'bf16') {
    throw new ControlError('invalid_argument', 'KV 缓存类型 kv_cache_dtype 只能是 fp8 或 bf16');
  }
  return {
    mode: merged.mode,
    port: intOption(merged.port, 'port', 1024, 65535),
    max_len: intOption(merged.max_len, 'max_len', 8192, 131072),
    kv_cache_dtype: merged.kv_cache_dtype,
    action_window_frames: intOption(merged.action_window_frames, 'action_window_frames', 15, 300),
    reasoning_history_rounds: intOption(merged.reasoning_history_rounds, 'reasoning_history_rounds', 0, 64),
    force_thinking_steps: intOption(merged.force_thinking_steps, 'force_thinking_steps', -1, 600),
    reasoning_temperature: floatOption(merged.reasoning_temperature, 'reasoning_temperature', 0.05, 2.0),
    reasoning_top_p: floatOption(merged.reasoning_top_p, 'reasoning_top_p', 0.05, 1.0),
    action_temperature: floatOption(merged.action_temperature, 'action_temperature', 0.05, 2.0),
    action_top_p: floatOption(merged.action_top_p, 'action_top_p', 0.05, 1.0),
    idle_reset_secs: intOption(merged.idle_reset_secs, 'idle_reset_secs', 30, 86400),
  };
}

const BLOCKED_METADATA_HOSTS = new Set(['169.254.169.254', '169.254.170.2', 'fd00:ec2::254', 'metadata.google.internal']);
const SSH_HOST_RE = /^[A-Za-z0-9][A-Za-z0-9._:\-\[\]]{0,252}$/;
const SSH_USER_RE = /^[A-Za-z0-9_][A-Za-z0-9._\-]{0,63}$/;

const DEFAULT_SSH_CONFIG = Object.freeze({
  host: '',
  ssh_port: 22,
  user: 'root',
  remote_host: '127.0.0.1',
  remote_port: 8000,
  local_port: 8000,
  identity_file: '',
});

function normalizeEndpoint(raw, port = 8000) {
  const candidate = typeof raw === 'string' && raw.trim() ? raw.trim() : `http://127.0.0.1:${port}`;
  let parsed;
  try { parsed = new URL(candidate); }
  catch { throw new ControlError('invalid_argument', '服务地址格式无效'); }
  if ((parsed.protocol !== 'http:' && parsed.protocol !== 'https:') || !parsed.hostname
      || parsed.username || parsed.password || parsed.search || parsed.hash) {
    throw new ControlError('invalid_argument', '服务地址只支持不含凭据或查询参数的 http:// / https:// 地址');
  }
  const host = parsed.hostname.toLowerCase();
  if (BLOCKED_METADATA_HOSTS.has(host) || host.startsWith('169.254.')) {
    throw new ControlError('invalid_argument', '拒绝访问云实例元数据或链路本地地址');
  }
  const cleanPath = parsed.pathname.replace(/\/+$/, '');
  if (cleanPath.split('/').includes('..')) {
    throw new ControlError('invalid_argument', '服务地址路径无效');
  }
  return `${parsed.protocol}//${parsed.host}${cleanPath}`;
}

function normalizeSshConfig(raw, base = DEFAULT_SSH_CONFIG, requireHost = false) {
  if (raw === undefined || raw === null) return { ...base };
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    throw new ControlError('invalid_argument', 'ssh_config 必须是对象');
  }
  const merged = { ...base };
  for (const key of Object.keys(DEFAULT_SSH_CONFIG)) {
    if (raw[key] !== undefined && raw[key] !== null) merged[key] = raw[key];
  }
  const host = typeof merged.host === 'string' ? merged.host.trim() : '';
  if (host && !SSH_HOST_RE.test(host)) throw new ControlError('invalid_argument', 'SSH 主机地址无效');
  if (requireHost && !host) throw new ControlError('invalid_argument', '请填写远端 SSH 主机地址');
  const user = typeof merged.user === 'string' && merged.user.trim() ? merged.user.trim() : 'root';
  if (!SSH_USER_RE.test(user)) throw new ControlError('invalid_argument', 'SSH 用户名格式无效');
  const remote_host = typeof merged.remote_host === 'string' && merged.remote_host.trim() ? merged.remote_host.trim() : '127.0.0.1';
  if (!SSH_HOST_RE.test(remote_host)) throw new ControlError('invalid_argument', '远端转发目标地址无效');
  const identity_file = typeof merged.identity_file === 'string' ? merged.identity_file.trim().slice(0, 4096) : '';
  if (identity_file.startsWith('-')) throw new ControlError('invalid_argument', '私钥路径无效');
  return {
    host,
    ssh_port: intOption(merged.ssh_port, 'ssh_port', 1, 65535),
    user,
    remote_host,
    remote_port: intOption(merged.remote_port, 'remote_port', 1, 65535),
    local_port: intOption(merged.local_port, 'local_port', 1024, 65535),
    identity_file,
  };
}

function normalizeSavedRemotes(raw) {
  if (!Array.isArray(raw)) throw new ControlError('invalid_argument', 'saved_remotes 必须是数组');
  if (raw.length > 24) throw new ControlError('invalid_argument', '最多保存 24 个远端 GPU 配置');
  const list = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const mode = item.mode === 'ssh' ? 'ssh' : 'direct';
    const label = typeof item.label === 'string' && item.label.trim() ? item.label.trim().slice(0, 80) : `远端 GPU ${list.length + 1}`;
    const id = typeof item.id === 'string' && item.id.trim() ? item.id.trim().slice(0, 64) : `remote-${list.length + 1}`;
    if (mode === 'ssh') {
      const ssh = normalizeSshConfig(item.ssh, DEFAULT_SSH_CONFIG, true);
      list.push({ id, label, mode: 'ssh', endpoint: `http://127.0.0.1:${ssh.local_port}`, ssh });
    } else {
      const endpoint = normalizeEndpoint(item.endpoint, 8000);
      list.push({ id, label, mode: 'direct', endpoint });
    }
  }
  return list;
}

function normalizeSavedModels(raw) {
  if (!Array.isArray(raw)) throw new ControlError('invalid_argument', 'saved_models 必须是数组');
  if (raw.length > 24) throw new ControlError('invalid_argument', '最多保存 24 个本地模型条目');
  const seen = new Set();
  const list = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const path = text(item.path, 'saved_models.path', 4096).trim();
    const key = path.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    const label = typeof item.label === 'string' && item.label.trim() ? item.label.trim().slice(0, 80) : basename(path) || path;
    const id = typeof item.id === 'string' && item.id.trim() ? item.id.trim().slice(0, 64) : `model-${list.length + 1}`;
    list.push({ id, label, path });
  }
  return list;
}

function discoverDefaultModel(root) {
  const candidates = [process.env.LUMINE_MODEL_DIR, resolve(root, '..', 'Lumine2-model')].filter(Boolean);
  for (const candidate of candidates) {
    try {
      const full = resolve(candidate);
      if (existsSync(join(full, 'config.json'))) return full;
    } catch { /* ignore invalid candidate */ }
  }
  return '';
}

function readSettings(path, root) {
  const detected = discoverDefaultModel(root);
  const fallbackSaved = detected ? [{ id: 'lumine2-local', label: basename(detected) || 'Lumine 2 本地权重', path: detected }] : [];
  try {
    const settings = JSON.parse(readFileSync(path, 'utf8'));
    let launch_options = { ...DEFAULT_LAUNCH_OPTIONS };
    try { launch_options = normalizeLaunchOptions(settings.launch_options); } catch { /* fall back to defaults */ }
    let saved_models = fallbackSaved;
    if (Array.isArray(settings.saved_models)) {
      try { saved_models = normalizeSavedModels(settings.saved_models); } catch { saved_models = fallbackSaved; }
    }
    const active_model_dir = typeof settings.active_model_dir === 'string' && settings.active_model_dir.trim()
      ? settings.active_model_dir.trim()
      : (saved_models[0]?.path ?? detected);
    let endpoint = `http://127.0.0.1:${launch_options.port}`;
    if (typeof settings.endpoint === 'string' && settings.endpoint.trim()) {
      try { endpoint = normalizeEndpoint(settings.endpoint, launch_options.port); } catch { /* use derived */ }
    }
    const backend = settings.backend === 'remote' ? 'remote' : 'local';
    let ssh_config = { ...DEFAULT_SSH_CONFIG };
    try { ssh_config = normalizeSshConfig(settings.ssh_config); } catch { /* use defaults */ }
    let saved_remotes = [];
    if (Array.isArray(settings.saved_remotes)) {
      try { saved_remotes = normalizeSavedRemotes(settings.saved_remotes); } catch { saved_remotes = []; }
    }
    const remote_api_token = typeof settings.remote_api_token === 'string' ? settings.remote_api_token : '';
    return {
      preset: settings.preset ?? null,
      provider: typeof settings.provider === 'string' ? settings.provider : '',
      model: typeof settings.model === 'string' ? settings.model : '',
      backend,
      active_model_dir,
      saved_models,
      saved_remotes,
      launch_options,
      ssh_config,
      endpoint,
      remote_api_token,
    };
  } catch {
    return {
      preset: null,
      provider: '',
      model: '',
      backend: 'local',
      active_model_dir: detected,
      saved_models: fallbackSaved,
      saved_remotes: [],
      launch_options: { ...DEFAULT_LAUNCH_OPTIONS },
      ssh_config: { ...DEFAULT_SSH_CONFIG },
      endpoint: `http://127.0.0.1:${DEFAULT_LAUNCH_OPTIONS.port}`,
      remote_api_token: '',
    };
  }
}

export class Kernel extends EventEmitter {
  #epoch = 0;
  #origin = performance.now();
  #binding;
  #approval;
  #authority;
  #activeRun;
  #plannerBinding;
  #transition;
  #closing = false;
  #previewTimer;
  #execution;

  constructor(root, data) {
    super();
    mkdirSync(data, { recursive: true });
    this.data = data;
    this.logger = new StudioLogger(data);
    this.settingsPath = join(data, 'control-settings.json');
    this.settings = readSettings(this.settingsPath, root);
    this.logger.write('info', 'control', '控制内核已启动', {
      backend: this.settings.backend,
      endpoint: this.settings.endpoint,
      log_path: this.logger.path,
    });
    this.session = new Worker(root, data, 'session');
    this.planner = new Worker(root, data, 'planner');
    this.state = {
      owner: 'player', autonomy: 'approve', target: null, session_id: null, preset: this.settings.preset,
      preview: null, telemetry: ZERO, sash: null, approval: null, agent: { status: 'idle' }, timeline: [], last_decision: null, allow_external: false,
      planner: { provider: this.settings.provider, model: this.settings.model },
      model_config: this.#modelConfigSnapshot(),
      model_runtime: { state: 'idle' },
      tunnel_runtime: { state: 'idle' },
    };
    this.session.on('record', (record) => this.#onSession(record));
    this.session.on('offline', () => {
      if (!this.#closing) this.#onSessionOffline();
    });
    this.planner.on('record', (record) => this.#onPlanner(record));
    this.planner.on('offline', () => { this.#plannerBinding = undefined; });
  }

  snapshot() { return { type: EventType.STATE_SNAPSHOT, snapshot: this.state, timestamp: Date.now() }; }

  #change(values) {
    const delta = [];
    for (const [key, value] of Object.entries(values)) {
      if (Object.is(this.state[key], value)) continue;
      this.state[key] = value;
      delta.push({ op: 'replace', path: `/${key}`, value });
    }
    if (delta.length) this.emit('event', { type: EventType.STATE_DELTA, delta, timestamp: Date.now() });
  }

  #saveSettings() {
    const temporary = `${this.settingsPath}.new`;
    writeFileSync(temporary, `${JSON.stringify(this.settings, null, 2)}\n`, { mode: 0o600 });
    renameSync(temporary, this.settingsPath);
  }

  #timeline(lane, record) {
    const { type, name, instruction, reason, text: goal, title = reason ?? instruction ?? goal ?? name ?? type } = record;
    const item = redact({ id: randomUUID(), title, elapsed: (performance.now() - this.#origin) / 1000, lane, ...record });
    this.#change({ timeline: [...this.state.timeline.slice(-255), item] });
    if (this.state.session_id) this.#append(this.state.session_id, 'control-events.jsonl', item);
  }

  #append(id, file, item) {
    const directory = id ? join(this.data, 'sessions', id) : this.data;
    try { appendFileSync(join(directory, file), `${JSON.stringify(item)}\n`, { mode: 0o600 }); }
    catch {
      if ((this.#authority || this.#execution) && !this.#closing) void this.stop('写入会话审计失败').catch(() => {});
    }
  }

  #audit(operation, caller, code, args) {
    const item = { type: 'call', timestamp: new Date().toISOString(), caller, operation, status: code,
      session_id: this.state.session_id ?? (typeof args.session_id === 'string' && SESSION_ID.test(args.session_id) ? args.session_id : null) };
    this.#append(null, 'control-audit.jsonl', item);
    if (item.session_id) this.#append(item.session_id, 'control-audit.jsonl', item);
  }

  #onSessionOffline() {
    this.logger.write('warn', 'session', 'Windows 会话执行进程已离线');
    this.#invalidate('Windows 执行端已退出', { cancelRun: true });
    this.#binding = undefined;
    this.#plannerBinding = undefined;
    this.#change({ target: null, session_id: null, preview: null, telemetry: ZERO, sash: null, last_decision: null });
  }

  #onSession(record) {
    if (record.type === 'error' && record.error) {
      this.logger.write('error', 'session', String(record.error));
    }
    if (record.session_id === this.state.session_id) {
      if (record.type === 'frame') {
        const { elapsed, frame_id, file, width, height } = record;
        this.#change({ preview: { elapsed, frame_id, width, height, url: localMedia(record.session_id, file) } });
        if (this.#previewTimer) this.#previewTimer.refresh();
        else this.#previewTimer = setTimeout(() => {
          this.#previewTimer = undefined;
          this.#change({ preview: null });
        }, 2200).unref();
      } else if (record.type === 'telemetry') {
        const { held, keys, dx, dy, wheel, accepted, slice, elapsed, input_sent, request_id } = record;
        this.#change({ telemetry: { keys: held ?? keys ?? [], dx, dy, wheel, accepted, slice, elapsed, input_sent, request_id },
          ...(record.sash === undefined ? {} : { sash: record.sash }) });
      } else if (record.type === 'sash') this.#change({ sash: record.sash ?? null });
      else if (record.type === 'grant' && ['expired', 'revoked'].includes(record.state) && (this.#authority || this.#execution)) {
        this.#invalidate(record.reason, { cancelRun: true });
      } else if (record.type === 'handoff') {
        if (record.granted && this.#authority) this.#change({ owner: 'agent' });
        this.#timeline('control', { ...record, owner: this.state.owner });
      }
    }
    const result = record.type === 'result' && record.result;
    if (result?.request_id && result.submission_session_id === this.state.session_id) {
      const decision = this.#decision(this.state.session_id, result);
      this.#change({ last_decision: decision, ...(result.sash === undefined ? {} : { sash: result.sash }) });
      const { request_id, frame, frame_url, elapsed, duration, instruction, error, input_sent } = decision;
      this.#timeline('model', { type: 'decision', request_id, frame, frame_url, elapsed, duration, instruction, error, input_sent });
    }
  }

  #onPlanner(record) {
    const run = this.#activeRun;
    if (!run || run.cancelled) return;
    if (record.type === 'delta') run.events.delta(record.text);
    else if (record.type === 'thinking' || record.type === 'thinking_delta') run.events.delta(record.text ?? record.delta, true);
    else if (record.type === 'tool') void this.#tool(run, record);
  }


  #dismissApproval(approved, id) {
    const gate = this.#approval;
    if (!gate || (id && gate.data.id !== id)) return false;
    this.#approval = undefined;
    clearTimeout(gate.timer);
    this.#change({ approval: null });
    gate.resolve(approved);
    return true;
  }

  #invalidate(reason, { cancelRun = false, owner, keepApproval = false } = {}) {
    ++this.#epoch;
    this.#authority = undefined;
    this.#execution = undefined;
    if (!keepApproval) this.#dismissApproval(false);
    if (cancelRun && this.#activeRun && !this.#activeRun.cancelled) {
      this.#activeRun.cancelled = true;
      this.#change({ agent: { ...this.state.agent, status: 'cancelled' } });
      void this.planner.request('cancel', {}, 15_000).catch(() => {});
    }
    const next = owner ?? (this.state.autonomy === 'advise' ? 'advise' : 'player');
    this.#change({ owner: next, telemetry: ZERO, allow_external: false });
  }

  async stop(reason, { cancelRun = true, owner, keepApproval = false, caller = 'system' } = {}) {
    this.#invalidate(reason, { cancelRun, owner, keepApproval });
    const stopped = await this.session.request('stop', { reason, caller }, 5000);
    this.#timeline('control', { type: 'stop', owner: this.state.owner, reason, released: stopped?.released, caller });
    return stopped;
  }

  disconnected(caller) {
    if (this.#authority || this.#execution || this.#approval) void this.stop('控制客户端已断开', { caller }).catch(() => {});
  }

  #sessionMatch(requested) {
    if (requested !== undefined && sessionId(requested) !== this.state.session_id) throw new ControlError('stale_session', '当前会话与请求不符', 409);
    if (!this.state.session_id || !this.#binding) throw new ControlError('no_session', '请先附加游戏窗口', 409);
    return this.state.session_id;
  }

  async #loadPreset(args) {
    const extensionId = text(args.extension_id, 'extension_id', 64);
    const profileId = text(args.profile_id, 'profile_id', 64);
    const { extensions } = await this.session.request('library');
    const extension = extensions.find((item) => item.extension_id === extensionId);
    const profile = extension?.profiles.find((item) => item.profile_id === profileId);
    if (!profile) throw new ControlError('preset_not_found', '找不到游戏预设', 404);
    return { extension, profile };
  }

  #presetFields(binding) {
    return { extension_id: binding.extension.extension_id, profile_id: binding.profile.profile_id };
  }

  #persistPreset(binding) {
    const preset = this.#presetFields(binding);
    this.settings.preset = preset;
    this.#saveSettings();
    this.#change({ preset });
  }

  async #rebind(action, caller) {
    if (this.#transition) throw new ControlError('busy', '正在切换游戏会话', 409);
    const transition = Symbol();
    this.#transition = transition;
    try {
      await this.stop('切换游戏会话', { caller });
      const previous = this.state.target;
      const { binding, hwnd, keep = false } = await action(previous);
      if (keep) return { target: previous, session_id: this.state.session_id };
      if (previous) await this.session.request('finish', { caller }, 240_000);
      this.#binding = undefined;
      this.#plannerBinding = undefined;
      this.#change({ target: null, session_id: null, preview: null, telemetry: ZERO, sash: null, timeline: [], last_decision: null });
      if (!binding) return { finished: true };
      this.#persistPreset(binding);
      if (!hwnd) return { preset: this.state.preset, target: null, session_id: null };
      this.#origin = performance.now();
      const attached = await this.session.request('attach', { ...this.#presetFields(binding), hwnd, caller }, 30_000);
      this.#binding = binding;
      this.#change({ target: attached.target, session_id: attached.session_id });
      this.#timeline('control', { type: 'attached', owner: this.state.owner, title: attached.target.title, caller });
      return attached;
    } finally {
      if (this.#transition === transition) this.#transition = undefined;
    }
  }

  async #setAutonomy(args, caller) {
    const { mode, allow_external: external = false } = args;
    if (!['advise', 'approve', 'delegate'].includes(mode) || typeof external !== 'boolean') throw new ControlError('invalid_argument', '自主权挡位无效');
    if (mode === 'delegate') this.#sessionMatch();
    const epoch = this.#epoch + 1;
    this.#change({ autonomy: mode });
    await this.stop('玩家变更自主权挡位', { caller, cancelRun: false });
    if (mode !== 'delegate') return this.state;
    if (epoch !== this.#epoch || this.#transition) throw denied('授权请求已取消');
    const authority = { epoch, session: this.#sessionMatch(), external };
    this.#authority = authority;
    try {
      await this.session.request('grant', { session_id: authority.session, mode: 'delegate', duration_ms: 30 * 60_000, caller });
      if (authority !== this.#authority) throw denied('授权请求已取消');
      this.#change({ allow_external: external });
    } catch (error) {
      if (authority === this.#authority) await this.stop('授权失败', { caller, cancelRun: false });
      throw error;
    }
    return this.state;
  }

  async #waitForGrant(epoch, id, signal) {
    const deadline = Date.now() + 9500;
    do {
      if (this.#epoch !== epoch || signal?.aborted || this.state.session_id !== id) throw denied('操作授权已作废');
      const status = await this.session.request('status', { session_id: id }, 1500);
      if (this.#epoch !== epoch || signal?.aborted) throw denied('操作授权已作废');
      if (status.granted && status.focused && status.session_id === id) return;
      if (!status.grant_pending && !status.granted) break;
      await delay(60, undefined, { signal });
    } while (Date.now() < deadline);
    throw denied('请将已绑定的游戏切回前台，并重新授权');
  }

  async #execute(args, caller, signal, oneShot = false) {
    if (this.state.autonomy === 'advise') throw denied('仅建议挡位禁止发送键鼠');
    if (!oneShot && (this.state.autonomy !== 'delegate' || !this.#authority || (!['pi', 'ui'].includes(caller) && !this.#authority.external))) {
      throw denied('玩家未在可信工作台授予此调用方执行权限');
    }
    if (this.#transition || this.#execution) throw new ControlError('busy', '另一个执行请求仍在处理', 409);
    const instruction = text(args.instruction, 'instruction', 2000);
    const id = this.#sessionMatch(args.session_id);
    const epoch = this.#epoch;
    if (signal?.aborted || (oneShot && this.state.autonomy !== 'approve')) throw denied('操作授权已作废');
    const execution = { epoch, id, caller };
    this.#execution = execution;
    const onAbort = () => { if (this.#execution === execution) this.disconnected(caller); };
    signal?.addEventListener('abort', onAbort, { once: true });
    try {
      if (oneShot) await this.session.request('grant', { session_id: id, mode: 'once', duration_ms: 15_000, caller });
      await this.#waitForGrant(epoch, id, signal);
      this.#change({ owner: 'agent' });
      const result = await this.session.request('execute', { session_id: id, instruction, caller }, 105_000);
      return this.#decision(id, result);
    } catch (error) {
      if (execution === this.#execution) await this.stop('执行已中止', { cancelRun: false, caller }).catch(() => {});
      throw error;
    } finally {
      signal?.removeEventListener('abort', onAbort);
      if (execution === this.#execution) {
        this.#execution = undefined;
        if (oneShot) await this.stop('一次审批已用完', { cancelRun: false, caller }).catch(() => {});
      }
    }
  }

  #decision(id, decision) {
    return redact({ ...decision, frame_url: localMedia(id, decision.frame ?? decision.frame_url) });
  }

  async #replay(id) {
    const replay = await this.session.request('replay', { session_id: id }, 45_000);
    let control = [];
    try {
      const source = await readFile(join(this.data, 'sessions', id, 'control-events.jsonl'), 'utf8');
      control = source.trimEnd().split('\n').flatMap((line) => { try { return [JSON.parse(line)]; } catch { return []; } });
    } catch { /* Historical sessions can predate the Control service. */ }
    const merged = [];
    const byRequest = new Map();
    for (const raw of replay.decisions) {
      const decision = this.#decision(id, raw);
      if (decision.request_id) {
        const index = byRequest.get(decision.request_id);
        if (index !== undefined) {
          merged[index] = { ...merged[index], ...decision, frame: decision.frame ?? merged[index].frame, frame_url: decision.frame_url ?? merged[index].frame_url };
          continue;
        }
        byRequest.set(decision.request_id, merged.length);
      }
      merged.push(decision);
    }
    return { ...replay, video: localMedia(id, replay.video), poster: localMedia(id, replay.poster),
      segments: (replay.segments ?? []).map((segment) => ({ ...segment, url: localMedia(id, segment.url ?? segment.file) })),
      events: [...replay.events, ...control].sort((a, b) => a.elapsed - b.elapsed),
      decisions: merged,
    };
  }

  #modelConfigSnapshot() {
    return {
      backend: this.settings.backend,
      active_model_dir: this.settings.active_model_dir,
      saved_models: this.settings.saved_models,
      saved_remotes: this.settings.saved_remotes,
      launch_options: this.settings.launch_options,
      ssh_config: this.settings.ssh_config,
      endpoint: this.settings.endpoint,
      has_api_token: Boolean(this.settings.remote_api_token),
    };
  }

  #ensureSavedModel(modelDir) {
    const trimmed = modelDir.trim();
    if (!trimmed) return;
    if (this.settings.saved_models.some((item) => item.path.toLowerCase() === trimmed.toLowerCase())) return;
    if (this.settings.saved_models.length >= 24) return;
    this.settings.saved_models = [
      ...this.settings.saved_models,
      { id: `model-${randomUUID().slice(0, 8)}`, label: basename(trimmed) || trimmed, path: trimmed },
    ];
  }

  async #updateModelConfig(args, caller) {
    const hasChanges = args.backend !== undefined
      || args.active_model_dir !== undefined
      || args.saved_models !== undefined
      || args.saved_remotes !== undefined
      || args.launch_options !== undefined
      || args.ssh_config !== undefined
      || args.endpoint !== undefined
      || args.api_token !== undefined;
    if (!hasChanges) return this.#modelConfigSnapshot();

    let nextBackend = this.settings.backend;
    if (args.backend !== undefined) {
      if (args.backend !== 'local' && args.backend !== 'remote') {
        throw new ControlError('invalid_argument', 'backend 只能是 local 或 remote');
      }
      nextBackend = args.backend;
    }
    const nextLaunch = args.launch_options !== undefined
      ? normalizeLaunchOptions(args.launch_options, this.settings.launch_options)
      : this.settings.launch_options;
    const portChanged = nextLaunch.port !== this.settings.launch_options.port;
    const nextSaved = args.saved_models !== undefined
      ? normalizeSavedModels(args.saved_models)
      : this.settings.saved_models;
    const nextRemotes = args.saved_remotes !== undefined
      ? normalizeSavedRemotes(args.saved_remotes)
      : this.settings.saved_remotes;
    const nextSsh = args.ssh_config !== undefined
      ? normalizeSshConfig(args.ssh_config, this.settings.ssh_config)
      : this.settings.ssh_config;
    let nextActive = this.settings.active_model_dir;
    if (args.active_model_dir !== undefined) {
      if (args.active_model_dir === '' || args.active_model_dir === null) nextActive = '';
      else nextActive = text(args.active_model_dir, 'active_model_dir', 4096).trim();
    }
    const nextEndpoint = args.endpoint !== undefined
      ? normalizeEndpoint(args.endpoint, nextLaunch.port)
      : (portChanged && nextBackend === 'local' ? `http://127.0.0.1:${nextLaunch.port}` : this.settings.endpoint);
    let nextToken = this.settings.remote_api_token;
    if (args.api_token !== undefined) {
      if (args.api_token === '' || args.api_token === null) nextToken = '';
      else if (typeof args.api_token === 'string' && args.api_token.length <= 4096) nextToken = args.api_token.trim();
      else throw new ControlError('invalid_argument', 'api_token 无效');
    }

    const endpointChanged = nextEndpoint !== this.settings.endpoint || nextToken !== this.settings.remote_api_token;
    this.settings.backend = nextBackend;
    this.settings.launch_options = nextLaunch;
    this.settings.saved_models = nextSaved;
    this.settings.saved_remotes = nextRemotes;
    this.settings.ssh_config = nextSsh;
    this.settings.active_model_dir = nextActive;
    this.settings.endpoint = nextEndpoint;
    this.settings.remote_api_token = nextToken;
    if (nextActive) this.#ensureSavedModel(nextActive);
    this.#saveSettings();
    const snapshot = this.#modelConfigSnapshot();
    this.#change({ model_config: snapshot });
    if (endpointChanged) {
      try {
        await this.session.request('set_endpoint', { endpoint: nextEndpoint, api_token: nextToken, caller }, 7000);
      } catch { /* session will adopt on next health or attach */ }
    }
    return snapshot;
  }

  async #controlTunnel(args, caller) {
    if (args.action === 'status') {
      const status = await this.session.request('tunnel_status', { caller }, 10_000);
      this.#change({ tunnel_runtime: status });
      return status;
    }
    if (args.action === 'stop') {
      await this.stop('断开远端 SSH 隧道', { caller });
      const status = await this.session.request('tunnel_stop', { caller }, 15_000);
      this.#change({ tunnel_runtime: status });
      return status;
    }
    if (args.action !== 'start') {
      throw new ControlError('invalid_argument', '请指定 start、stop 或 status');
    }
    const ssh = normalizeSshConfig(args.ssh ?? this.settings.ssh_config, this.settings.ssh_config, true);
    const status = await this.session.request('tunnel_start', {
      ssh,
      api_token: this.settings.remote_api_token,
      caller,
    }, 30_000);
    await this.#updateModelConfig({
      backend: 'remote',
      ssh_config: ssh,
      endpoint: status.endpoint ?? `http://127.0.0.1:${ssh.local_port}`,
    }, caller);
    this.#change({ tunnel_runtime: status });
    return status;
  }

  async #controlServer(args, caller) {
    if (args.action === 'stop') {
      await this.stop('停止执行模型', { caller });
      const status = await this.session.request('model_stop', { caller }, 45_000);
      this.#change({ model_runtime: status });
      return status;
    }
    if (args.action !== 'start' && args.action !== 'restart') {
      throw new ControlError('invalid_argument', '请指定 start、stop 或 restart');
    }
    const rawDir = args.model_dir !== undefined ? text(args.model_dir, 'model_dir', 4096).trim() : this.settings.active_model_dir;
    if (!rawDir) throw new ControlError('invalid_argument', '请先选择或填写模型目录 model_dir');
    const launchOptions = args.launch_options !== undefined
      ? normalizeLaunchOptions(args.launch_options, this.settings.launch_options)
      : this.settings.launch_options;

    if (args.action === 'restart') {
      if (!existsSync(join(rawDir, 'config.json'))) {
        throw new ControlError('invalid_argument', '目标模型目录不存在或缺少 config.json，未停止当前运行中的服务');
      }
      await this.stop('切换执行模型并重启', { caller });
      try {
        await this.session.request('model_stop', { caller }, 45_000);
        await delay(250);
      } catch (error) {
        if (!/没有可停止的工作台模型进程/.test(String(error?.message ?? ''))) throw error;
      }
    }

    await this.#updateModelConfig({
      backend: 'local',
      active_model_dir: rawDir,
      launch_options: launchOptions,
      endpoint: `http://127.0.0.1:${launchOptions.port}`,
    }, caller);
    const status = await this.session.request('model_start', {
      model_dir: rawDir,
      launch_options: launchOptions,
      caller,
    });
    this.#change({ model_runtime: status });
    return status;
  }

  async #configure(args) {
    if (args.provider === undefined && args.model === undefined) return { provider: this.settings.provider, model: this.settings.model };
    if (this.#activeRun) throw new ControlError('busy', '请先取消当前 Pi 目标', 409);
    const candidate = { provider: text(args.provider, 'provider', 120), model: text(args.model, 'model', 220) };
    const config = await this.planner.request('open', { ...candidate, session_id: this.state.session_id ?? 'configuration', pi_prompt: this.#binding?.profile.pi_prompt });
    Object.assign(this.settings, candidate);
    this.#saveSettings();
    this.#plannerBinding = this.state.session_id;
    this.#change({
      planner: {
        provider: candidate.provider,
        model: candidate.model,
        image: Boolean(config?.image),
        source: config?.source,
      },
    });
    this.logger.write('info', 'planner', `已切换规划模型为 ${candidate.provider}/${candidate.model}`, {
      image: Boolean(config?.image),
      thinking: Boolean(config?.thinking),
      source: config?.source ?? 'pi',
    });
    return config;
  }

  #delegate(args, caller) {
    const id = this.#sessionMatch(args.session_id);
    if (this.#activeRun || this.#transition) throw new ControlError('busy', '请先取消当前 Pi 目标', 409);
    const goal = text(args.text, 'text', 16_000);
    const runId = optional(args.run_id, 'run_id', 150) ?? randomUUID();
    const events = new AgentRun((event) => this.emit('event', event), optional(args.thread_id, 'thread_id', 150) ?? id, runId);
    const run = { events, id, caller, cancelled: false };
    this.#activeRun = run;
    this.#change({ agent: { run_id: runId, status: 'running', goal: redact(goal), caller } });
    events.start();
    if (caller !== 'ui') events.send(EventType.CUSTOM, { name: 'external-prompt', value: { caller, text: redact(goal) } });
    this.#timeline('plan', { type: 'goal', run_id: runId, text: goal, caller });
    void this.#runPrompt(run, goal);
    return { run_id: runId, thread_id: events.threadId };
  }

  async #runPrompt(run, text) {
    let result;
    let error;
    try {
      if (this.#plannerBinding !== run.id) {
        const opened = await this.planner.request('open', { session_id: run.id, pi_prompt: this.#binding.profile.pi_prompt,
          provider: this.settings.provider, model: this.settings.model });
        this.#plannerBinding = run.id;
        if (opened?.provider && opened?.model) {
          this.#change({
            planner: {
              provider: opened.provider,
              model: opened.model,
              image: Boolean(opened.image),
              source: opened.source,
            },
          });
          this.logger.write('info', 'planner', `规划会话已连接 ${opened.provider}/${opened.model}`, {
            image: Boolean(opened.image),
            thinking: Boolean(opened.thinking),
            source: opened.source ?? 'pi',
          });
        }
      }
      if (!run.cancelled) result = await this.planner.request('prompt', { text }, 12 * 60_000);
    } catch (failure) {
      if (!run.cancelled) {
        error = 'Pi 请求失败。请检查已配置的 Provider、模型和本机凭据。';
        this.logger.write('error', 'planner', `Pi 对话执行失败：${failure?.message ?? error}`);
      }
    } finally {
      this.#dismissApproval(false);
      this.#activeRun = undefined;
      const status = run.cancelled ? 'cancelled' : error ? 'error' : 'completed';
      this.#change({ agent: { ...this.state.agent, status, ...(error ? { error } : {}) } });
      run.events.finish({ ...result, error, cancelled: run.cancelled });
    }
  }

  #ask(run, toolId, instruction) {
    if (this.#approval) throw new ControlError('busy', '已有待处理的执行审批', 409);
    const data = { id: toolId, instruction: redact(instruction), run_id: run.events.runId };
    const { promise, resolve } = Promise.withResolvers();
    const timer = setTimeout(() => this.#dismissApproval(false, toolId), 120_000);
    this.#approval = { data, resolve, timer, sessionId: run.id };
    this.#change({ approval: data });
    run.events.send(EventType.CUSTOM, { name: 'requires-action', value: data });
    this.#timeline('plan', { type: 'requires-action', instruction, tool_call_id: toolId });
    return promise;
  }

  async #tool(run, record) {
    const { id, session_id: session } = record;
    const name = record.name ?? ({ observe: 'observe_game', execute: 'execute_subgoal', stop: record.reason === 'Pi 停止执行' ? 'stop_execution' : 'request_handoff' })[record.op];
    if (session !== run.id || session !== this.state.session_id || run.cancelled || !Object.hasOwn(TOOLS, name)) {
      this.planner.notify('tool_response', { tool_id: id, error: 'Pi 工具请求已过期' });
      return;
    }
    const toolId = record.call_id ?? record.tool_call_id ?? id;
    const args = { ...(record.args ?? (record.op === 'execute' ? { instruction: record.instruction } : record.reason ? { reason: record.reason } : {})), session_id: session };
    const { session_id: _session, ...displayArgs } = args;
    run.events.tool(toolId, name, displayArgs);
    this.#timeline('plan', { type: 'tool', name, tool_call_id: toolId, caller: 'pi' });
    let result;
    let error;
    try {
      if (name === 'execute_subgoal' && this.state.autonomy === 'approve' && run.caller === 'ui') {
        if (!await this.#ask(run, toolId, args.instruction) || run.cancelled) throw denied('玩家未放行这一次执行');
        result = await this.#execute(args, 'pi', undefined, true);
      } else if (name === 'execute_subgoal' && run.caller !== 'ui' && !this.#authority?.external) {
        throw denied('外部委托未获玩家授予的执行权限');
      } else result = await this.#dispatch(name, args, 'pi');
    } catch (failure) { error = redact(failure.message); }
    this.#audit(name, 'pi', error ? 'error' : 'ok', args);
    if (run.cancelled || run !== this.#activeRun) return;
    const { image, ...displayResult } = result ?? {};
    run.events.toolResult(toolId, error ? { error, input_sent: false } : displayResult);
    this.planner.notify('tool_response', { tool_id: id, result, error });
  }

  #sourceFor(operation) {
    if (operation === 'control_tunnel') return 'tunnel';
    if (['control_server', 'model_job', 'model_config', 'model_health', 'verify_shards', 'repair_shard', 'test_single_frame'].includes(operation)) return 'model';
    if (['planner_config', 'planner_models', 'delegate_goal', 'abort_goal'].includes(operation)) return 'planner';
    if (['attach_window', 'select_preset', 'launch_game', 'list_windows', 'observe_game', 'execute_subgoal', 'stop_execution', 'request_handoff', 'finish_session'].includes(operation)) return 'session';
    return 'control';
  }

  #summarizeLogDetail(result) {
    if (result === null || result === undefined) return undefined;
    if (Array.isArray(result)) return { count: result.length };
    if (typeof result !== 'object') return { value: result };
    const { image, models, entries, log_tail, ...rest } = result;
    const summary = { ...rest };
    if (image !== undefined) summary.has_image = true;
    if (Array.isArray(models)) summary.models_count = models.length;
    if (Array.isArray(entries)) summary.entries_count = entries.length;
    if (Array.isArray(log_tail)) summary.log_tail_lines = log_tail.length;
    return summary;
  }

  #shouldLogOperation(operation, args) {
    if (QUIET_OPS.has(operation) || operation === 'clear_logs') return false;
    if ((operation === 'model_job' || operation === 'control_tunnel') && args?.action === 'status') return false;
    if (operation === 'list_windows' || operation === 'list_presets' || operation === 'list_sessions' || operation === 'planner_models') return false;
    return true;
  }

  async call(operation, args, caller, signal) {
    if (typeof operation !== 'string' || !/^[a-z_]{1,40}$/.test(operation) || !args || typeof args !== 'object' || Array.isArray(args)) {
      throw new ControlError('invalid_request', '无效的控制请求');
    }
    try {
      if (CONTROLLED.has(operation) && caller !== 'ui') throw denied('此操作需要可信桌面工作台');
      const result = await this.#dispatch(operation, args, caller, signal);
      this.#audit(operation, caller, 'ok', args);
      const safeResult = redact(result);
      if (this.#shouldLogOperation(operation, args)) {
        this.logger.write('info', this.#sourceFor(operation), `${operation} 完成（${caller}）`, this.#summarizeLogDetail(safeResult));
      }
      return safeResult;
    } catch (error) {
      this.#audit(operation, caller, error.code ?? 'error', args);
      if (!QUIET_OPS.has(operation)) {
        this.logger.write('error', this.#sourceFor(operation), `${operation} 失败：${error.message}`, {
          caller,
          code: error.code ?? 'error',
        });
      }
      throw error;
    }
  }

  async #dispatch(operation, args, caller, signal) {
    switch (operation) {
      case 'state': return this.state;
      case 'get_logs': return this.logger.query({
        limit: Number.isInteger(args.limit) ? args.limit : undefined,
        level: optional(args.level, 'level', 16),
        source: optional(args.source, 'source', 24),
        search: optional(args.search, 'search', 200),
      });
      case 'clear_logs': return this.logger.clear();
      case 'list_presets': return this.session.request('library', { caller });
      case 'import_extension': return this.session.request('import', { path: text(args.path, 'path'), caller });
      case 'list_windows': {
        const list = [];
        if (args.extension_id !== undefined || args.profile_id !== undefined) list.push(await this.#loadPreset(args));
        else {
          const { extensions } = await this.session.request('library', { caller });
          for (const extension of extensions) for (const profile of extension.profiles) list.push({ extension, profile });
        }
        const groups = await Promise.all(list.map(async (binding) => {
          const preset = this.#presetFields(binding);
          const windows = await this.session.request('windows', { ...preset, caller });
          return windows.map((window) => ({ ...window, ...preset, scene_ready: null }));
        }));
        return groups.flat();
      }
      case 'attach_window': {
        if (!Number.isSafeInteger(args.hwnd) || args.hwnd < 1) throw new ControlError('invalid_argument', 'HWND 无效');
        return this.#rebind(async () => ({ binding: await this.#loadPreset(args), hwnd: args.hwnd }), caller);
      }
      case 'select_preset': return this.#rebind(async (previous) => {
        const binding = await this.#loadPreset(args);
        if (!previous) return { binding };
        const candidates = await this.session.request('windows', this.#presetFields(binding));
        const matches = candidates.some((candidate) => candidate.hwnd === previous.hwnd && candidate.pid === previous.pid && candidate.started === previous.started);
        return { binding, hwnd: matches ? previous.hwnd : undefined };
      }, caller);
      case 'launch_game': return this.session.request('launch', { ...this.#presetFields(await this.#loadPreset(args)), path: optional(args.path, 'path'), caller });
      case 'model_config': return this.#updateModelConfig(args, caller);
      case 'control_tunnel': return this.#controlTunnel(args, caller);
      case 'planner_models': {
        const catalog = await this.planner.request('list_models', { caller });
        return {
          ...catalog,
          configured: { provider: this.settings.provider, model: this.settings.model },
        };
      }
      case 'model_health': {
        const targetEndpoint = args.endpoint !== undefined ? normalizeEndpoint(args.endpoint, this.settings.launch_options.port) : this.settings.endpoint;
        return this.session.request('health', { endpoint: targetEndpoint, api_token: this.settings.remote_api_token, caller }, 15_000);
      }
      case 'verify_shards':
      case 'repair_shard': return this.session.request(operation === 'verify_shards' ? 'model_verify' : 'model_repair', {
        model_dir: optional(args.model_dir, 'model_dir') ?? text(this.settings.active_model_dir, 'model_dir'),
        manifest: optional(args.manifest, 'manifest'),
        shard: optional(args.shard, 'shard', 100),
        caller,
      }, 60 * 60_000);
      case 'control_server': return this.#controlServer(args, caller);
      case 'model_job':
        if (args.action === 'status') {
          const status = await this.session.request('model_status', { caller });
          this.#change({ model_runtime: status });
          return status;
        }
        if (args.action === 'install') {
          const modelDir = optional(args.model_dir, 'model_dir') ?? text(this.settings.active_model_dir, 'model_dir');
          const status = await this.session.request('model_install', { model_dir: modelDir, caller });
          this.#change({ model_runtime: status });
          return status;
        }
        throw new ControlError('invalid_argument', '请指定 install 或 status');
      case 'test_single_frame': {
        const id = this.#sessionMatch(args.session_id);
        return this.#decision(id, await this.session.request('model_test', { session_id: id, caller }, 105_000));
      }
      case 'observe_game': {
        const session_id = this.#sessionMatch(args.session_id);
        const observation = await this.session.request('observe', { session_id, caller });
        return { ...observation, url: localMedia(session_id, observation.file) };
      }
      case 'execute_subgoal': return this.#execute(args, caller, signal);
      case 'stop_execution':
      case 'request_handoff': {
        if (args.session_id !== undefined) this.#sessionMatch(args.session_id);
        const reason = optional(args.reason, 'reason', 500) ?? (operation === 'request_handoff' ? '请求玩家接管' : '停止执行');
        const owner = operation === 'request_handoff' && /boss|首领/i.test(reason) ? 'boss' : undefined;
        return this.stop(reason, { caller, cancelRun: caller !== 'pi', owner });
      }
      case 'focus_pause': return this.stop('浮窗进入交互，已暂停输入', { caller, cancelRun: false, keepApproval: !this.#execution });
      case 'set_autonomy': return this.#setAutonomy(args, caller);
      case 'resolve_approval': {
        const id = text(args.id, 'id', 200);
        if (typeof args.approved !== 'boolean') throw new ControlError('invalid_argument', '审批结论无效');
        if (this.state.autonomy !== 'approve' || this.#approval?.sessionId !== this.state.session_id || !this.#dismissApproval(args.approved, id)) {
          throw new ControlError('stale_approval', '此审批已作废', 409);
        }
        this.#timeline('control', { type: 'approval', caller, approved: args.approved, tool_call_id: id, owner: this.state.owner });
        return { approved: args.approved };
      }
      case 'resume': return this.#setAutonomy({ mode: 'delegate', allow_external: args.allow_external }, caller);
      case 'planner_config': return this.#configure(args);
      case 'delegate_goal': return this.#delegate(args, caller);
      case 'get_goal_status': return args.run_id && args.run_id !== this.state.agent.run_id ? { status: 'unknown' } : this.state.agent;
      case 'abort_goal':
        if (args.run_id && args.run_id !== this.state.agent.run_id) throw new ControlError('stale_run', 'Pi 目标已切换', 409);
        await this.stop('已取消 Pi 目标', { caller });
        return { cancelled: true };
      case 'finish_session': return this.#rebind(async () => ({}), caller);
      case 'list_sessions': return this.session.request('history', { caller });
      case 'session_replay': return this.#replay(sessionId(args.session_id));
      case 'session_manifest': return JSON.parse(await readFile(await sessionFile(this.data, sessionId(args.session_id), 'manifest.json'), 'utf8'));
      case 'session_frame': return sessionFrame(this.data, sessionId(args.session_id), text(args.frame_id, 'frame_id', 45));
      case 'get_decision_evidence': {
        const replay = await this.#replay(sessionId(args.session_id));
        const requestId = text(args.request_id, 'request_id', 150);
        const decision = replay.decisions.findLast((item) => item.request_id === requestId);
        if (!decision) throw new ControlError('evidence_not_found', '找不到决策证据', 404);
        return decision;
      }
      default: throw new ControlError('unknown_operation', '未知控制操作', 404);
    }
  }

  async close() {
    if (this.#closing) return;
    this.#closing = true;
    clearTimeout(this.#previewTimer);
    this.#invalidate('控制服务关闭');
    await Promise.all([this.session.close(), this.planner.close()]);
  }
}
