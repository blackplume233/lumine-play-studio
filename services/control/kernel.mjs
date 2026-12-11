import { EventEmitter } from 'node:events';
import { randomUUID } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { readFile, stat } from 'node:fs/promises';
import { basename, join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { AgentRun, EventType, redact } from './ag-ui.mjs';
import { StudioLogger } from './logger.mjs';
import { localMedia, SESSION_ID, sessionFile, sessionFrame } from './media.mjs';
import { frameAgeMs } from './obs-bridge.mjs';
import { SessionRuntime } from './session.mjs';
import { Worker } from './worker.mjs';
import { GAME_TOOL_NAMES, SEMANTIC_TOOLS, validateGameTool } from './game-tools.mjs';
import { decomposeSemanticAction, semanticActionCatalog } from './semantic-actions.mjs';
import { GoalStore } from './goal-store.mjs';
import { BackgroundTasks } from './background-tasks.mjs';
import { listRpcOperations } from './rpc-catalog.mjs';

const ZERO = { keys: [], dx: 0, dy: 0, wheel: 0, accepted: false };
const TOOLS = new Set(['observe_game', 'execute_subgoal', 'stop_execution', 'request_handoff',
  'wait_and_observe', 'focus_game', 'get_studio_context', 'inspect_recent_decisions', 'claim_delegate', ...GAME_TOOL_NAMES]);
const GOAL_TOOLS = new Set(['goal_checkpoint', 'set_timer', 'cancel_timer', 'watch_game', 'list_tasks', 'task_status', 'cancel_task']);
const WAKE_POLLING_GUARD = new Set(['observe_game', 'wait_and_observe', 'update_goal', 'add_goal', 'reset_goal', 'clear_goal',
  'execute_subgoal', 'start_motor', 'perform_action', 'ui_click', 'ui_tap_key', 'ui_type_text', 'ui_hold_keys', 'ui_sequence']);
const TURN_SOFT_MS = 6 * 60_000;
const TURN_SOFT_CALLS = 28;
const WAKE_CONDITIONS = new Set(['task', 'any_task', 'world_epoch', 'state']);
const QUIET_OPS = new Set(['state', 'list_rpc', 'get_logs', 'get_goal_status', 'diag_snapshot',
  'list_goals', 'goal_status', 'list_tasks', 'task_status', 'get_studio_context', 'get_cerebellum_status', 'inspect_recent_decisions']);
const EXTERNAL = new Set(['cli', 'mcp']);
const AUTONOMY = new Set(['advise', 'approve', 'delegate']);
const FOREGROUND_WAIT_MS = 30_000;
const FOCUS_RETRY_MS = 1000;
const OBSERVE_WAIT_MS = 2000;
const UIPI_HINT = '目标游戏以管理员权限运行，输入和跨权限窗口采集受 UIPI 限制。建议以管理员身份启动 Studio。';
const MODEL_CONFIG_FIELDS = ['backend', 'active_model_dir', 'saved_models', 'saved_remotes', 'launch_options',
  'ssh_config', 'endpoint', 'api_token', 'inference_api', 'api_profiles', 'active_api_profile'];
const EXTERNAL_MUTATIONS = new Set(['attach_window', 'focus_game', 'select_preset', 'launch_game', 'import_extension', 'control_server',
  'repair_shard', 'test_single_frame', 'execute_subgoal', 'stop_execution', 'request_handoff', 'delegate_goal', 'abort_goal',
  'resume_goal', 'pause_goal', 'cancel_goal', 'cancel_task', 'planner_config', 'finish_session',
  'set_autonomy', 'set_external_access', 'set_auto_focus', 'set_bypass_permissions', 'claim_delegate',
  'resolve_approval', 'focus_pause', 'focus_transition', 'resume', 'clear_logs']);
const TACTICAL_EVENTS = new Set(['ui_mode_entered', 'motor_stalled', 'cursor_visibility_changed', 'world_epoch_changed']);
const MOTOR_COMMANDS = new Set(['start_motor', 'update_goal', 'pause_motor', 'stop_motor']);
const HTN_GOAL_WRITES = new Set(['add_goal', 'reset_goal', 'clear_goal']);
const PLANNER_FIELDS = ['provider', 'model', 'thinking_level', 'system_prompt'];
const THINKING_LEVELS = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh'];
const GAME_INPUT = new Set([...MOTOR_COMMANDS, ...SEMANTIC_TOOLS]);
const MAX_HELPER_HISTORY = 24;

function evaluateGoalPrecondition(precondition, context) {
  if (!precondition) return { ok: true };
  const mode = context?.runtime?.interaction_mode;
  const visible = context?.runtime?.cursor_state?.visible;
  if (precondition.mode && precondition.mode !== 'any') {
    if (precondition.mode === 'ui' && mode !== 'ui_cursor_free') {
      return { ok: false, reason: `前置条件不满足：期望界面模式 ui_cursor_free，当前为 ${mode ?? 'unknown'}` };
    }
    if (precondition.mode === '3d' && mode !== '3d_camera') {
      return { ok: false, reason: `前置条件不满足：期望大世界模式 3d_camera，当前为 ${mode ?? 'unknown'}` };
    }
  }
  if (typeof precondition.cursor_visible === 'boolean' && visible !== precondition.cursor_visible) {
    return { ok: false, reason: `前置条件不满足：期望鼠标可见性=${precondition.cursor_visible}，当前=${visible}` };
  }
  return { ok: true };
}

function validateGameOperation(operation, args) {
  try { return validateGameTool(operation, args); }
  catch (error) { throw new ControlError('invalid_argument', error.message); }
}

function workerResult(result) {
  if (result?.code && result.error) {
    const conflicts = ['stale_world_epoch', 'stale_session', 'stale_motor', 'busy'];
    const status = ['input_not_authorized', 'elevation_required'].includes(result.code) ? 403
      : conflicts.includes(result.code) ? 409 : 400;
    throw new ControlError(result.code, result.error, status);
  }
  return result;
}

function previewOf(id, frame) {
  if (!frame) return null;
  return {
    elapsed: frame.elapsed,
    frame_id: frame.frame_id,
    width: frame.width,
    height: frame.height,
    captured_at: Number.isFinite(frame.captured_at) ? frame.captured_at : null,
    age_ms: frameAgeMs(frame.captured_at),
    file: frame.file,
    url: localMedia(id, frame.file),
  };
}

function frameNewer(incoming, current) {
  if (!incoming) return false;
  if (!current) return true;
  const incomingAt = Number.isFinite(incoming.captured_at) ? incoming.captured_at : null;
  const currentAt = Number.isFinite(current.captured_at) ? current.captured_at : null;
  if (incomingAt !== null && currentAt !== null) {
    return incomingAt > currentAt
      || (incomingAt === currentAt && (incoming.frame_id ?? -1) >= (current.frame_id ?? -1));
  }
  if (incomingAt !== null) return true;
  if (currentAt !== null) return false;
  return (incoming.frame_id ?? -1) >= (current.frame_id ?? -1);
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

function goalId(value) {
  if (typeof value !== 'string' || !SESSION_ID.test(value)) throw new ControlError('invalid_argument', '目标标识无效');
  return value.toLowerCase();
}

function taskId(value) {
  if (typeof value !== 'string' || !/^(?:[a-f0-9]{32}|[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})$/i.test(value)) {
    throw new ControlError('invalid_argument', '后台任务标识无效');
  }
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

function plannerRole(patch, previous, label) {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)
    || Object.keys(patch).some((key) => !PLANNER_FIELDS.includes(key))) throw new ControlError('invalid_argument', `${label} 配置无效`);
  const role = { ...previous };
  for (const [key, max] of [['provider', 120], ['model', 220]]) {
    if (patch[key] !== undefined) role[key] = text(patch[key], `${label}.${key}`, max).trim();
  }
  if (Boolean(role.provider) !== Boolean(role.model)) throw new ControlError('invalid_argument', `${label} 需要同时配置 provider 和 model`);
  if (patch.thinking_level !== undefined) {
    if (!THINKING_LEVELS.includes(patch.thinking_level)) throw new ControlError('invalid_argument', `${label}.thinking_level 无效`);
    role.thinking_level = patch.thinking_level;
  }
  if (patch.system_prompt !== undefined) {
    if (typeof patch.system_prompt !== 'string' || patch.system_prompt.length > 8000) throw new ControlError('invalid_argument', `${label}.system_prompt 最多 8000 个字符`);
    role.system_prompt = patch.system_prompt;
  }
  return role;
}

function savedPlannerFields(settings) {
  const { thinking_level, system_prompt, fast } = settings;
  let savedFast = null;
  if (fast?.provider && fast?.model) {
    try { savedFast = plannerRole(fast, {}, 'fast'); } catch { /* Load the valid single-model configuration. */ }
  }
  return { ...(THINKING_LEVELS.includes(thinking_level) && { thinking_level }),
    ...(typeof system_prompt === 'string' && system_prompt.length <= 8000 && { system_prompt }), fast: savedFast };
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
  return EXTERNAL_MUTATIONS.has(operation) || GAME_INPUT.has(operation) || HTN_GOAL_WRITES.has(operation);
}

function toolArgs({ instruction, reason, seconds, limit, max_steps, max_seconds, thinking_mode, reset, stop_on_epoch_change, stop_on_state_change }) {
  return { instruction, reason, seconds, limit, max_steps, max_seconds, thinking_mode, reset, stop_on_epoch_change, stop_on_state_change };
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
      auto_focus: settings.auto_focus !== false,
      recording_minutes: Number.isInteger(settings.recording_minutes) && settings.recording_minutes >= 0 && settings.recording_minutes <= 15 ? settings.recording_minutes : 5,
      bypass_permissions: settings.bypass_permissions === true,
      provider: typeof settings.provider === 'string' ? settings.provider : '',
      model: typeof settings.model === 'string' ? settings.model : '',
      ...savedPlannerFields(settings),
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
      auto_focus: true,
      recording_minutes: 5,
      bypass_permissions: false,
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
  #execution;
  #stoppingInputs;
  #motor;
  #lastMotor;
  #latestFrame;
  #lastFrameSeen;
  #lastPlannerError;
  #latestEvent;
  #tacticalEvent;
  #activeGameInputs = new Set();
  #latestPending;
  #publishingLatest = false;
  #configuringApi = false;
  #configuringPlanner = false;
  #grantLoss = null;
  #bypassBlockedByHotkey = false;
  #goals;
  #tasks = new BackgroundTasks();
  #resumingGoal = false;
  #helpers = new Map();
  #cerebellumThoughts = [];
  #cerebellumHelp = null;

  constructor(root, data) {
    super();
    mkdirSync(data, { recursive: true });
    this.data = data;
    this.logger = new StudioLogger(data);
    this.settingsPath = join(data, 'control-settings.json');
    this.settings = readSettings(this.settingsPath, root);
    this.#goals = new GoalStore(data, (value) => this.#safe(value));
    this.#tasks.on('wake', (event) => this.#wakeGoal(event));
    this.logger.write('info', 'control', '控制内核已启动', {
      backend: this.settings.backend,
      endpoint: this.#activeApi().base_url,
      log_path: this.logger.path,
    });
    this.session = new SessionRuntime(root, data, (value) => this.#safe(value));
    this.planner = new Worker(root, data, 'planner');
    this.state = {
      owner: this.settings.autonomy === 'advise' ? 'advise' : 'player', autonomy: this.settings.autonomy,
      target: null, session_id: null, preset: this.settings.preset, allow_external: this.settings.allow_external,
      auto_focus: this.settings.auto_focus, bypass_permissions: this.settings.bypass_permissions,
      recording_minutes: this.settings.recording_minutes,
      obs: null, preview: null, telemetry: ZERO, sash: null, approval: null, agent: { status: 'idle' }, timeline: [], last_decision: null,
      planner: { provider: this.settings.provider, model: this.settings.model },
      model_config: this.#modelConfigSnapshot(),
      model_runtime: { state: 'idle' },
      tunnel_runtime: { state: 'idle' },
    };
    this.session.on('record', (record) => this.#onSession(record));
    this.session.on('obs', (record) => this.#onObs(record));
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

  #saveSettings(settings = this.settings) {
    const temporary = `${this.settingsPath}.new`;
    writeFileSync(temporary, `${JSON.stringify(settings, null, 2)}\n`, { mode: 0o600 });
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
    this.planner.notify('close_binding', { session_id: this.state.session_id }, { start: false });
    this.#latestFrame = undefined;
    this.#lastFrameSeen = undefined;
    this.#latestEvent = undefined;
    this.#lastMotor = undefined;
    this.#change({ target: null, session_id: null, obs: null, preview: null, telemetry: ZERO, sash: null, timeline: [], last_decision: null });
  }

  #onObs(record) {
    const id = this.state.session_id;
    if (!id || (record && record.session_id !== id)) return;
    const { latest, ...status } = record ?? {};
    const previous = this.state.preview;
    const previousObs = this.state.obs;
    const statusAt = Number.isFinite(record?.status_at) ? record.status_at : Date.now();
    const usable = !['starting', 'unreachable', 'offline'].includes(record?.state);
    const previousFrame = this.#latestFrame;
    let nextFrame;
    if (usable && latest) {
      const candidate = { ...latest, session_id: id, observed_at: statusAt };
      nextFrame = frameNewer(candidate, previousFrame) ? candidate : previousFrame;
    } else if (previousFrame && statusAt < (previousFrame.observed_at ?? 0)) {
      // A status request started before a successful explicit observation may
      // still report the previous pending evidence; keep that observation.
      nextFrame = previousFrame;
    } else {
      nextFrame = undefined;
    }
    this.#latestFrame = nextFrame;
    const elevated = Boolean(record?.uipi_elevated || this.state.target?.uipi_elevated);
    const obs = record && { ...status, frame_changed: record.frame_hash_changed ?? false,
      uipi_elevated: elevated, target_integrity: record.target_integrity ?? this.state.target?.target_integrity,
      hint: elevated ? UIPI_HINT : null };
    if (obs?.last_error && obs.last_error !== previousObs?.last_error) {
      this.logger.write('warn', 'obs', this.#safe(obs.last_error));
    }
    const preview = previewOf(id, nextFrame);
    const changed = Boolean(previous) !== Boolean(preview)
      || previousObs?.state !== obs?.state
      || Boolean(previousObs?.last_error) !== Boolean(obs?.last_error);
    if (nextFrame) this.#lastFrameSeen = nextFrame;
    this.#change({ obs, preview });
    if (changed || (Number.isFinite(obs?.unique_frames) && obs.unique_frames > (previousObs?.unique_frames ?? 0))) {
      this.#tasks.signal({ type: 'state', session_id: id, frame_id: preview?.frame_id });
    }
    if (changed) this.#publishLatest(id);
  }

  #onSession(record) {
    if (record.type === 'error' && record.error) {
      this.logger.write('error', 'session', this.#safe(String(record.error)));
    }
    if (record.session_id === this.state.session_id) {
      if (record.type === 'telemetry') {
        const { held, keys, dx, dy, wheel, accepted, slice, elapsed, input_sent, request_id } = record;
        this.#change({ telemetry: { keys: held ?? keys ?? [], dx, dy, wheel, accepted, slice, elapsed, input_sent, request_id },
          ...(record.sash === undefined ? {} : { sash: record.sash }) });
      } else if (record.type === 'sash') this.#change({ sash: record.sash ?? null });
      else if (record.type === 'grant') {
        if (['expired', 'revoked'].includes(record.state) && record.reason) this.#grantLoss = record.reason;
        if (record.state === 'revoked' && /Ctrl\+F12|玩家按.*接管/i.test(String(record.reason ?? ''))) {
          this.#bypassBlockedByHotkey = true;
        }
        const authority = this.#authority;
        if (authority?.grantId === record.grant_id) {
          if (record.state === 'active') {
            authority.armed = true;
            this.#grantLoss = null;
            this.#change({ owner: 'agent' });
          } else if (record.state === 'suspended') {
            this.#clearMotor(undefined, 'failed', { stop_reason: 'focus_lost' });
            void this.#tasks.cancelWhere((task) => task.session_id === record.session_id && task.type === 'sequence', record.reason)
              .catch((error) => this.logger.write('error', 'session', this.#safe(error.message)));
            this.#change({ owner: 'player', telemetry: ZERO });
          } else if (['expired', 'revoked'].includes(record.state)) {
            this.#invalidate({ cancelRun: true, goalStatus: 'interrupted', reason: record.reason });
            this.#timeline('control', { type: 'stop', reason: record.reason, owner: this.state.owner });
          }
        } else if (this.#execution?.oneShot && this.#execution.grantId === record.grant_id && ['expired', 'revoked'].includes(record.state)) {
          this.#invalidate({ cancelRun: true, goalStatus: 'interrupted', reason: record.reason });
          this.#timeline('control', { type: 'stop', reason: record.reason, owner: this.state.owner });
        }
      } else if (record.type === 'game_event' && TACTICAL_EVENTS.has(record.event)) {
        this.#gameEvent(record);
      } else if (record.type === 'motor') {
        this.#motorEvent(record);
      } else if (record.type === 'cerebellum_signal') {
        this.#onCerebellumSignal(record);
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
      input_steps, thought_count, step, duration, instruction, error, input_sent, stop_reason, source, motor_id, goal_epoch, world_epoch,
      run_id, tool_call_id, goal_id, request_ms, cursor_frame } = decision;
    if (id === this.state.session_id && motor_id && this.#lastMotor?.motor_id === motor_id && phase === 'step') {
      if (Number.isInteger(steps_executed)) this.#lastMotor.steps_executed = steps_executed;
      if (Number.isInteger(input_steps)) this.#lastMotor.input_steps = input_steps;
      if (Number.isInteger(thought_count)) this.#lastMotor.thought_count = thought_count;
      this.#lastMotor.last_step_input = Boolean(input_sent);
      const stepThought = decision.thought ?? thoughts?.[0];
      if (typeof stepThought === 'string' && stepThought.trim()) {
        const line = stepThought.trim().slice(0, 300);
        this.#cerebellumThoughts.push(line);
        if (this.#cerebellumThoughts.length > 6) this.#cerebellumThoughts.shift();
        if (this.#motor?.id === motor_id) {
          this.#motor.thoughts.push(line);
          if (this.#motor.thoughts.length > 8) this.#motor.thoughts.shift();
          if (decision.mode === 'observe' || this.#motor.mode === 'observe') {
            this.#motor.lastObservation = { frame_id: frame_id ?? null, summary: line, at: Date.now() };
          }
        }
      }
    }
    const actions = phase === 'step' && Array.isArray(decision.actions) ? decision.actions : undefined;
    const slices = phase === 'step' && Array.isArray(decision.slices) ? decision.slices : undefined;
    const diagnostic = phase === 'step' && typeof decision.diagnostic === 'boolean' ? decision.diagnostic : undefined;
    const thought = phase === 'step' ? decision.thought ?? thoughts?.[0] : undefined;
    const raw = phase === 'step' && typeof decision.raw === 'string' ? this.#safe(decision.raw).slice(0, 800) : undefined;
    this.#timeline('model', { type: 'decision', phase, request_id, frame, frame_id, frame_elapsed: elapsed,
      frame_url: localMedia(id, frame), after_frame, after_frame_id, after_frame_url: localMedia(id, after_frame),
      thoughts, steps_executed, ...(input_steps !== undefined && { input_steps }), ...(thought_count !== undefined && { thought_count }),
      step, duration, instruction, error, input_sent, stop_reason,
      source, motor_id, goal_epoch, world_epoch, run_id, tool_call_id, goal_id, thought, raw, request_ms, cursor_frame,
      ...(actions === undefined ? {} : { actions }),
      ...(slices === undefined ? {} : { slices }),
      ...(diagnostic === undefined ? {} : { diagnostic }) }, id);
  }

  #onPlanner(record) {
    const run = this.#activeRun;
    if (!run || run.cancelled || (record.run_id !== undefined && record.run_id !== run.events.runId)) {
      if (record.type === 'tool') this.planner.notify('tool_response', { tool_id: record.id, error: 'Pi 工具请求已过期' });
      return;
    }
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

  #assistantTurn(run, { text, thinking, error, status } = {}) {
    const turn = run.turn;
    const safeText = this.#safe(text || turn.text).slice(0, 16_000);
    const safeThinking = this.#safe(thinking || turn.thinking).slice(0, 1500);
    if (safeText || safeThinking || error || status) {
      this.#timeline('plan', { type: 'assistant_turn', caller: 'pi', run_id: run.events.runId, goal_id: run.goalId,
        text: safeText, thinking_summary: safeThinking, status, error }, run.id);
      if (!run.cancelled) {
        if (!turn.thinking && safeThinking) run.events.delta(safeThinking, true);
        if (!turn.text && safeText) run.events.delta(safeText);
      }
      run.recordedTurn = true;
      run.recordedError = error;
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
      run_id: gate.data.run_id, goal_id: gate.data.goal_id, owner: this.state.owner }, gate.sessionId);
    gate.resolve(approved);
    return true;
  }

  #invalidate({ cancelRun = false, owner, keepApproval = false, goalStatus = 'interrupted', reason } = {}) {
    ++this.#epoch;
    this.#authority = undefined;
    this.#execution = undefined;
    this.#clearMotor(undefined, 'cancelled', { stop_reason: 'revoked' });
    this.#activeGameInputs.clear();
    if (!keepApproval) this.#dismissApproval(false);
    if (cancelRun && this.#activeRun && !this.#activeRun.cancelled) {
      this.#activeRun.goalEnd ??= { status: goalStatus, reason };
      this.#activeRun.cancelled = true;
      this.#activeRun.controller.abort();
      this.#change({ agent: { ...this.state.agent, status: 'cancelled' } });
      void this.planner.request('cancel', {}, 15_000).catch(() => {});
    }
    const next = owner ?? (this.state.autonomy === 'advise' ? 'advise' : 'player');
    this.#change({ owner: next, telemetry: ZERO });
  }

  async stop(reason, { cancelRun = true, owner, keepApproval = false, caller = 'system', goalStatus = 'interrupted', trace } = {}) {
    if (this.#authority) this.#grantLoss = reason;
    this.#invalidate({ cancelRun, owner, keepApproval, goalStatus, reason });
    let stopped;
    try {
      stopped = this.state.session_id
        ? await this.session.request('stop', { reason, caller }, 5000)
        : { granted: false, released: true, grant_pending: false };
    } finally {
      this.#timeline('control', { type: 'stop', owner: this.state.owner, reason, released: stopped?.released, caller, ...trace });
    }
    return stopped;
  }

  async #stopPlannerInputs(session, reason, trace) {
    const authority = this.#authority;
    if (this.state.autonomy !== 'delegate' || !authority?.armed || authority.session !== session) {
      const stopped = await this.stop(reason, { caller: 'pi', cancelRun: false, trace });
      return { ...stopped, input_sent: false };
    }
    if (this.#stoppingInputs) throw new ControlError('busy', '正在停止当前输入', 409);
    const epoch = ++this.#epoch;
    const motor = this.#motor;
    const execution = this.#execution;
    const inputs = Array.from(this.#activeGameInputs, ({ done }) => done.promise);
    if (motor) motor.cancelling = true;
    this.#dismissApproval(false);
    this.#change({ telemetry: ZERO });

    const release = this.session.request('stop', { session_id: session, grant_id: authority.grantId,
      preserve_delegate: true, reason, caller: 'pi' }, 5000).then(workerResult).then((receipt) => {
      if (receipt?.released !== true) throw new ControlError('input_rejected', '系统没有释放全部输入', 409);
      return receipt;
    });
    this.#stoppingInputs = { session, release };
    let receipt;
    try {
      const cancelling = this.#tasks.cancelWhere((task) => task.session_id === session && task.type === 'sequence', reason);
      [receipt] = await Promise.all([release, cancelling, execution?.done?.promise, ...inputs]);
      return { ...receipt, input_sent: false,
        ...(execution && { request_id: execution.requestId }), ...(motor && { motor_id: motor.id }) };
    } catch (error) {
      if (epoch === this.#epoch && authority === this.#authority) {
        await this.stop('未能确认释放输入，已撤销授权', { caller: 'pi', cancelRun: false });
      }
      throw error;
    } finally {
      this.#stoppingInputs = undefined;
      this.#clearMotor(motor, 'cancelled', { stop_reason: reason });
      this.#timeline('control', { type: 'stop', caller: 'pi', reason, owner: this.state.owner, released: receipt?.released,
        ...trace, motor_id: motor?.id, request_id: execution?.requestId }, session);
    }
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
    if (this.#transition || this.#configuringApi || this.#configuringPlanner) throw new ControlError('busy', '正在切换游戏会话或模型配置', 409);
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
      if (previous) this.planner.notify('close_binding', { session_id: this.state.session_id }, { start: false });
      this.#latestFrame = undefined;
      this.#lastFrameSeen = undefined;
      this.#latestEvent = undefined;
      this.#lastMotor = undefined;
      this.#change({ target: null, session_id: null, obs: null, preview: null, telemetry: ZERO, sash: null, timeline: [], last_decision: null });
      if (!binding) return { finished: true };
      this.#persistPreset(binding);
      if (!hwnd) return { preset: this.state.preset, target: null, session_id: null };
      await this.session.request('set_endpoint', { ...workerApi(this.#activeApi()), caller }, 7000);
      const origin = performance.now();
      const attached = await this.session.request('attach', { ...this.#presetFields(binding), hwnd, caller,
        video_limit_seconds: this.settings.recording_minutes * 60 }, 30_000);
      this.#binding = binding;
      this.#sessionOrigins.set(attached.session_id, origin);
      this.#change({ target: attached.target, session_id: attached.session_id });
      this.#onObs(this.session.obs.snapshot());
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
    if (caller === 'ui' && mode === 'delegate') this.#bypassBlockedByHotkey = false;
    const id = mode === 'delegate' ? this.#sessionMatch() : undefined;
    if (id && this.state.autonomy === 'delegate' && this.#authority?.session === id
        && this.#authority.armed && external === this.settings.allow_external) {
      if (this.state.owner !== 'agent') await this.#autoFocus(id, caller);
      return this.state;
    }
    const epoch = this.#epoch + 1;
    const externalChanged = external !== this.settings.allow_external;
    Object.assign(this.settings, { autonomy: mode, allow_external: external });
    this.#saveSettings();
    const preserveObservation = id && this.state.autonomy === 'advise' && this.#motor?.observeOnly
      && !this.#authority && !this.#execution && this.#activeGameInputs.size === 0
      && (!EXTERNAL.has(this.#motor.caller) || external)
      && (!EXTERNAL.has(this.#activeRun?.caller) || external);
    const stopped = preserveObservation ? undefined : this.stop('玩家变更自主权挡位', { caller,
      cancelRun: EXTERNAL.has(this.#activeRun?.caller) && (mode === 'advise' || !external),
      owner: mode === 'advise' ? 'advise' : 'player' });
    if (preserveObservation) {
      this.#epoch = epoch;
      this.#change({ owner: 'player' });
    }
    this.#change({ autonomy: mode, allow_external: external });
    this.#timeline('control', { type: 'autonomy', mode, owner: this.state.owner, caller });
    if (externalChanged) this.#timeline('control', { type: 'external_access', allow_external: external, caller });
    await stopped;
    if (!id) return this.state;
    if (epoch !== this.#epoch || this.#transition) throw denied('授权请求已取消');
    const authority = { session: id, grantId: randomUUID().replaceAll('-', ''), armed: false };
    this.#authority = authority;
    try {
      await this.session.request('grant', { session_id: id, grant_id: authority.grantId, mode: 'delegate', caller });
      if (authority !== this.#authority) throw denied('授权请求已取消');
      authority.armed = true;
      this.#grantLoss = null;
    } catch (error) {
      if (authority === this.#authority) await this.stop('授权失败', { caller, cancelRun: false });
      throw error;
    }
    await this.#autoFocus(id, caller);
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

  #setAutoFocus(auto_focus) {
    if (typeof auto_focus !== 'boolean') throw new ControlError('invalid_argument', 'auto_focus 必须是布尔值');
    if (this.settings.auto_focus !== auto_focus) {
      this.#saveSettings({ ...this.settings, auto_focus });
      this.settings.auto_focus = auto_focus;
      this.#change({ auto_focus });
    }
    return { auto_focus };
  }

  #setRecordingMinutes(recording_minutes) {
    if (!Number.isInteger(recording_minutes) || recording_minutes < 0 || recording_minutes > 15) {
      throw new ControlError('invalid_argument', '录像时长必须为 0 到 15 分钟的整数');
    }
    if (this.settings.recording_minutes !== recording_minutes) {
      this.#saveSettings({ ...this.settings, recording_minutes });
      this.settings.recording_minutes = recording_minutes;
      this.#change({ recording_minutes });
    }
    return { recording_minutes };
  }

  #canBypass() {
    return this.settings.bypass_permissions === true && !this.#bypassBlockedByHotkey;
  }

  async #setBypassPermissions(args, caller) {
    if (typeof args.bypass !== 'boolean') throw new ControlError('invalid_argument', 'bypass 必须是布尔值');
    const bypass = args.bypass;
    if (!bypass || caller === 'ui') this.#bypassBlockedByHotkey = false;
    if (this.settings.bypass_permissions !== bypass) {
      this.settings.bypass_permissions = bypass;
      this.#saveSettings();
      this.#change({ bypass_permissions: bypass });
      this.#timeline('control', { type: 'bypass_permissions', bypass_permissions: bypass, caller });
    }
    if (bypass && this.state.session_id && this.#canBypass()) {
      await this.#setAutonomy({ mode: 'delegate', allow_external: true }, caller);
    }
    return {
      bypass_permissions: this.settings.bypass_permissions,
      autonomy: this.state.autonomy,
      allow_external: this.state.allow_external,
      owner: this.state.owner,
    };
  }

  async #ensureDelegate(caller, requestedSessionId) {
    if (!this.#canBypass()) return this.#requireDelegate(caller);
    const id = this.#sessionMatch(requestedSessionId);
    const authority = this.#authority;
    if (this.state.autonomy === 'delegate' && authority?.session === id && authority.armed
        && (caller === 'ui' || caller === 'pi' || (EXTERNAL.has(caller) && this.settings.allow_external))) {
      return authority;
    }
    await this.#setAutonomy({ mode: 'delegate', allow_external: true }, caller);
    if (caller === 'pi') {
      if (!this.#authority || this.#authority.session !== id || !this.#authority.armed) {
        throw denied('当前会话没有生效的委托授权');
      }
      return this.#authority;
    }
    return this.#requireDelegate(caller);
  }

  async #claimDelegate(args, caller) {
    if (!this.settings.bypass_permissions) {
      throw denied('未开启 Bypass 自动授权模式，无法通过 claim_delegate 获取委托权限');
    }
    if (this.#bypassBlockedByHotkey) {
      throw denied('玩家已通过紧急接管暂停 Bypass 自动授权，请在工作台重新开启或发起新目标');
    }
    const session = this.#sessionMatch(args?.session_id);
    const authority = await this.#ensureDelegate(caller, session);
    if (this.state.owner !== 'agent') await this.#autoFocus(session, caller);
    return {
      granted: true,
      autonomy: this.state.autonomy,
      allow_external: this.state.allow_external,
      owner: this.state.owner,
      session_id: session,
      grant_id: authority.grantId,
    };
  }

  #autoFocus(session_id, caller) {
    if (this.settings.auto_focus && this.state.autonomy === 'delegate' && this.state.session_id === session_id) {
      return this.session.request('focus', { session_id, caller }, 1500).catch(() => undefined);
    }
  }

  #requireDelegate(caller) {
    if (this.state.autonomy === 'advise') throw denied('仅建议挡位禁止发送键鼠');
    const authority = this.#authority;
    const trusted = caller === 'ui';
    const external = EXTERNAL.has(caller);
    if (this.state.autonomy !== 'delegate') {
      throw denied(trusted
        ? '当前是「审批执行」挡位，连续或无人值守执行需要切换到「委托托管」'
        : '外部连续执行需要「委托托管」和 CLI/MCP 执行权限');
    }
    if (!authority) {
      throw denied(`当前会话没有生效的委托授权${this.#grantLoss ? `（${this.#grantLoss}）` : ''}：请重新授权`);
    }
    if (authority.session !== this.state.session_id) {
      throw denied('委托授权属于上一个游戏会话，请为当前会话重新授权');
    }
    if (!authority.armed) {
      throw denied('委托授权正在提交，请稍后重试');
    }
    if (!(trusted || (external && this.settings.allow_external))) {
      throw denied(external ? 'CLI/MCP 外部调用还需开启「外部执行」权限' : '当前调用方没有发送键鼠的权限');
    }
    return authority;
  }

  #canApprove(caller) {
    return this.state.autonomy === 'approve' && (caller === 'ui' || (EXTERNAL.has(caller) && this.settings.allow_external));
  }

  #requireGoalAccess(caller) {
    if (caller !== 'ui' && !this.#canApprove(caller)) this.#requireDelegate(caller);
  }

  async #waitForGrant(epoch, id, signal, caller, grantId, authority, { waitForIdle = true, allowResume = true } = {}) {
    const deadline = performance.now() + FOREGROUND_WAIT_MS;
    let nextFocus = -Infinity;
    let focused = false;
    let focusFailures = 0;
    const check = () => {
      if (this.#epoch !== epoch || signal?.aborted || this.state.session_id !== id) throw denied('操作授权已作废');
      if (authority && this.#requireDelegate(caller) !== authority) throw denied('操作授权已作废');
    };
    do {
      check();
      const status = await this.session.request('status', { session_id: id }, 1500);
      check();
      if (status.session_id !== id) throw denied('游戏会话已切换');
      if (status.target?.uipi_elevated) throw denied(UIPI_HINT);
      focused = status.focused;
      if (status.granted && focused && status.grant?.id === grantId && (!waitForIdle || !status.inflight)) return;
      const pending = (status.grant_pending && status.grant?.id === grantId) || status.suspended_grant_id === grantId;
      if (!pending && !(status.granted && status.grant?.id === grantId)) throw denied('当前会话的执行授权已失效');
      if (!allowResume) break;
      if (authority && this.settings.auto_focus && !focused && !status.focus_transition && performance.now() >= nextFocus) {
        const focusResult = await this.#autoFocus(id, caller);
        if (focusResult && focusResult.focused === false) focusFailures += 1;
        else focusFailures = 0;
        if (focusFailures >= 3) break;
        nextFocus = performance.now() + FOCUS_RETRY_MS;
      }
      await delay(60, undefined, { signal });
    } while (performance.now() < deadline);
    if (focused && waitForIdle) throw new ControlError('busy', '已绑定游戏窗口仍有动作在执行', 409);
    throw denied(this.settings.auto_focus ? '未能将已绑定游戏窗口切到前台' : '已绑定的游戏窗口未在前台，请切回游戏');
  }

  async #execute(args, caller, signal, oneShot = false, source = caller, trace = {}) {
    const authority = oneShot ? undefined : await this.#ensureDelegate(caller, args.session_id);
    if (this.#transition || this.#execution || this.#configuringApi || this.#stoppingInputs) {
      throw new ControlError('busy', '另一个执行请求仍在处理', 409);
    }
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
    if (signal?.aborted || (oneShot && !this.#canApprove(caller))) throw denied('操作授权已作废');
    const grantId = authority?.grantId ?? randomUUID().replaceAll('-', '');
    const execution = { caller, oneShot, grantId, requestId: trace.request_id ?? randomUUID(), done: Promise.withResolvers() };
    this.#execution = execution;
    const onAbort = () => {
      if (this.#execution === execution) void this.stop('一次审批请求已取消', { caller, cancelRun: false }).catch(() => {});
    };
    if (oneShot) signal?.addEventListener('abort', onAbort, { once: true });
    try {
      if (oneShot) await this.session.request('grant', { session_id: id, grant_id: grantId, mode: 'once', duration_ms: 30_000, caller });
      await this.#waitForGrant(epoch, id, signal, caller, grantId, authority);
      if (epoch !== this.#epoch || signal?.aborted) throw denied('操作授权已作废');
      if (authority) this.#requireDelegate(caller);
      this.#change({ owner: 'agent' });
      const result = workerResult(await this.session.request('execute', { session_id: id, grant_id: grantId, instruction,
        caller: source, signal, ...trace, request_id: execution.requestId, ...options }, 105_000));
      if (signal?.aborted) throw denied('执行请求已取消');
      return this.#decision(id, result);
    } finally {
      signal?.removeEventListener('abort', onAbort);
      execution.done.resolve();
      if (execution === this.#execution) {
        this.#execution = undefined;
        if (oneShot) await this.stop('一次审批已用完', { cancelRun: false, caller }).catch(() => {});
      }
    }
  }

  #clearMotor(motor = this.#motor, status = 'completed', result) {
    if (!motor || motor !== this.#motor) return;
    if (this.#lastMotor?.motor_id === motor.id) {
      this.#lastMotor.state = status;
      this.#lastMotor.stop_reason = result?.stop_reason ?? null;
    }
    this.#motor = undefined;
    this.#tacticalEvent = undefined;
    motor.signal?.removeEventListener('abort', motor.onAbort);
    this.#tasks.settle(motor.id, status, result);
  }

  #motorEvent(record) {
    const motor = this.#motor;
    if (motor && record.motor_id === motor.id && record.state === 'stopped') {
      motor.stopped = true;
      const stop_reason = record.stop_reason ?? record.reason;
      const status = motor.cancelling || stop_reason === 'stop_motor' ? 'cancelled'
        : stop_reason === 'completed' ? 'completed' : 'failed';
      this.#clearMotor(motor, status, { stop_reason });
    }
    this.#timeline('model', { ...(motor && motor.id === record.motor_id && motor.trace), ...record, source: 'motor_slice' });
    this.#publishLatest(record.session_id);
  }

  #motorCurrent(motor) {
    return !!motor && motor === this.#motor && motor.session === this.state.session_id
      && (motor.observeOnly || motor.authority === this.#authority)
      && !motor.signal?.aborted && !motor.cancelling
      && (!EXTERNAL.has(motor.caller) || this.settings.allow_external);
  }

  #motorRequest(operation, motor, args) {
    return this.session.request(operation, {
      ...args,
      session_id: motor.session,
      ...(motor.authority?.grantId && { grant_id: motor.authority.grantId }),
      motor_id: motor.id,
    }, 5000).then(workerResult);
  }

  #cerebellumStatus(sessionId) {
    const motor = this.#motor && (!sessionId || this.#motor.session === sessionId) ? this.#motor : undefined;
    const stats = this.#lastMotor && (!sessionId || !motor || this.#lastMotor.motor_id === motor.id) ? this.#lastMotor : null;
    const helpers = Array.from(this.#helpers.values())
      .filter((entry) => !sessionId || entry.session_id === sessionId)
      .slice(-12);
    return {
      session_id: sessionId ?? this.state.session_id ?? null,
      executor: {
        agent_id: motor?.id ?? stats?.motor_id ?? null,
        role: 'executor',
        mode: motor ? (motor.mode ?? 'execute') : (stats?.mode ?? 'idle'),
        has_input_authority: Boolean(motor && !motor.observeOnly),
        state: motor ? (motor.paused || motor.feedback ? 'paused' : 'running') : (stats?.state ?? 'idle'),
        allow_ui: motor ? Boolean(motor.allowUi) : false,
        active_goal: motor ? {
          goal_id: motor.activeGoalId,
          mode: motor.mode ?? 'execute',
          instruction: motor.currentInstruction,
          started_at: motor.goalStartedAt,
        } : null,
        queued_goals: motor ? motor.queue.map((item) => ({ ...item })) : [],
        completed_goals: motor ? motor.history.slice(-8).map((item) => ({ ...item })) : [],
        feedback: motor?.feedback ?? null,
        last_observation: motor?.lastObservation ?? null,
        help_request: motor?.helpRequest ?? this.#cerebellumHelp,
        last_thoughts: (motor?.thoughts ?? this.#cerebellumThoughts).slice(-6),
        recent_thoughts: (motor?.thoughts ?? this.#cerebellumThoughts).slice(-6),
        stats: stats ? { ...stats } : null,
      },
      helpers,
    };
  }

  #onCerebellumSignal(record) {
    const motor = this.#motor;
    if (!motor || record.session_id !== motor.session || record.motor_id !== motor.id || !this.#motorCurrent(motor)
        || (motor.goalEpoch !== undefined && motor.goalEpoch !== record.goal_epoch) || !record.signal || motor.feedback) return;
    motor.feedback = { ...record.signal, frame_id: record.frame_id ?? null };
    if (record.signal?.kind === 'goal_done') {
      const doneNode = motor.nodes.get(motor.activeGoalId) ?? {
        goal_id: motor.activeGoalId, instruction: motor.currentInstruction,
      };
      doneNode.status = 'completed';
      motor.nodes.set(doneNode.goal_id, doneNode);
      if (motor.mode === 'observe' || doneNode?.mode === 'observe') {
        const obsText = (record.signal.message || record.thought || '').trim();
        if (obsText) motor.lastObservation = { frame_id: record.frame_id ?? null, summary: obsText.slice(0, 500), at: Date.now() };
      }
      motor.history.push({
        goal_id: motor.activeGoalId, instruction: motor.currentInstruction, status: 'completed',
        frame_id: record.frame_id ?? null, summary: record.signal.message, completed_at: Date.now(),
      });
      if (motor.history.length > 16) motor.history.shift();
      if (motor.queue.length > 0) {
        this.#advanceAfterDone(motor, record.frame_id);
        return;
      }
      this.#timeline('control', { type: 'cerebellum_goal_done', source: 'strategic_goal', motor_id: motor.id,
        active_goal_id: motor.activeGoalId, instruction: motor.currentInstruction, frame_id: record.frame_id,
        message: record.signal.message }, motor.session);
      this.#wakeGoal({ type: 'cerebellum_goal_done', session_id: motor.session, goal_id: motor.trace?.goal_id,
        motor_id: motor.id, active_goal: motor.currentInstruction, frame_id: record.frame_id, message: record.signal.message });
      this.#tasks.signal({ type: 'state', session_id: motor.session, event: 'cerebellum_goal_done',
        reason: record.signal.message, frame_id: record.frame_id });
      this.#publishLatest(motor.session);
      return;
    }
    if (record.signal?.kind === 'goal_failed') {
      const failedNode = motor.nodes.get(motor.activeGoalId) ?? {
        goal_id: motor.activeGoalId, instruction: motor.currentInstruction, status: 'failed',
      };
      void this.#failGoalSequence(motor, failedNode, 'goal_failed', record.signal.message || '小脑报告子目标执行失败', record.frame_id);
      return;
    }
    if (record.signal?.kind === 'help_request') {
      const { code } = record.signal;
      const help = {
        id: randomUUID(), kind: 'help_request', message: record.signal.message,
        frame_id: record.frame_id ?? null, thought: record.thought, at: Date.now(), ...(code && { code }),
      };
      motor.helpRequest = help;
      this.#cerebellumHelp = help;
      this.#timeline('control', { type: 'cerebellum_help_request', source: 'strategic_goal', motor_id: motor.id, ...help }, motor.session);
      this.#wakeGoal({ type: 'cerebellum_help_request', session_id: motor.session, goal_id: motor.trace?.goal_id,
        motor_id: motor.id, active_goal: motor.currentInstruction, queue_length: motor.queue.length, help: this.#safe(help) });
      this.#tasks.signal({ type: 'state', session_id: motor.session, event: 'cerebellum_help',
        reason: record.signal.message, frame_id: record.frame_id });
      this.#publishLatest(motor.session);
    }
  }

  #advanceAfterDone(motor, frameId) {
    if (motor.advancing) return;
    const readyIndex = motor.queue.findIndex((item) =>
      (item.depends_on ?? []).every((dep) => motor.nodes.get(dep)?.status === 'completed'));
    if (readyIndex < 0) {
      void this.#failGoalSequence(motor, motor.queue[0], 'dependency_blocked',
        '后续排队目标存在未完成或不可达的前置依赖', frameId);
      return;
    }
    motor.advancing = true;
    const [next] = motor.queue.splice(readyIndex, 1);
    void this.#advanceQueuedGoal(motor, next, frameId).finally(() => {
      motor.advancing = false;
      if (this.#motorCurrent(motor) && motor.feedback?.kind === 'goal_done' && motor.queue.length) {
        this.#advanceAfterDone(motor, motor.feedback.frame_id);
      }
    }).catch(() => {});
  }

  async #failGoalSequence(motor, failedGoal, code, reason, frameId) {
    if (!motor || motor.failingSequence || !this.#motorCurrent(motor)) return;
    motor.failingSequence = true;
    try {
      const dropped = motor.queue.splice(0).map((item) => {
        item.status = 'cancelled';
        return { goal_id: item.goal_id, instruction: item.instruction, status: 'cancelled' };
      });
      if (failedGoal) {
        failedGoal.status = 'failed';
        const stored = motor.nodes.get(failedGoal.goal_id);
        if (stored) stored.status = 'failed';
      }
      const failedSummary = {
        goal_id: failedGoal?.goal_id ?? motor.activeGoalId,
        instruction: failedGoal?.instruction ?? motor.currentInstruction,
        status: 'failed',
        reason,
        frame_id: frameId ?? null,
        ended_at: Date.now(),
      };
      motor.history.push(failedSummary);
      if (motor.history.length > 16) motor.history.shift();
      this.#timeline('control', {
        type: 'cerebellum_sequence_failed', source: 'strategic_goal', motor_id: motor.id,
        code, reason, failed_goal: failedSummary, dropped_count: dropped.length, frame_id: frameId ?? null,
      }, motor.session);
      if (motor.submitted) {
        await this.#motorRequest('stop_motor', motor, { caller: motor.caller, source: motor.source, reason }).catch(() => {});
      }
      if (this.#motor === motor) this.#clearMotor(motor, 'failed', { stop_reason: code, reason });
      const payload = {
        type: 'cerebellum_goal_failed',
        session_id: motor.session,
        goal_id: motor.trace?.goal_id,
        motor_id: motor.id,
        code,
        reason,
        failed_goal: failedSummary,
        dropped_goals: dropped,
        frame_id: frameId ?? null,
      };
      this.#wakeGoal(this.#safe(payload));
      this.#tasks.signal({ type: 'state', session_id: motor.session, event: 'cerebellum_goal_failed', reason, frame_id: frameId ?? null });
      this.#publishLatest(motor.session);
    } finally {
      motor.failingSequence = false;
    }
  }

  async #advanceQueuedGoal(motor, next, frameId) {
    try {
      const nextMode = next.mode ?? 'execute';
      if (motor.observeOnly && nextMode === 'execute') {
        await this.#upgradeObserveMotor(motor, next, frameId);
        return;
      }
      const context = await this.#gameContext(motor.session, motor.caller);
      if (!this.#motorCurrent(motor)) return;
      const precheck = evaluateGoalPrecondition(next.precondition, context);
      if (!precheck.ok) {
        await this.#failGoalSequence(motor, next, 'precondition_failed', precheck.reason, frameId);
        return;
      }
      if (motor.observeOnly) {
        const receipt = await this.#motorRequest('update_goal', motor, {
          instruction: next.instruction,
          mode: 'observe',
          clear_queue: false,
          ...(motor.trace ?? {}),
        });
        if (!this.#motorCurrent(motor)) return;
        motor.goalEpoch = receipt.goal_epoch;
        motor.feedback = null;
        motor.activeGoalId = next.goal_id;
        motor.currentInstruction = next.instruction;
        motor.mode = 'observe';
        motor.goalStartedAt = Date.now();
        next.status = 'active';
      } else {
        await this.#gameOperation('update_goal', {
          session_id: motor.session,
          instruction: next.instruction,
          mode: nextMode,
          expected_epoch: context.runtime.world_epoch,
          clear_queue: false,
        }, motor.caller, motor.signal, { source: motor.source, goalId: motor.trace?.goal_id, trace: motor.trace, goalNodeId: next.goal_id, advancingFromDone: true });
        if (!this.#motorCurrent(motor)) return;
        motor.mode = nextMode;
        next.status = 'active';
      }
      this.#timeline('control', { type: 'cerebellum_goal_advanced', source: 'strategic_goal', motor_id: motor.id,
        goal_id: next.goal_id, mode: nextMode, instruction: next.instruction, remaining: motor.queue.length }, motor.session);
      this.#publishLatest(motor.session);
    } catch (error) {
      if (this.#motorCurrent(motor)) {
        await this.#failGoalSequence(motor, next, error?.code ?? 'advance_failed', error?.message ?? '连续目标推进失败', frameId);
      }
    }
  }

  async #startObserveMotor(fields, first, caller, signal, options = {}) {
    const session = this.#sessionMatch(fields.session_id);
    if (this.#motor) throw new ControlError('busy', '连续执行已经启动', 409);
    const motorId = options.trace?.motor_id ?? randomUUID();
    const motor = {
      id: motorId,
      authority: null,
      observeOnly: true,
      mode: 'observe',
      submitted: true,
      ready: true,
      session,
      caller,
      signal,
      trace: options.trace ?? {},
      source: options.source ?? 'strategic_brain',
      allowUi: Boolean(fields.allow_ui ?? true),
      activeGoalId: first?.goal_id ?? options.goalNodeId ?? randomUUID(),
      currentInstruction: first?.instruction ?? fields.instruction,
      goalStartedAt: Date.now(),
      queue: [],
      nodes: new Map(),
      history: [],
      thoughts: [],
      lastObservation: null,
      helpRequest: null,
      paused: false,
      advancing: false,
      failingSequence: false,
      htnManaged: Boolean(options.htnManaged),
    };
    this.#tasks.start({
      task_id: motor.id,
      type: 'motor',
      session_id: session,
      goal_id: options.goalId,
      cancel: async (reason) => {
        if (this.#motor !== motor) return;
        motor.cancelling = true;
        try {
          await this.#motorRequest('stop_motor', motor, { caller, source: motor.source, reason });
        } finally {
          this.#clearMotor(motor, 'cancelled', { stop_reason: reason });
        }
      },
    });
    motor.onAbort = () => {
      if (this.#motor !== motor) return;
      void this.#tasks.cancel(motor.id, '控制请求已取消').catch(() => {});
    };
    this.#motor = motor;
    this.#cerebellumThoughts = [];
    this.#cerebellumHelp = null;
    this.#lastMotor = {
      motor_id: motor.id,
      mode: 'observe',
      instruction: motor.currentInstruction,
      steps_executed: 0,
      input_steps: 0,
      thought_count: 0,
      last_step_input: false,
      state: 'running',
      stop_reason: null,
    };
    signal?.addEventListener('abort', motor.onAbort, { once: true });
    try {
      const started = workerResult(await this.#motorRequest('start_motor', motor, {
        instruction: motor.currentInstruction,
        mode: 'observe',
        thinking_mode: fields.thinking_mode ?? 'adaptive',
        ...(options.trace ?? {}),
      }));
      motor.goalEpoch = started.goal_epoch;
      this.#timeline('control', {
        type: 'start_motor',
        source: motor.source,
        mode: 'observe',
        caller,
        instruction: motor.currentInstruction,
        input_sent: false,
        ...(options.trace ?? {}),
        motor_id: motor.id,
      }, session);
      this.#publishLatest(session);
      return { ...started, motor_id: motor.id, mode: 'observe', input_sent: false, read_only: true };
    } catch (error) {
      if (this.#motor === motor) this.#clearMotor(motor, 'failed', { stop_reason: error?.code ?? 'start_failed' });
      throw error;
    }
  }

  async #upgradeObserveMotor(motor, next, frameId) {
    const remainingQueue = [...motor.queue];
    const preservedNodes = new Map(motor.nodes);
    const preservedHistory = [...motor.history];
    const context = await this.#gameContext(motor.session, motor.caller);
    const precheck = evaluateGoalPrecondition(next.precondition, context);
    if (!precheck.ok) {
      await this.#failGoalSequence(motor, next, 'precondition_failed', precheck.reason, frameId);
      return;
    }
    await this.#ensureDelegate(motor.caller, motor.session);
    motor.cancelling = true;
    await this.#motorRequest('stop_motor', motor, { caller: motor.caller, source: motor.source, reason: '升级为执行 Goal' }).catch(() => {});
    this.#clearMotor(motor, 'completed', { stop_reason: 'upgraded_to_execute' });
    await this.#gameOperation('start_motor', {
      session_id: motor.session,
      instruction: next.instruction,
      mode: 'execute',
      allow_ui: motor.allowUi,
      ...(next.thinking_mode !== undefined && { thinking_mode: next.thinking_mode }),
    }, motor.caller, motor.signal, { source: motor.source, goalId: motor.trace?.goal_id, trace: motor.trace, htnManaged: motor.htnManaged, goalNodeId: next.goal_id });
    if (this.#motor) {
      this.#motor.nodes = preservedNodes;
      next.status = 'active';
      this.#motor.nodes.set(next.goal_id, next);
      this.#motor.queue = remainingQueue;
      this.#motor.history = preservedHistory;
      this.#timeline('control', { type: 'cerebellum_goal_advanced', source: 'strategic_goal', motor_id: this.#motor.id,
        goal_id: next.goal_id, mode: 'execute', instruction: next.instruction, remaining: this.#motor.queue.length }, motor.session);
      this.#publishLatest(motor.session);
    }
  }

  #buildGoalNodes(fields, anchorId) {
    const raw = fields.goals?.length
      ? fields.goals
      : [{ instruction: fields.instruction, mode: fields.mode }];
    const nodes = [];
    for (let i = 0; i < raw.length; i += 1) {
      const item = raw[i];
      const goal_id = item.id ?? randomUUID();
      const deps = item.depends_on !== undefined
        ? [...item.depends_on]
        : (i === 0 ? (anchorId ? [anchorId] : []) : [nodes[i - 1].goal_id]);
      nodes.push({
        goal_id,
        mode: item.mode ?? fields.mode ?? 'execute',
        instruction: item.instruction,
        depends_on: deps,
        ...(item.precondition && { precondition: item.precondition }),
        status: 'pending',
        position: fields.position ?? 'back',
        ...(fields.thinking_mode !== undefined && { thinking_mode: fields.thinking_mode }),
        added_at: Date.now(),
      });
    }
    return nodes;
  }

  async #addGoal(args, caller, signal, options = {}) {
    const fields = validateGameOperation('add_goal', args);
    const session = this.#sessionMatch(fields.session_id);
    const source = options.source ?? 'strategic_brain';
    if (!this.#motor) {
      const nodes = this.#buildGoalNodes(fields, null);
      const [first, ...rest] = nodes;
      if (first.precondition) {
        const context = await this.#gameContext(session, caller);
        const precheck = evaluateGoalPrecondition(first.precondition, context);
        if (!precheck.ok) {
          throw new ControlError('precondition_failed', precheck.reason, 409);
        }
      }
      const started = first.mode === 'observe'
        ? await this.#startObserveMotor(fields, first, caller, signal, { ...options, source, htnManaged: true, goalNodeId: first.goal_id })
        : await this.#gameOperation('start_motor', {
            session_id: session,
            instruction: first.instruction,
            mode: 'execute',
            allow_ui: fields.allow_ui ?? true,
            ...(fields.thinking_mode !== undefined && { thinking_mode: fields.thinking_mode }),
            ...(fields.expected_epoch !== undefined && { expected_epoch: fields.expected_epoch }),
          }, caller, signal, { ...options, source, htnManaged: true, goalNodeId: first.goal_id });
      if (this.#motor) {
        first.status = 'active';
        this.#motor.nodes.set(first.goal_id, first);
        for (const node of rest) {
          if (this.#motor.nodes.has(node.goal_id)) {
            throw new ControlError('invalid_argument', `重复目标标识：${node.goal_id}`);
          }
          this.#motor.nodes.set(node.goal_id, node);
          this.#motor.queue.push(node);
        }
      }
      return {
        ...started,
        queued: false,
        added: nodes.map((n) => ({ ...n })),
        queue: rest.map((n) => ({ ...n })),
        active_goal: this.#motor ? { goal_id: first.goal_id, mode: first.mode, instruction: first.instruction } : null,
      };
    }
    if (!this.#motor.observeOnly) await this.#ensureDelegate(caller, session);
    const motor = this.#motor;
    if (!this.#motorCurrent(motor)) throw new ControlError('stale_motor', '连续执行已停止或切换', 409);
    if (fields.allow_ui !== undefined) motor.allowUi = fields.allow_ui;
    motor.htnManaged = true;
    const nodes = this.#buildGoalNodes(fields, fields.position === 'back' ? (motor.queue.at(-1)?.goal_id ?? motor.activeGoalId) : null);
    for (const node of nodes) {
      if (motor.nodes.has(node.goal_id)) {
        throw new ControlError('invalid_argument', `目标标识已存在：${node.goal_id}`);
      }
      for (const dep of node.depends_on) {
        if (motor.nodes.get(dep)?.status === 'failed') {
          throw new ControlError('precondition_failed', `前置依赖目标 ${dep} 已失败，无法追加`, 409);
        }
      }
    }
    if (fields.position === 'replace') {
      const [first, ...rest] = nodes;
      first.depends_on = [];
      const res = await this.#resetGoal({
        session_id: session,
        instruction: first.instruction,
        mode: first.mode,
        clear_queue: true,
        allow_ui: fields.allow_ui,
        thinking_mode: fields.thinking_mode,
      }, caller, signal, { ...options, goalNodeId: first.goal_id });
      if (this.#motor) {
        for (const node of rest) {
          this.#motor.nodes.set(node.goal_id, node);
          this.#motor.queue.push(node);
        }
      }
      return { ...res, added: nodes.map((n) => ({ ...n })), queue: this.#motor ? this.#motor.queue.map((q) => ({ ...q })) : [] };
    }
    for (const node of nodes) motor.nodes.set(node.goal_id, node);
    if (fields.position === 'front') motor.queue.unshift(...nodes);
    else motor.queue.push(...nodes);
    this.#timeline('control', { type: 'add_goal', source: 'strategic_goal', motor_id: motor.id,
      goal_id: nodes[0].goal_id, mode: nodes[0].mode, instruction: nodes.map((n) => n.instruction).join(' -> '),
      added_count: nodes.length, queue_length: motor.queue.length }, session);
    if (motor.feedback?.kind === 'goal_done') this.#advanceAfterDone(motor, motor.feedback.frame_id);
    this.#publishLatest(session);
    return {
      motor_id: motor.id,
      mode: motor.mode ?? 'execute',
      state: motor.paused || motor.feedback ? 'paused' : 'running',
      queued: true,
      goal: nodes[0],
      added: nodes.map((n) => ({ ...n })),
      queue: motor.queue.map((q) => ({ ...q })),
      input_sent: false,
    };
  }

  async #resetGoal(args, caller, signal, options = {}) {
    const fields = validateGameOperation('reset_goal', args);
    const session = this.#sessionMatch(fields.session_id);
    const source = options.source ?? 'strategic_brain';
    const mode = fields.mode ?? 'execute';
    if (!this.#motor) {
      const started = mode === 'observe'
        ? await this.#startObserveMotor(fields, { goal_id: options.goalNodeId, instruction: fields.instruction, mode }, caller, signal, { ...options, source, htnManaged: true })
        : await this.#gameOperation('start_motor', {
            session_id: session,
            instruction: fields.instruction,
            mode: 'execute',
            allow_ui: fields.allow_ui ?? true,
            ...(fields.thinking_mode !== undefined && { thinking_mode: fields.thinking_mode }),
            ...(fields.expected_epoch !== undefined && { expected_epoch: fields.expected_epoch }),
          }, caller, signal, { ...options, source, htnManaged: true });
      return { ...started, queue: [] };
    }
    const motor = this.#motor;
    if (!this.#motorCurrent(motor)) throw new ControlError('stale_motor', '连续执行已停止或切换', 409);
    if (fields.allow_ui !== undefined) motor.allowUi = fields.allow_ui;
    motor.htnManaged = true;
    if (motor.observeOnly) {
      if (mode === 'execute') {
        const preservedQueue = fields.clear_queue === false ? [...motor.queue] : [];
        await this.#ensureDelegate(caller, session);
        motor.cancelling = true;
        await this.#motorRequest('stop_motor', motor, { caller, source, reason: '切换为执行 Goal' }).catch(() => {});
        this.#clearMotor(motor, 'completed', { stop_reason: 'reset_to_execute' });
        const started = await this.#gameOperation('start_motor', {
          session_id: session,
          instruction: fields.instruction,
          mode: 'execute',
          allow_ui: fields.allow_ui ?? motor.allowUi,
          ...(fields.thinking_mode !== undefined && { thinking_mode: fields.thinking_mode }),
        }, caller, signal, { ...options, source, htnManaged: true });
        if (this.#motor && preservedQueue.length) {
          this.#motor.queue = preservedQueue;
        }
        return { ...started, queue: this.#motor ? this.#motor.queue.map((q) => ({ ...q })) : [] };
      }
      const receipt = workerResult(await this.#motorRequest('update_goal', motor, {
        instruction: fields.instruction,
        mode: 'observe',
        clear_queue: fields.clear_queue ?? true,
      }));
      motor.goalEpoch = receipt.goal_epoch;
      motor.feedback = null;
      motor.activeGoalId = options.goalNodeId ?? randomUUID();
      motor.currentInstruction = fields.instruction;
      motor.goalStartedAt = Date.now();
      motor.helpRequest = null;
      this.#cerebellumHelp = null;
      if (fields.clear_queue !== false) {
        for (const item of motor.queue.splice(0)) item.status = 'cancelled';
      }
      return { ...receipt, queue: motor.queue.map((q) => ({ ...q })) };
    }
    await this.#ensureDelegate(caller, session);
    let receipt;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const expected_epoch = (await this.#gameContext(session, caller)).runtime.world_epoch;
      try {
        receipt = await this.#gameOperation('update_goal', {
          session_id: session,
          instruction: fields.instruction,
          mode,
          expected_epoch,
          clear_queue: fields.clear_queue ?? true,
        }, caller, signal, { ...options, source });
        motor.mode = mode;
        break;
      } catch (error) {
        if (error?.code !== 'stale_world_epoch' || attempt === 1) throw error;
      }
    }
    return { ...receipt, queue: this.#motor ? this.#motor.queue.map((q) => ({ ...q })) : [] };
  }

  async #clearGoal(args, caller, signal, options = {}) {
    const fields = validateGameOperation('clear_goal', args);
    const session = this.#sessionMatch(fields.session_id);
    const motor = this.#motor;
    if (!motor) return { cleared: 0, state: 'idle', queue: [], input_sent: false };
    if (!motor.observeOnly) await this.#ensureDelegate(caller, session);
    if (fields.goal_id && fields.goal_id !== motor.activeGoalId) {
      const before = motor.queue.length;
      motor.queue = motor.queue.filter((q) => q.goal_id !== fields.goal_id);
      const cleared = before - motor.queue.length;
      this.#timeline('control', { type: 'clear_goal', source: 'strategic_goal', motor_id: motor.id,
        scope: 'item', goal_id: fields.goal_id, cleared }, session);
      this.#publishLatest(session);
      return { motor_id: motor.id, state: motor.paused ? 'paused' : 'running', cleared, queue: motor.queue.map((q) => ({ ...q })), input_sent: false };
    }
    const scope = fields.goal_id === motor.activeGoalId ? 'current' : (fields.scope ?? 'pending');
    if (scope === 'pending') {
      const cleared = motor.queue.length;
      motor.queue = [];
      this.#timeline('control', { type: 'clear_goal', source: 'strategic_goal', motor_id: motor.id,
        scope: 'pending', cleared }, session);
      this.#publishLatest(session);
      return { motor_id: motor.id, state: motor.paused ? 'paused' : 'running', cleared, queue: [], input_sent: false };
    }
    if (scope === 'current' && motor.queue.length > 0) {
      const next = motor.queue.shift();
      const receipt = await this.#resetGoal({ session_id: session, instruction: next.instruction, mode: next.mode ?? 'execute', clear_queue: false }, caller, signal, options);
      return { ...receipt, advanced: true, active_goal: next, queue: this.#motor ? this.#motor.queue.map((q) => ({ ...q })) : [] };
    }
    const cleared = motor.queue.length + 1;
    motor.queue = [];
    if (motor.observeOnly) {
      motor.cancelling = true;
      const stopped = workerResult(await this.#motorRequest('stop_motor', motor, {
        caller,
        source: motor.source,
        reason: fields.reason ?? '清理小脑观察队列并停止',
      }));
      this.#clearMotor(motor, 'cancelled', { stop_reason: 'clear_goal' });
      return { ...stopped, cleared, queue: [], state: 'stopped', input_sent: false };
    }
    const stopped = await this.#gameOperation('stop_motor', {
      session_id: session,
      reason: fields.reason ?? '清理小脑目标队列并停止',
    }, caller, signal, options);
    return { ...stopped, cleared, queue: [], state: 'stopped' };
  }

  async #cerebellumAnalyze(args, caller, signal, trace = {}) {
    const fields = validateGameOperation('cerebellum_analyze', args);
    const session = this.#sessionMatch(fields.session_id);
    const specs = fields.queries?.length
      ? fields.queries.map((item) => ({
          agent_id: item.id ?? randomUUID(),
          role: item.role ?? 'analyzer',
          question: item.question,
          frame_id: item.frame_id ?? fields.frame_id,
        }))
      : [{ agent_id: randomUUID(), role: 'analyzer', question: fields.question, frame_id: fields.frame_id }];

    let liveFrame;
    if (specs.some((spec) => spec.frame_id === undefined)) {
      liveFrame = await this.session.request('observe', {
        session_id: session, caller, wait_ms: OBSERVE_WAIT_MS, grid: true, ...(signal ? { signal } : {}),
      });
      if (!liveFrame?.image) throw new ControlError('observation_unavailable', '当前没有可用于分析的画面', 503);
      this.#acceptObservation(session, liveFrame);
    }

    const frameCache = new Map();
    const resolveFrame = async (frameId) => {
      if (frameId === undefined) return liveFrame;
      if (frameCache.has(frameId)) return frameCache.get(frameId);
      const archived = await sessionFrame(this.data, session, String(frameId));
      const frame = {
        session_id: session,
        frame_id: frameId,
        file: `frames/${String(frameId).padStart(8, '0')}.jpg`,
        elapsed: 0,
        image: archived.blob,
      };
      frameCache.set(frameId, frame);
      return frame;
    };

    const results = await Promise.all(specs.map(async (spec) => {
      const entry = {
        agent_id: spec.agent_id,
        session_id: session,
        role: spec.role,
        question: spec.question,
        status: 'running',
        read_only: true,
        has_input_authority: false,
        started_at: Date.now(),
      };
      this.#helpers.set(spec.agent_id, entry);
      while (this.#helpers.size > MAX_HELPER_HISTORY) {
        const oldest = this.#helpers.keys().next().value;
        this.#helpers.delete(oldest);
      }
      try {
        const frame = await resolveFrame(spec.frame_id);
        const analysis = workerResult(await this.session.request('analyze', {
          session_id: session,
          agent_id: spec.agent_id,
          role: spec.role,
          question: spec.question,
          frame,
          caller,
          signal,
        }, 60_000));
        Object.assign(entry, {
          status: 'completed',
          frame_id: analysis.frame_id,
          thought: analysis.thought,
          duration_ms: analysis.duration_ms,
          ended_at: Date.now(),
        });
        this.#timeline('model', {
          type: 'decision',
          phase: 'response',
          source: 'cerebellum_helper',
          diagnostic: true,
          read_only: true,
          has_input_authority: false,
          input_sent: false,
          agent_id: spec.agent_id,
          role: spec.role,
          instruction: spec.question,
          frame: analysis.frame,
          frame_id: analysis.frame_id,
          thought: analysis.thought,
          actions: analysis.proposed_actions,
          duration: Math.round((analysis.duration_ms ?? 0) / 100) / 10,
          ...trace,
        }, session);
        return analysis;
      } catch (error) {
        Object.assign(entry, { status: 'failed', error: this.#safe(error.message), ended_at: Date.now() });
        if (error.name === 'TimeoutError') throw new ControlError('inference_timeout', entry.error, 504);
        throw error;
      }
    }));

    return {
      parallel: results.length > 1,
      count: results.length,
      read_only: true,
      has_input_authority: false,
      input_sent: false,
      results,
      ...(results.length === 1 ? results[0] : {}),
    };
  }

  async #gameOperation(operation, args, caller, signal, options = {}) {
    const { approved = false, source = 'user', tacticalMotor, goalId: ownerGoal, sequence, trace = {} } = options;
    if (this.#stoppingInputs) throw new ControlError('busy', '正在停止当前输入', 409);
    if (operation === 'perform_action' && !options.decomposedAction) {
      const fields = validateGameOperation('perform_action', args);
      if (!this.#binding?.profile) throw new ControlError('invalid_state', '请先选择游戏预设');
      let decomposed;
      try { decomposed = decomposeSemanticAction(this.#binding.profile, fields); }
      catch (error) { throw new ControlError('invalid_argument', error.message); }
      const receipt = await this.#gameOperation(decomposed.operation, decomposed.args, caller, signal,
        { ...options, decomposedAction: decomposed.decomposed });
      return { ...receipt, action: fields.action ?? decomposed.decomposed.action, decomposed: decomposed.decomposed };
    }
    if (operation === 'ui_sequence' && !sequence) return this.#sequence(args, caller, signal, options);
    const oneShot = approved && SEMANTIC_TOOLS.has(operation) && this.#canApprove(caller);
    const readOnlyObserveMotor = (operation === 'stop_motor' || operation === 'pause_motor') && this.#motor?.observeOnly;
    const authority = (oneShot || readOnlyObserveMotor) ? undefined : await this.#ensureDelegate(caller, args.session_id);
    const fields = sequence?.fields ?? validateGameOperation(operation, args);
    const session = this.#sessionMatch(args.session_id);
    const epoch = this.#epoch;
    if (signal?.aborted) throw denied('操作授权已作废');
    if (this.#transition || this.#configuringApi) throw new ControlError('busy', '正在切换游戏会话或推理 API', 409);
    if (tacticalMotor && !this.#motorCurrent(tacticalMotor)) throw denied('操作授权已作废');
    if (operation === 'start_motor' && this.#motor) throw new ControlError('busy', '连续执行已经启动', 409);
    const motor = operation === 'start_motor'
      ? {
          id: trace.motor_id ?? randomUUID(), authority, session, caller, signal, trace, source, ready: false,
          allowUi: Boolean(fields.allow_ui), activeGoalId: options.goalNodeId ?? randomUUID(), currentInstruction: fields.instruction,
          goalStartedAt: Date.now(), queue: [], nodes: new Map(), history: [], thoughts: [], helpRequest: null, paused: false,
          advancing: false, failingSequence: false, htnManaged: Boolean(options.htnManaged),
        }
      : this.#motor;
    if (MOTOR_COMMANDS.has(operation) && !motor) throw new ControlError('stale_motor', '连续执行已停止或切换', 409);
    if (MOTOR_COMMANDS.has(operation) && motor.cancelling) throw new ControlError('busy', '连续执行正在取消', 409);
    if (operation === 'stop_motor' && !motor.submitted) {
      this.#clearMotor(motor);
      return { state: 'stopped', motor_id: motor.id, input_sent: false };
    }
    if ((operation === 'update_goal' || operation === 'pause_motor') && !motor.submitted) {
      throw new ControlError('busy', '连续执行正在启动', 409);
    }
    if (operation === 'start_motor') {
      motor.mode = fields.mode ?? 'execute';
      motor.observeOnly = motor.mode === 'observe';
      motor.lastObservation = null;
      this.#tasks.start({ task_id: motor.id, type: 'motor', session_id: session, goal_id: ownerGoal, cancel: async (reason) => {
        if (this.#motor !== motor) return;
        motor.cancelling = true;
        try {
          if (motor.submitted) await this.#motorRequest('stop_motor', motor, { caller, source, reason });
        } catch (error) {
          if (this.#epoch === epoch && this.#motor === motor) await this.stop('连续执行取消失败，已撤销授权', { caller, cancelRun: false });
          throw error;
        } finally { this.#clearMotor(motor, 'cancelled', { stop_reason: reason }); }
      } });
      motor.onAbort = () => {
        if (this.#motor !== motor) return;
        void this.#tasks.cancel(motor.id, '控制请求已取消').catch(() => {});
      };
      this.#motor = motor;
      this.#cerebellumThoughts = [];
      this.#cerebellumHelp = null;
      this.#lastMotor = { motor_id: motor.id, instruction: fields.instruction, steps_executed: 0,
        input_steps: 0, thought_count: 0, last_step_input: false, state: 'running', stop_reason: null };
      signal?.addEventListener('abort', motor.onAbort, { once: true });
    }
    const grantId = authority?.grantId ?? randomUUID().replaceAll('-', '');
    let execution;
    let onAbort;
    const activity = { caller, done: Promise.withResolvers() };
    try {
      if (oneShot) {
        if (this.#execution) throw new ControlError('busy', '另一个执行请求仍在处理', 409);
        execution = { caller, oneShot, grantId };
        this.#execution = execution;
        onAbort = () => {
          if (execution === this.#execution) void this.stop('一次审批请求已取消', { caller, cancelRun: false }).catch(() => {});
        };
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
      const payload = { ...fields, ...trace, source, caller: source === 'user' ? caller : 'pi',
        ...(tacticalMotor && { motor_id: tacticalMotor.id }) };
      if (operation !== 'start_motor') delete payload.allow_ui;
      delete payload.clear_queue;
      if (sequence) {
        sequence.submitted = true;
        payload.sequence_id = sequence.id;
        delete payload.background;
      }
      const receipt = MOTOR_COMMANDS.has(operation) && motor
        ? await this.#motorRequest(operation, motor, payload)
        : await this.session.request(operation, { ...payload, session_id: session, grant_id: grantId }, 30_000);
      const partial = (sequence && Number.isInteger(receipt?.steps_executed))
        || (SEMANTIC_TOOLS.has(operation) && (receipt?.input_sent === true || receipt?.code === 'action_unverified'));
      const value = partial ? receipt : workerResult(receipt);
      const result = MOTOR_COMMANDS.has(operation) ? { ...value, motor_id: motor.id } : value;
      if (operation === 'start_motor') {
        if (epoch !== this.#epoch || signal?.aborted || authority !== this.#authority || (motor !== this.#motor && !motor.stopped)) {
          throw denied('操作授权已作废');
        }
        if (this.#motorCurrent(motor)) {
          motor.goalEpoch = result.goal_register?.goal_epoch ?? result.goal_epoch;
          motor.ready = true;
          if (motor.source !== 'strategic_brain') {
            void this.planner.request('prepare_tactical', this.#tacticalOptions(session), 15_000).catch(() => {});
            this.#startTactical();
          }
        }
      }
      if (operation === 'update_goal' && this.#motorCurrent(motor)) {
        motor.goalEpoch = result.goal_register?.goal_epoch ?? result.goal_epoch;
        motor.feedback = null;
        if (!options.advancingFromDone) {
          const prev = motor.nodes.get(motor.activeGoalId);
          if (prev && prev.status === 'active') prev.status = 'replaced';
          motor.history.push({
            goal_id: motor.activeGoalId, instruction: motor.currentInstruction,
            status: 'replaced', ended_at: Date.now(),
          });
          if (motor.history.length > 16) motor.history.shift();
        }
        motor.activeGoalId = options.goalNodeId ?? randomUUID();
        if (!motor.nodes.has(motor.activeGoalId)) {
          motor.nodes.set(motor.activeGoalId, { goal_id: motor.activeGoalId, instruction: fields.instruction, status: 'active' });
        } else {
          motor.nodes.get(motor.activeGoalId).status = 'active';
        }
        motor.currentInstruction = fields.instruction;
        motor.goalStartedAt = Date.now();
        motor.helpRequest = null;
        this.#cerebellumHelp = null;
        if (fields.clear_queue === true) {
          for (const item of motor.queue.splice(0)) { item.status = 'cancelled'; }
        }
        if (this.#lastMotor?.motor_id === motor.id) {
          this.#lastMotor.instruction = fields.instruction;
        }
      }
      if (operation === 'pause_motor' && this.#motorCurrent(motor)) {
        motor.paused = Boolean(fields.paused);
      }
      if (operation === 'stop_motor') this.#clearMotor(motor);
      if (motor && EXTERNAL.has(caller) && (operation === 'update_goal' || (operation === 'pause_motor' && !fields.paused))) {
        motor.externallyDirected = true;
      }
      if (options.decomposedAction?.stop_on_epoch_change && result?.code === 'stale_world_epoch' && (result?.steps_executed ?? 0) > 0) {
        delete result.code;
        delete result.error;
        delete result.reason;
        result.stop_reason = 'world_epoch_changed';
        result.stopped_early = true;
      }
      const semantic = SEMANTIC_TOOLS.has(operation) ? await this.#semanticEvidence(session, result) : result;
      this.#timeline('control', { type: operation, source: SEMANTIC_TOOLS.has(operation) ? 'semantic_ui' : 'strategic_goal',
        ...trace, request_id: result.request_id ?? trace.request_id, motor_id: result.motor_id ?? tacticalMotor?.id,
        caller, instruction: fields.instruction, world_epoch: result?.world_epoch ?? fields.expected_epoch,
        input_sent: result?.input_sent ?? false,
        ...(operation === 'ui_hold_keys' && { duration_ms: result.duration_ms, held_ms: result.held_ms,
          released: result.released }),
        ...(sequence && { sequence_id: sequence.id, steps_executed: result.steps_executed,
          elapsed_ms: result.elapsed_ms, released: result.released, stop_reason: result.stop_reason }),
        ...(options.decomposedAction && { action: options.decomposedAction.action, decomposed: options.decomposedAction }),
        ...(SEMANTIC_TOOLS.has(operation) ? {
          frame: semantic?.after_frame, frame_id: semantic?.after_frame_id, frame_url: semantic?.after_frame_url,
          before_frame: semantic?.before_frame, before_frame_id: semantic?.before_frame_id, before_frame_url: semantic?.before_frame_url,
          after_frame: semantic?.after_frame, after_frame_id: semantic?.after_frame_id, after_frame_url: semantic?.after_frame_url,
          after_frame_error: semantic?.after_frame_error, verification: semantic?.verification,
          code: result.code, error: result.error,
        } : {}) }, session);
      this.#publishLatest(session);
      return semantic;
    } catch (error) {
      if (operation === 'start_motor' && this.#motor === motor) {
        this.#clearMotor(motor, 'failed', { stop_reason: this.#safe(error.message) });
        if (motor.submitted && !motor.cancelling && !(error instanceof ControlError)) {
          await this.#motorRequest('stop_motor', motor, { caller, source, reason: '启动连续执行失败' }).catch(() => {});
        }
      }
      if (error.code === 'stale_world_epoch' || error.code === 'input_not_authorized') {
        this.#timeline('control', { type: operation, source: SEMANTIC_TOOLS.has(operation) ? 'semantic_ui' : 'strategic_goal',
          ...trace, caller, code: error.code, world_epoch: fields.expected_epoch, input_sent: false }, session);
      }
      if (signal?.aborted) throw denied('操作授权已作废');
      throw error;
    } finally {
      this.#activeGameInputs.delete(activity);
      activity.done.resolve();
      if (onAbort) signal?.removeEventListener('abort', onAbort);
      if (execution && execution === this.#execution) {
        await this.stop('一次审批已用完', { cancelRun: false, caller }).catch(() => {});
      }
    }
  }

  async #sequence(args, caller, signal, options) {
    const fields = validateGameOperation('ui_sequence', args);
    const oneShot = options.approved && this.#canApprove(caller);
    if (fields.background || !oneShot) await this.#ensureDelegate(caller, fields.session_id);
    const session = this.#sessionMatch(fields.session_id);
    if (signal?.aborted) throw denied('操作授权已作废');
    const controller = new AbortController();
    const sequence = { id: randomUUID(), fields, submitted: false };
    let work;
    const summarize = ({ after_image, image, ...receipt }) => this.#safe(receipt);
    const task = this.#tasks.start({ task_id: sequence.id, type: 'sequence', session_id: session, goal_id: options.goalId,
      cancel: async (reason) => {
        controller.abort(new Error(reason));
        if (sequence.submitted) {
          try {
            const stop = this.#stoppingInputs;
            if (stop?.session === session) await stop.release;
            else workerResult(await this.session.request('cancel_ui_sequence', { session_id: session, sequence_id: sequence.id, caller }, 2000));
          } catch (error) {
            if (this.state.session_id === session && !this.#stoppingInputs) {
              await this.stop('动作序列取消失败，已撤销授权', { caller, cancelRun: false });
            }
            throw error;
          }
        }
        return work.then(summarize, () => undefined);
      },
    });
    const cancel = () => void this.#tasks.cancel(task.task_id, '动作序列请求已取消').catch(() => {});
    signal?.addEventListener('abort', cancel, { once: true });
    work = this.#gameOperation('ui_sequence', { session_id: session }, caller, controller.signal, { ...options, sequence });
    void work.then((receipt) => {
      this.#tasks.settle(task.task_id, receipt.error ? 'failed' : 'completed', summarize(receipt));
    }, (error) => {
      this.#tasks.settle(task.task_id, 'failed', { code: error.code, error: this.#safe(error.message), input_sent: false });
    }).finally(() => signal?.removeEventListener('abort', cancel));
    return fields.background ? { ...task, input_sent: false } : work.then((receipt) => ({ ...receipt, task_id: task.task_id }));
  }

  async #gameContext(session, caller) {
    const context = workerResult(await this.session.request('get_game_context', { session_id: session, caller }));
    this.#sessionMatch(session);
    const frame = this.#latestFrame?.session_id === session ? this.#latestFrame : undefined;
    const preview = previewOf(session, frame);
    const last = !frame && this.#lastFrameSeen?.session_id === session
      ? { frame_id: this.#lastFrameSeen.frame_id,
          captured_at: Number.isFinite(this.#lastFrameSeen.captured_at) ? this.#lastFrameSeen.captured_at : null }
      : null;
    const obs = this.state.obs;
    return { ...context, playbook: this.#binding.profile.playbook,
      semantic_actions: semanticActionCatalog(this.#binding.profile),
      last_motor: this.#lastMotor ? { ...this.#lastMotor } : null,
      cerebellum: this.#cerebellumStatus(session),
      preview, sampled_at: Date.now(), latest_event: this.#latestEvent ?? null,
      capture: obs && { state: obs.state, capture_backend: obs.capture_backend, fps: obs.fps,
        preview_fps: obs.preview_fps ?? null, frame_age_ms: obs.frame_age_ms ?? null, last_frame: last,
        uipi_elevated: obs.uipi_elevated, target_integrity: obs.target_integrity,
        self_integrity: obs.self_integrity, hint: obs.hint, last_error: obs.last_error },
      summary: this.state.timeline.slice(-8).map(({ type, title, source, world_epoch, input_sent }) =>
        ({ type, title, source, world_epoch, input_sent })) };
  }

  #acceptObservation(session, observation) {
    if (this.state.session_id !== session) return this.#latestFrame;
    if (!observation || (observation.session_id && observation.session_id !== session)) return undefined;
    if (typeof observation.file !== 'string' || !Number.isSafeInteger(observation.frame_id)) return undefined;
    const currentAt = Number.isFinite(this.#latestFrame?.captured_at) ? this.#latestFrame.captured_at : null;
    const incomingAt = Number.isFinite(observation.captured_at) ? observation.captured_at : null;
    if (incomingAt !== null && currentAt !== null && incomingAt < currentAt) return this.#latestFrame;
    const { image: _image, url: _url, title: _title, ...meta } = observation;
    const frame = { ...meta, session_id: session, observed_at: Date.now() };
    this.#latestFrame = frame;
    this.#lastFrameSeen = frame;
    this.#change({ preview: previewOf(session, frame) });
    this.#publishLatest(session);
    return frame;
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
    this.#latestEvent = { event, world_epoch, interaction_mode, reason, frame_id,
      ...(event === 'motor_stalled' && this.#lastMotor && { motor_stats: { ...this.#lastMotor } }) };
    if (Number.isSafeInteger(world_epoch)) this.#tasks.signal({ ...this.#latestEvent, type: 'world_epoch', session_id });
    this.#tasks.signal({ ...this.#latestEvent, type: 'state', session_id });
    this.#timeline('control', { type: 'game_event', ...this.#latestEvent, source: 'tactical_ui' });
    this.#publishLatest(session_id);
    if (!this.#motorCurrent(this.#motor)) return;
    if (event === 'world_epoch_changed' && reason === 'semantic_action_verified') return;
    const enteringUi = event === 'ui_mode_entered' || (event === 'cursor_visibility_changed' && interaction_mode === 'ui_cursor_free');
    if (this.#motor.source === 'strategic_brain') {
      if (event === 'ui_mode_entered') {
        if (reason === 'motor_started_in_ui' || this.#motor.allowUi) return;
        const motor = this.#motor;
        void this.#motorRequest('stop_motor', motor, { caller: motor.caller, source: motor.source, reason: '进入界面交互，交由大脑处理' })
          .then(() => { if (this.#motor === motor) this.#clearMotor(motor, 'completed', { stop_reason: 'ui_mode_entered' }); })
          .catch(() => {});
      } else if (event === 'motor_stalled' && reason === 'no_input' && (this.#motor.allowUi || this.#motor.htnManaged)) {
        const motor = this.#motor;
        if (motor.feedback) return;
        const help = {
          id: randomUUID(), kind: 'stalled',
          message: '小脑连续多步无有效输入，请求大脑协助确认或调整目标',
          frame_id: frame_id ?? null, at: Date.now(),
        };
        motor.helpRequest = help;
        this.#cerebellumHelp = help;
        this.#wakeGoal({ type: 'cerebellum_help_request', session_id, goal_id: motor.trace?.goal_id,
          motor_id: motor.id, active_goal: motor.currentInstruction, queue_length: motor.queue.length, help: this.#safe(help) });
      }
      return;
    }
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
        const action = await this.planner.request('tactical', { ...this.#tacticalOptions(session), event, context: this.#safe(context),
          observation: this.#safe(observation) }, 30_000);
        event = undefined;
        if (!this.#motorCurrent(motor) || this.#tacticalEvent) continue;
        const operation = action?.operation;
        if (operation !== 'continue_motor' && operation !== 'request_handoff' && !SEMANTIC_TOOLS.has(operation)) continue;
        const trace = { run_id: motor.trace.run_id, goal_id: motor.trace.goal_id, motor_id: motor.id,
          tool_call_id: action.tool_call_id ?? randomUUID() };
        const started = performance.now();
        const before_frame = file ? preview.file : observation.file;
        const contextFrame = { before_frame, before_frame_id: observation.frame_id, before_frame_url: localMedia(session, before_frame) };
        const tool = { name: operation, caller: 'pi', source: tactical.source,
          world_epoch: context.runtime.world_epoch, ...trace };
        this.#timeline('control', { type: 'tool', ...tool, args: action.args, ...contextFrame }, session);
        if (operation === 'continue_motor') {
          // Explicit no-input continuation. The finally block only lifts the
          // tactical pause, so a manual pause and revocation still win.
          this.#audit(operation, 'tactical_ui', 'ok', {}, false);
          this.#timeline('control', { type: 'tool_result', ...tool, ...contextFrame, status: 'ok',
            duration_ms: Math.round(performance.now() - started), input_sent: false,
            summary: '结束战术暂停，继续当前连续执行（未发送语义输入）' }, session);
          continue;
        }
        const args = { ...action.args, session_id: session, expected_epoch: context.runtime.world_epoch };
        try {
          let result;
          if (operation === 'request_handoff') {
            this.#requireDelegate(caller);
            const reason = optional(args.reason, 'reason', 500) ?? '请求玩家接管';
            result = await this.#motorRequest('stop', motor, { ...trace, reason, caller: 'pi', expected_epoch: args.expected_epoch });
            this.#timeline('control', { type: 'handoff', reason, owner: this.state.owner, caller: 'pi', granted: false, ...trace }, session);
          } else {
            result = await this.#gameOperation(operation, args, caller, motor.signal, { source: tactical.source, tacticalMotor: motor, trace });
          }
          this.#audit(operation, 'tactical_ui', result.code ?? 'ok', args, result.input_sent ?? false);
          this.#timeline('control', { type: 'tool_result', ...tool, ...contextFrame, status: result.error ? 'error' : 'ok',
            duration_ms: Math.round(performance.now() - started), input_sent: result.input_sent ?? false,
            code: result.code, error: result.error, released: result.released,
            before_frame: result.before_frame ?? contextFrame.before_frame,
            before_frame_id: result.before_frame_id ?? contextFrame.before_frame_id,
            before_frame_url: result.before_frame_url ?? contextFrame.before_frame_url,
            after_frame: result.after_frame, after_frame_id: result.after_frame_id, after_frame_url: result.after_frame_url,
            after_frame_error: result.after_frame_error, sequence_id: result.sequence_id, steps_executed: result.steps_executed }, session);
        } catch (error) {
          this.#audit(operation, 'tactical_ui', error.code ?? 'error', args, false);
          this.#timeline('control', { type: 'tool_result', ...tool, ...contextFrame, status: 'error',
            duration_ms: Math.round(performance.now() - started), code: error.code, error: error.message, input_sent: false }, session);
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

  async #semanticEvidence(id, result) {
    if (!result || typeof result !== 'object') return result;
    const beforeId = result.attempts?.find((attempt) => Number.isSafeInteger(attempt.verification?.before_frame_id))
      ?.verification.before_frame_id ?? result.verification?.before_frame_id;
    if (Number.isSafeInteger(beforeId) && beforeId >= 0 && beforeId <= 99_999_999) {
      const before_frame = `frames/${String(beforeId).padStart(8, '0')}.jpg`;
      result = { ...result, before_frame, before_frame_id: beforeId, before_frame_url: localMedia(id, before_frame) };
    }
    const unavailable = (reason) => ({ ...result, after_frame: null, after_frame_url: null,
      after_image: null, after_frame_error: reason });
    let afterId = Number.isSafeInteger(result.after_frame_id) && result.after_frame_id >= 0
      ? result.after_frame_id : undefined;
    if (result.code === 'frame_unavailable' && result.input_sent === true && afterId === undefined) {
      try {
        const obs = await this.session.request('observe', { session_id: id, caller: 'system', wait_ms: 800, grid: true }, 1500);
        if (obs && Number.isSafeInteger(obs.frame_id) && obs.frame_id >= 0 && typeof obs.file === 'string' && obs.file) {
          this.#acceptObservation(id, obs);
          const file = obs.file.replaceAll('\\', '/');
          const url = localMedia(id, file);
          let image = typeof obs.image === 'string' && obs.image ? obs.image : undefined;
          if (!image) {
            try {
              const bytes = await readFile(await sessionFile(this.data, id, file));
              if (bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xd8) image = bytes.toString('base64');
            } catch { /* ignore */ }
          }
          if (image) {
            return { ...result, after_frame: file, after_frame_id: obs.frame_id, after_frame_url: url, after_image: image };
          }
          result = { ...result, after_frame: file, after_frame_id: obs.frame_id, after_frame_url: url };
          afterId = obs.frame_id;
        }
      } catch { /* fall through to unavailable handling */ }
    }
    const verifiedId = result.verification?.after_frame_id;
    if (afterId !== undefined && Number.isSafeInteger(verifiedId) && verifiedId !== afterId) {
      return unavailable('动作核验帧与动作后帧编号不一致');
    }
    let file = typeof result.after_frame === 'string' && result.after_frame
      ? result.after_frame.replaceAll('\\', '/') : undefined;
    if (afterId !== undefined && file !== undefined) {
      if (file !== `frames/${String(afterId).padStart(8, '0')}.jpg`) {
        return unavailable('动作后帧与核验帧编号不一致');
      }
    } else if (afterId !== undefined) {
      file = `frames/${String(afterId).padStart(8, '0')}.jpg`;
    } else {
      return { ...result, after_frame: null, after_frame_url: null, after_image: null,
        after_frame_error: '动作结果缺少取证帧标识' };
    }
    let path;
    try {
      path = await sessionFile(this.data, id, file);
    } catch {
      return unavailable('动作后取证帧尚未归档');
    }
    let image;
    try {
      const bytes = await readFile(path);
      if (bytes.length < 2 || bytes[0] !== 0xff || bytes[1] !== 0xd8) {
        return unavailable('动作后取证帧不是有效 JPEG');
      }
      image = bytes.toString('base64');
    } catch {
      return unavailable('动作后取证帧读取失败');
    }
    return { ...result, after_frame: file, after_frame_url: localMedia(id, file), after_image: image };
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

  #plannerOptions() {
    const { provider, model, thinking_level, system_prompt, fast } = this.settings;
    return { provider, model, thinking_level, system_prompt, fast: fast ?? null };
  }

  #plannerSnapshot() {
    const { fast, ...slow } = this.#plannerOptions();
    return { ...slow, slow, fast, image: this.state.planner.image, source: this.state.planner.source };
  }

  #tacticalOptions(session_id) {
    const { provider, model, fast } = this.#plannerOptions();
    return { session_id, provider: provider || this.state.planner.provider, model: model || this.state.planner.model,
      fast, playbook: this.#binding?.profile.playbook };
  }

  async #configure(args) {
    if (!Object.keys(args).length) return this.#plannerSnapshot();
    if (this.#activeRun || this.#configuringPlanner || this.#resumingGoal || this.#transition) {
      throw new ControlError('busy', '请先等待当前模型配置、会话切换或 Pi 目标结束', 409);
    }
    const { fast, slow, ...base } = args;
    const { fast: previousFast, ...previousSlow } = this.#plannerOptions();
    const candidate = plannerRole(base, slow === undefined ? previousSlow : plannerRole(slow, previousSlow, 'slow'), 'slow');
    candidate.fast = fast === undefined ? previousFast : fast === null ? null : plannerRole(fast, previousFast ?? {}, 'fast');
    if (candidate.fast && !candidate.fast.model) throw new ControlError('invalid_argument', 'fast 需要同时配置 provider 和 model');
    if (candidate.fast) candidate.fast.thinking_level ??= 'off';
    this.#configuringPlanner = true;
    try {
      const id = this.state.session_id;
      const profile = this.#binding?.profile;
      const config = await this.planner.request('open', { ...candidate, session_id: id ?? 'configuration',
        extension_id: this.#binding?.extension?.extension_id, profile_id: profile?.profile_id,
        pi_prompt: profile?.pi_prompt, playbook: profile?.playbook,
        ...(profile && { semantic_actions: semanticActionCatalog(profile) }) }, 45_000);
      this.#plannerBinding = undefined;
      this.#saveSettings({ ...this.settings, ...candidate });
      Object.assign(this.settings, candidate);
      this.#plannerBinding = id;
      this.#change({ planner: { provider: config?.provider ?? candidate.provider, model: config?.model ?? candidate.model,
        thinking_level: config?.thinking_level ?? candidate.thinking_level, fast: config?.fast ?? candidate.fast,
        image: Boolean(config?.image), source: config?.source } });
      return this.#plannerSnapshot();
    } finally { this.#configuringPlanner = false; }
  }

  async #delegate(args, caller, { existing, observation } = {}) {
    if (caller === 'ui' && !existing) this.#bypassBlockedByHotkey = false;
    if (this.#canBypass()) {
      await this.#ensureDelegate(caller, args.session_id);
    } else {
      this.#requireGoalAccess(caller);
    }
    const id = this.#sessionMatch(args.session_id);
    if (this.#activeRun || this.#transition || this.#configuringPlanner || (this.#resumingGoal && !existing)) {
      throw new ControlError('busy', '请先取消当前 Pi 目标', 409);
    }
    const goalText = existing?.text ?? text(args.text ?? args.goal, 'text', 16_000);
    const runId = optional(args.run_id, 'run_id', 150) ?? randomUUID();
    const events = new AgentRun((event) => this.emit('event', event), optional(args.thread_id, 'thread_id', 150) ?? id, runId);
    const goal = existing
      ? this.#goals.update(existing.goal_id, { status: 'active', session_id: id, run_id: runId })
      : this.#goals.create({ text: goalText, preset: this.state.preset, session_id: id, run_id: runId });
    const controller = new AbortController();
    const run = { events, id, goalId: goal.goal_id, caller, controller, turn: { text: '', thinking: '' }, wake: [] };
    controller.signal.addEventListener('abort', () => run.waitForWake?.(), { once: true });
    this.#activeRun = run;
    this.#change({ agent: { run_id: runId, goal_id: goal.goal_id, status: 'running', goal: this.#safe(goalText), caller,
      ...(existing && { resumed: true }) } });
    events.start();
    if (caller !== 'ui') events.send(EventType.CUSTOM, { name: 'external-prompt', value: { caller, text: this.#safe(goalText) } });
    this.#timeline('plan', { type: 'goal', run_id: runId, goal_id: goal.goal_id, text: goalText, caller,
      ...(existing && { resumed: true }) });
    const prompt = existing ? `恢复目标：${goalText}\n已保存子目标：${JSON.stringify(goal.subgoals)}\n计划摘要：${goal.summary ?? '无'}\n最近核验检查点：${JSON.stringify(goal.checkpoint ?? null)}\n当前会话新观察帧：${observation.frame_id}。先核对当前画面及游戏状态，确认中断前未核验操作的效果，再决定下一步。` : goalText;
    run.done = this.#runPrompt(run, prompt);
    return { goal_id: goal.goal_id, run_id: runId, thread_id: events.threadId };
  }

  #getGoal(id) {
    const goal = this.#goals.get(goalId(id));
    if (!goal) throw new ControlError('goal_not_found', '找不到目标', 404);
    return goal;
  }

  async #resumeGoal(args, caller, signal) {
    if (caller === 'ui') this.#bypassBlockedByHotkey = false;
    if (this.#canBypass()) {
      await this.#ensureDelegate(caller, args.session_id);
    } else {
      this.#requireGoalAccess(caller);
    }
    if (this.#activeRun || this.#transition || this.#configuringPlanner || this.#resumingGoal) throw new ControlError('busy', '另一个 Pi 目标正在运行或恢复', 409);
    const id = this.#sessionMatch(args.session_id);
    const goal = this.#getGoal(args.goal_id);
    if (!['interrupted', 'paused', 'handoff'].includes(goal.status)) throw new ControlError('invalid_goal_state', '当前目标状态无法恢复', 409);
    if (goal.preset?.extension_id !== this.state.preset?.extension_id || goal.preset?.profile_id !== this.state.preset?.profile_id) {
      throw new ControlError('goal_preset_mismatch', '请先绑定目标对应的游戏预设', 409);
    }
    const epoch = this.#epoch;
    this.#resumingGoal = true;
    try {
      const observation = await this.#dispatch('observe_game', { session_id: id }, caller, signal);
      if (signal?.aborted || epoch !== this.#epoch || this.#closing) throw new ControlError('stale_session', '目标恢复请求已过期', 409);
      this.#sessionMatch(id);
      const current = this.#getGoal(goal.goal_id);
      if (current.status !== goal.status) throw new ControlError('invalid_goal_state', '目标状态已变化', 409);
      this.#plannerBinding = undefined;
      return this.#delegate({ session_id: id }, caller, { existing: current, observation });
    } finally { this.#resumingGoal = false; }
  }

  async #endGoal(args, caller, status) {
    const goal = this.#getGoal(args.goal_id);
    const run = this.#activeRun;
    const reason = status === 'paused' ? '已暂停 Pi 目标' : '已取消 Pi 目标';
    if (run?.goalId === goal.goal_id) {
      await this.stop(reason, { caller, goalStatus: status });
      await run.done;
      if (run.persistenceError) throw run.persistenceError;
      return this.#getGoal(goal.goal_id);
    }
    if (goal.status === status) return goal;
    return this.#goals.update(goal.goal_id, { status, reason });
  }

  #wakeGoal(event) {
    const run = this.#activeRun;
    if (!run || run.cancelled || run.goalEnd || run.goalId !== event.goal_id || run.id !== event.session_id) return;
    if (event.status === 'cancelled' && !run.waitForWake) return;
    if (run.wake.length >= 32) run.wake.shift();
    run.wake.push(this.#safe(event));
    run.waitForWake?.();
  }

  async #nextWake(run) {
    if (run.cancelled || run.goalEnd) return [];
    if (!run.wake.length && this.#tasks.list({ goal_id: run.goalId, active: true }).length) {
      await new Promise((resolve) => { run.waitForWake = resolve; });
      run.waitForWake = undefined;
    }
    return run.cancelled || run.goalEnd ? [] : run.wake.splice(0);
  }

  async #runPrompt(run, text) {
    let result;
    let error;
    try {
      if (this.#plannerBinding !== run.id) {
        const opened = await this.planner.request('open', { ...this.#plannerOptions(), session_id: run.id,
          extension_id: this.#binding.extension?.extension_id, profile_id: this.#binding.profile.profile_id,
          pi_prompt: this.#binding.profile.pi_prompt, playbook: this.#binding.profile.playbook,
          semantic_actions: semanticActionCatalog(this.#binding.profile) });
        this.#plannerBinding = run.id;
        if (opened?.provider && opened?.model) {
          this.#change({
            planner: {
              provider: opened.provider,
              model: opened.model,
              thinking_level: opened.thinking_level,
              fast: opened.fast ?? this.settings.fast,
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
      let prompt = text;
      while (!run.cancelled) {
        run.turnStarted = performance.now();
        run.turnCalls = 0;
        run.turnWakeTask = undefined;
        const context = await this.#gameContext(run.id, 'pi');
        if (run.cancelled) break;
        result = await this.planner.request('prompt', { text: prompt, context: this.#safe(context), run_id: run.events.runId }, 12 * 60_000);
        const events = await this.#nextWake(run);
        if (!events.length) break;
        prompt = `后台任务唤醒。继续当前目标，依据最新游戏状态处理这些事件：${JSON.stringify(events)}`;
      }
    } catch (failure) {
      if (!run.cancelled) {
        error = this.#safe(failure?.message || String(failure));
        run.goalEnd ??= { status: failure?.name === 'TimeoutError' ? 'interrupted' : 'failed', reason: error };
        run.controller.abort();
        this.#dismissApproval(false);
        this.#lastPlannerError = { message: error, at: new Date().toISOString() };
        this.logger.write('error', 'planner', error);
        await this.planner.request('cancel', {}, 15_000).catch(() => {});
      }
    } finally {
      const end = run.goalEnd ?? (run.hasGameplay
        ? { status: 'paused', reason: '大脑回合结束，待核验目标完成条件' } : { status: 'completed' });
      run.goalEnd = end;
      try { await this.#tasks.cancelWhere((task) => task.goal_id === run.goalId, '目标回合已结束'); }
      catch (failure) { error ??= this.#safe(failure.message); }
      try {
        this.#goals.update(run.goalId, { ...end, ...(result?.text && { result: result.text.slice(0, 16_000) }) });
      } catch (failure) {
        run.persistenceError = failure;
        error = this.#safe(failure.message);
        this.logger.write('error', 'planner', error);
      }
      this.#dismissApproval(false);
      this.#activeRun = undefined;
      const status = error ? 'error' : run.cancelled ? 'cancelled' : 'completed';
      if (run.turn.text || run.turn.thinking || !run.recordedTurn || (error && error !== this.#safe(run.recordedError))) {
        this.#assistantTurn(run, { text: !run.recordedTurn && !run.turn.text ? result?.text : undefined, error, status });
      }
      this.#change({ agent: { ...this.state.agent, status, ...(error ? { error } : {}) } });
      run.events.finish({ error, cancelled: run.cancelled });
    }
  }

  #getTask(id) {
    const task = this.#tasks.get(taskId(id));
    if (!task) throw new ControlError('task_not_found', '找不到后台任务', 404);
    return task;
  }

  #listTasks(args, ownerGoal) {
    if (args.active !== undefined && typeof args.active !== 'boolean') throw new ControlError('invalid_argument', 'active 必须是布尔值');
    return this.#tasks.list({ goal_id: ownerGoal ?? (args.goal_id === undefined ? undefined : goalId(args.goal_id)),
      session_id: args.session_id === undefined ? undefined : sessionId(args.session_id), active: args.active });
  }

  async #goalTool(run, name, args) {
    if (run.cancelled || run.goalEnd) throw denied('当前目标已请求结束');
    if (name === 'list_tasks') return this.#listTasks(args, run.goalId);
    if (name === 'task_status' || name === 'cancel_task' || name === 'cancel_timer') {
      const task = this.#getTask(args.task_id);
      if (task.goal_id !== run.goalId || (name === 'cancel_timer' && task.type !== 'timer')) {
        throw new ControlError('task_not_found', '找不到当前目标的后台任务', 404);
      }
      if (name === 'task_status') return task;
      const cancelled = await this.#tasks.cancel(task.task_id, '大脑取消后台任务');
      if (run.turnWakeTask === task.task_id) run.turnWakeTask = undefined;
      return cancelled;
    }
    if (name === 'goal_checkpoint') {
      const patch = {};
      if (args.subgoals !== undefined) patch.subgoals = args.subgoals;
      if (args.frame_id !== undefined) {
        const summary = text(args.summary, 'summary', 2000);
        const frame_id = intOption(args.frame_id, 'frame_id', 0, 99_999_999);
        const path = `frames/${String(frame_id).padStart(8, '0')}.jpg`;
        const evidence = await sessionFile(this.data, run.id, path).then(stat).catch(() => undefined);
        if (!evidence?.isFile()) {
          throw new ControlError('evidence_not_found', '找不到当前会话的检查点取证帧', 404);
        }
        patch.checkpoint = { summary, frame_id, session_id: run.id };
      } else if (args.summary !== undefined) patch.summary = text(args.summary, 'summary', 2000);
      const status = args.finish;
      const reason = optional(args.reason, 'reason', 500);
      if (status !== undefined && !['completed', 'failed', 'handoff', 'paused'].includes(status)) {
        throw new ControlError('invalid_argument', '目标终态无效');
      }
      if (run.cancelled || run.goalEnd || run !== this.#activeRun) throw denied('当前目标已请求结束');
      const previous = this.#getGoal(run.goalId);
      if (!patch.checkpoint && Array.isArray(patch.subgoals) && patch.subgoals.some((step) => step?.status === 'completed'
        && !previous.subgoals.some((saved) => saved.id === step.id && saved.status === 'completed'))) {
        throw new ControlError('invalid_argument', '新完成的子目标需要已核验取证帧');
      }
      if (status === 'completed' && !patch.checkpoint) {
        throw new ControlError('invalid_argument', '目标完成需要已核验检查点');
      }
      let goal = previous;
      if (Object.keys(patch).length) {
        goal = this.#goals.update(run.goalId, patch);
        run.hasGameplay = true;
      }
      if (status) {
        run.goalEnd = { status, reason };
        await this.#tasks.cancelWhere((task) => task.goal_id === run.goalId, reason ?? '目标已请求结束');
        if (status === 'handoff') await this.stop(reason ?? '请求玩家接管', { caller: 'pi', cancelRun: false });
      }
      return {
        ...goal,
        ...(status && { finishing: status, note: 'Goal 已进入结束状态，请立即输出最终总结并停止调用任何游戏工具。' }),
      };
    }
    const watcher = name === 'watch_game';
    const condition = args.condition ?? (watcher ? 'state' : undefined);
    if (condition !== undefined && !WAKE_CONDITIONS.has(condition)) throw new ControlError('invalid_argument', '唤醒条件无效');
    const seconds = floatOption(args.seconds, 'seconds', 0.05, 3600);
    const lookahead_seconds = watcher && args.lookahead_seconds !== undefined
      ? floatOption(args.lookahead_seconds, 'lookahead_seconds', 0.05, 120) : undefined;
    const prompt = optional(args.prompt, 'prompt', 500);
    const task = condition === 'task' ? this.#getTask(args.task_id) : undefined;
    if (task && (task.goal_id !== run.goalId || task.session_id !== run.id)) throw new ControlError('task_not_found', '找不到当前目标的后台任务', 404);
    if (args.task_id !== undefined && !task) throw new ControlError('invalid_argument', 'task_id 需要 task 唤醒条件');
    const context = condition === 'world_epoch' ? await this.#gameContext(run.id, 'pi') : undefined;
    const world_epoch = context?.runtime?.world_epoch;
    if (context && !Number.isSafeInteger(world_epoch)) throw new ControlError('observation_unavailable', '当前世界代次未知', 503);
    if (run.cancelled || run.goalEnd || run !== this.#activeRun) throw denied('当前目标已请求结束');
    const options = { goal_id: run.goalId, session_id: run.id, seconds, prompt: this.#safe(prompt), condition,
      task_id: task?.task_id, world_epoch, ...(lookahead_seconds !== undefined && { lookahead_seconds }) };
    const scheduled = watcher ? this.#tasks.watcher(options) : this.#tasks.timer(options);
    run.turnWakeTask = scheduled.task_id;
    return {
      ...scheduled,
      turn_end_required: true,
      note: '已登记后台唤醒，请立刻结束本轮等待系统唤醒，不要在同一轮继续调用 observe_game 或 update_goal（如需放弃等待请先 cancel_task）。',
    };
  }

  #ask(run, toolId, instruction) {
    if (this.#approval) throw new ControlError('busy', '已有待处理的执行审批', 409);
    const data = { id: toolId, instruction: this.#safe(instruction), run_id: run.events.runId, goal_id: run.goalId };
    const { promise, resolve } = Promise.withResolvers();
    const timer = setTimeout(() => this.#dismissApproval(false, toolId), 120_000);
    this.#approval = { data, resolve, timer, sessionId: run.id };
    this.#change({ approval: data });
    run.events.send(EventType.CUSTOM, { name: 'requires-action', value: data });
    this.#timeline('plan', { type: 'requires-action', instruction, tool_call_id: toolId, run_id: data.run_id, goal_id: data.goal_id });
    return promise;
  }

  async #plannerTool(run, name, args, approved, trace) {
    const signal = run.controller.signal;
    run.turnStarted ??= performance.now();
    run.turnCalls = (run.turnCalls ?? 0) + 1;
    if (WAKE_POLLING_GUARD.has(name)) {
      if (run.turnWakeTask && this.#tasks.get(run.turnWakeTask)?.status === 'running') {
        throw new ControlError('busy', `已登记后台唤醒（task_id=${run.turnWakeTask}），请先结束本轮等待系统唤醒，不要在同一轮继续轮询（如需改派请先调用 cancel_task）。`, 409);
      }
      const turnCalls = run.turnCalls;
      const turnElapsed = performance.now() - run.turnStarted;
      if (turnCalls > TURN_SOFT_CALLS || turnElapsed > TURN_SOFT_MS) {
        throw new ControlError('turn_rotation_required', '本轮已持续推进较久（超过 6 分钟或 28 次工具调用），请先调用不带 finish 的 goal_checkpoint 保存进度，再调用 set_timer({ seconds: 1 }) 并结束本轮，以便新回合立即接续。', 409);
      }
    }
    if (GOAL_TOOLS.has(name)) return this.#goalTool(run, name, args);
    if (run.goalEnd && (name === 'execute_subgoal' || GAME_INPUT.has(name) || HTN_GOAL_WRITES.has(name) || name === 'focus_game')) {
      throw denied('当前目标已请求结束');
    }
    if (name === 'execute_subgoal') return this.#execute(args, run.caller, signal, approved, 'pi', trace);
    if (name === 'add_goal') return this.#addGoal(args, run.caller, signal, { source: 'strategic_brain', goalId: run.goalId, trace });
    if (name === 'reset_goal') return this.#resetGoal(args, run.caller, signal, { source: 'strategic_brain', goalId: run.goalId, trace });
    if (name === 'clear_goal') return this.#clearGoal(args, run.caller, signal, { source: 'strategic_brain', goalId: run.goalId, trace });
    if (name === 'get_cerebellum_status') return this.#cerebellumStatus(this.#sessionMatch(args.session_id));
    if (name === 'cerebellum_analyze') return this.#cerebellumAnalyze(args, run.caller, signal, trace);
    if (GAME_INPUT.has(name)) return this.#gameOperation(name, args, run.caller, signal,
      { approved, source: 'strategic_brain', goalId: run.goalId, trace });
    if (name === 'stop_execution' || name === 'request_handoff') {
      if (!this.#canBypass()) this.#requireGoalAccess(run.caller);
    }
    switch (name) {
      case 'claim_delegate':
        return this.#claimDelegate(args, run.caller);
      case 'stop_execution':
        return this.#stopPlannerInputs(run.id, optional(args.reason, 'reason', 500) ?? 'Pi 停止执行', trace);
      case 'request_handoff': {
        const reason = optional(args.reason, 'reason', 500) ?? '请求玩家接管';
        run.goalEnd = { status: 'handoff', reason };
        return this.#dispatch(name, args, 'pi', signal, trace);
      }
      case 'wait_and_observe': {
        const seconds = floatOption(args.seconds, 'seconds', 0.5, 15);
        const epochChanged = args.stop_on_epoch_change ?? true;
        const stateChanged = args.stop_on_state_change ?? true;
        if (typeof epochChanged !== 'boolean' || typeof stateChanged !== 'boolean') throw new ControlError('invalid_argument', '早停开关必须是布尔值');
        const context = epochChanged ? await this.#gameContext(run.id, 'pi') : undefined;
        signal.throwIfAborted();
        const condition = epochChanged && stateChanged ? 'change' : epochChanged ? 'world_epoch' : stateChanged ? 'state' : undefined;
        const task = this.#tasks.watcher({ goal_id: run.goalId, session_id: run.id, seconds, condition,
          world_epoch: context?.runtime?.world_epoch, silent: true });
        let result;
        try { result = await this.#tasks.wait(task.task_id, signal); }
        finally { if (signal.aborted) await this.#tasks.cancel(task.task_id, '等待已取消'); }
        if (result.status === 'cancelled') throw new ControlError('task_cancelled', '观察等待已取消', 409);
        const observation = await this.#dispatch('observe_game', args, 'pi', signal);
        return { ...observation, wakeup: result.result };
      }
      case 'focus_game':
        return this.#focusGame(args, run.caller, 'pi');
      case 'get_studio_context':
        return this.#studioContext();
      case 'inspect_recent_decisions':
        return this.#recentDecisions(args.limit);
      default: return this.#dispatch(name, args, 'pi', signal);
    }
  }

  async #tool(run, record) {
    const { id, session_id: session } = record;
    const name = record.name ?? ({ observe: 'observe_game', execute: 'execute_subgoal', stop: record.reason === 'Pi 停止执行' ? 'stop_execution' : 'request_handoff' })[record.op];
    if (session !== run.id || session !== this.state.session_id || run.cancelled || (!TOOLS.has(name) && !GOAL_TOOLS.has(name))) {
      this.planner.notify('tool_response', { tool_id: id, error: 'Pi 工具请求已过期' });
      return;
    }
    const toolId = record.call_id ?? record.tool_call_id ?? id;
    const trace = { tool_call_id: toolId, run_id: run.events.runId, goal_id: run.goalId,
      ...(name === 'execute_subgoal' && { request_id: randomUUID() }),
      ...(MOTOR_COMMANDS.has(name) && { motor_id: name === 'start_motor' ? randomUUID() : this.#motor?.id }) };
    const displayArgs = GAME_TOOL_NAMES.has(name) || GOAL_TOOLS.has(name) ? { ...record.args } : toolArgs(record.args ?? record);
    delete displayArgs.session_id;
    const args = { ...displayArgs, session_id: session };
    const started = performance.now();
    const epoch = this.#epoch;
    run.events.tool(toolId, name, this.#safe(displayArgs));
    this.#timeline('plan', { type: 'tool', name, args: displayArgs, ...trace, caller: 'pi' }, run.id);
    let result;
    let error;
    let code;
    const writes = name === 'execute_subgoal' || GAME_INPUT.has(name) || HTN_GOAL_WRITES.has(name);
    try {
      if (run.goalEnd && writes) throw denied('当前目标已请求结束');
      let approved = false;
      if (writes && this.#canBypass()) {
        await this.#ensureDelegate(run.caller, session);
      }
      if ((name === 'execute_subgoal' || SEMANTIC_TOOLS.has(name)) && this.#canApprove(run.caller)) {
        if (SEMANTIC_TOOLS.has(name)) validateGameOperation(name, args);
        const description = name === 'execute_subgoal' ? args.instruction : `${name} ${JSON.stringify(displayArgs)}`;
        if (!await this.#ask(run, toolId, description) || run.cancelled || epoch !== this.#epoch || !this.#canApprove(run.caller)) {
          throw denied('玩家未放行这一次执行');
        }
        approved = true;
      }
      if (writes) run.hasGameplay = true;
      result = await this.#plannerTool(run, name, args, approved, trace);
    } catch (failure) {
      error = this.#safe(failure.message);
      code = failure.code ?? 'error';
    }
    this.#audit(name, 'pi', code ?? result?.code ?? (result?.error ? 'error' : 'ok'), args, result?.input_sent ?? (writes ? false : undefined));
    const { image, after_image, raw, prompt, actions, slices, ...details } = result ?? {};
    const frame = details.after_frame ?? details.frame ?? details.file;
    const frame_url = details.after_frame_url ?? details.frame_url ?? details.url;
    const frame_id = details.after_frame_id ?? details.frame_id;
    const failure = error ?? details.error;
    const summary = failure ?? details.stop_reason
      ?? (details.after_frame_error ? `动作已发送（${details.after_frame_error}）`
        : frame ? '已获取游戏画面' : '工具已完成');
    const elapsed_ms = Math.round(performance.now() - started);
    const receipt = { ...trace, request_id: details.request_id ?? trace.request_id, motor_id: details.motor_id ?? trace.motor_id,
      status: failure ? 'error' : 'ok', duration_ms: details.duration_ms ?? elapsed_ms, elapsed_ms, summary,
      frame, frame_url, frame_id, thoughts: details.thoughts, steps_executed: details.steps_executed,
      before_frame: details.before_frame ?? details.frame, before_frame_id: details.before_frame_id ?? (details.frame ? details.frame_id : undefined),
      before_frame_url: details.before_frame_url ?? (details.frame ? details.frame_url : undefined),
      after_frame: details.after_frame, after_frame_id: details.after_frame_id, after_frame_url: details.after_frame_url,
      verification: details.verification, after_frame_error: details.after_frame_error,
      task_id: details.task_id, sequence_id: details.sequence_id, released: details.released, held_ms: details.held_ms,
      input_sent: details.input_sent ?? (writes ? false : undefined), code: code ?? details.code, error: failure };
    this.#timeline('plan', { type: 'tool_result', name, ...receipt, caller: 'pi' }, run.id);
    if (run.cancelled || run !== this.#activeRun) return;
    run.events.toolResult(toolId, error ? { ...receipt, input_sent: false } : this.#safe({ ...receipt, ...details, frame_url, frame_id }));
    this.planner.notify('tool_response', { tool_id: id, result: this.#safe(result), error, code, ...(error ? { input_sent: false } : {}) });
  }

  #studioContext() {
    const profile = this.#binding?.profile;
    const semanticActions = profile ? semanticActionCatalog(profile) : [];
    const { autonomy, owner, sash, allow_external, bypass_permissions, timeline } = this.state;
    return {
      preset: profile ? {
        label: profile.label,
        controls: profile.controls,
        scenario: profile.scenario,
        ...(profile.playbook && { playbook: profile.playbook }),
        ...(semanticActions.length && { semantic_actions: semanticActions }),
      } : null,
      autonomy,
      owner,
      sash,
      allow_external,
      bypass_permissions,
      last_motor: this.#lastMotor ? { ...this.#lastMotor } : null,
      endpoint: this.#activeApi().base_url,
      timeline: timeline.slice(-8),
    };
  }

  #recentDecisions(rawLimit) {
    const limit = rawLimit === undefined ? 8 : intOption(rawLimit, 'limit', 1, 32);
    const decisions = this.state.timeline.filter((item) => item.type === 'decision'
      && item.session_id === this.state.session_id
      && (item.phase === 'response' || item.source === 'motor_slice')).slice(-limit);
    return {
      decisions: decisions.map(({ request_id, phase, source, motor_id, step, instruction, thoughts,
        thought, raw, request_ms, cursor_frame, run_id, tool_call_id, goal_id,
        input_sent, steps_executed, error, duration, stop_reason, frame, frame_id, frame_url, after_frame,
        after_frame_id, after_frame_url, after_frame_error, verification, actions, slices, diagnostic,
        world_epoch, goal_epoch }) => ({
        request_id, phase, source, motor_id, step, instruction, thoughts, thought, raw, request_ms, cursor_frame,
        run_id, tool_call_id, goal_id, input_sent, steps_executed, error, duration, stop_reason,
        frame, frame_id, frame_url, after_frame, after_frame_id, after_frame_url,
        after_frame_error, verification, world_epoch, goal_epoch,
        ...(Array.isArray(actions) ? { actions } : {}),
        ...(Array.isArray(slices) ? { slices } : {}),
        ...(typeof diagnostic === 'boolean' ? { diagnostic } : {}),
      })),
    };
  }

  #sourceFor(operation) {
    if (operation === 'control_tunnel') return 'tunnel';
    if (['control_server', 'model_job', 'model_config', 'model_health', 'verify_shards', 'repair_shard', 'test_single_frame'].includes(operation)) return 'model';
    if (['planner_config', 'planner_models', 'delegate_goal', 'abort_goal'].includes(operation)) return 'planner';
    if (GAME_TOOL_NAMES.has(operation)) return 'session';
    if (['attach_window', 'focus_game', 'select_preset', 'launch_game', 'list_windows', 'observe_game', 'execute_subgoal', 'stop_execution', 'request_handoff', 'finish_session'].includes(operation)) return 'session';
    return 'control';
  }

  async #focusGame(args, caller, source = caller) {
    if (caller !== 'ui') await this.#ensureDelegate(caller, args.session_id);
    const result = await this.session.request('focus', { session_id: this.#sessionMatch(args.session_id), caller: source }, 5000);
    if (source === 'pi' && result?.focused === false) {
      throw denied('未能将已绑定游戏窗口切到前台（当前桌面可能已锁屏、在安全桌面或窗口处于不可激活状态）');
    }
    return result;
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
  async #diagSnapshot() {
    const session_id = this.state.session_id;
    const context = session_id ? await this.session.request('get_game_context', { session_id, caller: 'system' }, 650)
      .then(workerResult).catch((error) => ({ error: error.message })) : null;
    const current = session_id === this.state.session_id;
    const target = this.state.target;
    const obs = this.state.obs;
    const runtime = current ? context?.runtime : null;
    const diagnostics = current ? context?.capabilities : null;
    const elevated = Boolean(target?.uipi_elevated || diagnostics?.uipi_elevated || obs?.uipi_elevated);
    const logs = this.logger.query({ limit: 20 }).entries.map((entry) => this.#safe(entry));
    return {
      session_id: this.state.session_id, target,
      integrity: {
        target_integrity: target?.target_integrity ?? obs?.target_integrity ?? null,
        self_integrity: target?.self_integrity ?? diagnostics?.self_integrity ?? null,
        obs_integrity: obs?.self_integrity ?? null, uipi_elevated: elevated, hint: elevated ? UIPI_HINT : null,
      },
      obs: { capture_backend: null, fps: 0, unique_frames: 0, frame_changed: false,
        frame_hash_changed: false, stream_url: null, last_error: null, ...obs },
      planner: { ...this.state.planner, ...this.state.agent, last_error: this.#lastPlannerError ?? null },
      motor: current ? context?.motor ?? null : null, input_lease: runtime?.input_lease ?? null,
      world_epoch: runtime?.world_epoch ?? null, session_error: current ? context?.error ?? null : null, logs,
    };
  }

  async call(operation, args, caller, signal) {
    if (typeof operation !== 'string' || !/^[a-z_]{1,40}$/.test(operation) || !args || typeof args !== 'object' || Array.isArray(args)) {
      throw new ControlError('invalid_request', '无效的控制请求');
    }
    const initialSession = this.state.session_id;
    const traceExternal = caller !== 'ui' && externalMutation(operation, args);
    const trace = (status, error) => {
      if (traceExternal) this.#timeline('control', { type: 'external_op', operation, caller, status, error,
        owner: this.state.owner, title: operation }, this.state.session_id ?? initialSession);
    };
    try {
      const result = await this.#dispatch(operation, args, caller, signal);
      const status = result?.error ? 'error' : 'ok';
      if (operation !== 'diag_snapshot') this.#audit(operation, caller, status, args, result?.input_sent ?? (GAME_INPUT.has(operation) ? false : undefined));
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

  async #dispatch(operation, args, caller, signal, trace) {
    if (GAME_INPUT.has(operation)) return this.#gameOperation(operation, args, caller, signal);
    if (operation === 'get_game_context') {
      validateGameOperation(operation, args);
      return this.#gameContext(this.#sessionMatch(args.session_id), caller);
    }
    if (operation === 'get_cerebellum_status') {
      validateGameOperation(operation, args);
      return this.#cerebellumStatus(this.#sessionMatch(args.session_id));
    }
    if (operation === 'add_goal') return this.#addGoal(args, caller, signal);
    if (operation === 'reset_goal') return this.#resetGoal(args, caller, signal);
    if (operation === 'clear_goal') return this.#clearGoal(args, caller, signal);
    if (operation === 'cerebellum_analyze') return this.#cerebellumAnalyze(args, caller, signal);
    switch (operation) {
      case 'list_rpc': return listRpcOperations({
        category: optional(args.category, 'category', 32),
        readOnly: typeof args.read_only === 'boolean' ? args.read_only : undefined,
        search: optional(args.search, 'search', 100),
      });
      case 'state': return this.state;
      case 'diag_snapshot': return this.#diagSnapshot();
      case 'get_studio_context': return this.#studioContext();
      case 'inspect_recent_decisions': return this.#recentDecisions(args.limit);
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
        const attached = await this.#rebind(async () => ({ binding: await this.#loadPreset(args), hwnd: args.hwnd }), caller);
        if (attached?.session_id && this.#canBypass()) {
          await this.#setAutonomy({ mode: 'delegate', allow_external: true }, caller);
        }
        return attached;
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
        return this.#decision(id, workerResult(await this.session.request('model_test', { session_id: id, caller }, 105_000)));
      }
      case 'observe_game': {
        const session_id = this.#sessionMatch(args.session_id);
        let observation;
        try {
          observation = await this.session.request('observe', { session_id, caller,
            wait_ms: OBSERVE_WAIT_MS, grid: true, ...(signal ? { signal } : {}) });
        } catch (error) {
          if (error?.name === 'AbortError' || signal?.aborted) throw error;
          if (error?.code === 'stale_session') throw new ControlError('stale_session', error.message, 409);
          const message = typeof error?.message === 'string' && error.message
            ? error.message : '当前会话没有可用的取证画面；请确认游戏窗口未最小化且仍在渲染';
          throw new ControlError('observation_unavailable', message, 503);
        }
        if (!observation) throw new ControlError('observation_unavailable', '当前会话没有可用的取证画面', 503);
        this.#acceptObservation(session_id, observation);
        const result = { ...observation, url: localMedia(session_id, observation.file) };
        if (Number.isFinite(observation.captured_at) && !Number.isFinite(observation.frame_age_ms)) {
          result.frame_age_ms = frameAgeMs(observation.captured_at);
        }
        return result;
      }
      case 'focus_game': return this.#focusGame(args, caller);
      case 'execute_subgoal': return this.#execute(args, caller, signal);
      case 'stop_execution':
      case 'request_handoff': {
        if (args.session_id !== undefined) this.#sessionMatch(args.session_id);
        if (caller === 'ui') this.#bypassBlockedByHotkey = true;
        const reason = optional(args.reason, 'reason', 500) ?? (operation === 'request_handoff' ? '请求玩家接管' : '停止执行');
        const owner = operation === 'request_handoff' && /boss|首领/i.test(reason) ? 'boss' : undefined;
        const stopped = this.stop(reason, { caller, cancelRun: caller !== 'pi', owner, trace,
          goalStatus: operation === 'request_handoff' ? 'handoff' : 'interrupted' });
        if (operation === 'request_handoff') {
          this.#timeline('control', { type: 'handoff', reason, owner: this.state.owner, caller, granted: false, ...trace });
        }
        return stopped;
      }
      case 'focus_pause': return this.stop('已暂停输入', { caller, cancelRun: false, keepApproval: !this.#execution });
      case 'focus_transition': {
        if (typeof args.active !== 'boolean') throw new ControlError('invalid_argument', 'active 必须是布尔值');
        const session_id = this.state.session_id;
        return session_id ? this.session.request('focus_transition', { session_id, active: args.active }, 2000) : { released: true };
      }
      case 'set_autonomy': return this.#setAutonomy(args, caller);
      case 'set_external_access': return this.#setExternalAccess(args.allow_external, caller);
      case 'set_auto_focus': return this.#setAutoFocus(args.auto_focus);
      case 'set_recording_minutes': return this.#setRecordingMinutes(args.recording_minutes);
      case 'set_bypass_permissions': return this.#setBypassPermissions(args, caller);
      case 'claim_delegate': return this.#claimDelegate(args, caller);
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
      case 'list_goals': return this.#goals.list();
      case 'goal_status': return this.#getGoal(args.goal_id);
      case 'resume_goal': return this.#resumeGoal(args, caller, signal);
      case 'pause_goal': return this.#endGoal(args, caller, 'paused');
      case 'cancel_goal': return this.#endGoal(args, caller, 'aborted');
      case 'list_tasks': return this.#listTasks(args);
      case 'task_status': return this.#getTask(args.task_id);
      case 'cancel_task': return this.#tasks.cancel(this.#getTask(args.task_id).task_id, '已取消后台任务');
      case 'get_goal_status': return args.run_id && args.run_id !== this.state.agent.run_id ? { status: 'unknown' } : this.state.agent;
      case 'abort_goal':
        if (args.run_id && args.run_id !== this.state.agent.run_id) throw new ControlError('stale_run', 'Pi 目标已切换', 409);
        if (caller === 'ui') this.#bypassBlockedByHotkey = true;
        await this.stop('已取消 Pi 目标', { caller, goalStatus: 'aborted' });
        return { cancelled: true };
      case 'finish_session':
        if (args.session_id !== undefined) this.#sessionMatch(args.session_id);
        return this.#rebind(async () => ({}), caller);
      case 'list_sessions': return this.session.request('history', { caller });
      case 'session_replay': return this.#replay(sessionId(args.session_id));
      case 'session_manifest': return JSON.parse(await readFile(await sessionFile(this.data, sessionId(args.session_id), 'manifest.json'), 'utf8'));
      case 'session_frame': return sessionFrame(this.data, sessionId(args.session_id), text(args.frame_id, 'frame_id', 45));
      case 'get_decision_evidence': {
        const id = sessionId(args.session_id);
        const requestId = text(args.request_id, 'request_id', 150);
        if (args.step !== undefined) {
          const step = intOption(args.step, 'step', 1, Number.MAX_SAFE_INTEGER);
          const { decisions } = await this.session.request('replay', { session_id: id }, 45_000);
          const decision = decisions.findLast((item) => item.request_id === requestId && item.phase === 'step' && item.step === step);
          if (!decision) throw new ControlError('evidence_not_found', '找不到决策证据', 404);
          const response = decisions.findLast((item) => item.request_id === requestId && item.phase === 'response');
          return this.#decision(id, { ...decision, prompt: decision.prompt ?? response?.prompt });
        }
        const replay = await this.#replay(id);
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
    const run = this.#activeRun;
    this.#invalidate({ cancelRun: true, reason: 'Control 已关闭' });
    await Promise.all([this.session.close(), this.planner.close(),
      this.#tasks.cancelWhere(() => true, 'Control 已关闭'), run?.done]);
  }
}
