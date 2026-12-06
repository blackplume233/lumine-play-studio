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
import { GAME_TOOL_NAMES, SEMANTIC_TOOLS, validateGameTool } from './game-tools.mjs';

const ZERO = { keys: [], dx: 0, dy: 0, wheel: 0, accepted: false };
const TOOLS = new Set(['observe_game', 'execute_subgoal', 'stop_execution', 'request_handoff',
  'wait_and_observe', 'focus_game', 'get_studio_context', 'inspect_recent_decisions', ...GAME_TOOL_NAMES]);
const CONTROLLED = new Set(['set_autonomy', 'set_external_access', 'resolve_approval', 'focus_pause', 'resume', 'planner_config', 'finish_session', 'clear_logs']);
const QUIET_OPS = new Set(['state', 'get_logs', 'get_goal_status']);
const EXTERNAL = new Set(['cli', 'mcp']);
const AUTONOMY = new Set(['advise', 'approve', 'delegate']);
const GRANT_ARM_MS = 30_000;
const MODEL_CONFIG_FIELDS = ['backend', 'active_model_dir', 'saved_models', 'saved_remotes', 'launch_options',
  'ssh_config', 'endpoint', 'api_token', 'inference_api', 'api_profiles', 'active_api_profile'];
const EXTERNAL_MUTATIONS = new Set(['attach_window', 'select_preset', 'launch_game', 'import_extension', 'control_server',
  'repair_shard', 'test_single_frame', 'execute_subgoal', 'stop_execution', 'request_handoff', 'delegate_goal', 'abort_goal']);
const TACTICAL_EVENTS = new Set(['ui_mode_entered', 'motor_stalled', 'cursor_visibility_changed', 'world_epoch_changed']);
const MOTOR_COMMANDS = new Set(['start_motor', 'update_goal', 'pause_motor', 'stop_motor']);
const GAME_INPUT = new Set([...MOTOR_COMMANDS, ...SEMANTIC_TOOLS]);

function validateGameOperation(operation, args) {
  try { return validateGameTool(operation, args); }
  catch (error) { throw new ControlError('invalid_argument', error.message); }
}

function workerResult(result) {
  if (result?.code && result.error) {
    const conflicts = ['stale_world_epoch', 'stale_session', 'stale_motor', 'busy'];
    const status = result.code === 'input_not_authorized' ? 403 : conflicts.includes(result.code) ? 409 : 400;
    throw new ControlError(result.code, result.error, status);
  }
  return result;
}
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
    throw new ControlError('invalid_argument', `${name} 必须是 ${min}..${max} 之间的整数`);
  }
  return value;
}

function floatOption(value, name, min, max) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < min || value > max) {
    throw new ControlError('invalid_argument', `${name} 必须在 ${min}..${max} 之间`);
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

function defaultApi(port, base_url = `http://127.0.0.1:${port}`, api_token = '', thinking_mode = 'adaptive') {
  return { id: 'default', label: 'Lumine 2', base_url, protocol: 'lumine_sash', thinking_mode, model: '', api_token };
}

function normalizeApi(raw, base) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new ControlError('invalid_argument', '推理 API 配置无效');
  const { protocol = base.protocol, thinking_mode = base.thinking_mode } = raw;
  if (!['lumine_sash', 'openai_compat'].includes(protocol) || !['adaptive', 'instant'].includes(thinking_mode)) {
    throw new ControlError('invalid_argument', '推理 API 协议或思考模式无效');
  }
  const id = raw.id === undefined ? base.id : text(raw.id, 'id', 64);
  const label = raw.label === undefined ? base.label : text(raw.label, 'label', 120);
  const base_url = raw.base_url === undefined ? base.base_url : normalizeEndpoint(text(raw.base_url, 'base_url'));
  const model = raw.model === undefined ? base.model : raw.model === '' ? '' : text(raw.model, 'model', 220);
  const sameOrigin = new URL(base_url).origin === new URL(base.base_url).origin;
  const api_token = raw.api_token === undefined ? (sameOrigin ? base.api_token : '') : raw.api_token ?? '';
  if (typeof api_token !== 'string' || api_token.length > 4096 || /[\r\n]/.test(api_token)) {
    throw new ControlError('invalid_argument', 'api_token 无效');
  }
  return { id, label, base_url, protocol, thinking_mode, model, api_token: api_token.trim() };
}

function normalizeApiProfiles(raw, existing, fallback) {
  if (!Array.isArray(raw) || !raw.length || raw.length > 24) throw new ControlError('invalid_argument', '推理 API 列表须包含 1 到 24 个配置');
  const profiles = new Map();
  for (const item of raw) {
    const id = text(item?.id, 'id', 64);
    if (profiles.has(id)) throw new ControlError('invalid_argument', '推理 API 标识重复');
    profiles.set(id, normalizeApi(item, existing.find((profile) => profile.id === id) ?? { ...fallback, id, label: id }));
  }
  return [...profiles.values()];
}

function publicApi({ api_token, ...profile }) {
  return { ...profile, has_api_token: Boolean(api_token) };
}

function workerApi({ base_url, api_token, protocol, thinking_mode, model }) {
  return { endpoint: base_url, api_token, protocol, thinking_mode, model };
}

function externalMutation(operation, args) {
  if (operation === 'model_config') return MODEL_CONFIG_FIELDS.some((field) => args[field] !== undefined);
  if (operation === 'model_job' || operation === 'control_tunnel') return args.action !== 'status';
  return EXTERNAL_MUTATIONS.has(operation) || GAME_INPUT.has(operation);
}

function toolArgs({ instruction, reason, seconds, limit, max_steps, max_seconds, thinking_mode, reset }) {
  return { instruction, reason, seconds, limit, max_steps, max_seconds, thinking_mode, reset };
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
    const fallbackApi = defaultApi(launch_options.port, endpoint, remote_api_token,
      launch_options.mode === 'instant' ? 'instant' : 'adaptive');
    let api_profiles = [fallbackApi];
    if (settings.api_profiles !== undefined) {
      try { api_profiles = normalizeApiProfiles(settings.api_profiles, [], defaultApi(launch_options.port)); }
      catch { /* retain the migrated legacy profile */ }
    }
    const active_api_profile = api_profiles.find(({ id }) => id === settings.active_api_profile)?.id ?? api_profiles[0].id;
    return {
      preset: settings.preset ?? null,
      autonomy: AUTONOMY.has(settings.autonomy) ? settings.autonomy : 'approve',
      allow_external: settings.allow_external === true,
      provider: typeof settings.provider === 'string' ? settings.provider : '',
      model: typeof settings.model === 'string' ? settings.model : '',
      backend,
      active_model_dir,
      saved_models,
      saved_remotes,
      launch_options,
      ssh_config,
      api_profiles,
      active_api_profile,
    };
  } catch {
    return {
      preset: null,
      autonomy: 'approve',
      allow_external: false,
      provider: '',
      model: '',
      backend: 'local',
      active_model_dir: detected,
      saved_models: fallbackSaved,
      saved_remotes: [],
      launch_options: { ...DEFAULT_LAUNCH_OPTIONS },
      ssh_config: { ...DEFAULT_SSH_CONFIG },
      api_profiles: [defaultApi(DEFAULT_LAUNCH_OPTIONS.port)],
      active_api_profile: 'default',
    };
  }
}

export class Kernel extends EventEmitter {
  #epoch = 0;
  #origin = performance.now();
  #sessionOrigins = new Map();
  #binding;
  #approval;
  #authority;
  #activeRun;
  #plannerBinding;
  #transition;
  #closing = false;
  #previewTimer;
  #execution;
  #motor;
  #latestFrame;
  #latestEvent;
  #tacticalEvent;
  #activeGameInputs = new Set();
  #latestPending;
  #publishingLatest = false;
  #configuringApi = false;
  #grantLoss = null;

  constructor(root, data) {
    super();
    mkdirSync(data, { recursive: true });
    this.data = data;
    this.logger = new StudioLogger(data);
    this.settingsPath = join(data, 'control-settings.json');
    this.settings = readSettings(this.settingsPath, root);
    this.logger.write('info', 'control', '控制内核已启动', {
      backend: this.settings.backend,
      endpoint: this.#activeApi().base_url,
      log_path: this.logger.path,
    });
    this.session = new Worker(root, data, 'session');
    this.planner = new Worker(root, data, 'planner');
    this.state = {
      owner: this.settings.autonomy === 'advise' ? 'advise' : 'player', autonomy: this.settings.autonomy,
      target: null, session_id: null, preset: this.settings.preset, allow_external: this.settings.allow_external,
      preview: null, telemetry: ZERO, sash: null, approval: null, agent: { status: 'idle' }, timeline: [], last_decision: null,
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

  #safe(value) {
    return redact(value, this.settings.api_profiles.map(({ api_token }) => api_token).filter(Boolean));
  }

  #timeline(lane, record, id = this.state.session_id) {
    const origin = id ? this.#sessionOrigins.get(id) : this.#origin;
    if (origin === undefined) return;
    const { type, name, instruction, reason, title = reason ?? instruction ?? name ?? type } = record;
    const item = this.#safe({ ...record, id: randomUUID(), title, elapsed: (performance.now() - origin) / 1000,
      lane, session_id: id });
    if (id === this.state.session_id) this.#change({ timeline: [...this.state.timeline.slice(-255), item] });
    this.#append(id, 'control-events.jsonl', item);
  }

  #append(id, file, item) {
    const directory = id ? join(this.data, 'sessions', id) : this.data;
    try { appendFileSync(join(directory, file), `${JSON.stringify(item)}\n`, { mode: 0o600 }); }
    catch {
      if ((this.#authority || this.#execution) && !this.#closing) void this.stop('写入会话审计失败').catch(() => {});
    }
  }

  #audit(operation, caller, code, args, inputSent) {
    const item = { type: 'call', timestamp: new Date().toISOString(), caller, operation, status: code,
      ...(typeof inputSent === 'boolean' ? { input_sent: inputSent } : {}),
      session_id: this.state.session_id ?? (typeof args.session_id === 'string' && SESSION_ID.test(args.session_id) ? args.session_id : null) };
    this.#append(null, 'control-audit.jsonl', item);
    if (item.session_id) this.#append(item.session_id, 'control-audit.jsonl', item);
  }

  #onSessionOffline() {
    this.logger.write('warn', 'session', 'Windows 会话执行进程已离线');
    this.#invalidate({ cancelRun: true });
    this.#timeline('control', { type: 'stop', reason: 'Windows 执行端已退出', owner: this.state.owner });
    this.#binding = undefined;
    this.#plannerBinding = undefined;
    this.#latestFrame = undefined;
    this.#latestEvent = undefined;
    this.#change({ target: null, session_id: null, preview: null, telemetry: ZERO, sash: null, timeline: [], last_decision: null });
  }

  #onSession(record) {
    if (record.type === 'error' && record.error) {
      this.logger.write('error', 'session', this.#safe(String(record.error)));
    }
    if (record.session_id === this.state.session_id) {
      if (record.type === 'frame') {
        this.#latestFrame = record;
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
      else if (record.type === 'grant') {
        if (['expired', 'revoked'].includes(record.state) && record.reason) this.#grantLoss = record.reason;
        const authority = this.#authority;
        if (authority?.grantId === record.grant_id) {
          if (record.state === 'active') {
            authority.armed = true;
            this.#grantLoss = null;
            this.#change({ owner: 'agent' });
          } else if (record.state === 'suspended') {
            this.#clearMotor();
            this.#change({ owner: 'player', telemetry: ZERO });
          } else if (['expired', 'revoked'].includes(record.state)) {
            this.#invalidate({ cancelRun: true });
            this.#timeline('control', { type: 'stop', reason: record.reason, owner: this.state.owner });
          }
        } else if (this.#execution?.oneShot && this.#execution.grantId === record.grant_id && ['expired', 'revoked'].includes(record.state)) {
          this.#invalidate({ cancelRun: true });
          this.#timeline('control', { type: 'stop', reason: record.reason, owner: this.state.owner });
        }
      } else if (record.type === 'game_event' && TACTICAL_EVENTS.has(record.event)) {
        this.#gameEvent(record);
      } else if (record.type === 'motor') {
        this.#motorEvent(record);
      } else if (record.type === 'handoff') {
        this.#timeline('control', { ...record, owner: this.state.owner });
      }
    }
    if (record.type === 'decision' && record.request_id && this.#sessionOrigins.has(record.session_id)) {
      this.#traceDecision(record.session_id, record, 'step');
    }
    const result = record.type === 'result' && record.result;
    if (result?.request_id && this.#sessionOrigins.has(result.submission_session_id)) {
      const id = result.submission_session_id;
      if (id === this.state.session_id) {
        const { after_image, ...evidence } = result;
        const decision = this.#decision(id, evidence);
        this.#change({ last_decision: decision, ...(result.sash === undefined ? {} : { sash: decision.sash }) });
      }
      this.#traceDecision(id, result, 'response');
    }
  }

  #traceDecision(id, decision, phase) {
    const { request_id, frame, frame_id, elapsed, after_frame, after_frame_id, thoughts, steps_executed,
      step, duration, instruction, error, input_sent, stop_reason, source, motor_id, goal_epoch, world_epoch } = decision;
    this.#timeline('model', { type: 'decision', phase, request_id, frame, frame_id, frame_elapsed: elapsed,
      frame_url: localMedia(id, frame), after_frame, after_frame_id, after_frame_url: localMedia(id, after_frame),
      thoughts, steps_executed, step, duration, instruction, error, input_sent, stop_reason,
      source, motor_id, goal_epoch, world_epoch }, id);
  }

  #onPlanner(record) {
    const run = this.#activeRun;
    if (!run || run.cancelled) return;
    if (record.type === 'delta' || record.type === 'thinking' || record.type === 'thinking_delta') {
      const chunk = record.text ?? record.delta;
      if (typeof chunk !== 'string') return;
      const field = record.type === 'delta' ? 'text' : 'thinking';
      run.turn[field] += chunk;
      run.events.delta(this.#safe(chunk), field === 'thinking');
    } else if (record.type === 'assistant_turn') {
      this.#assistantTurn(run, record);
    } else if (record.type === 'tool') void this.#tool(run, record);
  }

  #assistantTurn(run, { text = run.turn.text, thinking = run.turn.thinking, error, status } = {}) {
    if (text || thinking || error || status) {
      this.#timeline('plan', { type: 'assistant_turn', caller: 'pi', run_id: run.events.runId,
        text: this.#safe(text).slice(0, 16_000), thinking_summary: this.#safe(thinking).slice(0, 1500),
        status, error }, run.id);
      run.recordedTurn = true;
    }
    run.turn = { text: '', thinking: '' };
  }


  #dismissApproval(approved, id, caller = 'system') {
    const gate = this.#approval;
    if (!gate || (id && gate.data.id !== id)) return false;
    this.#approval = undefined;
    clearTimeout(gate.timer);
    this.#change({ approval: null });
    this.#timeline('control', { type: 'approval', caller, approved, tool_call_id: gate.data.id,
      run_id: gate.data.run_id, owner: this.state.owner }, gate.sessionId);
    gate.resolve(approved);
    return true;
  }

  #invalidate({ cancelRun = false, owner, keepApproval = false } = {}) {
    ++this.#epoch;
    this.#authority = undefined;
    this.#execution = undefined;
    this.#clearMotor();
    this.#activeGameInputs.clear();
    if (!keepApproval) this.#dismissApproval(false);
    if (cancelRun && this.#activeRun && !this.#activeRun.cancelled) {
      this.#activeRun.cancelled = true;
      this.#activeRun.controller.abort();
      this.#change({ agent: { ...this.state.agent, status: 'cancelled' } });
      void this.planner.request('cancel', {}, 15_000).catch(() => {});
    }
    const next = owner ?? (this.state.autonomy === 'advise' ? 'advise' : 'player');
    this.#change({ owner: next, telemetry: ZERO });
  }

  async stop(reason, { cancelRun = true, owner, keepApproval = false, caller = 'system' } = {}) {
    if (this.#authority) this.#grantLoss = reason;
    this.#invalidate({ cancelRun, owner, keepApproval });
    let stopped;
    try {
      stopped = this.state.session_id
        ? await this.session.request('stop', { reason, caller }, 5000)
        : { granted: false, released: true, grant_pending: false };
    } finally {
      this.#timeline('control', { type: 'stop', owner: this.state.owner, reason, released: stopped?.released, caller });
    }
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
    if (this.#transition || this.#configuringApi) throw new ControlError('busy', '正在切换游戏会话或推理 API', 409);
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
      this.#latestFrame = undefined;
      this.#latestEvent = undefined;
      this.#change({ target: null, session_id: null, preview: null, telemetry: ZERO, sash: null, timeline: [], last_decision: null });
      if (!binding) return { finished: true };
      this.#persistPreset(binding);
      if (!hwnd) return { preset: this.state.preset, target: null, session_id: null };
      await this.session.request('set_endpoint', { ...workerApi(this.#activeApi()), caller }, 7000);
      const origin = performance.now();
      const attached = await this.session.request('attach', { ...this.#presetFields(binding), hwnd, caller }, 30_000);
      this.#binding = binding;
      this.#sessionOrigins.set(attached.session_id, origin);
      this.#change({ target: attached.target, session_id: attached.session_id });
      this.#timeline('control', { type: 'attached', owner: this.state.owner, title: attached.target.title, caller });
      return attached;
    } finally {
      if (this.#transition === transition) this.#transition = undefined;
    }
  }

  async #setAutonomy(args, caller) {
    const { mode, allow_external: external = this.settings.allow_external } = args;
    if (!AUTONOMY.has(mode) || typeof external !== 'boolean') throw new ControlError('invalid_argument', '自主权挡位无效');
    if (this.#transition) throw denied('正在切换游戏会话');
    const id = mode === 'delegate' ? this.#sessionMatch() : undefined;
    const epoch = this.#epoch + 1;
    const externalChanged = external !== this.settings.allow_external;
    Object.assign(this.settings, { autonomy: mode, allow_external: external });
    this.#saveSettings();
    const stopped = this.stop('玩家变更自主权挡位', { caller,
      cancelRun: EXTERNAL.has(this.#activeRun?.caller) && (mode !== 'delegate' || !external),
      owner: mode === 'advise' ? 'advise' : 'player' });
    this.#change({ autonomy: mode, allow_external: external });
    this.#timeline('control', { type: 'autonomy', mode, owner: this.state.owner, caller });
    if (externalChanged) this.#timeline('control', { type: 'external_access', allow_external: external, caller });
    await stopped;
    if (!id) return this.state;
    if (epoch !== this.#epoch || this.#transition) throw denied('授权请求已取消');
    const authority = { session: id, grantId: randomUUID().replaceAll('-', ''), armed: false };
    this.#authority = authority;
    try {
      await this.session.request('grant', { session_id: id, grant_id: authority.grantId, mode: 'delegate', duration_ms: 30 * 60_000, caller });
      if (authority !== this.#authority) throw denied('授权请求已取消');
      authority.armed = true;
      this.#grantLoss = null;
    } catch (error) {
      if (authority === this.#authority) await this.stop('授权失败', { caller, cancelRun: false });
      throw error;
    }
    return this.state;
  }

  async #setExternalAccess(external, caller) {
    if (typeof external !== 'boolean') throw new ControlError('invalid_argument', 'allow_external 必须是布尔值');
    if (external === this.settings.allow_external) return { allow_external: external };
    this.settings.allow_external = external;
    this.#saveSettings();
    this.#change({ allow_external: external });
    this.#timeline('control', { type: 'external_access', allow_external: external, caller });
    if (!external && (EXTERNAL.has(this.#activeRun?.caller) || EXTERNAL.has(this.#execution?.caller)
        || EXTERNAL.has(this.#motor?.caller) || this.#motor?.externallyDirected
        || [...this.#activeGameInputs].some(({ caller }) => EXTERNAL.has(caller)))) {
      await this.stop('已关闭外部执行权限', { caller });
    }
    return { allow_external: external };
  }

  #requireDelegate(caller) {
    if (this.state.autonomy === 'advise') throw denied('仅建议挡位禁止发送键鼠');
    const authority = this.#authority;
    const trusted = caller === 'ui';
    const external = EXTERNAL.has(caller);
    if (this.state.autonomy !== 'delegate') {
      throw denied(trusted
        ? '当前是「审批执行」挡位，连续或无人值守执行需要在工作台切换到「委托托管」'
        : '外部调用需要先在工作台切换到「委托托管」，并开启 CLI/MCP 执行权限');
    }
    if (!authority) {
      throw denied(`当前会话没有生效的委托授权${this.#grantLoss ? `（${this.#grantLoss}）` : ''}：请在工作台点击「委托托管」，并在 30 秒内把游戏切回前台`);
    }
    if (authority.session !== this.state.session_id) {
      throw denied('委托授权属于上一个游戏会话，请为当前会话重新点击「委托托管」');
    }
    if (!authority.armed) {
      throw denied('委托授权正在等待游戏回到前台（30 秒内有效），请把游戏窗口切回前台');
    }
    if (!(trusted || (external && this.settings.allow_external))) {
      throw denied(external ? 'CLI/MCP 外部调用还需在工作台开启「外部执行」权限' : '当前调用方没有发送键鼠的权限');
    }
    return authority;
  }

  async #waitForGrant(epoch, id, signal, caller, grantId, authority, { waitForIdle = true, allowResume = true } = {}) {
    const deadline = performance.now() + GRANT_ARM_MS;
    let focusRequested = false;
    const check = () => {
      if (this.#epoch !== epoch || signal?.aborted || this.state.session_id !== id) throw denied('操作授权已作废');
      if (authority && this.#requireDelegate(caller) !== authority) throw denied('操作授权已作废');
    };
    do {
      check();
      const status = await this.session.request('status', { session_id: id }, 1500);
      check();
      if (status.session_id !== id) break;
      if (status.granted && status.focused && status.grant?.id === grantId && (!waitForIdle || !status.inflight)) return;
      if (!allowResume) break;
      if (authority && status.suspended_grant_id === authority.grantId) {
        try {
          await this.session.request('grant', { session_id: id, mode: 'delegate', resume_grant_id: authority.grantId, caller });
        } catch { throw denied('前台授权已作废，请在工作台重新授权'); }
        check();
      } else if (!status.grant_pending && !status.granted) break;
      if (authority && !focusRequested && !status.focused) {
        focusRequested = true;
        await this.session.request('focus', { session_id: id, caller }, 1500).catch(() => {});
      }
      await delay(60, undefined, { signal });
    } while (performance.now() < deadline);
    throw denied('请将已绑定的游戏切回前台，并重新授权');
  }

  async #execute(args, caller, signal, oneShot = false, source = caller) {
    const authority = oneShot ? undefined : this.#requireDelegate(caller);
    if (this.#transition || this.#execution || this.#configuringApi) throw new ControlError('busy', '另一个执行请求仍在处理', 409);
    const instruction = text(args.instruction, 'instruction', 2000);
    const options = {};
    if (args.max_steps !== undefined) options.max_steps = intOption(args.max_steps, 'max_steps', 1, 40);
    if (args.max_seconds !== undefined) options.max_seconds = floatOption(args.max_seconds, 'max_seconds', 1, 25);
    if (args.thinking_mode !== undefined) {
      if (!['adaptive', 'instant'].includes(args.thinking_mode)) throw new ControlError('invalid_argument', 'thinking_mode 无效');
      options.thinking_mode = args.thinking_mode;
    }
    if (args.reset !== undefined) {
      if (typeof args.reset !== 'boolean') throw new ControlError('invalid_argument', 'reset 必须是布尔值');
      options.reset = args.reset;
    }
    const id = this.#sessionMatch(args.session_id);
    const epoch = this.#epoch;
    if (signal?.aborted || (oneShot && this.state.autonomy !== 'approve')) throw denied('操作授权已作废');
    const grantId = authority?.grantId ?? randomUUID().replaceAll('-', '');
    const execution = { caller, oneShot, grantId };
    this.#execution = execution;
    const onAbort = () => { if (this.#execution === execution) this.disconnected(caller); };
    signal?.addEventListener('abort', onAbort, { once: true });
    try {
      if (oneShot) await this.session.request('grant', { session_id: id, grant_id: grantId, mode: 'once', duration_ms: 30_000, caller });
      await this.#waitForGrant(epoch, id, signal, caller, grantId, authority);
      if (epoch !== this.#epoch || signal?.aborted) throw denied('操作授权已作废');
      if (authority) this.#requireDelegate(caller);
      this.#change({ owner: 'agent' });
      const result = workerResult(await this.session.request('execute', { session_id: id, grant_id: grantId, instruction, caller: source, ...options }, 105_000));
      return this.#decision(id, result);
    } catch (error) {
      if (epoch !== this.#epoch || signal?.aborted) throw denied('操作授权已作废');
      if (execution === this.#execution) {
        // A focus change can race the worker's execute admission check.
        const status = authority && await this.session.request('status', { session_id: id }, 1500).catch(() => null);
        if (epoch !== this.#epoch || signal?.aborted || status?.suspended_grant_id === grantId) throw denied('游戏需在前台才能执行');
        await this.stop('执行已中止', { cancelRun: false, caller }).catch(() => {});
      }
      throw error;
    } finally {
      signal?.removeEventListener('abort', onAbort);
      if (execution === this.#execution) {
        this.#execution = undefined;
        if (oneShot) await this.stop('一次审批已用完', { cancelRun: false, caller }).catch(() => {});
      }
    }
  }

  #clearMotor(motor = this.#motor) {
    if (!motor || motor !== this.#motor) return;
    this.#motor = undefined;
    this.#tacticalEvent = undefined;
    motor.signal?.removeEventListener('abort', motor.onAbort);
  }

  #motorEvent(record) {
    const motor = this.#motor;
    if (motor && record.motor_id === motor.id && record.state === 'stopped') {
      motor.stopped = true;
      this.#clearMotor(motor);
    }
    this.#timeline('model', { ...record, source: 'motor_slice' });
    this.#publishLatest(record.session_id);
  }

  #motorCurrent(motor) {
    return !!motor && motor === this.#motor && motor.session === this.state.session_id
      && motor.authority === this.#authority && !motor.signal?.aborted
      && (!EXTERNAL.has(motor.caller) || this.settings.allow_external);
  }

  #motorRequest(operation, motor, args) {
    return this.session.request(operation, { ...args, session_id: motor.session,
      grant_id: motor.authority.grantId, motor_id: motor.id }, 5000).then(workerResult);
  }

  async #gameOperation(operation, args, caller, signal, { approved = false, source = 'user', tacticalMotor } = {}) {
    const oneShot = approved && caller === 'ui' && SEMANTIC_TOOLS.has(operation) && this.state.autonomy === 'approve';
    const authority = oneShot ? undefined : this.#requireDelegate(caller);
    const fields = validateGameOperation(operation, args);
    const session = this.#sessionMatch(args.session_id);
    const epoch = this.#epoch;
    if (signal?.aborted) throw denied('操作授权已作废');
    if (this.#transition || this.#configuringApi) throw new ControlError('busy', '正在切换游戏会话或推理 API', 409);
    if (tacticalMotor && !this.#motorCurrent(tacticalMotor)) throw denied('操作授权已作废');
    if (operation === 'start_motor' && this.#motor) throw new ControlError('busy', '连续执行已经启动', 409);
    const motor = operation === 'start_motor'
      ? { id: randomUUID(), authority, session, caller, signal, ready: false }
      : this.#motor;
    if (MOTOR_COMMANDS.has(operation) && !motor) throw new ControlError('stale_motor', '连续执行已停止或切换', 409);
    if (operation === 'stop_motor' && !motor.submitted) {
      this.#clearMotor(motor);
      return { state: 'stopped', input_sent: false };
    }
    if ((operation === 'update_goal' || operation === 'pause_motor') && !motor.submitted) {
      throw new ControlError('busy', '连续执行正在启动', 409);
    }
    if (operation === 'start_motor') {
      motor.onAbort = () => {
        if (this.#motor !== motor) return;
        this.#clearMotor(motor);
        if (!motor.submitted) return;
        void this.#motorRequest('stop_motor', motor, { caller, source, reason: '控制请求已取消' }).catch((error) => {
          if (!(error instanceof ControlError) && this.#epoch === epoch && !this.#motor) {
            void this.stop('连续执行无法确认已停止', { caller, cancelRun: false }).catch(() => {});
          }
        });
      };
      this.#motor = motor;
      signal?.addEventListener('abort', motor.onAbort, { once: true });
    }
    const grantId = authority?.grantId ?? randomUUID().replaceAll('-', '');
    let execution;
    let onAbort;
    const activity = { caller };
    try {
      if (oneShot) {
        if (this.#execution) throw new ControlError('busy', '另一个执行请求仍在处理', 409);
        execution = { caller, oneShot, grantId };
        this.#execution = execution;
        onAbort = () => { if (execution === this.#execution) this.disconnected(caller); };
        signal?.addEventListener('abort', onAbort, { once: true });
        await this.session.request('grant', { session_id: session, grant_id: grantId, mode: 'once', duration_ms: 30_000, caller });
      }
      await this.#waitForGrant(epoch, session, signal, caller, grantId, authority, {
        waitForIdle: false, allowResume: !tacticalMotor,
      });
      if (epoch !== this.#epoch || signal?.aborted || (authority && this.#requireDelegate(caller) !== authority)
          || ((operation === 'start_motor' || tacticalMotor) && !this.#motorCurrent(motor))) throw denied('操作授权已作废');
      if (MOTOR_COMMANDS.has(operation) && operation !== 'start_motor' && motor !== this.#motor) throw denied('连续执行已更换');
      if (tacticalMotor && this.#tacticalEvent) throw new ControlError('stale_world_epoch', '游戏状态已变化', 409);
      this.#activeGameInputs.add(activity);
      if (operation === 'start_motor') motor.submitted = true;
      const payload = { ...fields, source, caller: source === 'user' ? caller : 'pi',
        ...(tacticalMotor && { motor_id: tacticalMotor.id }) };
      const result = MOTOR_COMMANDS.has(operation) && motor
        ? await this.#motorRequest(operation, motor, payload)
        : workerResult(await this.session.request(operation, { ...payload, session_id: session, grant_id: grantId }, 30_000));
      if (operation === 'start_motor') {
        if (epoch !== this.#epoch || signal?.aborted || authority !== this.#authority || (motor !== this.#motor && !motor.stopped)) {
          throw denied('操作授权已作废');
        }
        if (this.#motorCurrent(motor)) {
          motor.ready = true;
          this.#startTactical();
        }
      }
      if (operation === 'stop_motor') this.#clearMotor(motor);
      if (motor && EXTERNAL.has(caller) && (operation === 'update_goal' || (operation === 'pause_motor' && !fields.paused))) {
        motor.externallyDirected = true;
      }
      this.#timeline('control', { type: operation, source: SEMANTIC_TOOLS.has(operation) ? 'semantic_ui' : 'strategic_goal',
        caller, instruction: fields.instruction, world_epoch: result?.world_epoch ?? fields.expected_epoch,
        input_sent: result?.input_sent ?? false }, session);
      this.#publishLatest(session);
      return result;
    } catch (error) {
      if (operation === 'start_motor' && this.#motor === motor) {
        this.#clearMotor(motor);
        if (motor.submitted && !(error instanceof ControlError)) {
          await this.#motorRequest('stop_motor', motor, { caller, source, reason: '启动连续执行失败' }).catch(() => {});
        }
      }
      if (error.code === 'stale_world_epoch' || error.code === 'input_not_authorized') {
        this.#timeline('control', { type: operation, source: SEMANTIC_TOOLS.has(operation) ? 'semantic_ui' : 'strategic_goal',
          caller, code: error.code, world_epoch: fields.expected_epoch, input_sent: false }, session);
      }
      if (signal?.aborted) throw denied('操作授权已作废');
      throw error;
    } finally {
      this.#activeGameInputs.delete(activity);
      if (onAbort) signal?.removeEventListener('abort', onAbort);
      if (execution && execution === this.#execution) {
        await this.stop('一次审批已用完', { cancelRun: false, caller }).catch(() => {});
      }
    }
  }

  async #gameContext(session, caller) {
    const context = workerResult(await this.session.request('get_game_context', { session_id: session, caller }));
    this.#sessionMatch(session);
    const frame = this.#latestFrame;
    const preview = frame?.session_id === session && { file: frame.file, frame_id: frame.frame_id,
      elapsed: frame.elapsed, width: frame.width, height: frame.height, url: localMedia(session, frame.file) };
    return { ...context, preview: preview || null, latest_event: this.#latestEvent ?? null,
      summary: this.state.timeline.slice(-8).map(({ type, title, source, world_epoch, input_sent }) =>
        ({ type, title, source, world_epoch, input_sent })) };
  }

  #publishLatest(session) {
    if (this.#closing || this.#plannerBinding !== session) return;
    this.#latestPending = session;
    if (this.#publishingLatest) return;
    this.#publishingLatest = true;
    void (async () => {
      try {
        while (this.#latestPending) {
          const next = this.#latestPending;
          this.#latestPending = undefined;
          const context = await this.#gameContext(next, 'system').catch(() => undefined);
          if (context && !this.#closing && this.#plannerBinding === next && this.state.session_id === next) {
            this.planner.notify('latest_state', { session_id: next, context: this.#safe(context) });
          }
        }
      } finally { this.#publishingLatest = false; }
    })().catch(() => {});
  }

  #gameEvent(record) {
    const { event, world_epoch, interaction_mode, reason, frame_id, session_id } = record;
    this.#latestEvent = { event, world_epoch, interaction_mode, reason, frame_id };
    this.#timeline('control', { type: 'game_event', ...this.#latestEvent, source: 'tactical_ui' });
    this.#publishLatest(session_id);
    if (!this.#motorCurrent(this.#motor)) return;
    if (event === 'world_epoch_changed' && reason === 'semantic_action_verified') return;
    const enteringUi = event === 'ui_mode_entered' || (event === 'cursor_visibility_changed' && interaction_mode === 'ui_cursor_free');
    if (!enteringUi && event !== 'motor_stalled') {
      if (interaction_mode === '3d_camera' && this.#tacticalEvent?.event !== 'motor_stalled') this.#tacticalEvent = undefined;
      return;
    }
    this.#tacticalEvent = this.#latestEvent;
    this.#startTactical();
  }

  #startTactical() {
    const motor = this.#motor;
    if (motor?.tacticalRunning || !motor?.ready || !this.#motorCurrent(motor) || !this.#tacticalEvent) return;
    motor.tacticalRunning = true;
    void this.#runTactical(motor).finally(() => {
      motor.tacticalRunning = false;
      this.#startTactical();
    }).catch(() => {});
  }

  async #runTactical(motor) {
    const { session, caller } = motor;
    const tactical = { tactical: true, source: 'tactical_ui', caller };
    let paused = false;
    try {
      this.#requireDelegate(caller);
      let event = this.#tacticalEvent;
      this.#tacticalEvent = undefined;
      await this.#motorRequest('pause_motor', motor, { ...tactical, paused: true });
      paused = true;
      while (this.#motorCurrent(motor) && (event || this.#tacticalEvent)) {
        event = this.#tacticalEvent ?? event;
        this.#tacticalEvent = undefined;
        const context = await this.#gameContext(session, 'system');
        if (!this.#motorCurrent(motor)) break;
        if (this.#tacticalEvent) { event = undefined; continue; }
        const preview = context.preview;
        const file = preview?.file && (event.frame_id == null || preview.frame_id >= event.frame_id)
          && await sessionFile(this.data, session, preview.file).catch(() => undefined);
        const observation = file ? { ...preview, file }
          : workerResult(await this.session.request('observe', { session_id: session, caller }));
        if (!this.#motorCurrent(motor)) break;
        if (this.#tacticalEvent) { event = undefined; continue; }
        const { provider, model } = this.state.planner;
        const action = await this.planner.request('tactical', { session_id: session, event, context: this.#safe(context),
          observation: this.#safe(observation), provider, model }, 30_000);
        event = undefined;
        if (!this.#motorCurrent(motor) || this.#tacticalEvent) continue;
        const operation = action?.operation;
        if (operation !== 'request_handoff' && !SEMANTIC_TOOLS.has(operation)) continue;
        const args = { ...action.args, session_id: session, expected_epoch: context.runtime.world_epoch };
        try {
          if (operation === 'request_handoff') {
            this.#requireDelegate(caller);
            const reason = optional(args.reason, 'reason', 500) ?? '请求玩家接管';
            await this.#motorRequest('stop', motor, { reason, caller: 'pi', expected_epoch: args.expected_epoch });
            this.#timeline('control', { type: 'handoff', reason, owner: this.state.owner, caller: 'pi', granted: false }, session);
            this.#audit(operation, 'tactical_ui', 'ok', args, false);
          } else {
            const result = await this.#gameOperation(operation, args, caller, motor.signal, { source: tactical.source, tacticalMotor: motor });
            this.#audit(operation, 'tactical_ui', 'ok', args, result.input_sent);
          }
        } catch (error) {
          this.#audit(operation, 'tactical_ui', error.code ?? 'error', args, false);
          this.#timeline('control', { type: 'tool_result', name: operation, source: 'tactical_ui',
            world_epoch: args.expected_epoch, code: error.code, error: error.message, input_sent: false }, session);
        }
      }
    } catch (error) {
      this.#timeline('control', { type: 'tactical_error', source: 'tactical_ui', error: error.message, input_sent: false }, session);
      if (this.#motorCurrent(motor)) {
        paused = false;
        const reason = '无法确认当前游戏画面或战术执行状态，请玩家接管';
        try {
          await this.#motorRequest('stop', motor, { reason, caller: 'pi' });
        } catch (failure) {
          this.#timeline('control', { type: 'tactical_error', source: 'tactical_ui', error: failure.message, input_sent: false }, session);
          if (!(failure instanceof ControlError) && this.#motorCurrent(motor)) {
            await this.stop(reason, { caller, cancelRun: false }).catch(() => {});
          }
        }
      }
    } finally {
      if (paused && this.#motorCurrent(motor)) {
        try {
          this.#requireDelegate(caller);
          await this.#motorRequest('pause_motor', motor, { ...tactical, paused: false });
        } catch (error) {
          this.#timeline('control', { type: 'tactical_error', source: 'tactical_ui', error: error.message, input_sent: false }, session);
        }
      }
    }
  }

  #decision(id, decision) {
    return this.#safe({ ...decision, frame_url: localMedia(id, decision.frame ?? decision.frame_url),
      after_frame_url: localMedia(id, decision.after_frame ?? decision.after_frame_url) });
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
      if (raw.phase === 'step' && raw.source !== 'motor_slice') continue;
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

  #activeApi() {
    return this.settings.api_profiles.find(({ id }) => id === this.settings.active_api_profile);
  }

  #modelConfigSnapshot() {
    const active = publicApi(this.#activeApi());
    return {
      backend: this.settings.backend,
      active_model_dir: this.settings.active_model_dir,
      saved_models: this.settings.saved_models,
      saved_remotes: this.settings.saved_remotes,
      launch_options: this.settings.launch_options,
      ssh_config: this.settings.ssh_config,
      endpoint: active.base_url,
      has_api_token: active.has_api_token,
      inference_api: active,
      api_profiles: this.settings.api_profiles.map(publicApi),
      active_api_profile: active.id,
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
    const hasChanges = MODEL_CONFIG_FIELDS.some((field) => args[field] !== undefined);
    if (!hasChanges) return this.#modelConfigSnapshot();
    if (this.#configuringApi || this.#transition) throw new ControlError('busy', '正在切换游戏会话或推理 API', 409);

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
    const fallback = defaultApi(nextLaunch.port);
    const previousApi = this.#activeApi();
    const profiles = args.api_profiles === undefined ? [...this.settings.api_profiles]
      : normalizeApiProfiles(args.api_profiles, this.settings.api_profiles, fallback);
    if (args.inference_api !== undefined && (!args.inference_api || typeof args.inference_api !== 'object' || Array.isArray(args.inference_api))) {
      throw new ControlError('invalid_argument', '推理 API 配置无效');
    }
    if (args.active_api_profile !== undefined) text(args.active_api_profile, 'active_api_profile', 64);
    if (args.inference_api?.id !== undefined) text(args.inference_api.id, 'id', 64);
    if (args.active_api_profile !== undefined && args.inference_api?.id !== undefined
        && args.active_api_profile !== args.inference_api.id) {
      throw new ControlError('invalid_argument', '推理 API 标识与活动配置不匹配');
    }
    const selected = args.active_api_profile ?? args.inference_api?.id
      ?? (profiles.some(({ id }) => id === previousApi.id) ? previousApi.id : profiles[0].id);
    const index = profiles.findIndex(({ id }) => id === selected);
    if (index === -1 && (!args.inference_api || selected !== args.inference_api.id || profiles.length >= 24)) {
      throw new ControlError('invalid_argument', '推理 API 配置不存在或列表已满');
    }
    const base = profiles[index] ?? { ...fallback, id: selected, label: selected };
    const patch = { ...args.inference_api, id: selected };
    if (args.endpoint !== undefined) patch.base_url = normalizeEndpoint(args.endpoint, nextLaunch.port);
    else if (patch.base_url === undefined && portChanged && nextBackend === 'local' && base.id === 'default'
        && base.base_url === `http://127.0.0.1:${this.settings.launch_options.port}`) patch.base_url = fallback.base_url;
    if (args.api_token !== undefined) patch.api_token = args.api_token;
    const active = normalizeApi(patch, base);
    profiles[index === -1 ? profiles.length : index] = active;
    if (this.state.session_id && JSON.stringify(workerApi(active)) !== JSON.stringify(workerApi(previousApi))) {
      this.#configuringApi = true;
      try { await this.session.request('set_endpoint', { ...workerApi(active), caller }, 7000); }
      catch (error) {
        error.message = redact(error.message, active.api_token ? [active.api_token] : []);
        throw error;
      } finally { this.#configuringApi = false; }
    }
    Object.assign(this.settings, { backend: nextBackend, launch_options: nextLaunch, saved_models: nextSaved,
      saved_remotes: nextRemotes, ssh_config: nextSsh, active_model_dir: nextActive,
      api_profiles: profiles, active_api_profile: active.id });
    if (nextActive) this.#ensureSavedModel(nextActive);
    this.#saveSettings();
    const snapshot = this.#modelConfigSnapshot();
    this.#change({ model_config: snapshot });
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

    if (args.action === 'start' && this.state.session_id) await this.stop('启动执行模型', { caller });
    const status = await this.session.request('model_start', {
      model_dir: rawDir,
      launch_options: launchOptions,
      caller,
    });
    this.#change({ model_runtime: status });
    if (status.state === 'running') {
      await this.#updateModelConfig({ backend: 'local', active_model_dir: rawDir, launch_options: launchOptions,
        endpoint: status.endpoint ?? `http://127.0.0.1:${launchOptions.port}`,
        inference_api: { protocol: 'lumine_sash', thinking_mode: launchOptions.mode === 'instant' ? 'instant' : 'adaptive' },
      }, caller);
    }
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
    if (caller !== 'ui') this.#requireDelegate(caller);
    const id = this.#sessionMatch(args.session_id);
    if (this.#activeRun || this.#transition) throw new ControlError('busy', '请先取消当前 Pi 目标', 409);
    const goal = text(args.text, 'text', 16_000);
    const runId = optional(args.run_id, 'run_id', 150) ?? randomUUID();
    const events = new AgentRun((event) => this.emit('event', event), optional(args.thread_id, 'thread_id', 150) ?? id, runId);
    const run = { events, id, caller, cancelled: false, controller: new AbortController(), turn: { text: '', thinking: '' } };
    this.#activeRun = run;
    this.#change({ agent: { run_id: runId, status: 'running', goal: this.#safe(goal), caller } });
    events.start();
    if (caller !== 'ui') events.send(EventType.CUSTOM, { name: 'external-prompt', value: { caller, text: this.#safe(goal) } });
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
      const context = run.cancelled ? undefined : await this.#gameContext(run.id, 'pi').catch(() => undefined);
      if (!run.cancelled) result = await this.planner.request('prompt', { text, context: this.#safe(context) }, 12 * 60_000);
    } catch (failure) {
      if (!run.cancelled) {
        error = 'Pi 请求失败。请检查已配置的 Provider、模型和本机凭据。';
        this.logger.write('error', 'planner', 'Pi 对话执行失败：' + this.#safe(failure?.message ?? error));
      }
    } finally {
      this.#dismissApproval(false);
      this.#activeRun = undefined;
      const status = run.cancelled ? 'cancelled' : error ? 'error' : 'completed';
      if (run.turn.text || run.turn.thinking || !run.recordedTurn || error) {
        this.#assistantTurn(run, { text: result?.text ?? run.turn.text, error, status });
      }
      this.#change({ agent: { ...this.state.agent, status, ...(error ? { error } : {}) } });
      run.events.finish({ ...this.#safe(result), error, cancelled: run.cancelled });
    }
  }

  #ask(run, toolId, instruction) {
    if (this.#approval) throw new ControlError('busy', '已有待处理的执行审批', 409);
    const data = { id: toolId, instruction: this.#safe(instruction), run_id: run.events.runId };
    const { promise, resolve } = Promise.withResolvers();
    const timer = setTimeout(() => this.#dismissApproval(false, toolId), 120_000);
    this.#approval = { data, resolve, timer, sessionId: run.id };
    this.#change({ approval: data });
    run.events.send(EventType.CUSTOM, { name: 'requires-action', value: data });
    this.#timeline('plan', { type: 'requires-action', instruction, tool_call_id: toolId, run_id: run.events.runId });
    return promise;
  }

  async #plannerTool(run, name, args, approved) {
    const signal = run.controller.signal;
    if (name === 'execute_subgoal') return this.#execute(args, run.caller, signal, approved, 'pi');
    if (GAME_INPUT.has(name)) return this.#gameOperation(name, args, run.caller, signal, { approved, source: 'strategic_brain' });
    if (run.caller !== 'ui' && (name === 'stop_execution' || name === 'request_handoff')) this.#requireDelegate(run.caller);
    switch (name) {
      case 'wait_and_observe':
        await delay(floatOption(args.seconds, 'seconds', 0.5, 15) * 1000, undefined, { signal });
        return this.#dispatch('observe_game', args, 'pi', signal);
      case 'focus_game':
        if (run.caller !== 'ui') this.#requireDelegate(run.caller);
        return this.session.request('focus', { session_id: this.#sessionMatch(args.session_id), caller: 'pi' }, 5000);
      case 'get_studio_context': {
        const { label, controls, scenario } = this.#binding.profile;
        const { autonomy, owner, sash, allow_external, timeline } = this.state;
        return { preset: { label, controls, scenario }, autonomy, owner, sash, allow_external,
          endpoint: this.#activeApi().base_url, timeline: timeline.slice(-8) };
      }
      case 'inspect_recent_decisions': {
        const limit = args.limit === undefined ? 8 : intOption(args.limit, 'limit', 1, 32);
        const decisions = this.state.timeline.filter((item) => item.type === 'decision' && item.phase === 'response').slice(-limit);
        return { decisions: decisions.map(({ request_id, instruction, thoughts, input_sent, steps_executed, error, duration, stop_reason }) =>
          ({ request_id, instruction, thoughts, input_sent, steps_executed, error, duration, stop_reason })) };
      }
      default: return this.#dispatch(name, args, 'pi', signal);
    }
  }

  async #tool(run, record) {
    const { id, session_id: session } = record;
    const name = record.name ?? ({ observe: 'observe_game', execute: 'execute_subgoal', stop: record.reason === 'Pi 停止执行' ? 'stop_execution' : 'request_handoff' })[record.op];
    if (session !== run.id || session !== this.state.session_id || run.cancelled || !TOOLS.has(name)) {
      this.planner.notify('tool_response', { tool_id: id, error: 'Pi 工具请求已过期' });
      return;
    }
    const toolId = record.call_id ?? record.tool_call_id ?? id;
    const displayArgs = GAME_TOOL_NAMES.has(name) ? { ...record.args } : toolArgs(record.args ?? record);
    delete displayArgs.session_id;
    const args = { ...displayArgs, session_id: session };
    run.events.tool(toolId, name, this.#safe(displayArgs));
    this.#timeline('plan', { type: 'tool', name, args: displayArgs, tool_call_id: toolId, run_id: run.events.runId, caller: 'pi' });
    let result;
    let error;
    let code;
    const writes = name === 'execute_subgoal' || GAME_INPUT.has(name);
    try {
      let approved = false;
      if ((name === 'execute_subgoal' || SEMANTIC_TOOLS.has(name)) && this.state.autonomy === 'approve' && run.caller === 'ui') {
        if (SEMANTIC_TOOLS.has(name)) validateGameOperation(name, args);
        const description = name === 'execute_subgoal' ? args.instruction : `${name} ${JSON.stringify(displayArgs)}`;
        if (!await this.#ask(run, toolId, description) || run.cancelled || this.state.autonomy !== 'approve') {
          throw denied('玩家未放行这一次执行');
        }
        approved = true;
      }
      result = await this.#plannerTool(run, name, args, approved);
    } catch (failure) {
      error = this.#safe(failure.message);
      code = failure.code ?? 'error';
    }
    this.#audit(name, 'pi', code ?? (result?.error ? 'error' : 'ok'), args, result?.input_sent ?? (writes ? false : undefined));
    const { image, after_image, raw, prompt, actions, slices, ...details } = result ?? {};
    const frame = details.after_frame ?? details.frame ?? details.file;
    const frame_url = details.after_frame_url ?? details.frame_url ?? details.url;
    const frame_id = details.after_frame_id ?? details.frame_id;
    const failure = error ?? details.error;
    this.#timeline('plan', { type: 'tool_result', name, tool_call_id: toolId, run_id: run.events.runId,
      request_id: details.request_id, summary: failure ?? details.stop_reason ?? (frame ? '已获取游戏画面' : '工具已完成'),
      frame, frame_url, frame_id, thoughts: details.thoughts, steps_executed: details.steps_executed,
      input_sent: details.input_sent ?? (writes ? false : undefined), code, error: failure, caller: 'pi' }, run.id);
    if (run.cancelled || run !== this.#activeRun) return;
    run.events.toolResult(toolId, error ? { code, error, input_sent: false } : this.#safe({ ...details, frame_url, frame_id }));
    this.planner.notify('tool_response', { tool_id: id, result: this.#safe(result), error, code, ...(error ? { input_sent: false } : {}) });
  }

  #sourceFor(operation) {
    if (operation === 'control_tunnel') return 'tunnel';
    if (['control_server', 'model_job', 'model_config', 'model_health', 'verify_shards', 'repair_shard', 'test_single_frame'].includes(operation)) return 'model';
    if (['planner_config', 'planner_models', 'delegate_goal', 'abort_goal'].includes(operation)) return 'planner';
    if (GAME_TOOL_NAMES.has(operation)) return 'session';
    if (['attach_window', 'select_preset', 'launch_game', 'list_windows', 'observe_game', 'execute_subgoal', 'stop_execution', 'request_handoff', 'finish_session'].includes(operation)) return 'session';
    return 'control';
  }

  #summarizeLogDetail(result) {
    if (result === null || result === undefined) return undefined;
    if (Array.isArray(result)) return { count: result.length };
    if (typeof result !== 'object') return { value: result };
    const { image, after_image, raw, prompt, actions, slices, models, entries, log_tail, ...rest } = result;
    const summary = { ...rest };
    if (image !== undefined || after_image !== undefined) summary.has_image = true;
    if (Array.isArray(slices)) summary.slice_count = slices.length;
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
    const initialSession = this.state.session_id;
    const traceExternal = EXTERNAL.has(caller) && (externalMutation(operation, args) || CONTROLLED.has(operation));
    const trace = (status, error) => {
      if (traceExternal) this.#timeline('control', { type: 'external_op', operation, caller, status, error,
        owner: this.state.owner, title: operation }, this.state.session_id ?? initialSession);
    };
    try {
      if (CONTROLLED.has(operation) && caller !== 'ui') throw denied('此操作需要可信桌面工作台');
      const result = await this.#dispatch(operation, args, caller, signal);
      const status = result?.error ? 'error' : 'ok';
      this.#audit(operation, caller, status, args, result?.input_sent ?? (GAME_INPUT.has(operation) ? false : undefined));
      trace(status, result?.error);
      const safeResult = this.#safe(result);
      if (this.#shouldLogOperation(operation, args)) {
        this.logger.write('info', this.#sourceFor(operation), `${operation} 完成（${caller}）`, this.#summarizeLogDetail(safeResult));
      }
      return safeResult;
    } catch (error) {
      error.message = this.#safe(error.message);
      trace(error.code ?? 'error', error.message);
      this.#audit(operation, caller, error.code ?? 'error', args, GAME_INPUT.has(operation) || error.status === 403 ? false : undefined);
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
    if (GAME_INPUT.has(operation)) return this.#gameOperation(operation, args, caller, signal);
    if (operation === 'get_game_context') {
      validateGameOperation(operation, args);
      return this.#gameContext(this.#sessionMatch(args.session_id), caller);
    }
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
        const active = this.#activeApi();
        const endpoint = args.endpoint === undefined ? active.base_url : normalizeEndpoint(args.endpoint, this.settings.launch_options.port);
        return this.session.request('health', { ...workerApi(active), endpoint,
          api_token: endpoint === active.base_url ? active.api_token : '', caller }, 15_000);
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
        const stopped = this.stop(reason, { caller, cancelRun: caller !== 'pi', owner });
        if (operation === 'request_handoff') this.#timeline('control', { type: 'handoff', reason, owner: this.state.owner, caller, granted: false });
        return stopped;
      }
      case 'focus_pause': return this.stop('浮窗进入交互，已暂停输入', { caller, cancelRun: false, keepApproval: !this.#execution });
      case 'set_autonomy': return this.#setAutonomy(args, caller);
      case 'set_external_access': return this.#setExternalAccess(args.allow_external, caller);
      case 'resolve_approval': {
        const id = text(args.id, 'id', 200);
        if (typeof args.approved !== 'boolean') throw new ControlError('invalid_argument', '审批结论无效');
        if (this.state.autonomy !== 'approve' || this.#approval?.sessionId !== this.state.session_id || !this.#dismissApproval(args.approved, id, caller)) {
          throw new ControlError('stale_approval', '此审批已作废', 409);
        }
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
    this.#invalidate({ cancelRun: true });
    await Promise.all([this.session.close(), this.planner.close()]);
  }
}
