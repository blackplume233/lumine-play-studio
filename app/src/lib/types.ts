export type Autonomy = 'advise' | 'approve' | 'delegate';
export type Owner = 'player' | 'advise' | 'agent' | 'boss';
export type Lane = 'plan' | 'model' | 'control';
export type LayoutMode = 'studio' | 'overlay' | 'pill';
export type DockSide = 'left' | 'right';

export interface TargetWindow {
  hwnd: number;
  pid: number;
  started: number;
  title: string;
  extension_id?: string;
  profile_id?: string;
  executable?: string;
}

export interface PresetRef {
  extension_id: string;
  profile_id: string;
}

export interface PreviewFrame {
  elapsed: number;
  url: string | null;
  frame_id?: number;
  width?: number;
  height?: number;
}

export interface ObsState {
  session_id: string;
  state?: 'starting' | 'running' | 'unreachable' | 'offline';
  stream_url?: string;
  capture_backend?: string;
  fps?: number;
  unique_frames?: number;
  frame_hash_changed?: boolean;
  last_error?: string;
  uipi_elevated?: boolean;
  target_integrity?: number;
  self_integrity?: number;
}

export interface Telemetry {
  keys: string[];
  dx: number;
  dy: number;
  wheel: number;
  accepted: number | boolean;
  slice?: number;
  elapsed?: number;
}

export interface Approval {
  id: string;
  instruction: string;
  run_id: string;
}

export interface AgentState {
  run_id?: string;
  goal_id?: string;
  resumed?: boolean;
  status?: string;
  goal?: string;
  error?: string;
  caller?: string;
}

export type ModelBackend = 'local' | 'remote';
export type ModelLaunchMode = 'reasoning' | 'instant';
export type KvCacheDtype = 'fp8' | 'bf16';

export interface SshTunnelConfig {
  host: string;
  ssh_port: number;
  user: string;
  remote_host: string;
  remote_port: number;
  local_port: number;
  identity_file: string;
}

export interface SavedRemoteEntry {
  id: string;
  label: string;
  mode: 'direct' | 'ssh';
  endpoint: string;
  ssh?: SshTunnelConfig;
}

export interface TunnelRuntimeState {
  state: 'idle' | 'running' | 'stopped' | 'exited' | 'failed';
  endpoint?: string;
  manual_command?: string;
  exit_code?: number | null;
  log?: string;
  log_tail?: string[];
  config?: SshTunnelConfig;
}

export interface ModelLaunchOptions {
  mode: ModelLaunchMode;
  port: number;
  max_len: number;
  kv_cache_dtype: KvCacheDtype;
  action_window_frames: number;
  reasoning_history_rounds: number;
  force_thinking_steps: number;
  reasoning_temperature: number;
  reasoning_top_p: number;
  action_temperature: number;
  action_top_p: number;
  idle_reset_secs: number;
}

export interface SavedModelEntry {
  id: string;
  label: string;
  path: string;
}

export interface InferenceApiProfile {
  id: string;
  label: string;
  base_url: string;
  protocol: 'lumine_sash' | 'openai_compat';
  thinking_mode: 'adaptive' | 'instant';
  model: string;
  has_api_token: boolean;
}

export interface ModelConfigState {
  backend: ModelBackend;
  active_model_dir: string;
  saved_models: SavedModelEntry[];
  saved_remotes: SavedRemoteEntry[];
  launch_options: ModelLaunchOptions;
  ssh_config: SshTunnelConfig;
  endpoint: string;
  has_api_token: boolean;
  inference_api?: InferenceApiProfile;
  api_profiles: InferenceApiProfile[];
  active_api_profile?: string;
}

export interface ModelRuntimeState {
  state: 'idle' | 'running' | 'stopped' | 'exited' | 'failed';
  phase?: string;
  model_dir?: string;
  endpoint?: string;
  exit_code?: number | null;
  log?: string;
  log_tail?: string[];
  launch_options?: ModelLaunchOptions;
}

export interface PlannerConfigState {
  provider: string;
  model: string;
  thinking_level?: string;
  image?: boolean;
  source?: 'omp' | 'pi';
}

export interface PlannerCatalogModel {
  provider: string;
  id: string;
  name: string;
  image: boolean;
  thinking: boolean;
  available: boolean;
  source?: 'omp' | 'pi';
}

export interface PlannerCatalogResponse {
  models: PlannerCatalogModel[];
  available_count: number;
  vision_count?: number;
  sources?: string[];
  recommended?: {
    provider: string;
    model: string;
    name: string;
    image: boolean;
    source?: 'omp' | 'pi';
  } | null;
  active?: {
    provider: string;
    model: string;
    image: boolean;
    thinking: boolean;
    source?: 'omp' | 'pi';
  } | null;
  configured?: {
    provider: string;
    model: string;
  };
}

export type StudioLogLevel = 'info' | 'warn' | 'error';
export type StudioLogSource = 'control' | 'model' | 'tunnel' | 'planner' | 'session' | 'obs' | 'rpc';

export interface StudioLogEntry {
  id: string;
  ts: string;
  level: StudioLogLevel;
  source: StudioLogSource;
  message: string;
  detail?: unknown;
}

export interface StudioLogsResponse {
  path: string;
  total: number;
  entries: StudioLogEntry[];
}

export interface TimelineItem {
  id: string;
  lane: Lane;
  elapsed: number;
  span: number;
  kind: string;
  title: string;
  summary: string;
  /** Original protocol row, kept for the evidence sheet. */
  raw: Record<string, unknown>;
  request_id?: string;
  frame_id?: string | number;
  frame_url?: string | null;
  after_frame_id?: string | number;
  after_frame_url?: string | null;
  tool_call_id?: string;
  input_sent?: boolean;
  latency_ms?: number | null;
  owner?: Owner;
  caller?: string;
  from?: number;
  to?: number;
}

export interface StudioState {
  autonomy: Autonomy;
  owner: Owner;
  target: TargetWindow | null;
  session_id: string | null;
  preset: PresetRef | null;
  preview: PreviewFrame | null;
  obs: ObsState | null;
  telemetry: Telemetry;
  sash: Record<string, unknown> | null;
  approval: Approval | null;
  agent: AgentState;
  timeline: TimelineItem[];
  last_decision: Record<string, unknown> | null;
  allow_external?: boolean;
  auto_focus: boolean;
  recording_minutes: number;
  bypass_permissions?: boolean;
  planner: PlannerConfigState;
  model_config: ModelConfigState;
  model_runtime: ModelRuntimeState;
  tunnel_runtime: TunnelRuntimeState;
}

export interface Profile {
  profile_id: string;
  label: string;
  executable?: string;
  steam_app_id?: string;
  window_title?: string;
  playnite_id?: string;
  controls?: string;
  pi_prompt?: string;
  lumine_prompt?: string;
  scenario?: string;
}

export interface Extension {
  extension_id: string;
  version: string;
  label: string;
  target_id?: string;
  sha256?: string;
  profiles: Profile[];
}

export interface WindowCandidate {
  hwnd: number;
  pid: number;
  started: number;
  title: string;
  executable?: string;
  extension_id?: string;
  profile_id?: string;
  scene_ready?: boolean | null;
}

export interface SessionSummary {
  id: string;
  title: string;
  createdAt: number | null;
  extension_id?: string;
  profile_id?: string;
  version?: string;
  manifest: Record<string, unknown>;
}

export interface ReplaySegment {
  url: string;
  start: number;
  end?: number;
  duration?: number;
}

export interface Replay {
  video: string | null;
  poster: string | null;
  start: number;
  duration: number;
  segments: ReplaySegment[];
  events: Record<string, unknown>[];
  decisions: Record<string, unknown>[];
}

export interface RpcError {
  code: string;
  message: string;
  input_sent: false;
}

export type RpcEnvelope<T = unknown> =
  | { ok: true; result: T }
  | { ok: false; error: RpcError };

export interface ControlConfig {
  baseUrl: string;
  token: string;
  source: 'tauri' | 'browser';
}

export interface ToastMessage {
  id: number;
  text: string;
  tone: 'neutral' | 'success' | 'error';
}

export interface AguiEvent {
  type: string;
  timestamp?: number;
  runId?: string;
  metadata?: { runId?: string; [key: string]: unknown };
  [key: string]: unknown;
}
