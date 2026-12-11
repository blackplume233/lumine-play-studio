import { GAME_TOOLS } from './game-tools.mjs';

const GAME_TIMEOUTS = {
  get_game_context: 15_000,
  get_cerebellum_status: 15_000,
  start_motor: 30_000,
  add_goal: 30_000,
  reset_goal: 30_000,
  clear_goal: 20_000,
  update_goal: 30_000,
  pause_motor: 15_000,
  stop_motor: 15_000,
  cerebellum_analyze: 120_000,
  perform_action: 60_000,
  ui_click: 30_000,
  ui_type_text: 30_000,
  ui_tap_key: 30_000,
  ui_hold_keys: 30_000,
  ui_scroll: 30_000,
  ui_sequence: 60_000,
};

function param(type, description, extra = {}) {
  return { type, description, ...extra };
}

function rpc(operation, category, summary, params = {}, { readOnly = false, timeoutMs = 30_000 } = {}) {
  return { operation, category, summary, read_only: readOnly, timeout_ms: timeoutMs, params };
}

function gameParams(properties, required) {
  const requiredSet = new Set(required);
  return Object.fromEntries(Object.entries(properties).map(([name, schema]) => [
    name,
    {
      type: schema.type ?? 'string',
      description: schema.description ?? '',
      required: requiredSet.has(name),
      ...(schema.enum ? { enum: schema.enum } : {}),
    },
  ]));
}

const SESSION_PARAM = param('string', '32 位十六进制会话标识（多数操作省略时使用当前会话）');
const OPTIONAL_RUN_ID = param('string', 'Pi 规划运行标识（省略时使用当前运行）');

export const RPC_CATALOG = [
  // rpc introspection
  rpc('list_rpc', 'rpc', '列出控制服务暴露的全部 RPC 操作及其参数契约', {
    category: param('string', '可选：按分类过滤，如 access、window、game、model、planner'),
    read_only: param('boolean', '可选：true 仅看只读 RPC，false 仅看变更 RPC'),
    search: param('string', '可选：按操作名或说明关键词过滤'),
  }, { readOnly: true, timeoutMs: 10_000 }),

  // studio / control state
  rpc('state', 'studio', '读取工作台当前完整状态快照（目标窗口、自主权、Bypass、OBS、模型与规划配置）', {}, {
    readOnly: true, timeoutMs: 10_000,
  }),
  rpc('diag_snapshot', 'studio', '一次读取窗口完整性级别、OBS 实时采集、Pi 状态、输入租约、世界版本与最近 20 条脱敏日志', {}, {
    readOnly: true, timeoutMs: 15_000,
  }),
  rpc('get_studio_context', 'studio', '查看当前预设契约、可用语义动作、自主权/Bypass 状态、Endpoint 与近期时间轴', {
    session_id: SESSION_PARAM,
  }, { readOnly: true, timeoutMs: 15_000 }),
  rpc('inspect_recent_decisions', 'studio', '读取当前会话最近的推理决策与底层输入切片证据', {
    limit: param('integer', '返回决策条数上限（1–32，默认 8）'),
  }, { readOnly: true, timeoutMs: 15_000 }),
  rpc('focus_pause', 'studio', '保持当前规划审批/会话前提下暂停当前输入执行', {}, { timeoutMs: 15_000 }),
  rpc('focus_transition', 'studio', '通知底层执行器焦点切换状态', {
    active: param('boolean', '焦点切换是否进行中', { required: true }),
  }, { timeoutMs: 10_000 }),

  // logs
  rpc('get_logs', 'logs', '读取持久化脱敏运行日志 studio.log', {
    limit: param('integer', '返回条数上限（1–500，默认 200）'),
    level: param('string', '按日志级别过滤', { enum: ['info', 'warn', 'error'] }),
    source: param('string', '按来源模块过滤', { enum: ['control', 'model', 'tunnel', 'planner', 'session', 'rpc'] }),
    search: param('string', '按关键词过滤'),
  }, { readOnly: true, timeoutMs: 10_000 }),
  rpc('clear_logs', 'logs', '清空本地持久化运行日志 studio.log', {}, { timeoutMs: 10_000 }),

  // presets & windows
  rpc('list_presets', 'window', '列出已安装的轻量扩展与游戏预设目录', {}, { readOnly: true, timeoutMs: 30_000 }),
  rpc('import_extension', 'window', '从本地扩展 JSON 文件导入新的游戏扩展与预设', {
    path: param('string', '扩展 JSON 文件路径', { required: true }),
  }, { timeoutMs: 30_000 }),
  rpc('list_windows', 'window', '扫描已安装预设匹配的本地游戏窗口（PID、HWND、标题）', {
    extension_id: param('string', '可选：轻量扩展标识'),
    profile_id: param('string', '可选：预设标识（需与 extension_id 成对提供）'),
  }, { readOnly: true, timeoutMs: 30_000 }),
  rpc('attach_window', 'window', '将指定游戏窗口 HWND 绑定到当前控制会话（开启 Bypass 时自动授予委托托管）', {
    extension_id: param('string', '轻量扩展标识', { required: true }),
    profile_id: param('string', '游戏预设标识', { required: true }),
    hwnd: param('integer', '目标窗口句柄 HWND', { required: true }),
  }, { timeoutMs: 30_000 }),
  rpc('select_preset', 'window', '切换当前会话的扩展与游戏预设', {
    extension_id: param('string', '轻量扩展标识', { required: true }),
    profile_id: param('string', '游戏预设标识', { required: true }),
  }, { timeoutMs: 60_000 }),
  rpc('launch_game', 'window', '按预设启动目标游戏进程', {
    extension_id: param('string', '轻量扩展标识', { required: true }),
    profile_id: param('string', '游戏预设标识', { required: true }),
    path: param('string', '可选：覆盖启动可执行文件路径'),
  }, { timeoutMs: 30_000 }),

  // access & bypass
  rpc('set_autonomy', 'access', '切换自主权挡位（advise / approve / delegate）与外部执行权限', {
    mode: param('string', '自主权挡位', { required: true, enum: ['advise', 'approve', 'delegate'] }),
    allow_external: param('boolean', '可选：是否允许外部 CLI/MCP 执行动作'),
  }, { timeoutMs: 30_000 }),
  rpc('set_external_access', 'access', '开启或关闭外部 CLI/MCP 执行权限（allow_external）', {
    allow_external: param('boolean', '是否允许外部执行', { required: true }),
  }, { timeoutMs: 15_000 }),
  rpc('set_auto_focus', 'access', '开启或关闭委托执行前自动将游戏窗口切到前台', {
    auto_focus: param('boolean', '是否自动切回前台', { required: true }),
  }, { timeoutMs: 15_000 }),
  rpc('set_recording_minutes', 'session', '设置新会话的录像时长上限，0 关闭 MP4', {
    recording_minutes: param('integer', '录像分钟数（0–15）', { required: true }),
  }),
  rpc('set_bypass_permissions', 'access', '开启或关闭 Bypass 自动委托授权（开启后附加或执行时自动托管并放开外部权限；Ctrl+F12 急停仍立即接管）', {
    bypass: param('boolean', '是否启用 Bypass 自动授权', { required: true }),
  }, { timeoutMs: 25_000 }),
  rpc('claim_delegate', 'access', '在已开启 Bypass 且未触发玩家急停时，由 AI/外部调用方主动申请或恢复当前会话委托托管权限', {
    session_id: SESSION_PARAM,
  }, { timeoutMs: 25_000 }),
  rpc('resolve_approval', 'access', '响应当前等待中的审批请求（放行或拒绝）', {
    id: param('string', '审批请求 ID', { required: true }),
    approved: param('boolean', 'true 放行，false 拒绝', { required: true }),
  }, { timeoutMs: 30_000 }),
  rpc('resume', 'access', '快捷切回 delegate 委托托管模式', {
    allow_external: param('boolean', '可选：是否同时允许外部执行'),
  }, { timeoutMs: 30_000 }),

  // model & tunnel
  rpc('model_config', 'model', '读取或局部更新执行模型与 API Profile 配置', {
    backend: param('string', '推理后端', { enum: ['local', 'remote', 'api'] }),
    active_model_dir: param('string', '本地模型目录'),
    saved_models: param('array', '已保存本地模型列表'),
    saved_remotes: param('array', '已保存远端部署列表'),
    launch_options: param('object', '本地服务端启动参数对象'),
    ssh_config: param('object', '远端 SSH 转发配置对象'),
    endpoint: param('string', '当前推理服务地址'),
    api_token: param('string', '当前接口 Bearer Token'),
    inference_api: param('object', '激活或新建的推理 API 配置'),
    api_profiles: param('array', '多推理 API Profile 列表'),
    active_api_profile: param('string', '当前激活的 API Profile ID'),
  }, { timeoutMs: 30_000 }),
  rpc('control_tunnel', 'model', '管理远端 GPU SSH 端口转发隧道（status / start / stop / restart）', {
    action: param('string', '隧道动作', { required: true, enum: ['status', 'start', 'stop', 'restart'] }),
  }, { timeoutMs: 60_000 }),
  rpc('model_health', 'model', '检测当前或指定推理接口连通性与延时', {
    endpoint: param('string', '可选：指定检测的 HTTP 地址'),
  }, { readOnly: true, timeoutMs: 15_000 }),
  rpc('verify_shards', 'model', '校验本地模型分片完整性', {
    model_dir: param('string', '可选：模型目录（默认使用当前配置目录）'),
    manifest: param('string', '可选：校验清单文件路径'),
  }, { timeoutMs: 900_000 }),
  rpc('repair_shard', 'model', '按清单修复单个损坏的本地模型分片', {
    model_dir: param('string', '可选：模型目录'),
    manifest: param('string', '可选：清单文件路径'),
    shard: param('string', '可选：分片文件名或索引'),
  }, { timeoutMs: 3_600_000 }),
  rpc('control_server', 'model', '启停或检查本地 Lumine 执行模型服务端', {
    action: param('string', '服务动作', { required: true, enum: ['status', 'start', 'stop', 'restart'] }),
    model_dir: param('string', '可选：模型目录'),
    endpoint: param('string', '可选：覆盖服务地址'),
    launch_options: param('object', '可选：启动参数覆盖'),
  }, { timeoutMs: 240_000 }),
  rpc('model_job', 'model', '查询或触发模型运行时环境准备任务（status / install）', {
    action: param('string', '任务动作', { required: true, enum: ['status', 'install'] }),
    model_dir: param('string', '可选：目标模型目录'),
  }, { timeoutMs: 120_000 }),
  rpc('test_single_frame', 'model', '截取当前会话一帧画面对执行模型做零输入单帧推理诊断', {
    session_id: SESSION_PARAM,
  }, { readOnly: true, timeoutMs: 180_000 }),

  // planner & pi agent
  rpc('planner_models', 'planner', '查询内置 Pi 规划器当前可用模型目录与推荐视觉模型', {}, {
    readOnly: true, timeoutMs: 20_000,
  }),
  rpc('planner_config', 'planner', '读取或更新内置 Pi 规划模型配置（provider / model / thinking_level / fast / system_prompt）', {
    provider: param('string', '主规划模型提供方'),
    model: param('string', '主规划模型标识'),
    thinking_level: param('string', '主规划思考档位', { enum: ['off', 'minimal', 'low', 'medium', 'high', 'xhigh'] }),
    system_prompt: param('string', '附加系统提示词'),
    fast: param('object', '可选快速路由配置或 null 清除'),
  }, { timeoutMs: 30_000 }),
  rpc('delegate_goal', 'planner', '向内置 Pi 规划 Agent 下发高层玩家目标', {
    goal: param('string', '任务目标描述', { required: true }),
    session_id: SESSION_PARAM,
  }, { timeoutMs: 30_000 }),
  rpc('get_goal_status', 'planner', '查询内置 Pi 当前或指定运行的实时状态与审批状态', {
    run_id: OPTIONAL_RUN_ID,
  }, { readOnly: true, timeoutMs: 15_000 }),
  rpc('abort_goal', 'planner', '中止内置 Pi 当前或指定目标运行并释放执行授权', {
    run_id: OPTIONAL_RUN_ID,
  }, { timeoutMs: 15_000 }),

  // persistent goals
  rpc('list_goals', 'goal', '列出当前工作台已保存的持久目标及检查点', {}, { readOnly: true, timeoutMs: 15_000 }),
  rpc('goal_status', 'goal', '查询指定持久目标的状态与核验进度', {
    goal_id: param('string', '32 位十六进制持久目标标识', { required: true }),
  }, { readOnly: true, timeoutMs: 15_000 }),
  rpc('resume_goal', 'goal', '在当前会话下恢复执行暂停或交接的持久目标', {
    goal_id: param('string', '32 位十六进制持久目标标识', { required: true }),
    session_id: SESSION_PARAM,
  }, { timeoutMs: 30_000 }),
  rpc('pause_goal', 'goal', '暂停持久目标并保留最近检查点', {
    goal_id: param('string', '32 位十六进制持久目标标识', { required: true }),
  }, { timeoutMs: 15_000 }),
  rpc('cancel_goal', 'goal', '取消持久目标并回收关联后台任务', {
    goal_id: param('string', '32 位十六进制持久目标标识', { required: true }),
  }, { timeoutMs: 15_000 }),

  // background tasks
  rpc('list_tasks', 'task', '列出已登记的后台任务（可按 goal_id / session_id / active 过滤）', {
    goal_id: param('string', '可选：过滤目标标识'),
    session_id: SESSION_PARAM,
    active: param('boolean', '可选：true 仅返回活跃任务'),
  }, { readOnly: true, timeoutMs: 15_000 }),
  rpc('task_status', 'task', '查询指定后台任务的运行状态和结果', {
    task_id: param('string', '后台任务标识', { required: true }),
  }, { readOnly: true, timeoutMs: 15_000 }),
  rpc('cancel_task', 'task', '取消指定后台任务并释放所持键鼠输入', {
    task_id: param('string', '后台任务标识', { required: true }),
  }, { timeoutMs: 15_000 }),

  // execution & observation
  rpc('observe_game', 'execution', '等待并返回当前附加游戏的新鲜画面截图与时间戳（零输入）', {
    session_id: SESSION_PARAM,
  }, { readOnly: true, timeoutMs: 20_000 }),
  rpc('focus_game', 'execution', '尝试将当前附加的游戏窗口切换至前台', {
    session_id: SESSION_PARAM,
  }, { timeoutMs: 15_000 }),
  rpc('execute_subgoal', 'execution', '委派小脑执行一个有界战术子目标', {
    instruction: param('string', '有界战术子目标指令', { required: true }),
    max_steps: param('integer', '最大执行步数（1–40）'),
    max_seconds: param('number', '最长耗时（秒）'),
    thinking_mode: param('string', '推理思考模式', { enum: ['adaptive', 'instant'] }),
    reset: param('boolean', '是否重置上下文'),
    session_id: SESSION_PARAM,
  }, { timeoutMs: 180_000 }),
  rpc('stop_execution', 'execution', '停止当前执行并释放游戏输入', {
    session_id: SESSION_PARAM,
    reason: param('string', '停止原因'),
  }, { timeoutMs: 15_000 }),
  rpc('request_handoff', 'execution', '将控制权交还玩家并停止自动操作', {
    session_id: SESSION_PARAM,
    reason: param('string', '交接原因'),
  }, { timeoutMs: 15_000 }),

  // sessions & evidence
  rpc('list_sessions', 'session', '按最近修改顺序列出历史会话清单', {}, { readOnly: true, timeoutMs: 30_000 }),
  rpc('finish_session', 'session', '结束当前游戏会话、撤销授权并收尾录像归档', {
    session_id: SESSION_PARAM,
  }, { timeoutMs: 300_000 }),
  rpc('session_replay', 'session', '读取指定会话的回放摘要、事件与决策时间索引', {
    session_id: param('string', '32 位十六进制会话标识', { required: true }),
  }, { readOnly: true, timeoutMs: 60_000 }),
  rpc('session_manifest', 'session', '读取指定会话原始 manifest.json 归档元数据', {
    session_id: param('string', '32 位十六进制会话标识', { required: true }),
  }, { readOnly: true, timeoutMs: 30_000 }),
  rpc('session_frame', 'session', '读取指定会话的归档帧图像数据与元信息', {
    session_id: param('string', '32 位十六进制会话标识', { required: true }),
    frame_id: param('string', '帧编号或 frames/00000000.jpg', { required: true }),
  }, { readOnly: true, timeoutMs: 30_000 }),
  rpc('get_decision_evidence', 'session', '读取指定会话与请求的决策输入帧、提示、原始输出和输入回执', {
    session_id: param('string', '32 位十六进制会话标识', { required: true }),
    request_id: param('string', '决策请求标识', { required: true }),
    step: param('integer', '可选：执行步号（从 1 开始）'),
  }, { readOnly: true, timeoutMs: 30_000 }),

  // game tools generated directly from game-tools.mjs (single source of truth)
  ...GAME_TOOLS.map(({ name, description, properties, required, readOnly }) =>
    rpc(name, 'game', description, gameParams(properties, required), {
      readOnly,
      timeoutMs: GAME_TIMEOUTS[name] ?? 30_000,
    })),
];

const RPC_INDEX = new Map(RPC_CATALOG.map((item) => [item.operation, item]));

export function getRpcOperation(operation) {
  return RPC_INDEX.get(operation) ?? null;
}

export function listRpcOperations({ category, readOnly, search } = {}) {
  const query = typeof search === 'string' && search.trim() ? search.trim().toLowerCase() : '';
  const operations = RPC_CATALOG.filter((entry) => {
    if (category && entry.category !== category) return false;
    if (typeof readOnly === 'boolean' && entry.read_only !== readOnly) return false;
    if (query) {
      const hay = `${entry.operation} ${entry.category} ${entry.summary}`.toLowerCase();
      if (!hay.includes(query)) return false;
    }
    return true;
  });
  return { count: operations.length, operations };
}
