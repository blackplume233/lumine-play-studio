import { invoke } from '@tauri-apps/api/core';
import { useEffect, useMemo, useState } from 'react';
import { useConnection, useControlClient, useControlConfig, useNotify, useStudioState } from '../lib/use-control';
import { Icon } from '../lib/icons';
import type {
  InferenceApiProfile,
  ModelBackend,
  ModelLaunchOptions,
  ModelRuntimeState,
  PlannerCatalogModel,
  PlannerCatalogResponse,
  SavedModelEntry,
  SavedRemoteEntry,
  SshTunnelConfig,
  TunnelRuntimeState,
} from '../lib/types';

interface SettingsPaneProps {
  onOpenLogs?: () => void;
}

interface RunResult {
  label: string;
  ok: boolean;
  detail?: string;
  error?: string;
}

interface HealthSummary {
  endpoint: string;
  rtt_ms?: number;
  engine?: string;
}

type ApiDraft = Omit<InferenceApiProfile, 'has_api_token'> & { token: string; clearToken: boolean };

const SETTINGS_CATEGORIES = [
  { id: 'all', label: '全部设置', keywords: '' },
  { id: 'api', label: '执行模型 API', keywords: 'lumine sash openai_compat thinking_mode adaptive instant base_url model bearer api_token 连接 地址 协议 思考 令牌 健康检查 RTT 延迟 单帧 首帧 测试' },
  { id: 'planner', label: '规划模型', keywords: 'pi omp planner provider model 目录 列表 手动 推荐 视觉' },
  { id: 'access', label: '外部访问', keywords: 'allow_external auto_focus bypass bypass_permissions CLI MCP 外部执行 权限 安全 授权 自动授权 自主权 仅建议 审批 委托 聚焦 前台' },
  { id: 'recording', label: '录像与存储', keywords: '录像 视频 截图 时长 目录 空间 磁盘 MP4' },
  { id: 'deployment', label: '模型部署', keywords: 'deployment runtime lumine GPU 运行 环境' },
] as const;

type SettingsCategory = typeof SETTINGS_CATEGORIES[number]['id'];

const WSL_KEYWORDS = 'WSL WSL2 本机 本地 权重 分片 校验 修复 安装 启停 重启 启动参数 预设 port max_len kv_cache_dtype';
const SSH_KEYWORDS = 'SSH 远端 隧道 映射 转发 主机 端口 私钥 远端档案 直连';

function apiOrigin(value: string): string | undefined {
  try {
    return new URL(value).origin;
  } catch {
    return undefined;
  }
}

interface LaunchPreset {
  id: string;
  label: string;
  hint: string;
  options: Partial<ModelLaunchOptions>;
}

const LAUNCH_PRESETS: LaunchPreset[] = [
  {
    id: 'rtx5080-coexist',
    label: 'RTX 5080 共存',
    hint: '32K · FP8 · 60帧',
    options: {
      mode: 'reasoning',
      max_len: 32768,
      kv_cache_dtype: 'fp8',
      action_window_frames: 60,
      reasoning_history_rounds: 8,
      force_thinking_steps: 60,
      reasoning_temperature: 1.0,
      reasoning_top_p: 0.95,
      action_temperature: 1.0,
      action_top_p: 0.99,
    },
  },
  {
    id: 'full-128k',
    label: '满血 128K',
    hint: '128K · FP8 · 120帧',
    options: {
      mode: 'reasoning',
      max_len: 131072,
      kv_cache_dtype: 'fp8',
      action_window_frames: 120,
      reasoning_history_rounds: 15,
      force_thinking_steps: 120,
      reasoning_temperature: 1.0,
      reasoning_top_p: 0.95,
      action_temperature: 1.0,
      action_top_p: 0.99,
    },
  },
  {
    id: 'instant-fast',
    label: 'Instant 极速',
    hint: '64K · FP8 · 纯动作',
    options: {
      mode: 'instant',
      max_len: 65536,
      kv_cache_dtype: 'fp8',
      action_window_frames: 90,
      action_temperature: 1.0,
      action_top_p: 0.99,
    },
  },
];

function matchPreset(options: ModelLaunchOptions): string | null {
  for (const preset of LAUNCH_PRESETS) {
    const matches = Object.entries(preset.options).every(([key, expected]) => {
      return options[key as keyof ModelLaunchOptions] === expected;
    });
    if (matches) return preset.id;
  }
  return null;
}

function summarizeLaunchArgs(options: ModelLaunchOptions): string {
  const parts = [
    `PORT=${options.port}`,
    `MAX_LEN=${options.max_len}`,
    `KV_CACHE_DTYPE=${options.kv_cache_dtype}`,
    options.mode === 'instant' ? '--no-reasoning' : '--reasoning',
    `--action-window-frames ${options.action_window_frames}`,
  ];
  if (options.mode === 'reasoning') {
    parts.push(
      `--reasoning-history-rounds ${options.reasoning_history_rounds}`,
      `--force-thinking-steps ${options.force_thinking_steps}`,
      `--reasoning-temperature ${options.reasoning_temperature}`,
      `--reasoning-top-p ${options.reasoning_top_p}`,
    );
  }
  parts.push(
    `--action-temperature ${options.action_temperature}`,
    `--action-top-p ${options.action_top_p}`,
    `--idle-reset-secs ${options.idle_reset_secs}`,
  );
  return parts.join(' ');
}

function formatSshCommand(ssh: SshTunnelConfig): string {
  const parts = [
    'ssh',
    '-N',
    '-L',
    `127.0.0.1:${ssh.local_port}:${ssh.remote_host || '127.0.0.1'}:${ssh.remote_port}`,
    '-p',
    String(ssh.ssh_port || 22),
  ];
  if (ssh.identity_file.trim()) parts.push('-i', `"${ssh.identity_file.trim()}"`);
  parts.push(`${ssh.user || 'root'}@${ssh.host || '<云主机地址>'}`);
  return parts.join(' ');
}

function draftApi(profile?: InferenceApiProfile, defaults?: Pick<ApiDraft, 'label' | 'base_url'>): ApiDraft {
  return {
    id: profile?.id ?? '',
    label: profile?.label ?? defaults?.label ?? '',
    base_url: profile?.base_url ?? defaults?.base_url ?? '',
    protocol: profile?.protocol ?? 'lumine_sash',
    thinking_mode: profile?.thinking_mode ?? 'adaptive',
    model: profile?.model ?? '',
    token: '',
    clearToken: false,
  };
}

function runtimeBadge(state: string, idleLabel = '未托管启动'): { text: string; tone: 'green' | 'amber' | 'red' | 'grey' } {
  switch (state) {
    case 'running': return { text: '运行中', tone: 'green' };
    case 'stopped': return { text: '已停止', tone: 'grey' };
    case 'exited': return { text: '已退出', tone: 'amber' };
    case 'failed': return { text: '启动失败', tone: 'red' };
    default: return { text: idleLabel, tone: 'grey' };
  }
}

function rttTone(ms: number): { label: string; tone: 'green' | 'amber' | 'red' } {
  if (ms < 80) return { label: `RTT ${ms} ms · 流畅`, tone: 'green' };
  if (ms <= 160) return { label: `RTT ${ms} ms · 可玩`, tone: 'amber' };
  return { label: `RTT ${ms} ms · 偏高`, tone: 'red' };
}

function basenameOf(path: string): string {
  const normalized = path.replace(/[\\/]+$/, '');
  const parts = normalized.split(/[\\/]/);
  return parts[parts.length - 1] || path;
}

export function SettingsPane({ onOpenLogs }: SettingsPaneProps = {}) {
  const client = useControlClient();
  const notify = useNotify();
  const connection = useConnection();
  const [category, setCategory] = useState<SettingsCategory>('all');
  const [query, setQuery] = useState('');
  const session = useStudioState((state) => state.session_id);
  const autonomy = useStudioState((state) => state.autonomy);
  const allowExternal = useStudioState((state) => state.allow_external ?? false);
  const autoFocus = useStudioState((state) => state.auto_focus);
  const recordingMinutes = useStudioState((state) => state.recording_minutes);
  const [storageDirectory, setStorageDirectory] = useState<string | null>(null);
  const [savingStorage, setSavingStorage] = useState(false);
  useEffect(() => {
    let active = true;
    void invoke<string>('storage_directory')
      .then((directory) => { if (active) setStorageDirectory(directory); }).catch(() => {});
    return () => { active = false; };
  }, []);
  const bypassPermissions = useStudioState((state) => state.bypass_permissions ?? false);
  const modelConfig = useStudioState((state) => state.model_config);
  const modelRuntime = useStudioState((state) => state.model_runtime);
  const tunnelRuntime = useStudioState((state) => state.tunnel_runtime);
  const plannerState = useStudioState((state) => state.planner);

  const [deploymentBackend, setDeploymentBackend] = useState<ModelBackend | null>(null);
  const [modelDirDraft, setModelDir] = useState<string | null>(null);
  const [launchDraft, setLaunchOptions] = useState<ModelLaunchOptions | null>(null);
  const [sshDraft, setSshConfig] = useState<SshTunnelConfig | null>(null);
  const [apiDraft, setApiDraft] = useState<ApiDraft | null>(null);
  const [remoteLabelInput, setRemoteLabelInput] = useState('');

  const [newModelLabel, setNewModelLabel] = useState('');
  const [newModelPath, setNewModelPath] = useState('');
  const [addingModel, setAddingModel] = useState(false);

  const [manifest, setManifest] = useState('');
  const [shard, setShard] = useState('');

  const [plannerDraft, setPlannerDraft] = useState<{ provider: string; model: string } | null>(null);
  const [plannerCatalog, setPlannerCatalog] = useState<PlannerCatalogResponse | null>(null);
  const [loadingPlannerModels, setLoadingPlannerModels] = useState(false);

  const [healthSummary, setHealthSummary] = useState<(HealthSummary & { profileKey: string }) | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [savingExternal, setSavingExternal] = useState(false);
  const [savingBypass, setSavingBypass] = useState(false);
  const [result, setResult] = useState<RunResult | null>(null);
  const connected = connection === 'online';
  const trusted = useControlConfig()?.source === 'tauri';
  const pending = !connected || busy !== null;
  const modelDir = modelDirDraft ?? modelConfig.active_model_dir;
  const launchOptions = launchDraft ?? modelConfig.launch_options;
  const sshConfig = sshDraft ?? modelConfig.ssh_config;
  const { saved_models: savedModels, saved_remotes: savedRemotes, api_profiles: apiProfiles, inference_api: activeApi } = modelConfig;
  const activeApiKey = JSON.stringify(activeApi);
  const editingApi = apiProfiles.find((profile) => profile.id === apiDraft?.id);
  const changedApiOrigin = !!(editingApi && apiDraft && apiOrigin(apiDraft.base_url)
    && apiOrigin(apiDraft.base_url) !== apiOrigin(editingApi.base_url));
  const { provider, model } = plannerDraft ?? plannerState;
  const plannerModels: PlannerCatalogModel[] = plannerCatalog?.models ?? [];
  const plannerRecommended = plannerCatalog?.recommended?.image ? plannerCatalog.recommended : null;

  const searchTerms = query.toLowerCase().trim().split(/\s+/).filter(Boolean);
  const matches = (content: string) => searchTerms.every((term) => content.toLowerCase().includes(term));
  const deploymentKeywords = SETTINGS_CATEGORIES[4].keywords;
  const localKeywords = `${WSL_KEYWORDS} ${modelDir} ${savedModels.map(({ label, path }) => `${label} ${path}`).join(' ')} ${LAUNCH_PRESETS.map(({ label }) => label).join(' ')}`;
  const remoteKeywords = `${SSH_KEYWORDS} ${sshConfig.host} ${savedRemotes.map(({ label, endpoint, ssh }) => `${label} ${endpoint} ${ssh?.host ?? ''}`).join(' ')}`;
  const matchesLocal = matches(`${deploymentKeywords} 模型部署 ${localKeywords}`);
  const matchesRemote = matches(`${deploymentKeywords} 模型部署 ${remoteKeywords}`);
  const backend = matchesLocal !== matchesRemote ? (matchesLocal ? 'local' : 'remote') : deploymentBackend ?? modelConfig.backend;
  const visible = SETTINGS_CATEGORIES.filter(({ id, label, keywords }) => {
    if (id === 'all' || (category !== 'all' && category !== id)) return false;
    if (id === 'deployment') return matchesLocal || matchesRemote;
    if (id === 'api') return matches(`${label} ${keywords} ${apiProfiles.map((profile) => `${profile.label} ${profile.base_url} ${profile.model}`).join(' ')}`);
    if (id === 'planner') return matches(`${label} ${keywords} ${provider} ${model} ${plannerModels.map((item) => `${item.provider} ${item.id} ${item.name}`).join(' ')}`);
    return matches(`${label} ${keywords}`);
  }).map(({ id }) => id);

  const loadPlannerCatalog = async (silent = false) => {
    if (!connected) return;
    setLoadingPlannerModels(true);
    try {
      const response = await client.rpc<PlannerCatalogResponse>('planner_models', {}, { timeoutMs: 20_000 });
      setPlannerCatalog(response);
    } catch (error) {
      if (!silent) notify(error instanceof Error ? error.message : '读取 Pi 模型列表失败', 'error');
    } finally {
      setLoadingPlannerModels(false);
    }
  };

  useEffect(() => {
    if (!connected) return;
    void loadPlannerCatalog(true);
    void client.rpc('model_job', { action: 'status' }, { timeoutMs: 10_000 }).catch(() => {});
    void client.rpc('control_tunnel', { action: 'status' }, { timeoutMs: 10_000 }).catch(() => {});
  }, [connected]);

  useEffect(() => {
    if (!connected || modelRuntime.state !== 'running') return;
    const timer = window.setInterval(() => {
      void client.rpc('model_job', { action: 'status' }, { timeoutMs: 10_000 }).catch(() => {});
    }, 4000);
    return () => window.clearInterval(timer);
  }, [connected, modelRuntime.state, client]);

  useEffect(() => {
    if (!connected || tunnelRuntime.state !== 'running') return;
    const timer = window.setInterval(() => {
      void client.rpc('control_tunnel', { action: 'status' }, { timeoutMs: 10_000 }).catch(() => {});
    }, 5000);
    return () => window.clearInterval(timer);
  }, [connected, tunnelRuntime.state, client]);

  const activePresetId = useMemo(() => matchPreset(launchOptions), [launchOptions]);
  const launchSummary = useMemo(() => summarizeLaunchArgs(launchOptions), [launchOptions]);
  const sshPreview = useMemo(() => formatSshCommand(sshConfig), [sshConfig]);
  const localBadge = runtimeBadge(modelRuntime.state, '未托管启动');
  const tunnelBadge = runtimeBadge(tunnelRuntime.state, '未建立隧道');
  const selectedPlanner = plannerModels.findIndex((item) => item.provider === provider && item.id === model);
  const externalBlocked = !connected ? '控制内核未连接。' : !trusted ? '请在桌面工作台修改。' : null;
  const externalHint = externalBlocked ?? (allowExternal && autonomy !== 'delegate' ? '已允许外部访问。发送键鼠仍需当前会话的委托授权。' : '发送键鼠需当前会话的委托授权。');

  const run = async <T,>(label: string, operation: string, args: Record<string, unknown>, timeoutMs = 120_000) => {
    if (!connected || busy !== null) return null;
    setBusy(label);
    setResult(null);
    try {
      const data = await client.rpc<T>(operation, args, { timeoutMs });
      let detail: string | undefined;
      if (Array.isArray(data) && (operation === 'verify_shards' || operation === 'repair_shard')) {
        const invalid = data.filter((item) => !item.verified).map((item) => item.file);
        if (invalid.length) throw new Error(`校验失败：${invalid.join('、')}`);
        detail = `${data.length} 个分片校验通过`;
      } else if (data && typeof data === 'object') {
        if ('error' in data && typeof data.error === 'string' && data.error) throw new Error(data.error);
        if ('state' in data && data.state === 'failed' && args.action !== 'status') {
          const hint = 'log_tail' in data && Array.isArray(data.log_tail) ? data.log_tail.at(-1) : undefined;
          throw new Error(typeof hint === 'string' ? hint : '进程启动失败，请查看日志。');
        }
        if (operation === 'test_single_frame') {
          if (!('steps_executed' in data) || data.steps_executed !== 1) {
            const reason = 'stop_reason' in data ? data.stop_reason : undefined;
            throw new Error(reason === 'observation_unavailable' ? '未获取到游戏画面。' : `未完成单帧推理${reason ? `（${reason}）` : '。'}`);
          }
          detail = 'duration' in data && typeof data.duration === 'number' ? `${data.duration} 秒` : undefined;
        }
        if ((operation === 'control_server' && args.action !== 'stop') || operation === 'control_tunnel' || (operation === 'model_job' && args.action === 'install')) {
          if ('state' in data && data.state === 'running') detail = '进程运行中';
        }
        if ('state' in data && args.action === 'status' && typeof data.state === 'string') detail = runtimeBadge(data.state).text;
      }
      setResult({ label, ok: true, detail });
      return data;
    } catch (error) {
      const text = error instanceof Error ? error.message : String(error);
      setResult({ label, ok: false, error: text });
      return null;
    } finally {
      setBusy(null);
    }
  };

  const checkHealth = async () => {
    setHealthSummary(null);
    const health = await run<HealthSummary>('健康检查', 'model_health', {}, 20_000);
    if (health) setHealthSummary({ ...health, profileKey: activeApiKey });
  };

  const saveApi = async () => {
    if (!apiDraft || (apiDraft.id && !editingApi)) return;
    const { id, label, base_url, protocol, thinking_mode, model: apiModel, token, clearToken } = apiDraft;
    const next = { id: id || `api-${crypto.randomUUID()}`, label: label.trim(), base_url: base_url.trim(), protocol,
      thinking_mode, model: apiModel.trim(), ...(clearToken ? { api_token: '' } : token.trim() ? { api_token: token.trim() } : {}) };
    // ID-only entries preserve the kernel's current fields, including write-only tokens.
    const profiles = apiProfiles.map((profile) => profile.id === id ? next : { id: profile.id });
    if (!id) profiles.push(next);
    const saved = await run('保存 API 档案', 'model_config', { api_profiles: profiles }, 30_000);
    if (saved) {
      setApiDraft(null);
      setHealthSummary(null);
    }
  };

  const selectApi = async (id: string) => {
    if (await run('切换 API 档案', 'model_config', { active_api_profile: id }, 30_000)) setHealthSummary(null);
  };

  const removeApi = async (id: string) => {
    const profiles = apiProfiles.filter((profile) => profile.id !== id).map((profile) => ({ id: profile.id }));
    if (!profiles.length) return;
    if (await run('删除 API 档案', 'model_config', { api_profiles: profiles }, 30_000)) {
      if (apiDraft?.id === id) setApiDraft(null);
      if (activeApi?.id === id) setHealthSummary(null);
    }
  };

  const patchLaunch = <K extends keyof ModelLaunchOptions>(key: K, value: ModelLaunchOptions[K]) => {
    setLaunchOptions((previous) => ({ ...(previous ?? modelConfig.launch_options), [key]: value }));
  };

  const patchSsh = <K extends keyof SshTunnelConfig>(key: K, value: SshTunnelConfig[K]) => {
    setSshConfig((previous) => ({ ...(previous ?? modelConfig.ssh_config), [key]: value }));
  };

  const saveLocalConfig = async () => {
    const saved = await run('保存启动参数', 'model_config', {
      backend: 'local', active_model_dir: modelDir.trim(), launch_options: launchOptions,
    }, 30_000);
    if (saved) {
      setModelDir((current) => current === modelDirDraft ? null : current);
      setLaunchOptions((current) => current === launchDraft ? null : current);
    }
  };

  const addSavedModel = async () => {
    const trimmedPath = newModelPath.trim();
    if (!trimmedPath) {
      notify('请填写本地模型目录路径。', 'error');
      return;
    }
    const label = newModelLabel.trim() || basenameOf(trimmedPath);
    const exists = savedModels.some((item) => item.path.toLowerCase() === trimmedPath.toLowerCase());
    const nextList: SavedModelEntry[] = exists
      ? savedModels.map((item) => (item.path.toLowerCase() === trimmedPath.toLowerCase() ? { ...item, label } : item))
      : [...savedModels, { id: `model-${Date.now().toString(36)}`, label, path: trimmedPath }];
    const saved = await run('保存模型目录', 'model_config', { active_model_dir: trimmedPath, saved_models: nextList }, 30_000);
    if (saved) {
      setModelDir(null);
      setNewModelLabel('');
      setNewModelPath('');
      setAddingModel(false);
    }
  };

  const removeSavedModel = async (pathToRemove: string) => {
    const nextList = savedModels.filter((item) => item.path !== pathToRemove);
    const removedActive = modelConfig.active_model_dir.toLowerCase() === pathToRemove.toLowerCase();
    const saved = await run('移除模型目录', 'model_config', {
      saved_models: nextList, ...(removedActive ? { active_model_dir: nextList[0]?.path ?? '' } : {}),
    }, 30_000);
    if (saved && modelDirDraft?.toLowerCase() === pathToRemove.toLowerCase()) setModelDir(null);
  };

  const saveCurrentRemoteProfile = async () => {
    if (!sshConfig.host.trim()) {
      notify('请填写 SSH 主机。', 'error');
      return;
    }
    const entry: SavedRemoteEntry = {
      id: `remote-${Date.now().toString(36)}`,
      label: remoteLabelInput.trim() || sshConfig.host.trim(),
      mode: 'ssh',
      endpoint: `http://127.0.0.1:${sshConfig.local_port}`,
      ssh: sshConfig,
    };
    const saved = await run('保存 SSH 档案', 'model_config', {
      saved_remotes: [...savedRemotes, entry], ssh_config: sshConfig,
    }, 30_000);
    if (saved) {
      setRemoteLabelInput('');
      setSshConfig((current) => current === sshDraft ? null : current);
    }
  };

  const useSavedEndpoint = (entry: SavedRemoteEntry) => {
    const existing = apiProfiles.find((profile) => profile.base_url === entry.endpoint);
    setApiDraft(draftApi(existing, { label: entry.label, base_url: entry.endpoint }));
    setCategory('api');
    setQuery('');
  };

  const removeSavedRemote = async (id: string) => {
    await run('删除远端档案', 'model_config', { saved_remotes: savedRemotes.filter((item) => item.id !== id) }, 30_000);
  };

  const startTunnel = async (ssh = sshConfig) => {
    if (!ssh.host.trim()) {
      notify('请填写 SSH 主机。', 'error');
      return;
    }
    const status = await run<TunnelRuntimeState>('建立 SSH 隧道', 'control_tunnel', { action: 'start', ssh }, 35_000);
    if (status?.state === 'running') {
      setSshConfig((current) => current === sshDraft ? null : current);
      setHealthSummary(null);
    }
  };

  const copySshCommand = async () => {
    try {
      await navigator.clipboard.writeText(sshPreview);
      notify('已复制 SSH 命令。', 'success');
    } catch {
      notify('无法访问剪贴板，请手动复制命令。', 'error');
    }
  };

  const startOrRestartServer = async (action: 'start' | 'restart', targetDir?: string) => {
    const resolvedDir = (targetDir ?? modelDir).trim();
    if (!resolvedDir) {
      notify('请先选择或填写模型目录。', 'error');
      return;
    }
    const status = await run<ModelRuntimeState>(action === 'restart' ? '重启 WSL 模型' : '启动 WSL 模型', 'control_server', {
      action,
      model_dir: resolvedDir,
      launch_options: launchOptions,
    }, 900_000);
    if (status?.state === 'running') {
      setModelDir((current) => current === modelDirDraft ? null : current);
      setLaunchOptions((current) => current === launchDraft ? null : current);
      setHealthSummary(null);
    }
  };

  const requireDir = (label: string, operation: string, extra: Record<string, unknown> = {}, timeoutMs = 900_000) => {
    if (!modelDir.trim()) {
      notify('请先选择或填写模型目录。', 'error');
      return;
    }
    void run(label, operation, { model_dir: modelDir.trim(), ...extra }, timeoutMs);
  };

  const configurePlanner = async (selection = { provider, model }) => {
    const next = { provider: selection.provider.trim(), model: selection.model.trim() };
    if (!next.provider || !next.model) return;
    const saved = await run('切换规划模型', 'planner_config', next, 60_000);
    if (saved) setPlannerDraft((current) => current === plannerDraft ? null : current);
  };

  const toggleExternal = async () => {
    if (externalBlocked || savingExternal) return;
    setSavingExternal(true);
    try {
      const state = await client.rpc<{ allow_external: boolean }>('set_external_access', { allow_external: !allowExternal });
      notify(state.allow_external ? '已允许外部访问。' : '已关闭外部访问。', 'success');
    } catch (error) {
      notify(error instanceof Error ? error.message : '更新外部执行权限失败', 'error');
    } finally {
      setSavingExternal(false);
    }
  };

  const toggleBypass = async () => {
    if (!connected || pending || savingBypass) return;
    setSavingBypass(true);
    try {
      const state = await client.rpc<{ bypass_permissions: boolean }>('set_bypass_permissions', { bypass: !bypassPermissions });
      notify(state.bypass_permissions ? '已开启 Bypass 自动委托授权。' : '已关闭 Bypass 自动委托授权。', 'success');
    } catch (error) {
      notify(error instanceof Error ? error.message : '更新 Bypass 自动授权失败', 'error');
    } finally {
      setSavingBypass(false);
    }
  };

  return (
    <section className="settings-page" aria-labelledby="settings-title">
      <header className="settings-header">
        <div className="box-head">
          <h2 id="settings-title">设置</h2>
          {onOpenLogs ? (
            <button type="button" className="btn btn-xs" onClick={onOpenLogs}>
              <Icon name="list" size={13} /> 查看日志
            </button>
          ) : null}
        </div>
        <input
          className="settings-search"
          type="search"
          aria-label="搜索设置"
          placeholder="搜索设置"
          value={query}
          onChange={(event) => {
            setQuery(event.target.value);
            setCategory('all');
          }}
        />
      </header>
      <div className="settings-layout">
        <nav className="settings-nav" aria-label="设置分类">
          {SETTINGS_CATEGORIES.map(({ id, label }) => (
            <button key={id} type="button" aria-pressed={category === id} onClick={() => setCategory(id)}>{label}</button>
          ))}
        </nav>
        <div className="settings-content stack">
          {!connected ? <div className="notice warn"><Icon name="wifi" size={14} /> 控制内核未连接。</div> : null}
          {busy ? <div className="notice info" role="status"><Icon name="clock" size={14} /> {busy}…</div> : null}
          {result ? (
            <div className={`notice ${result.ok ? 'success' : 'error'}`} role={result.ok ? 'status' : 'alert'}>
              <Icon name={result.ok ? 'check' : 'alert'} size={14} />
              <div><strong>{result.label} · {result.ok ? '完成' : '失败'}</strong>{result.error || result.detail ? <div>{result.error ?? result.detail}</div> : null}</div>
            </div>
          ) : null}
          {!visible.length ? <p className="muted" role="status">没有匹配的设置。</p> : null}

          {visible.includes('api') ? (
            <article className="settings-section box" aria-labelledby="settings-api">
              <div className="box-pad">
                <div className="box-head">
                  <h3 id="settings-api">执行模型 API</h3>
                  <button type="button" className="btn btn-xs" disabled={pending || !apiProfiles.length || apiProfiles.length >= 24}
                    title={apiProfiles.length >= 24 ? '最多保存 24 个 API 档案' : undefined}
                    onClick={() => setApiDraft(draftApi())}>添加档案</button>
                </div>

                {apiProfiles.length ? (
                  <div className="model-list">
                    {apiProfiles.map((profile) => {
                      const isActive = profile.id === modelConfig.active_api_profile;
                      return (
                        <div key={profile.id} className="model-entry" data-active={isActive}>
                          <div className="grow">
                            <strong>{profile.label}{isActive ? ' · 当前' : ''}</strong>
                            <small title={profile.base_url}>{profile.base_url} · {profile.protocol === 'lumine_sash' ? 'Lumine SASH' : 'OpenAI 兼容'}</small>
                          </div>
                          {!isActive ? <button type="button" className="btn btn-xs" disabled={pending}
                            onClick={() => void selectApi(profile.id)} aria-label={`启用 ${profile.label}`}>启用</button> : null}
                          <button type="button" className="btn btn-xs" disabled={pending}
                            onClick={() => setApiDraft(draftApi(profile))} aria-label={`编辑 ${profile.label}`}>编辑</button>
                          <button type="button" className="btn btn-xs" disabled={pending || apiProfiles.length < 2}
                            onClick={() => void removeApi(profile.id)} aria-label={`删除 ${profile.label}`}
                            title={apiProfiles.length < 2 ? '至少保留一个 API 档案' : undefined}>
                            <Icon name="trash" size={12} />
                          </button>
                        </div>
                      );
                    })}
                  </div>
                ) : null}

                {apiDraft ? (
                  <form className="stack" onSubmit={(event) => { event.preventDefault(); void saveApi(); }}>
                    <h4>{apiDraft.id ? '编辑档案' : '添加档案'}</h4>
                    <div className="field-grid">
                      <label className="field">名称
                        <input value={apiDraft.label} disabled={pending} required maxLength={120}
                          onChange={(event) => setApiDraft({ ...apiDraft, label: event.target.value })} />
                      </label>
                      <label className="field">Base URL
                        <input type="url" value={apiDraft.base_url} disabled={pending} required spellCheck={false} autoComplete="off"
                          placeholder="http://127.0.0.1:8000" onChange={(event) => setApiDraft({ ...apiDraft, base_url: event.target.value })} />
                      </label>
                      <label className="field">协议
                        <select value={apiDraft.protocol} disabled={pending} onChange={(event) => setApiDraft({
                          ...apiDraft, protocol: event.target.value === 'openai_compat' ? 'openai_compat' : 'lumine_sash',
                        })}>
                          <option value="lumine_sash">Lumine SASH</option>
                          <option value="openai_compat">OpenAI 兼容</option>
                        </select>
                      </label>
                      <label className="field">思考模式
                        <select value={apiDraft.thinking_mode} disabled={pending} onChange={(event) => setApiDraft({
                          ...apiDraft, thinking_mode: event.target.value === 'instant' ? 'instant' : 'adaptive',
                        })}>
                          <option value="adaptive">自适应</option>
                          <option value="instant">即时</option>
                        </select>
                      </label>
                      {apiDraft.protocol === 'openai_compat' ? (
                        <label className="field">Model
                          <input value={apiDraft.model} disabled={pending} maxLength={220} spellCheck={false} placeholder="留空自动查找"
                            onChange={(event) => setApiDraft({ ...apiDraft, model: event.target.value })} />
                        </label>
                      ) : null}
                      <label className="field">Bearer 令牌
                        <input type="password" value={apiDraft.token} disabled={pending || apiDraft.clearToken}
                          autoComplete="new-password" spellCheck={false} maxLength={4096}
                          placeholder={editingApi?.has_api_token && !changedApiOrigin ? '已保存，留空保留' : '可选'}
                          onChange={(event) => setApiDraft({ ...apiDraft, token: event.target.value })} />
                      </label>
                    </div>
                    {editingApi?.has_api_token ? (
                      changedApiOrigin ? <p className="muted">服务来源已更改，请为新地址填写令牌。</p> : (
                        <label className="toggle-row">
                          保存时清除令牌
                          <input type="checkbox" checked={apiDraft.clearToken} disabled={pending}
                            onChange={(event) => setApiDraft({ ...apiDraft, clearToken: event.target.checked, token: '' })} />
                        </label>
                      )
                    ) : null}
                    <div className="btn-row">
                      <button type="submit" className="btn btn-primary"
                        disabled={pending || !apiDraft.label.trim() || !apiDraft.base_url.trim() || (!!apiDraft.id && !editingApi) || (!apiDraft.id && apiProfiles.length >= 24)}>保存档案</button>
                      <button type="button" className="btn" disabled={busy !== null} onClick={() => setApiDraft(null)}>取消</button>
                    </div>
                    {apiDraft.id && !editingApi ? <p className="muted">此档案已被移除。</p> : null}
                  </form>
                ) : null}

                <div className="btn-row">
                  <button type="button" className="btn" disabled={pending || !activeApi} onClick={() => void checkHealth()}>
                    <Icon name="wifi" size={13} /> 健康检查
                  </button>
                  <button type="button" className="btn" disabled={pending || !activeApi || !session}
                    aria-describedby={!session ? 'settings-frame-hint' : undefined}
                    onClick={() => void run('单帧测试', 'test_single_frame', { session_id: session })}>
                    <Icon name="flask" size={13} /> 单帧测试
                  </button>
                  {!session ? <small id="settings-frame-hint" className="muted">请先附加游戏窗口</small> : null}
                </div>
                {healthSummary?.profileKey === activeApiKey && healthSummary.endpoint === activeApi?.base_url ? (
                  <div className="btn-row" role="status">
                    {typeof healthSummary.rtt_ms === 'number' ? (
                      <span className={`pill-tag ${rttTone(healthSummary.rtt_ms).tone}`}>{rttTone(healthSummary.rtt_ms).label}</span>
                    ) : null}
                    {typeof healthSummary.engine === 'string' ? <span className="pill-tag grey">{healthSummary.engine}</span> : null}
                  </div>
                ) : null}
              </div>
            </article>
          ) : null}

          {visible.includes('planner') ? (
            <article className="settings-section box" aria-labelledby="settings-planner">
              <div className="box-pad">
                <div className="box-head">
                  <h3 id="settings-planner">规划模型 · Pi / omp</h3>
                  {plannerState.provider && plannerState.model ? (
                    <span className="pill-tag blue">
                      {plannerState.provider}/{plannerState.model}{plannerState.image ? ' · 视觉' : ''}
                    </span>
                  ) : plannerRecommended ? (
                    <span className="pill-tag grey">自动 · {plannerRecommended.provider}/{plannerRecommended.model}</span>
                  ) : null}
                </div>
                <div className="field">
                  <div className="box-head">
                    <label htmlFor="settings-planner-catalog">可用模型</label>
                    <div className="btn-row">
                      {plannerRecommended && (plannerState.provider !== plannerRecommended.provider || plannerState.model !== plannerRecommended.model) ? (
                        <button type="button" className="btn btn-xs" disabled={pending || !trusted}
                          onClick={() => void configurePlanner(plannerRecommended)} title={`${plannerRecommended.provider}/${plannerRecommended.model}`}>
                          <Icon name="sparkles" size={11} /> 使用推荐视觉
                        </button>
                      ) : null}
                      <button type="button" className="btn btn-xs" disabled={!connected || loadingPlannerModels} onClick={() => void loadPlannerCatalog()}>
                        <Icon name="refresh" size={11} className={loadingPlannerModels ? 'spin' : undefined} />
                        {loadingPlannerModels ? '读取中' : '刷新'}
                      </button>
                    </div>
                  </div>
                  <select
                    id="settings-planner-catalog"
                    value={selectedPlanner === -1 ? (plannerState.provider && plannerState.model ? '__custom__' : '') : String(selectedPlanner)}
                    disabled={pending || !trusted || (!plannerModels.length && !plannerState.provider)}
                    onChange={(event) => {
                      const val = event.target.value;
                      if (!val || val === '__custom__') return;
                      const item = plannerModels[Number(val)];
                      if (item) {
                        setPlannerDraft({ provider: item.provider, model: item.id });
                        void configurePlanner({ provider: item.provider, model: item.id });
                      }
                    }}
                  >
                    <option value="">
                      {plannerRecommended
                        ? `自动默认 · ${plannerRecommended.provider} / ${plannerRecommended.model}（视觉）`
                        : plannerModels.length
                          ? '跟随 Pi / omp 默认配置'
                          : '未发现已配置模型'}
                    </option>
                    {selectedPlanner === -1 && plannerState.provider && plannerState.model ? (
                      <option value="__custom__">{plannerState.provider} / {plannerState.model}（当前）</option>
                    ) : null}
                    {plannerModels.map((item, index) => (
                      <option key={`${item.provider}/${item.id}`} value={String(index)}>
                        {item.source === 'omp' ? '[omp] ' : '[pi] '}
                        {item.provider} / {item.name || item.id}{item.image ? ' · 视觉' : ''}{item.thinking ? ' · 思考' : ''}
                      </option>
                    ))}
                  </select>
                </div>
                {!trusted ? <p className="muted">请在桌面工作台切换规划模型。</p> : null}
                <details className="thinking-box">
                  <summary>
                    <Icon name="settings" size={13} />
                    <span>自定义 Provider / Model</span>
                    <span className="chev">▾</span>
                  </summary>
                  <div className="thinking-body stack" style={{ whiteSpace: 'normal' }}>
                    <div className="field-row">
                      <label className="field">Provider
                        <input value={provider} disabled={pending} spellCheck={false}
                          onChange={(event) => setPlannerDraft({ provider: event.target.value, model })} />
                      </label>
                      <label className="field">Model
                        <input value={model} disabled={pending} spellCheck={false}
                          onChange={(event) => setPlannerDraft({ provider, model: event.target.value })} />
                      </label>
                    </div>
                    <div className="btn-row">
                      <button type="button" className="btn btn-primary" disabled={pending || !trusted || !provider.trim() || !model.trim()}
                        onClick={() => void configurePlanner()}>应用自定义模型</button>
                    </div>
                  </div>
                </details>
              </div>
            </article>
          ) : null}

          {visible.includes('recording') ? (
            <article className="settings-section box" aria-labelledby="settings-recording">
              <div className="box-pad">
                <div className="box-head"><h3 id="settings-recording">录像与存储</h3></div>
                <label className="field">
                  <span>每个会话的录像上限</span>
                  <select value={recordingMinutes} disabled={connection !== 'online' || pending}
                    aria-describedby="settings-recording-hint"
                    onChange={(event) => void run('保存录像时长', 'set_recording_minutes', { recording_minutes: Number(event.target.value) })}>
                    {[...new Set([0, 1, 3, 5, 10, 15, recordingMinutes])].sort((a, b) => a - b).map((minutes) => (
                      <option key={minutes} value={minutes}>{minutes === 0 ? '关闭 MP4 录像' : `${minutes} 分钟`}</option>
                    ))}
                  </select>
                </label>
                <p id="settings-recording-hint" className="muted">下次绑定窗口时生效。实时画面和取证截图继续可用。</p>
                <form onSubmit={async (event) => {
                  event.preventDefault();
                  setSavingStorage(true);
                  try {
                    setStorageDirectory(await invoke<string>('storage_directory', { directory: storageDirectory }));
                    notify('存储目录已保存，重启 Studio 后生效。', 'success');
                  } catch (error) {
                    notify(String(error), 'error');
                  } finally {
                    setSavingStorage(false);
                  }
                }}>
                  <label className="field">
                    <span>会话数据存储目录</span>
                    <input value={storageDirectory ?? ''} onChange={(event) => setStorageDirectory(event.target.value)}
                      disabled={storageDirectory === null || savingStorage} aria-describedby="settings-storage-hint" />
                  </label>
                  <p id="settings-storage-hint" className="muted">录像、取证截图和新会话写入此目录。重启后生效，旧会话留在原目录。</p>
                  <button type="submit" disabled={!storageDirectory?.trim() || savingStorage}>保存存储目录</button>
                </form>
              </div>
            </article>
          ) : null}

          {visible.includes('access') ? (
            <article className="settings-section box" aria-labelledby="settings-access">
              <div className="box-pad">
                <div className="box-head"><h3 id="settings-access">外部访问</h3></div>
                <div className="toggle-row">
                  <div>
                    <strong id="settings-external-label">允许外部 CLI / MCP 执行</strong>
                    <p id="settings-external-hint" className="muted">{externalHint}</p>
                  </div>
                  <button type="button" className="switch" role="switch" aria-checked={allowExternal}
                    aria-labelledby="settings-external-label" aria-describedby="settings-external-hint"
                    disabled={!!externalBlocked || savingExternal} onClick={() => void toggleExternal()}><span /></button>
                </div>
                <div className="toggle-row">
                  <strong id="settings-auto-focus-label">委托托管时自动聚焦游戏窗口</strong>
                  <button type="button" className="switch" role="switch" aria-checked={autoFocus}
                    aria-labelledby="settings-auto-focus-label" disabled={connection !== 'online' || pending}
                    onClick={() => void run('更新托管自动聚焦', 'set_auto_focus', { auto_focus: !autoFocus })}><span /></button>
                </div>
                <div className="toggle-row">
                  <div>
                    <strong id="settings-bypass-label">Bypass 自动委托授权</strong>
                    <p id="settings-bypass-hint" className="muted">
                      开启后在附加窗口或委派目标时自动授予委托托管与外部执行权限；玩家按 Ctrl+F12 或急停仍会立即接管。
                    </p>
                  </div>
                  <button type="button" className="switch" role="switch" aria-checked={bypassPermissions}
                    aria-labelledby="settings-bypass-label" aria-describedby="settings-bypass-hint"
                    disabled={connection !== 'online' || pending || savingBypass}
                    onClick={() => void toggleBypass()}><span /></button>
                </div>
              </div>
            </article>
          ) : null}

          {visible.includes('deployment') ? (
          <article className="settings-section box" aria-labelledby="settings-deployment">
          <div className="box-pad">
            <div className="box-head">
              <h3 id="settings-deployment">模型部署 <small className="muted">可选</small></h3>
              <span className={`pill-tag ${backend === 'remote' ? tunnelBadge.tone : localBadge.tone}`}>
                {backend === 'remote' ? tunnelBadge.text : localBadge.text}
              </span>
            </div>
            <div className="segmented" role="group" aria-label="部署方式" style={{ width: 'fit-content' }}>
              <button type="button" aria-pressed={backend === 'local'} disabled={!matchesLocal}
                onClick={() => setDeploymentBackend('local')}>本机 WSL2</button>
              <button type="button" aria-pressed={backend === 'remote'} disabled={!matchesRemote}
                onClick={() => setDeploymentBackend('remote')}>远端 SSH</button>
            </div>
            {activeApi ? <p className="muted">{backend === 'remote' ? '建立隧道' : '启动模型'}将更新当前 API 档案「{activeApi.label}」的地址。</p> : null}

            {backend === 'remote' ? (
              <>
                {savedRemotes.length ? (
                  <div className="model-list">
                    {savedRemotes.map((entry) => {
                      const ssh = entry.mode === 'ssh' ? entry.ssh : undefined;
                      const address = ssh ? `${ssh.user}@${ssh.host}:${ssh.ssh_port} → ${entry.endpoint}` : entry.endpoint;
                      const running = tunnelRuntime.state === 'running' && !!ssh
                        && tunnelRuntime.config?.host === ssh.host && tunnelRuntime.endpoint === entry.endpoint;
                      return (
                        <div key={entry.id} className="model-entry" data-active={running}>
                          <div className="grow">
                            <strong>{entry.label}{running ? ' · 运行中' : ''}</strong>
                            <small title={address}>{address}</small>
                          </div>
                          {ssh ? (
                            <>
                              <button type="button" className="btn btn-xs" disabled={pending}
                                onClick={() => setSshConfig(ssh)}>载入</button>
                              <button type="button" className="btn btn-xs" disabled={pending || tunnelRuntime.state === 'running'}
                                onClick={() => void startTunnel(ssh)}>连接</button>
                            </>
                          ) : (
                            <button type="button" className="btn btn-xs" disabled={pending}
                              onClick={() => useSavedEndpoint(entry)}>用作 API</button>
                          )}
                          <button type="button" className="btn btn-xs" disabled={pending}
                            onClick={() => void removeSavedRemote(entry.id)} aria-label={`移除 ${entry.label}`}>
                            <Icon name="trash" size={11} />
                          </button>
                        </div>
                      );
                    })}
                  </div>
                ) : null}

                <div className="field-grid">
                  <label className="field">SSH 主机
                    <input value={sshConfig.host} onChange={(event) => patchSsh('host', event.target.value)} spellCheck={false} />
                  </label>
                  <label className="field">SSH 端口
                    <input type="number" min={1} max={65535} value={sshConfig.ssh_port}
                      onChange={(event) => {
                        if (Number.isFinite(event.target.valueAsNumber)) patchSsh('ssh_port', event.target.valueAsNumber);
                      }} />
                  </label>
                  <label className="field">SSH 用户
                    <input value={sshConfig.user} onChange={(event) => patchSsh('user', event.target.value)} spellCheck={false} />
                  </label>
                  <label className="field">模型主机（SSH 侧）
                    <input value={sshConfig.remote_host} onChange={(event) => patchSsh('remote_host', event.target.value)} spellCheck={false} />
                  </label>
                  <label className="field">远端模型端口
                    <input type="number" min={1} max={65535} value={sshConfig.remote_port}
                      onChange={(event) => {
                        if (Number.isFinite(event.target.valueAsNumber)) patchSsh('remote_port', event.target.valueAsNumber);
                      }} />
                  </label>
                  <label className="field">本地映射端口
                    <input type="number" min={1024} max={65535} value={sshConfig.local_port}
                      onChange={(event) => {
                        if (Number.isFinite(event.target.valueAsNumber)) patchSsh('local_port', event.target.valueAsNumber);
                      }} />
                  </label>
                  <label className="field">SSH 私钥路径（可选）
                    <input value={sshConfig.identity_file} onChange={(event) => patchSsh('identity_file', event.target.value)} spellCheck={false} />
                  </label>
                </div>

                <div className="btn-row">
                  <button type="button" className="btn btn-primary"
                    disabled={pending || !sshConfig.host.trim() || tunnelRuntime.state === 'running'} onClick={() => void startTunnel()}>
                    <Icon name="play" size={13} /> 建立隧道
                  </button>
                  <button type="button" className="btn" disabled={pending || tunnelRuntime.state !== 'running'}
                    onClick={() => void run('断开 SSH 隧道', 'control_tunnel', { action: 'stop' }, 20_000)}>
                    <Icon name="stop" size={13} /> 断开隧道
                  </button>
                  <button type="button" className="btn" disabled={pending}
                    onClick={() => void run('隧道状态', 'control_tunnel', { action: 'status' }, 20_000)}>
                    <Icon name="list" size={13} /> 状态
                  </button>
                  {tunnelRuntime.state === 'running' && tunnelRuntime.endpoint ? <code>{tunnelRuntime.endpoint}</code> : null}
                  {!sshConfig.host.trim() ? <small className="muted">请填写 SSH 主机</small> : null}
                </div>
                {tunnelRuntime.state === 'failed' && tunnelRuntime.log_tail?.length ? (
                  <div className="notice error" role="alert">{tunnelRuntime.log_tail.at(-1)}</div>
                ) : null}

                <div className="field-row">
                  <label className="field">SSH 档案名称
                    <input value={remoteLabelInput} onChange={(event) => setRemoteLabelInput(event.target.value)}
                      placeholder={sshConfig.host || undefined} maxLength={120} spellCheck={false} />
                  </label>
                  <div className="btn-row" style={{ alignItems: 'flex-end' }}>
                    <button type="button" className="btn" disabled={pending || !sshConfig.host.trim()}
                      onClick={() => void saveCurrentRemoteProfile()}>保存 SSH 档案</button>
                  </div>
                </div>
                <details className="thinking-box">
                  <summary><Icon name="external" size={13} /> 手动 SSH 命令 <span className="chev">▾</span></summary>
                  <div className="thinking-body" style={{ whiteSpace: 'normal' }}>
                    <div className="param-preview">{sshPreview}</div>
                    <button type="button" className="btn" disabled={!sshConfig.host.trim()}
                      onClick={() => void copySshCommand()}>复制命令</button>
                  </div>
                </details>
              </>
            ) : (
              <>
                <div className="box-head">
                  <strong>本地权重目录</strong>
                  <button
                    type="button"
                    className="btn btn-xs"
                    onClick={() => setAddingModel((prev) => !prev)}
                    disabled={pending}
                  >
                    {addingModel ? '收起' : '添加目录'}
                  </button>
                </div>

                {savedModels.length > 0 ? (
                  <div className="model-list">
                    {savedModels.map((entry) => {
                      const isActive = entry.path.toLowerCase() === modelDir.trim().toLowerCase();
                      const isRunningThis = modelRuntime.state === 'running'
                        && modelRuntime.model_dir?.toLowerCase() === entry.path.toLowerCase();
                      return (
                        <div key={entry.id} className="model-entry" data-active={isActive}>
                          <div className="grow">
                            <strong>
                              {entry.label}
                              {isRunningThis ? ' · 运行中' : ''}
                            </strong>
                            <small title={entry.path}>{entry.path}</small>
                          </div>
                          {!isActive ? (
                            <button
                              type="button"
                              className="btn btn-xs"
                              disabled={!connected || busy !== null}
                              onClick={() => setModelDir(entry.path)}
                            >
                              选中
                            </button>
                          ) : null}
                          <button
                            type="button"
                            className="btn btn-xs btn-primary"
                            disabled={!connected || busy !== null}
                            onClick={() => void startOrRestartServer(modelRuntime.state === 'running' ? 'restart' : 'start', entry.path)}
                            title={modelRuntime.state === 'running' ? '停止当前并切换到此模型重启' : '使用此模型启动'}
                          >
                            <Icon name={modelRuntime.state === 'running' ? 'refresh' : 'play'} size={11} />
                            {modelRuntime.state === 'running' ? '切换' : '启动'}
                          </button>
                          <button
                            type="button"
                            className="btn btn-xs"
                            disabled={!connected || busy !== null}
                            onClick={() => void removeSavedModel(entry.path)}
                            aria-label={`移除 ${entry.label}`}
                            title="从快捷列表移除（不删除磁盘文件）"
                          >
                            <Icon name="trash" size={11} />
                          </button>
                        </div>
                      );
                    })}
                  </div>
                ) : null}

                {addingModel ? (
                  <div className="field-row">
                    <label className="field">
                      模型别名
                      <input
                        value={newModelLabel}
                        onChange={(event) => setNewModelLabel(event.target.value)}
                        placeholder="例如：Lumine 2 正式版 / 微调版"
                        spellCheck={false}
                      />
                    </label>
                    <label className="field">
                      权重目录（含 config.json）
                      <input
                        value={newModelPath}
                        onChange={(event) => setNewModelPath(event.target.value)}
                        placeholder="C:\path\to\Lumine2-model"
                        spellCheck={false}
                      />
                    </label>
                    <div className="btn-row" style={{ alignItems: 'flex-end' }}>
                      <button type="button" className="btn btn-primary" disabled={pending || !newModelPath.trim()} onClick={() => void addSavedModel()}>
                        添加并设为当前
                      </button>
                    </div>
                  </div>
                ) : null}

                <div className="field-row">
                  <label className="field">
                    模型目录
                    <input
                      value={modelDir}
                      onChange={(event) => setModelDir(event.target.value)}
                      placeholder="C:\path\to\Lumine2-model"
                      spellCheck={false}
                    />
                  </label>
                  <label className="field">
                    本地部署地址
                    <input readOnly value={`http://127.0.0.1:${launchOptions.port}`} />
                  </label>
                </div>

                <div style={{ display: 'grid', gap: 5 }}>
                  <div className="box-head">
                    <strong>启动预设</strong>
                    <span className="pill-tag grey">{activePresetId ? LAUNCH_PRESETS.find((p) => p.id === activePresetId)?.label : '自定义参数'}</span>
                  </div>
                  <div className="preset-pills" role="group" aria-label="Lumine 2 启动档位预设">
                    {LAUNCH_PRESETS.map((item) => (
                      <button
                        key={item.id}
                        type="button"
                        className="preset-pill"
                        aria-pressed={activePresetId === item.id}
                        onClick={() => setLaunchOptions({ ...launchOptions, ...item.options })}
                      >
                        <strong>{item.label}</strong>
                        <small>{item.hint}</small>
                      </button>
                    ))}
                  </div>
                </div>

                <details className="thinking-box">
                  <summary>
                    <Icon name="cpu" size={13} />
                    <span>高级启动参数</span>
                    <span className="chev">▾</span>
                  </summary>
                  <div className="thinking-body" style={{ whiteSpace: 'normal' }}>
                    <div className="field-grid">
                      <label className="field">
                        推理模式
                        <select
                          value={launchOptions.mode}
                          onChange={(event) => patchLaunch('mode', event.target.value === 'instant' ? 'instant' : 'reasoning')}
                        >
                          <option value="reasoning">Adaptive Thinking（思考+动作）</option>
                          <option value="instant">Instant（纯动作极速）</option>
                        </select>
                      </label>
                      <label className="field">
                        服务端口 PORT
                        <input
                          type="number"
                          min={1024}
                          max={65535}
                          step={1}
                          value={launchOptions.port}
                          onChange={(event) => {
                            const n = Number.parseInt(event.target.value, 10);
                            if (Number.isFinite(n)) patchLaunch('port', n);
                          }}
                        />
                      </label>
                      <label className="field">
                        KV 上下文 MAX_LEN
                        <input
                          type="number"
                          min={8192}
                          max={131072}
                          step={4096}
                          value={launchOptions.max_len}
                          onChange={(event) => {
                            const n = Number.parseInt(event.target.value, 10);
                            if (Number.isFinite(n)) patchLaunch('max_len', n);
                          }}
                        />
                      </label>
                      <label className="field">
                        KV 缓存精度
                        <select
                          value={launchOptions.kv_cache_dtype}
                          onChange={(event) => patchLaunch('kv_cache_dtype', event.target.value === 'bf16' ? 'bf16' : 'fp8')}
                        >
                          <option value="fp8">fp8（省显存推荐）</option>
                          <option value="bf16">bf16（双倍显存）</option>
                        </select>
                      </label>
                      <label className="field">
                        动作窗口帧数
                        <input
                          type="number"
                          min={15}
                          max={300}
                          step={5}
                          value={launchOptions.action_window_frames}
                          onChange={(event) => {
                            const n = Number.parseInt(event.target.value, 10);
                            if (Number.isFinite(n)) patchLaunch('action_window_frames', n);
                          }}
                        />
                      </label>
                      <label className="field">
                        空闲重置秒数
                        <input
                          type="number"
                          min={30}
                          max={86400}
                          step={60}
                          value={launchOptions.idle_reset_secs}
                          onChange={(event) => {
                            const n = Number.parseInt(event.target.value, 10);
                            if (Number.isFinite(n)) patchLaunch('idle_reset_secs', n);
                          }}
                        />
                      </label>
                      <label className="field">
                        思考历史轮数
                        <input
                          type="number"
                          min={0}
                          max={64}
                          step={1}
                          disabled={launchOptions.mode === 'instant'}
                          value={launchOptions.reasoning_history_rounds}
                          onChange={(event) => {
                            const n = Number.parseInt(event.target.value, 10);
                            if (Number.isFinite(n)) patchLaunch('reasoning_history_rounds', n);
                          }}
                        />
                      </label>
                      <label className="field">
                        强制思考步数（-1 关）
                        <input
                          type="number"
                          min={-1}
                          max={600}
                          step={10}
                          disabled={launchOptions.mode === 'instant'}
                          value={launchOptions.force_thinking_steps}
                          onChange={(event) => {
                            const n = Number.parseInt(event.target.value, 10);
                            if (Number.isFinite(n)) patchLaunch('force_thinking_steps', n);
                          }}
                        />
                      </label>
                      <label className="field">
                        思考温度
                        <input
                          type="number"
                          min={0.05}
                          max={2.0}
                          step={0.05}
                          disabled={launchOptions.mode === 'instant'}
                          value={launchOptions.reasoning_temperature}
                          onChange={(event) => {
                            const n = Number.parseFloat(event.target.value);
                            if (Number.isFinite(n)) patchLaunch('reasoning_temperature', n);
                          }}
                        />
                      </label>
                      <label className="field">
                        思考 top-p
                        <input
                          type="number"
                          min={0.05}
                          max={1.0}
                          step={0.01}
                          disabled={launchOptions.mode === 'instant'}
                          value={launchOptions.reasoning_top_p}
                          onChange={(event) => {
                            const n = Number.parseFloat(event.target.value);
                            if (Number.isFinite(n)) patchLaunch('reasoning_top_p', n);
                          }}
                        />
                      </label>
                      <label className="field">
                        动作温度
                        <input
                          type="number"
                          min={0.05}
                          max={2.0}
                          step={0.05}
                          value={launchOptions.action_temperature}
                          onChange={(event) => {
                            const n = Number.parseFloat(event.target.value);
                            if (Number.isFinite(n)) patchLaunch('action_temperature', n);
                          }}
                        />
                      </label>
                      <label className="field">
                        动作 top-p
                        <input
                          type="number"
                          min={0.05}
                          max={1.0}
                          step={0.01}
                          value={launchOptions.action_top_p}
                          onChange={(event) => {
                            const n = Number.parseFloat(event.target.value);
                            if (Number.isFinite(n)) patchLaunch('action_top_p', n);
                          }}
                        />
                      </label>
                    </div>
                    <div className="param-preview" aria-label="生效启动参数预览">
                      {launchSummary}
                    </div>
                  </div>
                </details>

                <div className="btn-row">
                  <button
                    type="button"
                    className="btn btn-primary"
                    disabled={!connected || busy !== null || !modelDir.trim()}
                    onClick={() => void startOrRestartServer(modelRuntime.state === 'running' ? 'restart' : 'start')}
                  >
                    <Icon name={modelRuntime.state === 'running' ? 'refresh' : 'play'} size={13} />
                    {modelRuntime.state === 'running' ? '应用并重启' : '启动模型'}
                  </button>
                  <button
                    type="button"
                    className="btn"
                    disabled={pending || modelRuntime.state !== 'running'}
                    onClick={() => void run('停止执行模型', 'control_server', { action: 'stop' }, 60_000)}
                  >
                    <Icon name="stop" size={13} /> 停止
                  </button>
                  <button
                    type="button"
                    className="btn"
                    disabled={!connected || busy !== null}
                    onClick={() => void saveLocalConfig()}
                  >
                    <Icon name="check" size={13} /> 保存参数
                  </button>
                  <button
                    type="button"
                    className="btn"
                    disabled={!connected || busy !== null}
                    onClick={() => void run('模型状态', 'model_job', { action: 'status' }, 20_000)}
                  >
                    <Icon name="list" size={13} /> 状态
                  </button>
                  {modelRuntime.state === 'running' && modelRuntime.phase === 'start' && modelRuntime.endpoint
                    ? <code>{modelRuntime.endpoint}</code> : null}
                  {!modelDir.trim() ? <small className="muted">请选择权重目录</small> : null}
                </div>

                {modelRuntime.state === 'failed' && modelRuntime.log_tail?.length ? (
                  <div className="notice error" role="alert">{modelRuntime.log_tail.at(-1)}</div>
                ) : null}

                <details className="thinking-box">
                  <summary>
                    <Icon name="wrench" size={13} />
                    <span>环境安装与分片维护</span>
                    <span className="chev">▾</span>
                  </summary>
                  <div className="thinking-body" style={{ whiteSpace: 'normal' }}>
                    <div className="field-row">
                      <label className="field">
                        校验清单（可选）
                        <input
                          value={manifest}
                          onChange={(event) => setManifest(event.target.value)}
                          placeholder="models\lumine2-checksums.sha256.json"
                          spellCheck={false}
                        />
                      </label>
                      <label className="field">
                        修复分片（可选）
                        <input
                          value={shard}
                          onChange={(event) => setShard(event.target.value)}
                          placeholder="model-00001-of-00004.safetensors"
                          spellCheck={false}
                        />
                      </label>
                    </div>
                    <div className="btn-row">
                      <button
                        type="button"
                        className="btn"
                        disabled={!connected || busy !== null || !modelDir.trim()}
                        onClick={() => requireDir('分片校验', 'verify_shards', {
                          ...(manifest.trim() ? { manifest: manifest.trim() } : {}),
                        })}
                      >
                        <Icon name="shield" size={13} /> 校验分片
                      </button>
                      <button
                        type="button"
                        className="btn"
                        disabled={!connected || busy !== null || !modelDir.trim()}
                        onClick={() => requireDir('坏片修复', 'repair_shard', {
                          ...(manifest.trim() ? { manifest: manifest.trim() } : {}),
                          ...(shard.trim() ? { shard: shard.trim() } : {}),
                        })}
                      >
                        <Icon name="wrench" size={13} /> 修复坏片
                      </button>
                      <button
                        type="button"
                        className="btn"
                        disabled={!connected || busy !== null || !modelDir.trim()}
                        onClick={() => requireDir('安装 WSL 运行环境', 'model_job', { action: 'install' })}
                      >
                        <Icon name="download" size={13} /> 安装环境
                      </button>
                    </div>
                  </div>
                </details>
              </>
            )}

          </div>
          </article>
          ) : null}
        </div>
      </div>
    </section>
  );
}
