import { useEffect, useMemo, useRef, useState } from 'react';
import { useConnection, useControlClient, useNotify, useStudioState } from '../lib/use-control';
import { Icon } from '../lib/icons';
import type {
  ModelBackend,
  ModelLaunchOptions,
  PlannerCatalogModel,
  PlannerCatalogResponse,
  SavedModelEntry,
  SavedRemoteEntry,
  SshTunnelConfig,
} from '../lib/types';

interface SettingsPaneProps {
  onOpenLogs?: () => void;
}

interface RunResult {
  label: string;
  ok: boolean;
  at: number;
  data?: unknown;
  error?: string;
}

interface HealthSummary {
  ok: boolean;
  endpoint: string;
  endpointKind?: string;
  rttMs?: number;
  engine?: string;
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

function classifyEndpoint(raw: string): { label: string; tone: 'green' | 'blue' | 'amber' | 'grey' } {
  try {
    const parsed = new URL(raw.trim());
    const host = parsed.hostname.toLowerCase();
    if (host === '127.0.0.1' || host === 'localhost' || host === '::1' || host === '[::1]') {
      return { label: '本机 / 隧道', tone: 'green' };
    }
    if (
      host.startsWith('192.168.')
      || host.startsWith('10.')
      || /^172\.(1[6-9]|2\d|3[01])\./.test(host)
      || /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(host)
      || host.endsWith('.local')
    ) {
      return { label: '局域网 / Tailscale', tone: 'blue' };
    }
    if (parsed.protocol === 'https:') return { label: '远端 HTTPS', tone: 'blue' };
    return { label: '远端 HTTP（建议 HTTPS 或 SSH 隧道）', tone: 'amber' };
  } catch {
    return { label: '待填写地址', tone: 'grey' };
  }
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
  const target = useStudioState((state) => state.target);
  const session = useStudioState((state) => state.session_id);
  const preset = useStudioState((state) => state.preset);
  const autonomy = useStudioState((state) => state.autonomy);
  const allowExternal = useStudioState((state) => state.allow_external ?? false);
  const modelConfig = useStudioState((state) => state.model_config);
  const modelRuntime = useStudioState((state) => state.model_runtime);
  const tunnelRuntime = useStudioState((state) => state.tunnel_runtime);
  const plannerState = useStudioState((state) => state.planner);

  const [backend, setBackend] = useState<ModelBackend>(modelConfig.backend);
  const [remoteMode, setRemoteMode] = useState<'ssh' | 'direct'>('ssh');
  const [endpoint, setEndpoint] = useState(modelConfig.endpoint);
  const [modelDir, setModelDir] = useState(modelConfig.active_model_dir);
  const [savedModels, setSavedModels] = useState<SavedModelEntry[]>(modelConfig.saved_models);
  const [savedRemotes, setSavedRemotes] = useState<SavedRemoteEntry[]>(modelConfig.saved_remotes);
  const [launchOptions, setLaunchOptions] = useState<ModelLaunchOptions>(modelConfig.launch_options);
  const [sshConfig, setSshConfig] = useState<SshTunnelConfig>(modelConfig.ssh_config);
  const [apiTokenInput, setApiTokenInput] = useState('');
  const [remoteLabelInput, setRemoteLabelInput] = useState('');

  const [newModelLabel, setNewModelLabel] = useState('');
  const [newModelPath, setNewModelPath] = useState('');
  const [addingModel, setAddingModel] = useState(false);

  const [manifest, setManifest] = useState('');
  const [shard, setShard] = useState('');

  const [provider, setProvider] = useState(plannerState.provider);
  const [model, setModel] = useState(plannerState.model);
  const [plannerModels, setPlannerModels] = useState<PlannerCatalogModel[]>([]);
  const [plannerRecommended, setPlannerRecommended] = useState<PlannerCatalogResponse['recommended']>(null);
  const [plannerSources, setPlannerSources] = useState<string[]>([]);
  const [loadingPlannerModels, setLoadingPlannerModels] = useState(false);

  const [healthSummary, setHealthSummary] = useState<HealthSummary | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [result, setResult] = useState<RunResult | null>(null);
  const hydratedModelRef = useRef(false);
  const hydratedPlannerRef = useRef(false);
  const connected = connection === 'online';

  useEffect(() => {
    if (!connected) return;
    if (!hydratedModelRef.current) {
      setBackend(modelConfig.backend);
      setModelDir(modelConfig.active_model_dir);
      setEndpoint(modelConfig.endpoint);
      setLaunchOptions(modelConfig.launch_options);
      setSshConfig(modelConfig.ssh_config);
      if (modelConfig.backend === 'remote' && !modelConfig.ssh_config.host) {
        setRemoteMode('direct');
      }
      hydratedModelRef.current = true;
    }
    setSavedModels(modelConfig.saved_models);
    setSavedRemotes(modelConfig.saved_remotes);
  }, [connected, modelConfig]);

  useEffect(() => {
    if (!connected) return;
    if (!hydratedPlannerRef.current || (!provider && !model && (plannerState.provider || plannerState.model))) {
      setProvider(plannerState.provider);
      setModel(plannerState.model);
      hydratedPlannerRef.current = true;
    }
  }, [connected, plannerState.provider, plannerState.model]);

  const loadPlannerCatalog = async (silent = false) => {
    if (!connected) return;
    setLoadingPlannerModels(true);
    try {
      const response = await client.rpc<PlannerCatalogResponse>('planner_models', {}, { timeoutMs: 20_000 });
      setPlannerModels(Array.isArray(response?.models) ? response.models : []);
      setPlannerRecommended(response?.recommended ?? null);
      setPlannerSources(Array.isArray(response?.sources) ? response.sources : []);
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
  const epKind = useMemo(() => classifyEndpoint(endpoint), [endpoint]);
  const localBadge = runtimeBadge(modelRuntime.state, '未托管启动');
  const tunnelBadge = runtimeBadge(tunnelRuntime.state, '未建立隧道');
  const selectedPlannerKey = provider && model ? `${provider}::${model}` : '';

  const run = async (label: string, operation: string, args: Record<string, unknown>, timeoutMs = 120_000) => {
    if (!connected) {
      notify('控制内核未连接。', 'error');
      return null;
    }
    setBusy(label);
    setResult(null);
    try {
      const data = await client.rpc<unknown>(operation, args, { timeoutMs });
      setResult({ label, ok: true, at: Date.now(), data });
      notify(`${label}完成。`, 'success');
      return data;
    } catch (error) {
      const text = error instanceof Error ? error.message : String(error);
      setResult({ label, ok: false, at: Date.now(), error: text });
      notify(`${label}失败：${text}`, 'error');
      return null;
    } finally {
      setBusy(null);
    }
  };

  const checkHealth = async (targetEndpoint?: string) => {
    const ep = (targetEndpoint ?? endpoint).trim();
    const data = await run('健康检查与测速', 'model_health', ep ? { endpoint: ep } : {}, 20_000);
    if (data && typeof data === 'object') {
      const rec = data as Record<string, unknown>;
      setHealthSummary({
        ok: true,
        endpoint: typeof rec.endpoint === 'string' ? rec.endpoint : ep || modelConfig.endpoint,
        endpointKind: typeof rec.endpoint_kind === 'string' ? rec.endpoint_kind : undefined,
        rttMs: typeof rec.rtt_ms === 'number' ? rec.rtt_ms : undefined,
        engine: typeof rec.engine === 'string' ? rec.engine : undefined,
      });
    } else {
      setHealthSummary(null);
    }
  };

  const patchLaunch = <K extends keyof ModelLaunchOptions>(key: K, value: ModelLaunchOptions[K]) => {
    setLaunchOptions((prev) => {
      const next = { ...prev, [key]: value };
      if (key === 'port' && typeof value === 'number' && Number.isInteger(value) && backend === 'local') {
        setEndpoint(`http://127.0.0.1:${value}`);
      }
      return next;
    });
  };

  const patchSsh = <K extends keyof SshTunnelConfig>(key: K, value: SshTunnelConfig[K]) => {
    setSshConfig((prev) => {
      const next = { ...prev, [key]: value };
      if (key === 'local_port' && typeof value === 'number' && Number.isInteger(value) && remoteMode === 'ssh') {
        setEndpoint(`http://127.0.0.1:${value}`);
      }
      return next;
    });
  };

  const applyPreset = (presetItem: LaunchPreset) => {
    setLaunchOptions((prev) => ({ ...prev, ...presetItem.options }));
    notify(`已套用「${presetItem.label}」参数档位，点击「保存参数」或「应用并重启」生效。`, 'neutral');
  };

  const saveModelConfig = async (override?: {
    backend?: ModelBackend;
    active_model_dir?: string;
    saved_models?: SavedModelEntry[];
    saved_remotes?: SavedRemoteEntry[];
    launch_options?: ModelLaunchOptions;
    ssh_config?: SshTunnelConfig;
    endpoint?: string;
    api_token?: string;
  }) => {
    const nextBackend = override?.backend ?? backend;
    const nextDir = override?.active_model_dir ?? modelDir.trim();
    const nextSaved = override?.saved_models ?? savedModels;
    const nextRemotes = override?.saved_remotes ?? savedRemotes;
    const nextLaunch = override?.launch_options ?? launchOptions;
    const nextSsh = override?.ssh_config ?? sshConfig;
    const nextEndpoint = (override?.endpoint ?? endpoint.trim()) || `http://127.0.0.1:${nextLaunch.port}`;
    const payload: Record<string, unknown> = {
      backend: nextBackend,
      active_model_dir: nextDir,
      saved_models: nextSaved,
      saved_remotes: nextRemotes,
      launch_options: nextLaunch,
      ssh_config: nextSsh,
      endpoint: nextEndpoint,
    };
    if (override?.api_token !== undefined) payload.api_token = override.api_token;
    else if (apiTokenInput.trim()) payload.api_token = apiTokenInput.trim();
    const saved = await run('保存模型与远端配置', 'model_config', payload, 30_000);
    if (saved) setApiTokenInput('');
  };

  const switchBackend = (next: ModelBackend) => {
    setBackend(next);
    if (next === 'local') {
      setEndpoint(`http://127.0.0.1:${launchOptions.port}`);
    } else if (remoteMode === 'ssh') {
      setEndpoint(`http://127.0.0.1:${sshConfig.local_port}`);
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
    setSavedModels(nextList);
    setModelDir(trimmedPath);
    setNewModelLabel('');
    setNewModelPath('');
    setAddingModel(false);
    await saveModelConfig({ backend: 'local', active_model_dir: trimmedPath, saved_models: nextList });
  };

  const removeSavedModel = async (pathToRemove: string) => {
    const nextList = savedModels.filter((item) => item.path !== pathToRemove);
    const nextActive = modelDir === pathToRemove ? (nextList[0]?.path ?? '') : modelDir;
    setSavedModels(nextList);
    setModelDir(nextActive);
    await saveModelConfig({ active_model_dir: nextActive, saved_models: nextList });
  };

  const saveCurrentRemoteProfile = async () => {
    const label = remoteLabelInput.trim() || (remoteMode === 'ssh' ? `${sshConfig.host || '远端 SSH'}` : endpoint.trim());
    if (remoteMode === 'ssh' && !sshConfig.host.trim()) {
      notify('请先填写远端 SSH 主机地址。', 'error');
      return;
    }
    if (remoteMode === 'direct' && !endpoint.trim()) {
      notify('请先填写远端服务端点 URL。', 'error');
      return;
    }
    const entry: SavedRemoteEntry = remoteMode === 'ssh'
      ? {
          id: `remote-${Date.now().toString(36)}`,
          label,
          mode: 'ssh',
          endpoint: `http://127.0.0.1:${sshConfig.local_port}`,
          ssh: { ...sshConfig },
        }
      : {
          id: `remote-${Date.now().toString(36)}`,
          label,
          mode: 'direct',
          endpoint: endpoint.trim(),
        };
    const nextRemotes = [...savedRemotes, entry];
    setSavedRemotes(nextRemotes);
    setRemoteLabelInput('');
    await saveModelConfig({
      backend: 'remote',
      saved_remotes: nextRemotes,
      endpoint: entry.endpoint,
      ...(entry.ssh ? { ssh_config: entry.ssh } : {}),
    });
  };

  const applyRemoteProfile = async (entry: SavedRemoteEntry, connectNow: boolean) => {
    setBackend('remote');
    setRemoteMode(entry.mode);
    setEndpoint(entry.endpoint);
    if (entry.mode === 'ssh' && entry.ssh) {
      setSshConfig(entry.ssh);
      if (connectNow) {
        await run('建立远端 SSH 隧道', 'control_tunnel', { action: 'start', ssh: entry.ssh }, 35_000);
        return;
      }
      await saveModelConfig({ backend: 'remote', ssh_config: entry.ssh, endpoint: entry.endpoint });
    } else {
      await saveModelConfig({ backend: 'remote', endpoint: entry.endpoint });
      if (connectNow) await checkHealth(entry.endpoint);
    }
  };

  const removeSavedRemote = async (id: string) => {
    const nextRemotes = savedRemotes.filter((item) => item.id !== id);
    setSavedRemotes(nextRemotes);
    await saveModelConfig({ saved_remotes: nextRemotes });
  };

  const startTunnel = async () => {
    if (!sshConfig.host.trim()) {
      notify('请先填写远端 SSH 主机地址（例如 AutoDL 的 gpu.example.com）。', 'error');
      return;
    }
    const data = await run('建立远端 SSH 隧道', 'control_tunnel', { action: 'start', ssh: sshConfig }, 35_000);
    if (data && typeof data === 'object' && typeof (data as Record<string, unknown>).endpoint === 'string') {
      setEndpoint((data as Record<string, unknown>).endpoint as string);
    }
  };

  const copySshCommand = async () => {
    try {
      await navigator.clipboard.writeText(sshPreview);
      notify('已复制 SSH 转发命令到剪贴板，可直接粘贴到 PowerShell 终端执行。', 'success');
    } catch {
      notify('剪贴板写入受限，请手动选中下方命令复制。', 'error');
    }
  };

  const startOrRestartServer = async (action: 'start' | 'restart', targetDir?: string) => {
    const resolvedDir = (targetDir ?? modelDir).trim();
    if (!resolvedDir) {
      notify('请先选择或填写模型目录。', 'error');
      return;
    }
    setModelDir(resolvedDir);
    const label = action === 'restart' ? '切换模型并重启 Lumine 2' : '启动 Lumine 2 执行模型';
    await run(label, 'control_server', {
      action,
      model_dir: resolvedDir,
      launch_options: launchOptions,
    }, 900_000);
  };

  const requireDir = (label: string, operation: string, extra: Record<string, unknown> = {}, timeoutMs = 900_000) => {
    if (!modelDir.trim()) {
      notify('请先选择或填写模型目录。', 'error');
      return;
    }
    void run(label, operation, { model_dir: modelDir.trim(), ...extra }, timeoutMs);
  };

  const configurePlanner = async () => {
    if (!provider.trim() || !model.trim()) {
      notify('Provider 与 Model 需同时填写。', 'error');
      return;
    }
    await run('切换 Pi 规划模型', 'planner_config', { provider: provider.trim(), model: model.trim() }, 60_000);
  };

  const toggleExternal = async () => {
    if (!connected) return;
    setBusy('external');
    try {
      await client.rpc('set_autonomy', { mode: autonomy, allow_external: !allowExternal }, { timeoutMs: 45_000 });
      notify(!allowExternal ? '已允许外部 CLI/MCP 在委托挡位执行。' : '已关闭外部执行权限。', 'success');
    } catch (error) {
      notify(error instanceof Error ? error.message : '更新外部执行权限失败', 'error');
    } finally {
      setBusy(null);
    }
  };

  return (
    <section className="pane" aria-label="模型与运行环境">
      <header className="pane-titlebar">
        <h2>模型与运行环境</h2>
        <span className={`pill-tag ${connected ? 'green' : 'red'}`}>{connected ? '控制内核在线' : '未连接'}</span>
      </header>
      <div className="pane-body stack">
        {!connected ? (
          <div className="notice warn">
            <Icon name="wifi" size={14} />
            <span>控制内核离线。桌面端会通过可信 `control_bootstrap` 自动连接；浏览器预览需在地址栏提供控制地址与外部令牌。</span>
          </div>
        ) : null}

        {result ? (
          <div className={`notice ${result.ok ? 'success' : 'error'}`} role="status">
            <Icon name={result.ok ? 'check' : 'alert'} size={14} />
            <div style={{ minWidth: 0, flex: 1 }}>
              <strong style={{ display: 'block', fontSize: 12 }}>{result.label} · {result.ok ? '成功' : '失败'}</strong>
              {result.error ? <span>{result.error}</span> : <span className="muted" style={{ fontSize: 11 }}>详细输出已记录到工作台日志文件</span>}
            </div>
            {onOpenLogs ? (
              <button type="button" className="btn btn-xs" onClick={onOpenLogs}>
                查看日志 →
              </button>
            ) : null}
          </div>
        ) : null}

        {/* ── Lumine 2 执行模型管理（支持本机 WSL2 与远端 GPU） ── */}
        <article className="box">
          <div className="box-pad">
            <div className="box-head">
              <h3>执行模型 · Lumine 2 (SASH)</h3>
              <span className={`pill-tag ${backend === 'remote' ? tunnelBadge.tone : localBadge.tone}`}>
                {backend === 'remote' ? (tunnelRuntime.state === 'running' ? 'SSH 隧道在线' : '远端 GPU 模式') : localBadge.text}
              </span>
            </div>

            {/* 运行位置切换：本机 WSL2 vs 远端 GPU */}
            <div className="segmented" role="group" aria-label="Lumine 2 运行位置" style={{ width: 'fit-content' }}>
              <button
                type="button"
                aria-pressed={backend === 'local'}
                onClick={() => switchBackend('local')}
              >
                本机 WSL2
              </button>
              <button
                type="button"
                aria-pressed={backend === 'remote'}
                onClick={() => switchBackend('remote')}
              >
                远端 GPU（云端 / 局域网）
              </button>
            </div>

            {healthSummary ? (
              <div className="notice success">
                <Icon name="wifi" size={14} />
                <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, alignItems: 'center', flex: 1 }}>
                  <strong style={{ fontSize: 11.5 }}>{healthSummary.endpoint}</strong>
                  {healthSummary.rttMs !== undefined ? (
                    <span className={`pill-tag ${rttTone(healthSummary.rttMs).tone}`}>
                      {rttTone(healthSummary.rttMs).label}
                    </span>
                  ) : null}
                  {healthSummary.engine ? <span className="pill-tag grey">{healthSummary.engine}</span> : null}
                </div>
              </div>
            ) : null}

            {backend === 'remote' ? (
              <>
                <p className="muted" style={{ fontSize: 11 }}>
                  适合本机显卡跑 3D 游戏（如《星布谷地》）、云端 24GB+ GPU（如 AutoDL 5090 / 4090、RunPod、局域网主机）跑 Lumine 2 的双机模式。
                </p>

                {/* 已保存远端 GPU 档案 */}
                {savedRemotes.length > 0 ? (
                  <div className="model-list">
                    {savedRemotes.map((entry) => {
                      const isActive = entry.endpoint === endpoint.trim()
                        && (entry.mode === 'direct' || entry.ssh?.host === sshConfig.host);
                      return (
                        <div key={entry.id} className="model-entry" data-active={isActive}>
                          <div className="grow">
                            <strong>{entry.label} · {entry.mode === 'ssh' ? 'SSH 隧道' : '直连'}</strong>
                            <small title={entry.mode === 'ssh' && entry.ssh ? `${entry.ssh.user}@${entry.ssh.host}:${entry.ssh.ssh_port}` : entry.endpoint}>
                              {entry.mode === 'ssh' && entry.ssh
                                ? `${entry.ssh.user}@${entry.ssh.host}:${entry.ssh.ssh_port} → 127.0.0.1:${entry.ssh.local_port}`
                                : entry.endpoint}
                            </small>
                          </div>
                          <button
                            type="button"
                            className="btn btn-xs btn-primary"
                            disabled={!connected || busy !== null}
                            onClick={() => void applyRemoteProfile(entry, true)}
                          >
                            <Icon name="wifi" size={11} />
                            {entry.mode === 'ssh' ? '连隧道' : '连接'}
                          </button>
                          <button
                            type="button"
                            className="btn btn-xs"
                            disabled={!connected || busy !== null}
                            onClick={() => void removeSavedRemote(entry.id)}
                            aria-label={`移除 ${entry.label}`}
                          >
                            <Icon name="trash" size={11} />
                          </button>
                        </div>
                      );
                    })}
                  </div>
                ) : null}

                {/* 远端连接方式：SSH 隧道 vs 直连端点 */}
                <div className="preset-pills" role="group" aria-label="远端连接方式">
                  <button
                    type="button"
                    className="preset-pill"
                    aria-pressed={remoteMode === 'ssh'}
                    onClick={() => {
                      setRemoteMode('ssh');
                      setEndpoint(`http://127.0.0.1:${sshConfig.local_port}`);
                    }}
                  >
                    <strong>SSH 端口转发</strong>
                    <small>AutoDL / Vast.ai / 任意 Linux GPU</small>
                  </button>
                  <button
                    type="button"
                    className="preset-pill"
                    aria-pressed={remoteMode === 'direct'}
                    onClick={() => setRemoteMode('direct')}
                  >
                    <strong>直连 HTTP(S) 端点</strong>
                    <small>RunPod HTTPS / 局域网 / Tailscale</small>
                  </button>
                </div>

                {remoteMode === 'ssh' ? (
                  <>
                    <div className="field-grid">
                      <label className="field">
                        远端主机 Host
                        <input
                          value={sshConfig.host}
                          onChange={(event) => patchSsh('host', event.target.value)}
                          placeholder="gpu.example.com"
                          spellCheck={false}
                        />
                      </label>
                      <label className="field">
                        SSH 端口
                        <input
                          type="number"
                          min={1}
                          max={65535}
                          value={sshConfig.ssh_port}
                          onChange={(event) => {
                            const n = Number.parseInt(event.target.value, 10);
                            if (Number.isFinite(n)) patchSsh('ssh_port', n);
                          }}
                        />
                      </label>
                      <label className="field">
                        用户名
                        <input
                          value={sshConfig.user}
                          onChange={(event) => patchSsh('user', event.target.value)}
                          placeholder="root"
                          spellCheck={false}
                        />
                      </label>
                      <label className="field">
                        远端模型端口
                        <input
                          type="number"
                          min={1}
                          max={65535}
                          value={sshConfig.remote_port}
                          onChange={(event) => {
                            const n = Number.parseInt(event.target.value, 10);
                            if (Number.isFinite(n)) patchSsh('remote_port', n);
                          }}
                        />
                      </label>
                      <label className="field">
                        本地映射端口
                        <input
                          type="number"
                          min={1024}
                          max={65535}
                          value={sshConfig.local_port}
                          onChange={(event) => {
                            const n = Number.parseInt(event.target.value, 10);
                            if (Number.isFinite(n)) patchSsh('local_port', n);
                          }}
                        />
                      </label>
                      <label className="field">
                        SSH 私钥路径（可选）
                        <input
                          value={sshConfig.identity_file}
                          onChange={(event) => patchSsh('identity_file', event.target.value)}
                          placeholder="留空则使用本机默认 ~/.ssh"
                          spellCheck={false}
                        />
                      </label>
                    </div>

                    <div className="param-preview" aria-label="SSH 端口转发命令预览">
                      {sshPreview}
                    </div>

                    <div className="btn-row">
                      <button
                        type="button"
                        className="btn btn-primary"
                        disabled={!connected || busy !== null || !sshConfig.host.trim()}
                        onClick={() => void startTunnel()}
                      >
                        <Icon name="play" size={13} /> 建立 SSH 隧道
                      </button>
                      <button
                        type="button"
                        className="btn"
                        disabled={!connected || busy !== null || tunnelRuntime.state !== 'running'}
                        onClick={() => void run('断开远端 SSH 隧道', 'control_tunnel', { action: 'stop' }, 20_000)}
                      >
                        <Icon name="stop" size={13} /> 断开隧道
                      </button>
                      <button type="button" className="btn" onClick={() => void copySshCommand()}>
                        <Icon name="external" size={13} /> 复制命令（密码登录）
                      </button>
                      <button
                        type="button"
                        className="btn"
                        disabled={!connected || busy !== null}
                        onClick={() => void checkHealth(`http://127.0.0.1:${sshConfig.local_port}`)}
                      >
                        <Icon name="wifi" size={13} /> 健康检查（测延迟）
                      </button>
                    </div>

                    {tunnelRuntime.log_tail && tunnelRuntime.log_tail.length > 0 && onOpenLogs ? (
                      <div className="result-log-link">
                        <span className="muted" style={{ fontSize: 11 }}>
                          SSH 隧道已捕获 {tunnelRuntime.log_tail.length} 行实时输出
                        </span>
                        <button type="button" className="btn btn-xs" onClick={onOpenLogs}>
                          在日志页查看 →
                        </button>
                      </div>
                    ) : null}
                  </>
                ) : (
                  <>
                    <div className="field">
                      <div className="box-head">
                        <span>远端服务端点 URL（支持 HTTPS / 局域网 / Tailscale）</span>
                        <span className={`pill-tag ${epKind.tone}`}>{epKind.label}</span>
                      </div>
                      <input
                        value={endpoint}
                        onChange={(event) => setEndpoint(event.target.value)}
                        placeholder="https://gpu-8000.example.com 或 http://192.0.2.50:8000"
                        spellCheck={false}
                      />
                    </div>
                    <div className="field">
                      <div className="box-head">
                        <span>可选 Bearer 访问令牌（仅存本机，不回显不入日志）</span>
                        <span className={`pill-tag ${modelConfig.has_api_token ? 'green' : 'grey'}`}>
                          {modelConfig.has_api_token ? '已保存令牌' : '未设置'}
                        </span>
                      </div>
                      <input
                        type="password"
                        value={apiTokenInput}
                        onChange={(event) => setApiTokenInput(event.target.value)}
                        placeholder={modelConfig.has_api_token ? '留空保持已保存令牌，输入新值则覆盖' : '无鉴权则留空'}
                        spellCheck={false}
                      />
                    </div>
                    <div className="btn-row">
                      <button
                        type="button"
                        className="btn btn-primary"
                        disabled={!connected || busy !== null || !endpoint.trim()}
                        onClick={() => void saveModelConfig({ backend: 'remote', endpoint: endpoint.trim() })}
                      >
                        <Icon name="check" size={13} /> 保存并应用端点
                      </button>
                      <button
                        type="button"
                        className="btn"
                        disabled={!connected || busy !== null || !endpoint.trim()}
                        onClick={() => void checkHealth(endpoint.trim())}
                      >
                        <Icon name="wifi" size={13} /> 健康检查（测延迟）
                      </button>
                      {modelConfig.has_api_token ? (
                        <button
                          type="button"
                          className="btn"
                          disabled={!connected || busy !== null}
                          onClick={() => void saveModelConfig({ api_token: '' })}
                        >
                          清除令牌
                        </button>
                      ) : null}
                      <button
                        type="button"
                        className="btn"
                        disabled={!connected || busy !== null || !session}
                        onClick={() => void run('首帧测试', 'test_single_frame', { session_id: session }, 120_000)}
                      >
                        <Icon name="flask" size={13} /> 首帧测试
                      </button>
                    </div>
                  </>
                )}

                {/* 将当前远端配置存为快捷档案 */}
                <div className="field-row">
                  <label className="field">
                    保存当前远端配置为快捷档案
                    <input
                      value={remoteLabelInput}
                      onChange={(event) => setRemoteLabelInput(event.target.value)}
                      placeholder="例如：AutoDL 5090 北京 / 客厅 4090"
                      spellCheck={false}
                    />
                  </label>
                  <div className="btn-row" style={{ alignItems: 'flex-end' }}>
                    <button
                      type="button"
                      className="btn"
                      disabled={!connected || busy !== null}
                      onClick={() => void saveCurrentRemoteProfile()}
                    >
                      + 保存远端档案
                    </button>
                  </div>
                </div>
              </>
            ) : (
              <>
                {/* 已保存本地模型目录 */}
                <div className="box-head">
                  <span style={{ fontSize: 11.5, fontWeight: 600, color: 'var(--ink-2)' }}>本地权重目录（可保存多个模型一键切换）</span>
                  <button
                    type="button"
                    className="btn btn-xs"
                    onClick={() => setAddingModel((prev) => !prev)}
                    disabled={!connected}
                  >
                    {addingModel ? '收起' : '+ 添加模型'}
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
                      <button type="button" className="btn btn-primary" disabled={!connected || busy !== null} onClick={() => void addSavedModel()}>
                        添加并设为当前
                      </button>
                    </div>
                  </div>
                ) : null}

                <div className="field-row">
                  <label className="field">
                    当前模型目录 model_dir
                    <input
                      value={modelDir}
                      onChange={(event) => setModelDir(event.target.value)}
                      placeholder="C:\path\to\Lumine2-model"
                      spellCheck={false}
                    />
                  </label>
                  <label className="field">
                    本地服务端点
                    <input
                      value={endpoint}
                      onChange={(event) => setEndpoint(event.target.value)}
                      placeholder="http://127.0.0.1:8000"
                      spellCheck={false}
                    />
                  </label>
                </div>

                {/* 一键启动档位预设 */}
                <div style={{ display: 'grid', gap: 5 }}>
                  <div className="box-head">
                    <span style={{ fontSize: 11.5, fontWeight: 600, color: 'var(--ink-2)' }}>启动档位预设</span>
                    <span className="pill-tag grey">{activePresetId ? LAUNCH_PRESETS.find((p) => p.id === activePresetId)?.label : '自定义参数'}</span>
                  </div>
                  <div className="preset-pills" role="group" aria-label="Lumine 2 启动档位预设">
                    {LAUNCH_PRESETS.map((item) => (
                      <button
                        key={item.id}
                        type="button"
                        className="preset-pill"
                        aria-pressed={activePresetId === item.id}
                        onClick={() => applyPreset(item)}
                      >
                        <strong>{item.label}</strong>
                        <small>{item.hint}</small>
                      </button>
                    ))}
                  </div>
                </div>

                {/* 高级启动参数折叠面板 */}
                <details className="thinking-box">
                  <summary>
                    <Icon name="cpu" size={13} />
                    <span>高级启动参数（显存 / 模式 / 采样 / 端口）</span>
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

                {/* 主启停与诊断控制 */}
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
                    disabled={!connected || busy !== null}
                    onClick={() => void run('停止执行模型', 'control_server', { action: 'stop' }, 60_000)}
                  >
                    <Icon name="stop" size={13} /> 停止
                  </button>
                  <button
                    type="button"
                    className="btn"
                    disabled={!connected || busy !== null}
                    onClick={() => void saveModelConfig({ backend: 'local' })}
                  >
                    <Icon name="check" size={13} /> 保存参数
                  </button>
                  <button
                    type="button"
                    className="btn"
                    disabled={!connected || busy !== null}
                    onClick={() => void checkHealth()}
                  >
                    <Icon name="wifi" size={13} /> 健康检查
                  </button>
                  <button
                    type="button"
                    className="btn"
                    disabled={!connected || busy !== null}
                    onClick={() => void run('模型状态', 'model_job', { action: 'status' }, 20_000)}
                  >
                    <Icon name="list" size={13} /> 状态
                  </button>
                  <button
                    type="button"
                    className="btn"
                    disabled={!connected || busy !== null || !session}
                    onClick={() => void run('首帧测试', 'test_single_frame', { session_id: session }, 120_000)}
                    title="需要已附加游戏会话"
                  >
                    <Icon name="flask" size={13} /> 首帧测试
                  </button>
                </div>

                {modelRuntime.log_tail && modelRuntime.log_tail.length > 0 && onOpenLogs ? (
                  <div className="result-log-link">
                    <span className="muted" style={{ fontSize: 11 }}>
                      托管模型进程已捕获 {modelRuntime.log_tail.length} 行实时输出
                    </span>
                    <button type="button" className="btn btn-xs" onClick={onOpenLogs}>
                      在日志页查看 →
                    </button>
                  </div>
                ) : null}

                {/* 权重校验 / 修复 / 环境安装折叠区 */}
                <details className="thinking-box">
                  <summary>
                    <Icon name="wrench" size={13} />
                    <span>权重校验、坏片修复与 WSL 环境安装</span>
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

            {busy ? <div className="notice info"><Icon name="clock" size={14} /><span>{busy}…真实操作可能持续数秒至数分钟，请保持窗口开启。</span></div> : null}
            <p className="muted" style={{ fontSize: 11 }}>
              配置持久化保存在本机，工作台与 CLI / MCP 共享同一套设置；停止与断开仅作用于工作台托管的本地进程或 SSH 隧道。
            </p>
          </div>
        </article>

        {/* ── Pi 规划模型管理（自动合并 ~/.pi/agent 与 ~/.omp/agent） ── */}
        <article className="box">
          <div className="box-pad">
            <div className="box-head">
              <h3>规划模型 · Pi / omp</h3>
              <span className={`pill-tag ${plannerState.provider && plannerState.model ? 'blue' : 'grey'}`}>
                {plannerState.provider && plannerState.model
                  ? `${plannerState.provider}/${plannerState.model}`
                  : plannerRecommended
                    ? `自动推荐：${plannerRecommended.provider}/${plannerRecommended.model}`
                    : '使用 Pi 默认'}
              </span>
            </div>

            <div className="field">
              <div className="box-head">
                <span>
                  从本机已配置模型选择（支持 {plannerSources.length ? plannerSources.join(' + ') : 'pi + omp'} ·{' '}
                  {plannerModels.filter((item) => item.image).length} 个视觉模型）
                </span>
                <button
                  type="button"
                  className="btn btn-xs"
                  disabled={!connected || loadingPlannerModels}
                  onClick={() => void loadPlannerCatalog(false)}
                >
                  <Icon name="refresh" size={11} className={loadingPlannerModels ? 'spin' : undefined} />
                  {loadingPlannerModels ? '读取中' : '刷新列表'}
                </button>
              </div>
              <select
                value={selectedPlannerKey}
                disabled={!connected || plannerModels.length === 0}
                onChange={(event) => {
                  const value = event.target.value;
                  if (!value) return;
                  const [nextProvider, nextModel] = value.split('::');
                  if (nextProvider && nextModel) {
                    setProvider(nextProvider);
                    setModel(nextModel);
                  }
                }}
              >
                <option value="">
                  {plannerModels.length
                    ? `选择可用模型（已发现 ${plannerModels.length} 个，其中 ${plannerModels.filter((item) => item.image).length} 个支持视觉）`
                    : '未发现已认证模型（可在下方手动填写）'}
                </option>
                {plannerModels.map((item) => (
                  <option key={`${item.provider}::${item.id}`} value={`${item.provider}::${item.id}`}>
                    {item.source === 'omp' ? '[omp] ' : '[pi] '}
                    {item.provider} / {item.name || item.id} · {item.image ? '视觉 ✓' : '仅文本'}{item.thinking ? ' · 思考' : ''}
                  </option>
                ))}
              </select>
            </div>

            <div className="field-row">
              <label className="field">
                Provider
                <input
                  value={provider}
                  onChange={(event) => setProvider(event.target.value)}
                  placeholder="例如：magpie / anthropic / openai"
                  spellCheck={false}
                />
              </label>
              <label className="field">
                Model
                <input
                  value={model}
                  onChange={(event) => setModel(event.target.value)}
                  placeholder="例如：codex/gpt-6.2-sol 或 claude-sonnet-4-5"
                  spellCheck={false}
                />
              </label>
            </div>
            <div className="btn-row">
              <button type="button" className="btn btn-primary" disabled={!connected || busy !== null} onClick={() => void configurePlanner()}>
                <Icon name="check" size={13} /> 保存并切换规划模型
              </button>
              {plannerRecommended ? (
                <button
                  type="button"
                  className="btn"
                  disabled={!connected || busy !== null}
                  onClick={() => {
                    setProvider(plannerRecommended.provider);
                    setModel(plannerRecommended.model);
                    void run('切换推荐视觉模型', 'planner_config', {
                      provider: plannerRecommended.provider,
                      model: plannerRecommended.model,
                    }, 60_000);
                  }}
                >
                  <Icon name="sparkles" size={13} /> 一键使用推荐视觉模型
                </button>
              ) : null}
            </div>
            <p className="muted" style={{ fontSize: 11 }}>
              自动读取本机 ~/.pi/agent 与 ~/.omp/agent/models.yml；在任务聊天栏底部也可随时切换模型。API 凭据绝不写入日志或界面。
            </p>
          </div>
        </article>

        {/* ── 安全边界 ── */}
        <article className="box">
          <div className="box-pad">
            <div className="box-head">
              <h3>安全边界</h3>
              <span className="pill-tag amber">可信 UI</span>
            </div>
            <div className="toggle-row">
              <div>
                <strong style={{ fontSize: 12 }}>允许外部 CLI / MCP 执行</strong>
                <p className="muted" style={{ fontSize: 11 }}>仅在委托挡位生效；默认关闭。外部调用永远不能自行授予输入权。</p>
              </div>
              <button
                type="button"
                className="switch"
                role="switch"
                aria-checked={allowExternal}
                aria-label="允许外部 CLI 或 MCP 执行"
                disabled={!connected || busy !== null}
                onClick={() => void toggleExternal()}
              >
                <span />
              </button>
            </div>
            <div className="kv-list">
              <div className="kv-tile"><small>当前自主权</small><strong>{autonomy}</strong></div>
              <div className="kv-tile"><small>已绑定窗口</small><strong>{target ? target.title : '无'}</strong></div>
              <div className="kv-tile"><small>会话</small><strong>{session ? session.slice(0, 12) : '无'}</strong></div>
              <div className="kv-tile"><small>预设</small><strong>{preset ? `${preset.extension_id}/${preset.profile_id}` : '无'}</strong></div>
            </div>
            <p className="muted" style={{ fontSize: 11 }}>审批门禁、自主权切换和外部执行开关仅由可信桌面工作台提交；浏览器预览只读取状态并呈现错误。</p>
          </div>
        </article>
      </div>
    </section>
  );
}
