import { z } from "zod";
import type { AnySchema } from "@modelcontextprotocol/sdk/server/zod-compat.js";
import type { ToolAnnotations } from "@modelcontextprotocol/sdk/types.js";
import { GAME_TOOLS, validateGameTool } from "./game-tools.mjs";

export interface ToolDefinition {
  name: string;
  operation: string;
  title: string;
  description: string;
  schema: Record<string, AnySchema>;
  annotations: ToolAnnotations;
  validate?: (args: unknown) => Record<string, unknown>;
}

const extensionId = z.string().min(1).max(64).describe("轻量扩展标识，例如 azur-promilia");
const profileId = z.string().min(1).max(64).describe("扩展内的游戏预设标识");
const sessionId = z.string().regex(/^[a-f0-9]{32}$/i).optional()
  .describe("会话标识（32 位十六进制）；省略时使用当前附加会话");
const modelDir = z.string().min(1).max(4096).describe("模型目录的绝对路径");
const manifest = z.string().min(1).max(4096).optional()
  .describe("可选的分片校验清单路径；省略时使用随产品附带的清单");
const runId = z.string().min(1).max(150).optional().describe("Pi 规划运行标识；省略时使用当前运行");
const reason = z.string().min(1).max(500).optional().describe("交接或停止原因，会写入会话审计");
const goalId = z.string().regex(/^[a-f0-9]{32}$/i).describe("持久目标标识");
const taskId = z.string().regex(/^(?:[a-f0-9]{32}|[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})$/i).describe("后台任务标识");

const plannerFields = {
  provider: z.string().trim().min(1).max(120).optional(),
  model: z.string().trim().min(1).max(220).optional(),
  thinking_level: z.enum(["off", "minimal", "low", "medium", "high", "xhigh"]).optional(),
  system_prompt: z.string().max(8000).optional(),
};
const plannerRole = z.strictObject(plannerFields);
const allowExternal = z.boolean().describe("允许外部执行");

const launchOptionsSchema = z.object({
  mode: z.enum(["reasoning", "instant"]).optional().describe("启动模式：reasoning（自适应思考）或 instant（纯动作极速）"),
  port: z.coerce.number().int().min(1024).max(65535).optional().describe("本地服务端口，默认 8000"),
  max_len: z.coerce.number().int().min(8192).max(131072).optional().describe("KV 缓存最大上下文长度（tokens）"),
  kv_cache_dtype: z.enum(["fp8", "bf16"]).optional().describe("KV 缓存精度：fp8 或 bf16"),
  action_window_frames: z.coerce.number().int().min(15).max(300).optional().describe("动作窗口保留帧数"),
  reasoning_history_rounds: z.coerce.number().int().min(0).max(64).optional().describe("思考前缀保留轮数"),
  force_thinking_steps: z.coerce.number().int().min(-1).max(600).optional().describe("强制思考间隔步数（<=0 禁用）"),
  reasoning_temperature: z.coerce.number().min(0.05).max(2.0).optional().describe("思考采样温度"),
  reasoning_top_p: z.coerce.number().min(0.05).max(1.0).optional().describe("思考 top-p"),
  action_temperature: z.coerce.number().min(0.05).max(2.0).optional().describe("动作采样温度"),
  action_top_p: z.coerce.number().min(0.05).max(1.0).optional().describe("动作 top-p"),
  idle_reset_secs: z.coerce.number().int().min(30).max(86400).optional().describe("空闲重置秒数"),
}).optional().describe("Lumine 2 服务端启动参数");

const savedModelSchema = z.object({
  id: z.string().min(1).max(64).optional(),
  label: z.string().min(1).max(80).optional(),
  path: z.string().min(1).max(4096),
});

const sshConfigSchema = z.object({
  host: z.string().max(253).optional().describe("远端 SSH 主机名或 IP"),
  ssh_port: z.coerce.number().int().min(1).max(65535).optional().describe("SSH 端口，默认 22"),
  user: z.string().min(1).max(64).optional().describe("SSH 用户名，默认 root"),
  remote_host: z.string().min(1).max(253).optional().describe("远端转发目标地址，默认 127.0.0.1"),
  remote_port: z.coerce.number().int().min(1).max(65535).optional().describe("远端 Lumine 2 端口，默认 8000"),
  local_port: z.coerce.number().int().min(1024).max(65535).optional().describe("本地映射端口，默认 8000"),
  identity_file: z.string().max(4096).optional().describe("可选 SSH 私钥路径"),
}).optional().describe("远端 GPU SSH 端口转发配置");

const savedRemoteSchema = z.object({
  id: z.string().min(1).max(64).optional(),
  label: z.string().min(1).max(80).optional(),
  mode: z.enum(["direct", "ssh"]),
  endpoint: z.string().min(1).max(4096).optional(),
  ssh: sshConfigSchema,
});

const inferenceApiSchema = z.object({
  id: z.string().min(1).max(64),
  label: z.string().min(1).max(120).optional(),
  base_url: z.string().min(1).max(4096).optional(),
  protocol: z.enum(["lumine_sash", "openai_compat"]).optional(),
  thinking_mode: z.enum(["adaptive", "instant"]).optional(),
  model: z.string().max(220).optional(),
  api_token: z.string().max(4096).optional(),
});

const READ_ONLY: ToolAnnotations = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
};

const MUTATING: ToolAnnotations = {
  readOnlyHint: false,
  destructiveHint: false,
  idempotentHint: false,
  openWorldHint: true,
};

const GAME_TITLES: Record<string, string> = {
  get_game_context: "读取游戏交互上下文",
  get_cerebellum_status: "查询小脑 Agent 状态与队列",
  start_motor: "启动连续执行",
  add_goal: "向小脑追加子目标",
  reset_goal: "重设小脑当前目标",
  clear_goal: "清理小脑目标队列",
  update_goal: "更新连续执行目标",
  pause_motor: "暂停或恢复连续执行",
  stop_motor: "停止连续执行",
  cerebellum_analyze: "并发只读小脑语义分析",
  perform_action: "执行预设语义动作",
  ui_click: "点击游戏控件",
  ui_type_text: "输入游戏文字",
  ui_tap_key: "按游戏键位",
  ui_hold_keys: "持续按住游戏键位",
  ui_scroll: "滚动游戏面板",
  ui_sequence: "执行有界游戏动作序列",
};

const gameDefinitions: ToolDefinition[] = GAME_TOOLS.map(({ name, description, required, properties, readOnly }) => ({
  name,
  operation: name,
  title: GAME_TITLES[name],
  description,
  schema: Object.fromEntries(Object.entries(properties).map(([key, property]) => {
    const field = z.fromJSONSchema(property);
    return [key, required.includes(key) ? field : field.optional()];
  })),
  annotations: readOnly ? READ_ONLY : { ...MUTATING, destructiveHint: true },
  validate: (args) => validateGameTool(name, args),
}));

export const TOOL_DEFINITIONS: ToolDefinition[] = [
  {
    name: "list_rpc",
    operation: "list_rpc",
    title: "列出可用控制 RPC",
    description: "返回控制服务当前暴露的全部 RPC 操作名称、分类、读写属性、推荐超时和参数契约。只读。",
    schema: {
      category: z.string().min(1).max(32).optional(),
      read_only: z.boolean().optional(),
      search: z.string().min(1).max(100).optional(),
    },
    annotations: READ_ONLY,
  },
  {
    name: "diag_snapshot",
    operation: "diag_snapshot",
    title: "读取工作台诊断快照",
    description: "一次读取窗口完整性级别、OBS 实时采集、Pi 状态、输入租约、世界版本和最近 20 条脱敏日志。",
    schema: {},
    annotations: READ_ONLY,
  },
  {
    name: "list_windows",
    operation: "list_windows",
    title: "列出游戏窗口",
    description: "扫描已安装预设对应的游戏窗口，返回 PID、启动时间、HWND 与标题。省略预设时返回全部预设的扫描结果；多候选窗口由调用方确认。",
    schema: {
      extension_id: extensionId.optional(),
      profile_id: profileId.optional(),
    },
    annotations: { ...READ_ONLY, openWorldHint: true },
  },
  {
    name: "attach_window",
    operation: "attach_window",
    title: "附加游戏窗口",
    description: "把指定游戏窗口绑定到当前会话。必须同时提供扩展与预设标识以及匹配的 HWND；切换目标会作废旧授权与推理历史。",
    schema: {
      extension_id: extensionId,
      profile_id: profileId,
      hwnd: z.coerce.number().int().positive().describe("目标窗口句柄"),
    },
    annotations: { ...MUTATING, idempotentHint: true },
  },
  {
    name: "focus_game",
    operation: "focus_game",
    title: "聚焦当前绑定的游戏窗口",
    description: "在外部执行已开启且当前会话已委托托管时请求聚焦，返回 Windows 是否切换成功。",
    schema: { session_id: sessionId },
    annotations: { ...MUTATING, idempotentHint: true },
  },
  {
    name: "launch_game",
    operation: "launch_game",
    title: "启动游戏",
    description: "按预设启动游戏。Steam 预设使用 steam_app_id；否则必须提供与预设可执行文件匹配的本地路径。启动后仍需附加窗口并等待玩家授权。",
    schema: {
      extension_id: extensionId,
      profile_id: profileId,
      path: z.string().min(1).max(4096).optional().describe("游戏可执行文件绝对路径；Steam 预设无需提供"),
    },
    annotations: { ...MUTATING, openWorldHint: true },
  },
  {
    name: "list_presets",
    operation: "list_presets",
    title: "列出预设库",
    description: "返回内置与已导入的轻量扩展、游戏预设及校验错误。只读，不改变当前选择。",
    schema: {},
    annotations: READ_ONLY,
  },
  {
    name: "import_extension",
    operation: "import_extension",
    title: "导入轻量扩展",
    description: "导入经过同一校验器的声明式扩展 JSON。版本冲突、标识不匹配或内容变化都会被拒绝，无需重新构建应用。",
    schema: {
      path: z.string().min(1).max(4096).describe("扩展 JSON 文件路径"),
    },
    annotations: { ...MUTATING, idempotentHint: true },
  },
  {
    name: "select_preset",
    operation: "select_preset",
    title: "选择游戏预设",
    description: "为当前会话锁定扩展与预设。切换会立即撤销旧授权、拒绝迟到推理，并要求玩家重新授权。",
    schema: {
      extension_id: extensionId,
      profile_id: profileId,
    },
    annotations: { ...MUTATING, idempotentHint: true },
  },
  {
    name: "model_health",
    operation: "model_health",
    title: "检查 Lumine 2 健康与延迟",
    description: "查询本机、局域网或远端 HTTPS Lumine 2 推理服务的 /health，返回健康状态、端点类型与 RTT 往返耗时（ms）。",
    schema: {
      endpoint: z.string().min(1).max(4096).optional().describe("本机、局域网或远端 HTTP(S) 端点，例如 http://127.0.0.1:8000 或 https://gpu.example.com"),
    },
    annotations: { ...READ_ONLY, openWorldHint: true },
  },
  {
    name: "verify_shards",
    operation: "verify_shards",
    title: "校验模型分片",
    description: "对模型目录的全部分片计算 SHA-256，并返回每个分片的真实校验结果与耗时。只读。",
    schema: {
      model_dir: modelDir,
      manifest,
    },
    annotations: READ_ONLY,
  },
  {
    name: "repair_shard",
    operation: "repair_shard",
    title: "修复模型分片",
    description: "仅修复校验清单中不匹配的分片，下载后再次校验 SHA-256。停止仅作用于本产品托管的模型服务。",
    schema: {
      model_dir: modelDir,
      manifest,
      shard: z.string().min(1).max(100).optional().describe("可选：只修复指定分片；省略时修复全部不匹配分片"),
    },
    annotations: { ...MUTATING, destructiveHint: true },
  },
  {
    name: "control_server",
    operation: "control_server",
    title: "启停或切换模型服务",
    description: "启动、停止或切换重启仅由本产品托管的 Lumine 2 WSL 服务。支持传入模型目录与启动参数（未提供时沿用已保存配置）；外部服务不会被停止。",
    schema: {
      action: z.enum(["start", "stop", "restart"]).describe("start 启动，stop 停止，restart 切换并重启"),
      model_dir: z.string().min(1).max(4096).optional().describe("启动或切换时的模型目录（省略时使用已保存默认目录）"),
      launch_options: launchOptionsSchema,
    },
    annotations: { ...MUTATING, destructiveHint: true, openWorldHint: true },
  },
  {
    name: "model_config",
    operation: "model_config",
    title: "读写推理 API 与部署配置",
    description: "读取或更新推理 API 档案和当前档案，或单独更新本机模型、SSH 隧道与启动参数。不传参数时只读取配置。",
    schema: {
      backend: z.enum(["local", "remote"]).optional().describe("执行位置：local（本机 WSL2）或 remote（远端 GPU）"),
      active_model_dir: z.string().max(4096).optional().describe("当前选中的本地模型目录"),
      saved_models: z.array(savedModelSchema).max(24).optional().describe("已保存的本地模型目录列表"),
      saved_remotes: z.array(savedRemoteSchema).max(24).optional().describe("已保存的远端 GPU 档案列表"),
      endpoint: z.string().min(1).max(4096).optional().describe("本机、局域网或远端 HTTP(S) 端点"),
      ssh_config: sshConfigSchema,
      api_token: z.string().max(4096).optional().describe("可选远端 Bearer 令牌（传空串清除，仅存本机不回显）"),
      inference_api: inferenceApiSchema.partial({ id: true }).optional().describe("新增并选中指定档案，或修改当前档案"),
      api_profiles: z.array(inferenceApiSchema).min(1).max(24).optional().describe("替换推理 API 档案列表"),
      active_api_profile: z.string().min(1).max(64).optional().describe("选择已保存的推理 API 档案"),
      launch_options: launchOptionsSchema,
    },
    annotations: { ...MUTATING, idempotentHint: true, openWorldHint: false },
  },
  {
    name: "control_tunnel",
    operation: "control_tunnel",
    title: "管理远端 GPU SSH 隧道",
    description: "建立、断开或查询由工作台托管的 OpenSSH 本地端口转发隧道（如 AutoDL / Vast.ai / 远端 Linux GPU），建立后自动切换推理端点。",
    schema: {
      action: z.enum(["start", "stop", "status"]).describe("start 建立隧道，stop 断开隧道，status 查询状态"),
      ssh: sshConfigSchema,
    },
    annotations: { ...MUTATING, destructiveHint: true, openWorldHint: true },
  },
  {
    name: "list_planner_models",
    operation: "planner_models",
    title: "列出可用 Pi 规划模型",
    description: "返回本机 Pi SDK 已认证可用的模型目录（含视觉与思考能力标记）与当前配置。只读，不含任何凭据。",
    schema: {},
    annotations: READ_ONLY,
  },
  {
    name: "planner_config",
    operation: "planner_config",
    title: "读写 Pi 规划配置",
    description: "不传参数时读取当前配置；传入部分字段保存并返回配置快照。fast 为 null 时清除快脑配置，slow 指定慢脑配置。",
    schema: {
      ...plannerFields,
      fast: plannerRole.nullable().optional(),
      slow: plannerRole.optional(),
    },
    annotations: { ...MUTATING, idempotentHint: true, openWorldHint: false },
  },
  {
    name: "set_autonomy",
    operation: "set_autonomy",
    title: "设置自主权限挡位",
    description: "切换当前自主挡位，可同时修改外部执行开关。Control 校验会话和原生输入权限。",
    schema: { mode: z.enum(["advise", "approve", "delegate"]), allow_external: allowExternal.optional() },
    annotations: { ...MUTATING, destructiveHint: true },
  },
  {
    name: "set_external_access",
    operation: "set_external_access",
    title: "设置外部执行开关",
    description: "开启或关闭外部 CLI 和 MCP 的执行权限。关闭时可撤销在途外部输入。",
    schema: { allow_external: allowExternal },
    annotations: { ...MUTATING, destructiveHint: true },
  },
  {
    name: "set_auto_focus",
    operation: "set_auto_focus",
    title: "设置托管自动聚焦",
    description: "保存委托托管时是否自动请求将绑定窗口切到前台。默认开启。",
    schema: { auto_focus: z.boolean() },
    annotations: { ...MUTATING, idempotentHint: true },
  },
  {
    name: "set_bypass_permissions",
    operation: "set_bypass_permissions",
    title: "设置 Bypass 自动授权",
    description: "开启或关闭 Bypass 自动委托授权。开启后绑定窗口或委派目标时自动进入委托托管并允许外部执行；玩家按 Ctrl+F12 急停仍优先。",
    schema: { bypass: z.boolean().describe("是否开启 Bypass 自动委托授权") },
    annotations: { ...MUTATING, destructiveHint: true },
  },
  {
    name: "claim_delegate",
    operation: "claim_delegate",
    title: "主动获取委托托管权限",
    description: "在 Bypass 开启且未触发玩家急停时，为当前会话主动获取或恢复委托托管权限；Bypass 关闭时返回 403。",
    schema: { session_id: sessionId },
    annotations: { ...MUTATING, idempotentHint: true },
  },
  {
    name: "focus_pause",
    operation: "focus_pause",
    title: "暂停当前输入",
    description: "暂停当前输入并释放 Studio 持有的键鼠。",
    schema: {},
    annotations: { ...MUTATING, destructiveHint: true },
  },
  {
    name: "resume",
    operation: "resume",
    title: "授予委托托管",
    description: "为当前会话请求委托托管，可同时修改外部执行开关。输入仍须满足原生授权与焦点检查。",
    schema: { allow_external: allowExternal.optional() },
    annotations: { ...MUTATING, destructiveHint: true },
  },
  {
    name: "resolve_approval",
    operation: "resolve_approval",
    title: "处理当前审批",
    description: "批准或拒绝指定审批。Control 检查审批仍属于当前会话且尚未失效。",
    schema: { id: z.string().trim().min(1).max(200), approved: z.boolean() },
    annotations: { ...MUTATING, destructiveHint: true },
  },
  {
    name: "test_single_frame",
    operation: "test_single_frame",
    title: "单帧推理测试",
    description: "用当前附加窗口的最新画面调用一次真实 Lumine 2 推理，记录请求、原始输出与耗时。仅诊断，不发送键鼠。",
    schema: {
      session_id: sessionId,
    },
    annotations: { ...MUTATING, openWorldHint: true },
  },
  {
    name: "observe_game",
    operation: "observe_game",
    title: "观察游戏画面",
    description: "返回当前会话最新的游戏画面、单调时间与画面引用。只读；观察后才能据新画面判断进展。",
    schema: {
      session_id: sessionId,
    },
    annotations: READ_ONLY,
  },
  {
    name: "execute_subgoal",
    operation: "execute_subgoal",
    title: "执行多步子目标",
    description: "由 Lumine 2 根据连续游戏画面执行有界子目标并返回执行后画面。当前会话须已获得委托权限，且外部执行已开启。拒绝时保持零键鼠。",
    schema: {
      instruction: z.string().min(1).max(2000).describe("可根据游戏画面验证的子目标"),
      session_id: sessionId,
      max_steps: z.number().int().min(1).max(40).optional(),
      max_seconds: z.number().min(1).max(25).optional(),
      thinking_mode: z.enum(["adaptive", "instant"]).optional(),
      reset: z.boolean().optional().describe("在执行前重置 SASH 上下文"),
    },
    annotations: { ...MUTATING, destructiveHint: true, idempotentHint: false },
  },
  {
    name: "stop_execution",
    operation: "stop_execution",
    title: "停止并释放输入",
    description: "撤销当前授权、作废在途请求并释放本产品持有的全部键鼠。记录停止原因。",
    schema: {
      session_id: sessionId,
      reason,
    },
    annotations: { ...MUTATING, destructiveHint: true, idempotentHint: true },
  },
  {
    name: "request_handoff",
    operation: "request_handoff",
    title: "请求玩家接管",
    description: "把控制权交还玩家并记录原因，立即释放本产品持有的键鼠。",
    schema: {
      session_id: sessionId,
      reason,
    },
    annotations: { ...MUTATING, destructiveHint: true, idempotentHint: true },
  },
  {
    name: "delegate_goal",
    operation: "delegate_goal",
    title: "委托内置 Pi",
    description: "把长时游戏目标委托给内置 Pi。外部执行须已开启，会话须使用审批执行或有效的委托托管授权。",
    schema: {
      text: z.string().min(1).max(16000).describe("要委托给内置 Pi 的中文目标"),
      session_id: sessionId,
      run_id: runId,
      thread_id: z.string().min(1).max(150).optional().describe("可选：沿用指定对话线程"),
    },
    annotations: { ...MUTATING, openWorldHint: true },
  },
  {
    name: "get_goal_status",
    operation: "get_goal_status",
    title: "查询目标状态",
    description: "读取内置 Pi 当前或指定运行的阶段、最近工具、审批与交接状态。只读。",
    schema: {
      run_id: runId,
    },
    annotations: READ_ONLY,
  },
  {
    name: "abort_goal",
    operation: "abort_goal",
    title: "中止 Pi 目标",
    description: "中止内置 Pi 当前或指定运行，并作废其迟到工具调用；执行端授权同时撤销。",
    schema: {
      run_id: runId,
    },
    annotations: { ...MUTATING, destructiveHint: true, idempotentHint: true },
  },
  { name: "list_goals", operation: "list_goals", title: "列出持久目标",
    description: "查询当前实例已保存的目标及核验检查点。", schema: {}, annotations: READ_ONLY },
  { name: "goal_status", operation: "goal_status", title: "查询持久目标",
    description: "按稳定 ID 读取生命周期、子目标及检查点。", schema: { goal_id: goalId }, annotations: READ_ONLY },
  { name: "resume_goal", operation: "resume_goal", title: "恢复持久目标",
    description: "在最新观察和当前委托授权下继续已暂停、中断或交接的目标。",
    schema: { goal_id: goalId, session_id: sessionId }, annotations: MUTATING },
  { name: "pause_goal", operation: "pause_goal", title: "暂停持久目标",
    description: "停止当前目标的后台任务并保留最后的核验进度。", schema: { goal_id: goalId }, annotations: MUTATING },
  { name: "cancel_goal", operation: "cancel_goal", title: "取消持久目标",
    description: "取消持久目标并回收其后台输入和计时器。", schema: { goal_id: goalId }, annotations: MUTATING },
  { name: "list_tasks", operation: "list_tasks", title: "列出后台任务",
    description: "查询当前 Control 实例内已登记的后台任务。",
    schema: { goal_id: goalId.optional(), session_id: sessionId, active: z.boolean().optional() }, annotations: READ_ONLY },
  { name: "task_status", operation: "task_status", title: "读取后台任务",
    description: "查询单个后台任务的运行状态和回执。", schema: { task_id: taskId }, annotations: READ_ONLY },
  { name: "cancel_task", operation: "cancel_task", title: "取消后台任务",
    description: "取消指定后台任务，并释放该任务持有的键鼠。", schema: { task_id: taskId }, annotations: MUTATING },
  {
    name: "list_sessions",
    operation: "list_sessions",
    title: "列出会话",
    description: "按最近修改顺序返回本地会话清单，含游戏、预设、目标窗口与结束原因。只读。",
    schema: {},
    annotations: READ_ONLY,
  },
  {
    name: "finish_session",
    operation: "finish_session",
    title: "结束当前游戏会话",
    description: "结束当前会话、撤销输入授权并收尾录像。传入会话标识时必须匹配当前会话。",
    schema: { session_id: sessionId },
    annotations: { ...MUTATING, destructiveHint: true },
  },
  {
    name: "get_decision_evidence",
    operation: "get_decision_evidence",
    title: "读取决策证据",
    description: "返回指定会话与请求的单调时间、输入帧、提示、原始输出、解析动作、逐切片发送结果与耗时。可按步号读取单步记录。只读，自动脱敏。",
    schema: {
      session_id: z.string().regex(/^[a-f0-9]{32}$/i).describe("会话标识"),
      request_id: z.string().min(1).max(150).describe("决策请求标识"),
      step: z.number().int().positive().optional().describe("执行步号，从 1 开始，省略时返回请求级证据"),
    },
    annotations: READ_ONLY,
  },
  {
    name: "session_replay",
    operation: "session_replay",
    title: "读取会话回放",
    description: "返回录音地址、首帧、时长、事件与决策时间索引。只读；媒体地址需要控制服务令牌才能访问。",
    schema: {
      session_id: z.string().regex(/^[a-f0-9]{32}$/i).describe("会话标识"),
    },
    annotations: READ_ONLY,
  },
  {
    name: "get_logs",
    operation: "get_logs",
    title: "读取工作台日志",
    description: "返回工作台持久化脱敏日志文件（studio.log）的最近记录与路径，支持按级别、模块与关键词过滤。只读。",
    schema: {
      limit: z.number().int().min(1).max(500).optional().describe("返回条数上限（1-500，默认 200）"),
      level: z.enum(["info", "warn", "error"]).optional().describe("可选：按日志级别过滤"),
      source: z.enum(["control", "model", "tunnel", "planner", "session", "rpc"]).optional().describe("可选：按来源模块过滤"),
      search: z.string().min(1).max(200).optional().describe("可选：按关键词模糊过滤"),
    },
    annotations: READ_ONLY,
  },
  {
    name: "clear_logs",
    operation: "clear_logs",
    title: "清空工作台日志",
    description: "清空本机持久化运行日志 studio.log。",
    schema: {},
    annotations: { ...MUTATING, destructiveHint: true, openWorldHint: false },
  },
  ...gameDefinitions,
];

export const TOOL_NAMES = TOOL_DEFINITIONS.map((definition) => definition.name);
