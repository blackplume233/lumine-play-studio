import type {
  AgentState,
  Approval,
  Extension,
  InferenceApiProfile,
  Lane,
  ModelConfigState,
  ModelLaunchOptions,
  ModelRuntimeState,
  ObsState,
  Owner,
  PlannerConfigState,
  PreviewFrame,
  Replay,
  ReplaySegment,
  SavedModelEntry,
  SavedRemoteEntry,
  SessionSummary,
  SshTunnelConfig,
  StudioState,
  Telemetry,
  TimelineItem,
  TunnelRuntimeState,
  WindowCandidate,
} from './types';

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const asRecord = (value: unknown): Record<string, unknown> => (isRecord(value) ? value : {});

const asArray = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);

const finite = (value: unknown): number | undefined =>
  typeof value === 'number' && Number.isFinite(value) ? value : undefined;

const string = (value: unknown): string | undefined =>
  typeof value === 'string' && value.trim() ? value : undefined;

const bool = (value: unknown): boolean | undefined => (typeof value === 'boolean' ? value : undefined);

export const isRecordValue = isRecord;

export function formatTime(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds < 0) return '00:00.0';
  const minutes = Math.floor(seconds / 60);
  const rest = seconds % 60;
  return `${String(minutes).padStart(2, '0')}:${rest.toFixed(1).padStart(4, '0')}`;
}

export function formatClock(milliseconds: number): string {
  const total = Math.max(0, Math.round(milliseconds / 1000));
  return `${String(Math.floor(total / 60)).padStart(2, '0')}:${String(total % 60).padStart(2, '0')}`;
}

export function formatDate(epochSeconds: number | null | undefined): string {
  if (!epochSeconds || !Number.isFinite(epochSeconds)) return '时间未知';
  return new Date(epochSeconds * 1000).toLocaleString('zh-CN', {
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  });
}

export function ownerLabel(owner: Owner): string {
  return { player: '玩家掌控键鼠', advise: '仅观察建议', agent: '助手已获键鼠授权', boss: 'Boss 预警已交还玩家' }[owner];
}

export function ownerShort(owner: Owner): string {
  return { player: '玩家掌控', advise: '仅建议', agent: '30Hz 执行中', boss: 'Boss 交接' }[owner];
}

export function autonomyLabel(mode: StudioState['autonomy']): string {
  return { advise: '仅建议', approve: '审批执行', delegate: '委托托管' }[mode];
}

export function agentStatusLabel(status: string | undefined): string {
  if (!status) return '待命';
  const table: Record<string, string> = {
    idle: '待命',
    running: 'Pi 正在规划',
    completed: '目标已结束',
    error: 'Pi 出错',
    cancelled: '已中止',
    'waiting-approval': '等待审批',
    waiting: '等待审批',
  };
  return table[status] ?? status;
}

export function callerLabel(caller: string | undefined): string {
  if (caller === 'ui' || caller === 'browser') return 'UI';
  if (caller === 'cli') return 'CLI';
  if (caller === 'mcp') return 'MCP';
  if (caller?.startsWith('mcp:')) return `MCP · ${caller.slice(4)}`;
  if (caller === 'pi') return 'Pi';
  if (caller === 'system') return '系统';
  return caller ?? '';
}

export function isExternalCaller(caller: string | undefined): caller is string {
  return caller === 'cli' || caller === 'mcp';
}

function normalizeOwner(value: unknown): Owner {
  return value === 'advise' || value === 'agent' || value === 'boss' ? value : 'player';
}

function normalizeLane(value: unknown, kind: string): Lane {
  if (value === 'plan' || value === 'model' || value === 'control') return value;
  if (['goal', 'tool', 'tool_result', 'requires-action', 'assistant_turn', 'thinking', 'thinking_delta'].includes(kind)) return 'plan';
  if (/owner|handoff|stop|attached|approval|focus|pause|resume|autonomy|external|bypass|grant|^call$/.test(kind)) return 'control';
  if (/plan|thought/.test(kind)) return 'plan';
  return 'model';
}

const TOOL_LABELS: Record<string, string> = {
  observe_game: '观察画面',
  wait_and_observe: '等待后观察',
  execute_subgoal: '执行子目标',
  start_motor: '启动连续执行',
  stop_execution: '停止执行',
  request_handoff: '请求接管',
  focus_game: '聚焦游戏',
  get_studio_context: '读取工作台状态',
  inspect_recent_decisions: '读取近期决策',
  goal_checkpoint: '保存目标检查点',
  set_timer: '设置后台计时器',
  cancel_timer: '取消后台计时器',
  watch_game: '监控游戏状态',
};

function titleFor(kind: string, raw: Record<string, unknown>): string {
  switch (kind) {
    case 'goal': return '收到目标';
    case 'tool':
    case 'tool_result': {
      const name = string(raw.name);
      const tool = name ? TOOL_LABELS[name] ?? name : '工具';
      return kind === 'tool' ? tool : `${tool} · 结果`;
    }
    case 'requires-action': return '请求审批';
    case 'thinking':
    case 'thinking_delta': return '大脑思考';
    case 'assistant_turn': return ['toolUse', 'tool_use', 'tool_calls', 'intermediate'].includes(String(raw.status)) || raw.intermediate === true ? 'Pi 阶段回复' : 'Pi 回复';
    case 'decision': return raw.phase === 'step' && finite(raw.step) !== undefined ? `模型决策 · 第 ${raw.step} 步` : '模型决策';
    case 'stop': return '停止执行';
    case 'handoff': return raw.granted === true ? '助手获得控制权' : raw.granted === false ? '玩家接管' : '控制权交接';
    case 'attached': return '已附加窗口';
    case 'approval': return raw.approved === true ? '已批准执行' : raw.approved === false ? '执行未获批准' : '执行审批';
    case 'autonomy': return '自主模式变更';
    case 'external_access': return raw.allow_external === true ? '启用外部访问' : raw.allow_external === false ? '停用外部访问' : '外部访问变更';
    case 'bypass_permissions': return raw.bypass_permissions === true ? '开启 Bypass 自动授权' : raw.bypass_permissions === false ? '关闭 Bypass 自动授权' : 'Bypass 权限变更';
    case 'external_op':
    case 'call': return `调用审计${string(raw.operation) ? ` · ${raw.operation}` : ''}`;
    case 'grant': return '键鼠授权';
    case 'owner': return '控制权变化';
    default: return string(raw.title) ?? string(raw.label) ?? (kind === 'event' ? '任务事件' : kind);
  }
}

function summaryFor(kind: string, raw: Record<string, unknown>): string {
  const args = asRecord(raw.args);
  const explicit = string(raw.summary) ?? string(raw.detail);
  if (explicit) return explicit;
  if (kind === 'attached') return string(raw.title) ?? '';
  if (kind === 'autonomy' && (raw.mode === 'advise' || raw.mode === 'approve' || raw.mode === 'delegate')) return autonomyLabel(raw.mode);
  if (kind === 'external_op' || kind === 'call') return string(raw.error) ?? string(raw.message) ?? string(raw.status) ?? '';
  return string(raw.text) ?? string(raw.instruction) ?? string(args.instruction) ?? string(raw.reason)
    ?? string(raw.error) ?? string(raw.message) ?? string(raw.thinking_summary) ?? string(raw.thought) ?? string(raw.stop_reason)
    ?? string(raw.state) ?? string(raw.status) ?? '';
}

function eventOwner(kind: string, raw: Record<string, unknown>): Owner | undefined {
  if (raw.owner === 'player' || raw.owner === 'agent' || raw.owner === 'advise' || raw.owner === 'boss') return raw.owner;
  if (kind === 'handoff' && typeof raw.granted === 'boolean') return raw.granted ? 'agent' : 'player';
  if (kind === 'grant' && raw.state === 'active') return 'agent';
  if (kind === 'grant' && ['suspended', 'revoked', 'consumed', 'expired'].includes(String(raw.state))) return 'player';
  return undefined;
}

function decisionTraceKey(raw: Record<string, unknown>): string | undefined {
  const request = string(raw.request_id);
  if (!request) return undefined;
  const kind = raw.kind ?? raw.type;
  const phase = raw.phase ?? (!kind && (raw.submission_session_id || raw.raw || raw.slices) ? 'response' : null);
  if ((kind && kind !== 'decision') || (phase !== 'step' && phase !== 'response')) return undefined;
  const session = string(raw.session_id) ?? string(raw.submission_session_id) ?? '';
  return JSON.stringify([session, request, phase, phase === 'step' ? raw.step : null]);
}

export function normalizeTimeline(value: unknown): TimelineItem[] {
  const rows = asArray(value).filter(isRecord);
  // Archived model records supplement Control's completion time and run correlation.
  const evidence = new Map<string, Record<string, unknown>>();
  const traced = new Set<string>();
  for (const raw of rows) {
    const key = decisionTraceKey(raw);
    if (!key) continue;
    if (raw.type || raw.kind) traced.add(key);
    else evidence.set(key, raw);
  }
  const used = new Set<string>();
  const items = rows.flatMap((row, index) => {
    const request = string(row.request_id);
    const key = decisionTraceKey(row);
    const archived = key ? evidence.get(key) : undefined;
    if (key && !row.kind && !row.type && (row !== archived || traced.has(key))) return [];
    const raw = archived && row !== archived ? { ...archived, ...row } : row;
    const kind = string(raw.kind) ?? string(raw.type)
      ?? (request && (raw.phase || raw.frame_id !== undefined || raw.submission_session_id) ? 'decision' : string(raw.name) ?? 'event');
    const lane = normalizeLane(raw.lane, kind);
    const elapsedRaw = finite(raw.elapsed) ?? finite(raw.at) ?? finite(raw.time) ?? 0;
    const elapsed = Math.max(0, elapsedRaw > 1e9 ? elapsedRaw / 1000 : elapsedRaw);
    const span = Math.max(0.4, finite(raw.span) ?? finite(raw.duration) ?? 0.4);
    const explicitId = string(raw.id) ?? string(raw.event_id)
      ?? (raw.phase === 'step' && request && finite(raw.step) !== undefined ? `${request}:step:${raw.step}` : request)
      ?? string(raw.tool_call_id) ?? string(raw.run_id);
    let id = explicitId ?? `${lane}-${kind}-${index}-${Math.round(elapsed * 10)}`;
    while (used.has(id)) id = `${id}-${index}`;
    used.add(id);
    const latency = finite(raw.request_ms) ?? finite(raw.latency_ms) ?? finite(raw.latencyMs) ?? finite(raw.latency)
      ?? (kind === 'decision' && finite(raw.duration) !== undefined ? Number(raw.duration) * 1000 : undefined);
    return [{
      id,
      lane,
      elapsed,
      span,
      kind,
      title: titleFor(kind, raw),
      summary: summaryFor(kind, raw),
      raw,
      request_id: request,
      frame_id: string(raw.frame_id) ?? finite(raw.frame_id),
      frame_url: string(raw.frame_url) ?? null,
      after_frame_id: string(raw.after_frame_id) ?? finite(raw.after_frame_id),
      after_frame_url: string(raw.after_frame_url) ?? null,
      tool_call_id: string(raw.tool_call_id),
      input_sent: bool(raw.input_sent),
      latency_ms: latency ?? null,
      owner: eventOwner(kind, raw),
      caller: string(raw.caller) ?? (['tool', 'tool_result', 'requires-action', 'assistant_turn', 'thinking', 'thinking_delta'].includes(kind) ? 'pi' : undefined),
      from: finite(raw.from),
      to: finite(raw.to),
    } satisfies TimelineItem];
  });
  return items.sort((a, b) => a.elapsed - b.elapsed);
}

export function normalizeTelemetry(value: unknown): Telemetry {
  const raw = asRecord(value);
  const keysRaw = raw.keys;
  const keys = Array.isArray(keysRaw)
    ? keysRaw.filter((key): key is string => typeof key === 'string')
    : isRecord(keysRaw)
      ? Object.entries(keysRaw).filter(([, down]) => Boolean(down)).map(([key]) => key)
      : [];
  const accepted = raw.accepted;
  return {
    keys: keys.map((key) => key.toLowerCase()),
    dx: finite(raw.dx) ?? 0,
    dy: finite(raw.dy) ?? 0,
    wheel: finite(raw.wheel) ?? 0,
    accepted: typeof accepted === 'boolean' ? accepted : finite(accepted) ?? false,
    slice: finite(raw.slice),
    elapsed: finite(raw.elapsed),
  };
}

export function normalizePreview(value: unknown): PreviewFrame | null {
  const raw = asRecord(value);
  const elapsed = finite(raw.elapsed);
  if (elapsed === undefined) return null;
  const url = typeof raw.url === 'string' && raw.url ? raw.url : null;
  return {
    elapsed,
    url,
    frame_id: finite(raw.frame_id),
    width: finite(raw.width),
    height: finite(raw.height),
  };
}

function normalizeObs(value: unknown): ObsState | null {
  const raw = asRecord(value);
  const session_id = string(raw.session_id);
  if (!session_id) return null;
  return {
    session_id,
    state: raw.state === 'starting' || raw.state === 'running' || raw.state === 'unreachable' || raw.state === 'offline'
      ? raw.state
      : undefined,
    stream_url: string(raw.stream_url),
    capture_backend: string(raw.capture_backend),
    fps: finite(raw.fps),
    unique_frames: finite(raw.unique_frames),
    frame_hash_changed: bool(raw.frame_hash_changed),
    last_error: string(raw.last_error),
    uipi_elevated: bool(raw.uipi_elevated),
    target_integrity: finite(raw.target_integrity),
    self_integrity: finite(raw.self_integrity),
  };
}

export function normalizeApproval(value: unknown): Approval | null {
  const raw = asRecord(value);
  const id = string(raw.id);
  if (!id) return null;
  return {
    id,
    instruction: string(raw.instruction) ?? '',
    run_id: string(raw.run_id) ?? '',
  };
}

export function normalizeTarget(value: unknown): StudioState['target'] {
  const raw = asRecord(value);
  const hwnd = finite(raw.hwnd);
  const pid = finite(raw.pid);
  if (hwnd === undefined || pid === undefined) return null;
  return {
    hwnd,
    pid,
    started: finite(raw.started) ?? 0,
    title: string(raw.title) ?? `窗口 ${hwnd}`,
    extension_id: string(raw.extension_id),
    profile_id: string(raw.profile_id),
    executable: string(raw.executable),
  };
}

export function normalizeAgent(value: unknown): AgentState {
  const raw = asRecord(value);
  return {
    run_id: string(raw.run_id),
    goal_id: string(raw.goal_id),
    resumed: bool(raw.resumed),
    status: string(raw.status),
    goal: string(raw.goal),
    error: string(raw.error),
    caller: string(raw.caller),
  };
}

export const DEFAULT_LAUNCH_OPTIONS: ModelLaunchOptions = {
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

export function normalizeLaunchOptions(value: unknown): ModelLaunchOptions {
  const raw = asRecord(value);
  return {
    mode: raw.mode === 'instant' ? 'instant' : 'reasoning',
    port: finite(raw.port) ?? DEFAULT_LAUNCH_OPTIONS.port,
    max_len: finite(raw.max_len) ?? DEFAULT_LAUNCH_OPTIONS.max_len,
    kv_cache_dtype: raw.kv_cache_dtype === 'bf16' ? 'bf16' : 'fp8',
    action_window_frames: finite(raw.action_window_frames) ?? DEFAULT_LAUNCH_OPTIONS.action_window_frames,
    reasoning_history_rounds: finite(raw.reasoning_history_rounds) ?? DEFAULT_LAUNCH_OPTIONS.reasoning_history_rounds,
    force_thinking_steps: finite(raw.force_thinking_steps) ?? DEFAULT_LAUNCH_OPTIONS.force_thinking_steps,
    reasoning_temperature: finite(raw.reasoning_temperature) ?? DEFAULT_LAUNCH_OPTIONS.reasoning_temperature,
    reasoning_top_p: finite(raw.reasoning_top_p) ?? DEFAULT_LAUNCH_OPTIONS.reasoning_top_p,
    action_temperature: finite(raw.action_temperature) ?? DEFAULT_LAUNCH_OPTIONS.action_temperature,
    action_top_p: finite(raw.action_top_p) ?? DEFAULT_LAUNCH_OPTIONS.action_top_p,
    idle_reset_secs: finite(raw.idle_reset_secs) ?? DEFAULT_LAUNCH_OPTIONS.idle_reset_secs,
  };
}

export const DEFAULT_SSH_CONFIG: SshTunnelConfig = {
  host: '',
  ssh_port: 22,
  user: 'root',
  remote_host: '127.0.0.1',
  remote_port: 8000,
  local_port: 8000,
  identity_file: '',
};

export function normalizeSshConfig(value: unknown): SshTunnelConfig {
  const raw = asRecord(value);
  return {
    host: typeof raw.host === 'string' ? raw.host : '',
    ssh_port: finite(raw.ssh_port) ?? DEFAULT_SSH_CONFIG.ssh_port,
    user: string(raw.user) ?? DEFAULT_SSH_CONFIG.user,
    remote_host: string(raw.remote_host) ?? DEFAULT_SSH_CONFIG.remote_host,
    remote_port: finite(raw.remote_port) ?? DEFAULT_SSH_CONFIG.remote_port,
    local_port: finite(raw.local_port) ?? DEFAULT_SSH_CONFIG.local_port,
    identity_file: typeof raw.identity_file === 'string' ? raw.identity_file : '',
  };
}

function normalizeInferenceApi(value: unknown): InferenceApiProfile | undefined {
  const raw = asRecord(value);
  const id = string(raw.id);
  const base_url = string(raw.base_url);
  if (!id || !base_url) return undefined;
  return {
    id,
    base_url,
    label: string(raw.label) ?? id,
    protocol: raw.protocol === 'openai_compat' ? 'openai_compat' : 'lumine_sash',
    thinking_mode: raw.thinking_mode === 'instant' ? 'instant' : 'adaptive',
    model: string(raw.model) ?? '',
    has_api_token: Boolean(raw.has_api_token),
  };
}

export function normalizeModelConfig(value: unknown): ModelConfigState {
  const raw = asRecord(value);
  const launch = normalizeLaunchOptions(raw.launch_options);
  const ssh = normalizeSshConfig(raw.ssh_config);
  const saved: SavedModelEntry[] = asArray(raw.saved_models)
    .filter(isRecord)
    .map((entry, index) => ({
      id: string(entry.id) ?? `model-${index + 1}`,
      label: string(entry.label) ?? string(entry.path) ?? `模型 ${index + 1}`,
      path: string(entry.path) ?? '',
    }))
    .filter((entry) => entry.path.length > 0);
  const savedRemotes: SavedRemoteEntry[] = asArray(raw.saved_remotes)
    .filter(isRecord)
    .map((entry, index) => {
      const mode: 'direct' | 'ssh' = entry.mode === 'ssh' ? 'ssh' : 'direct';
      const remoteSsh = mode === 'ssh' ? normalizeSshConfig(entry.ssh) : undefined;
      return {
        id: string(entry.id) ?? `remote-${index + 1}`,
        label: string(entry.label) ?? `远端 GPU ${index + 1}`,
        mode,
        endpoint: string(entry.endpoint) ?? (remoteSsh ? `http://127.0.0.1:${remoteSsh.local_port}` : 'http://127.0.0.1:8000'),
        ssh: remoteSsh,
      };
    });
  return {
    backend: raw.backend === 'remote' ? 'remote' : 'local',
    active_model_dir: typeof raw.active_model_dir === 'string' ? raw.active_model_dir : '',
    saved_models: saved,
    saved_remotes: savedRemotes,
    launch_options: launch,
    ssh_config: ssh,
    endpoint: string(raw.endpoint) ?? `http://127.0.0.1:${launch.port}`,
    has_api_token: Boolean(raw.has_api_token),
    inference_api: normalizeInferenceApi(raw.inference_api),
    api_profiles: asArray(raw.api_profiles).map(normalizeInferenceApi).filter((item) => item !== undefined),
    active_api_profile: string(raw.active_api_profile),
  };
}

export function normalizeTunnelRuntime(value: unknown): TunnelRuntimeState {
  const raw = asRecord(value);
  const st = raw.state;
  const state: TunnelRuntimeState['state'] =
    st === 'running' || st === 'stopped' || st === 'exited' || st === 'failed' ? st : 'idle';
  return {
    state,
    endpoint: string(raw.endpoint),
    manual_command: string(raw.manual_command),
    exit_code: raw.exit_code === null ? null : finite(raw.exit_code),
    log: string(raw.log),
    log_tail: asArray(raw.log_tail).filter((line): line is string => typeof line === 'string'),
    config: isRecord(raw.config) ? normalizeSshConfig(raw.config) : undefined,
  };
}

export function normalizeModelRuntime(value: unknown): ModelRuntimeState {
  const raw = asRecord(value);
  const st = raw.state;
  const state: ModelRuntimeState['state'] =
    st === 'running' || st === 'stopped' || st === 'exited' || st === 'failed' ? st : 'idle';
  return {
    state,
    phase: string(raw.phase),
    model_dir: string(raw.model_dir),
    endpoint: string(raw.endpoint),
    exit_code: raw.exit_code === null ? null : finite(raw.exit_code),
    log: string(raw.log),
    log_tail: asArray(raw.log_tail).filter((line): line is string => typeof line === 'string'),
    launch_options: isRecord(raw.launch_options) ? normalizeLaunchOptions(raw.launch_options) : undefined,
  };
}

export function normalizePlannerConfig(value: unknown): PlannerConfigState {
  const raw = asRecord(value);
  return {
    provider: typeof raw.provider === 'string' ? raw.provider : '',
    model: typeof raw.model === 'string' ? raw.model : '',
    ...(typeof raw.image === 'boolean' ? { image: raw.image } : {}),
    ...(raw.source === 'omp' || raw.source === 'pi' ? { source: raw.source } : {}),
  };
}

export function emptyState(): StudioState {
  return {
    autonomy: 'approve',
    auto_focus: true,
    recording_minutes: 5,
    bypass_permissions: false,
    owner: 'player',
    target: null,
    session_id: null,
    preset: null,
    preview: null,
    obs: null,
    telemetry: { keys: [], dx: 0, dy: 0, wheel: 0, accepted: false },
    sash: null,
    approval: null,
    agent: { status: 'idle' },
    timeline: [],
    last_decision: null,
    planner: { provider: '', model: '' },
    model_config: {
      backend: 'local',
      active_model_dir: '',
      saved_models: [],
      saved_remotes: [],
      launch_options: { ...DEFAULT_LAUNCH_OPTIONS },
      ssh_config: { ...DEFAULT_SSH_CONFIG },
      endpoint: `http://127.0.0.1:${DEFAULT_LAUNCH_OPTIONS.port}`,
      has_api_token: false,
      api_profiles: [],
    },
    model_runtime: { state: 'idle' },
    tunnel_runtime: { state: 'idle' },
  };
}

export function coerceState(value: unknown, previous?: StudioState): StudioState {
  const raw = asRecord(value);
  const has = (key: string) => Object.prototype.hasOwnProperty.call(raw, key);
  const base = previous ?? emptyState();
  const autonomy = raw.autonomy === 'advise' || raw.autonomy === 'approve' || raw.autonomy === 'delegate' ? raw.autonomy : base.autonomy;
  const timelineChanged = has('timeline') || !previous;
  return {
    autonomy,
    owner: has('owner') ? normalizeOwner(raw.owner) : base.owner,
    target: has('target') ? normalizeTarget(raw.target) : base.target,
    session_id: has('session_id') ? (string(raw.session_id) ?? null) : base.session_id,
    preset: has('preset')
      ? (isRecord(raw.preset) && string(raw.preset.extension_id) && string(raw.preset.profile_id)
          ? { extension_id: String(raw.preset.extension_id), profile_id: String(raw.preset.profile_id) }
          : null)
      : base.preset,
    preview: has('preview') ? normalizePreview(raw.preview) : base.preview,
    obs: has('obs') ? normalizeObs(raw.obs) : base.obs,
    telemetry: has('telemetry') ? normalizeTelemetry(raw.telemetry) : base.telemetry,
    sash: has('sash') ? (isRecord(raw.sash) ? raw.sash : null) : base.sash,
    approval: has('approval') ? normalizeApproval(raw.approval) : base.approval,
    agent: has('agent') ? normalizeAgent(raw.agent) : base.agent,
    timeline: timelineChanged ? normalizeTimeline(raw.timeline) : base.timeline,
    last_decision: has('last_decision') ? (isRecord(raw.last_decision) ? raw.last_decision : null) : base.last_decision,
    allow_external: has('allow_external') ? bool(raw.allow_external) : base.allow_external,
    auto_focus: typeof raw.auto_focus === 'boolean' ? raw.auto_focus : base.auto_focus,
    recording_minutes: typeof raw.recording_minutes === 'number' ? raw.recording_minutes : base.recording_minutes,
    bypass_permissions: has('bypass_permissions') ? bool(raw.bypass_permissions) : base.bypass_permissions,
    planner: has('planner') ? normalizePlannerConfig(raw.planner) : base.planner,
    model_config: has('model_config') ? normalizeModelConfig(raw.model_config) : base.model_config,
    model_runtime: has('model_runtime') ? normalizeModelRuntime(raw.model_runtime) : base.model_runtime,
    tunnel_runtime: has('tunnel_runtime') ? normalizeTunnelRuntime(raw.tunnel_runtime) : base.tunnel_runtime,
  };
}

/** Minimal RFC 6902 support for the state deltas the control service emits. */
export function applyStateDelta(state: StudioState, patch: unknown): StudioState {
  const operations = asArray(patch);
  if (!operations.length) return state;
  const next: StudioState = {
    ...state,
    telemetry: { ...state.telemetry },
    agent: { ...state.agent },
    preview: state.preview ? { ...state.preview } : null,
    approval: state.approval ? { ...state.approval } : null,
    target: state.target ? { ...state.target } : null,
    preset: state.preset ? { ...state.preset } : null,
    timeline: state.timeline,
  };
  let timelinePatched = false;
  const touched = new Set<string>();
  for (const row of operations) {
    if (!isRecord(row) || typeof row.path !== 'string') continue;
    const segments = row.path
      .replace(/^\//, '')
      .split('/')
      .map((part) => part.replace(/~1/g, '/').replace(/~0/g, '~'))
      .filter(Boolean);
    if (!segments.length) continue;
    touched.add(segments[0]!);
    if (segments[0] === 'timeline') {
      if (next.timeline === state.timeline) next.timeline = [...state.timeline];
      timelinePatched = true;
    }
    if (segments[0] === 'obs' && segments.length > 1 && next.obs === state.obs && state.obs) {
      next.obs = { ...state.obs };
    }
    let target: Record<string, unknown> | unknown[] = next as unknown as Record<string, unknown>;
    for (let index = 0; index < segments.length - 1; index += 1) {
      const key = segments[index]!;
      const child = Array.isArray(target) ? target[Number(key)] : (target as Record<string, unknown>)[key];
      if (!isRecord(child) && !Array.isArray(child)) break;
      target = child as Record<string, unknown> | unknown[];
    }
    const key = segments[segments.length - 1]!;
    const op = row.op;
    if (op === 'remove') {
      if (Array.isArray(target)) target.splice(Number(key), 1);
      else delete (target as Record<string, unknown>)[key];
    } else if (op === 'replace' || op === 'add') {
      if (Array.isArray(target)) {
        if (key === '-') target.push(row.value);
        else target[Number(key)] = row.value;
      } else (target as Record<string, unknown>)[key] = row.value;
    }
  }
  if (timelinePatched) next.timeline = normalizeTimeline(next.timeline);
  if (touched.has('telemetry')) next.telemetry = normalizeTelemetry(next.telemetry);
  next.agent = touched.has('agent') ? normalizeAgent(next.agent) : state.agent;
  if (touched.has('preview')) next.preview = normalizePreview(next.preview);
  if (touched.has('obs')) next.obs = normalizeObs(next.obs);
  if (touched.has('approval')) next.approval = normalizeApproval(next.approval);
  if (touched.has('target')) next.target = normalizeTarget(next.target);
  if (touched.has('owner')) next.owner = normalizeOwner(next.owner);
  if (touched.has('autonomy')) next.autonomy = next.autonomy === 'advise' || next.autonomy === 'delegate' ? next.autonomy : 'approve';
  if (touched.has('session_id')) next.session_id = string(next.session_id) ?? null;
  if (touched.has('preset')) {
    next.preset = isRecord(next.preset) && string(next.preset.extension_id) && string(next.preset.profile_id)
      ? { extension_id: String(next.preset.extension_id), profile_id: String(next.preset.profile_id) }
      : null;
  }
  if (touched.has('sash')) next.sash = isRecord(next.sash) ? next.sash : null;
  if (touched.has('last_decision')) next.last_decision = isRecord(next.last_decision) ? next.last_decision : null;
  if (touched.has('planner')) next.planner = normalizePlannerConfig(next.planner);
  if (touched.has('model_config')) next.model_config = normalizeModelConfig(next.model_config);
  if (touched.has('model_runtime')) next.model_runtime = normalizeModelRuntime(next.model_runtime);
  if (touched.has('tunnel_runtime')) next.tunnel_runtime = normalizeTunnelRuntime(next.tunnel_runtime);
  return next;
}

export function normalizeExtensions(value: unknown): { extensions: Extension[]; errors: { file: string; error: string }[] } {
  const raw = asRecord(value);
  const source = Array.isArray(value) ? value : asArray(raw.extensions);
  const extensions = source.filter(isRecord).map((item) => ({
    extension_id: string(item.extension_id) ?? '',
    version: string(item.version) ?? '',
    label: string(item.label) ?? string(item.extension_id) ?? '未命名扩展',
    target_id: string(item.target_id),
    sha256: string(item.sha256),
    profiles: asArray(item.profiles).filter(isRecord).map((profile) => ({
      profile_id: string(profile.profile_id) ?? '',
      label: string(profile.label) ?? string(profile.profile_id) ?? '默认预设',
      executable: string(profile.executable),
      steam_app_id: string(profile.steam_app_id),
      playnite_id: string(profile.playnite_id),
      window_title: string(profile.window_title),
      controls: string(profile.controls),
      pi_prompt: string(profile.pi_prompt),
      lumine_prompt: string(profile.lumine_prompt),
      scenario: string(profile.scenario),
    })).filter((profile) => profile.profile_id),
  })).filter((extension) => extension.extension_id);
  const errors = asArray(raw.errors).filter(isRecord).map((item) => ({
    file: string(item.file) ?? '未知文件',
    error: string(item.error) ?? '加载失败',
  }));
  return { extensions, errors };
}

export function normalizeWindows(value: unknown): WindowCandidate[] {
  const rows = Array.isArray(value) ? value : asArray(asRecord(value).windows);
  return rows.filter(isRecord).map((item) => ({
    hwnd: finite(item.hwnd) ?? Number(item.hwnd) ?? 0,
    pid: finite(item.pid) ?? 0,
    started: finite(item.started) ?? 0,
    title: string(item.title) ?? '未命名窗口',
    executable: string(item.executable),
    extension_id: string(item.extension_id),
    profile_id: string(item.profile_id),
    scene_ready: typeof item.scene_ready === 'boolean' ? item.scene_ready : null,
  })).filter((window) => window.hwnd > 0);
}

export function normalizeSessions(value: unknown): SessionSummary[] {
  const rows = Array.isArray(value) ? value : asArray(asRecord(value).sessions);
  return rows.filter(isRecord).map((item, index) => {
    const manifest = asRecord(item.manifest);
    const target = asRecord(manifest.target);
    return {
      id: string(item.id) ?? string(manifest.session_id) ?? `session-${index}`,
      title: string(target.title) ?? string(manifest.title) ?? '未命名会话',
      createdAt: finite(manifest.created_at) ?? null,
      extension_id: string(manifest.extension_id),
      profile_id: string(manifest.profile_id),
      version: string(manifest.version),
      manifest,
    } satisfies SessionSummary;
  });
}

export function normalizeReplay(value: unknown): Replay {
  const raw = asRecord(value);
  const segments: ReplaySegment[] = asArray(raw.segments).filter(isRecord).flatMap((segment) => {
    const url = string(segment.url);
    if (!url) return [];
    return [{
      url,
      start: finite(segment.start) ?? 0,
      end: finite(segment.end),
      duration: finite(segment.duration),
    }];
  });
  return {
    video: string(raw.video) ?? null,
    poster: string(raw.poster) ?? null,
    start: finite(raw.start) ?? 0,
    duration: finite(raw.duration) ?? 0,
    segments,
    events: asArray(raw.events).filter(isRecord),
    decisions: asArray(raw.decisions).filter(isRecord),
  };
}

export function normalizeEvidence(value: unknown): Record<string, unknown> {
  return asRecord(value);
}

export interface ActionRow {
  index: number;
  label: string;
  mouse: string;
  keys: string;
}

export interface SliceRow {
  index: number;
  label: string;
  mouse: string;
  keys: string;
  status: string;
}

export interface ActionSummary {
  proposed: number;
  receipts: number;
  label: string;
}

function mouseLabel(dx: number, dy: number, wheel: number): string {
  return `${dx >= 0 ? '+' : ''}${dx}, ${dy >= 0 ? '+' : ''}${dy}${wheel ? `, ${wheel}` : ''}`;
}

function keysLabel(keys: unknown): string {
  return Array.isArray(keys) && keys.length ? keys.map(String).join(', ') : '—';
}

/** Model-proposed 33 ms slices, before any Windows receipt exists. */
export function actionsOf(record: Record<string, unknown>): ActionRow[] {
  const actions = record.actions;
  if (!Array.isArray(actions)) return [];
  return actions.map((entry, index) => {
    const tuple = Array.isArray(entry) ? entry : [];
    const mouse = Array.isArray(tuple[0]) ? tuple[0] : [];
    return {
      index: index + 1,
      label: `T+${Math.round(index * (finite(record.action_slice_ms) ?? 33))}ms`,
      mouse: mouseLabel(finite(mouse[0]) ?? 0, finite(mouse[1]) ?? 0, finite(mouse[2]) ?? 0),
      keys: keysLabel(tuple[1]),
    };
  });
}

/** Actual Windows receipts. Proposals without a receipt never appear here. */
export function slicesOf(record: Record<string, unknown>): SliceRow[] {
  const raw = record.slices;
  if (!Array.isArray(raw) || raw.length === 0) return [];
  return raw.map((slice, index) => {
    if (Array.isArray(slice)) {
      return {
        index: index + 1,
        label: String(slice[0] ?? `T+${index * 33}ms`),
        mouse: String(slice[1] ?? '0, 0'),
        keys: String(slice[2] ?? '—'),
        status: String(slice[3] ?? ''),
      };
    }
    const row = asRecord(slice);
    const dx = finite(row.dx) ?? 0;
    const dy = finite(row.dy) ?? 0;
    const wheel = finite(row.wheel) ?? 0;
    const sent = bool(row.sent) ?? bool(row.input_sent);
    const accepted = bool(row.accepted);
    const status = row.error ? String(row.error)
      : sent === false ? '未发送'
      : sent === true ? (accepted === false ? '已发送 · 未接受' : 'SendInput OK')
      : accepted === true ? '已接受'
      : string(row.status) ?? '';
    return {
      index: index + 1,
      label: string(row.label) ?? string(row.t) ?? `T+${Math.round(index * (finite(record.action_slice_ms) ?? 33))}ms`,
      mouse: mouseLabel(dx, dy, wheel),
      keys: keysLabel(row.keys),
      status,
    };
  });
}

/** Short result indicator for a model step that proposed actions. */
export function actionSummaryOf(record: Record<string, unknown>): ActionSummary | null {
  const proposed = Array.isArray(record.actions) ? record.actions.length : 0;
  if (!proposed) return null;
  const raw = Array.isArray(record.slices) ? record.slices : [];
  const diagnostic = bool(record.diagnostic) === true || string(record.stop_reason) === 'diagnostic';
  const receipts = raw.length;
  const label = diagnostic && receipts === 0 ? `Action ${proposed} · 诊断零输入`
    : receipts === 0 ? `Action ${proposed} · 回执 0/${proposed}`
    : receipts < proposed ? `Action ${proposed} · 部分执行 ${receipts}/${proposed}`
    : `Action ${proposed} · 已执行 ${receipts}/${proposed}`;
  return { proposed, receipts, label };
}

export interface WaterfallRow {
  name: string;
  ms: number;
  percent: number;
  tone: string;
}

export function waterfallOf(record: Record<string, unknown>): WaterfallRow[] {
  const raw = record.waterfall ?? record.timings;
  if (!Array.isArray(raw)) return [];
  const rows = raw.map((row) => {
    if (Array.isArray(row)) {
      return { name: String(row[0] ?? '阶段'), ms: finite(row[1]) ?? 0, percent: finite(row[2]) ?? 0, tone: String(row[3] ?? '') };
    }
    const item = asRecord(row);
    return {
      name: string(item.name) ?? string(item.label) ?? '阶段',
      ms: finite(item.ms) ?? finite(item.duration_ms) ?? 0,
      percent: finite(item.percent) ?? finite(item.pct) ?? 0,
      tone: string(item.tone) ?? string(item.color) ?? '',
    };
  });
  const max = Math.max(1, ...rows.map((row) => row.ms));
  return rows.map((row) => ({ ...row, percent: row.percent || Math.round((row.ms / max) * 100) }));
}

export function rawOutputOf(record: Record<string, unknown>): string {
  return string(record.raw_output) ?? string(record.raw) ?? string(record.output) ?? string(record.rawOutput) ?? '';
}

export function sashInfo(value: Record<string, unknown> | null): { episode: string; recent: string; percent: number | null } {
  if (!value) return { episode: '—', recent: '—', percent: null };
  const episode =
    string(value.episode) ??
    (finite(value.episode_index) !== undefined && finite(value.episode_max) !== undefined
      ? `${value.episode_index}/${value.episode_max}`
      : string(value.reasoning_rounds));
  const recent =
    string(value.recent) ??
    (finite(value.recent_index) !== undefined && finite(value.recent_max) !== undefined
      ? `${value.recent_index}/${value.recent_max}`
      : string(value.action_frames));
  const percent = finite(value.percent) ?? null;
  return { episode: episode ?? '—', recent: recent ?? '—', percent };
}
