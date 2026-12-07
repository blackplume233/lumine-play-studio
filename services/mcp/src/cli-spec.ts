import { readFileSync } from "node:fs";
import { UsageError } from "./cli-args.js";
import type { RpcOperationSpec } from "./control.js";
import { isRecord } from "./json.js";
import { coerceParamValue, formatRpcDescription, parseJsonObject } from "./rpc-cli.js";
import { VERSION } from "./version.js";

export interface PositionalMapping {
  field: string;
  required?: boolean;
  greedy?: boolean;
  valueMap?: Record<string, unknown>;
}

export interface ShortcutSpec {
  key: string;
  tokens: string[];
  operation: string;
  summary: string;
  defaults?: Record<string, unknown>;
  positionals?: PositionalMapping[];
  flagMap?: Record<string, string>;
  nestedFlags?: Record<string, { target: string; rename?: Record<string, string> }>;
  splitPreset?: boolean;
  fileArg?: { flag: string; targetField?: string; expect?: "object" | "array" };
  clearFlag?: { flag: string; target: string; conflictsWithPrefix?: string };
}

export interface Invocation {
  operation: string;
  args: Record<string, unknown>;
}

const PRESET_FLAGS = { extension: "extension_id", profile: "profile_id" };
const LAUNCH_FLAG_GROUP = {
  target: "launch_options",
  rename: {
    mode: "mode", port: "port", "max-len": "max_len", "kv-cache-dtype": "kv_cache_dtype",
    "action-window-frames": "action_window_frames", "reasoning-history-rounds": "reasoning_history_rounds",
    "force-thinking-steps": "force_thinking_steps", "reasoning-temperature": "reasoning_temperature",
    "reasoning-top-p": "reasoning_top_p", "action-temperature": "action_temperature",
    "action-top-p": "action_top_p", "idle-reset-secs": "idle_reset_secs",
  },
};
const SSH_FLAG_GROUP = {
  target: "ssh",
  rename: {
    host: "host", "ssh-port": "ssh_port", user: "user",
    "remote-host": "remote_host", "remote-port": "remote_port",
    "local-port": "local_port", "identity-file": "identity_file",
  },
};
const NESTED_ONLY_FLAGS: Record<string, "integer" | "number" | "string"> = {
  port: "integer", "max-len": "integer", "action-window-frames": "integer",
  "reasoning-history-rounds": "integer", "force-thinking-steps": "integer",
  "idle-reset-secs": "integer", "ssh-port": "integer", "remote-port": "integer", "local-port": "integer",
  "reasoning-temperature": "number", "reasoning-top-p": "number",
  "action-temperature": "number", "action-top-p": "number",
};

const LAUNCH_SHORTCUT = (key: string, tokens: string[], action: "start" | "restart", summary: string): ShortcutSpec => ({
  key, tokens, operation: "control_server", summary, defaults: { action }, nestedFlags: LAUNCH_FLAG_GROUP ? { launch: LAUNCH_FLAG_GROUP } : undefined,
});

function shortcut(
  key: string,
  operation: string,
  summary: string,
  extra: Omit<ShortcutSpec, "key" | "tokens" | "operation" | "summary"> = {},
): ShortcutSpec {
  return { key, tokens: key.split(" "), operation, summary, ...extra };
}

/**
 * Pure declarative remote-control shortcuts from friendly CLI commands to Studio Control RPCs.
 * Validation, business rules, and execution live exclusively in Control (discovered via `list_rpc`).
 */
export const RPC_SHORTCUTS: ShortcutSpec[] = [
  shortcut("status", "state", "读取工作台当前完整状态快照"),
  shortcut("diag", "diag_snapshot", "读取运行诊断快照"),
  shortcut("observe", "observe_game", "获取最新游戏画面", { positionals: [{ field: "session_id" }] }),
  shortcut("focus", "focus_game", "将目标游戏切到前台", { positionals: [{ field: "session_id" }] }),
  shortcut("execute", "execute_subgoal", "执行有界战术子目标", { positionals: [{ field: "instruction", required: true, greedy: true }] }),
  shortcut("stop", "stop_execution", "停止执行并释放键鼠"),
  shortcut("handoff", "request_handoff", "交还控制权给玩家"),

  shortcut("window list", "list_windows", "扫描游戏窗口", { flagMap: PRESET_FLAGS, splitPreset: true }),
  shortcut("window attach", "attach_window", "附加窗口并开始会话", {
    positionals: [{ field: "hwnd", required: true }], flagMap: PRESET_FLAGS, splitPreset: true,
  }),
  shortcut("window focus", "focus_game", "将附加的游戏窗口切到前台"),
  shortcut("game launch", "launch_game", "按预设启动游戏", { flagMap: PRESET_FLAGS, splitPreset: true }),
  shortcut("game context", "get_game_context", "读取游戏交互上下文"),
  shortcut("game action", "perform_action", "执行预设语义动作", { positionals: [{ field: "action" }] }),
  shortcut("game click", "ui_click", "按比例坐标点击游戏界面"),
  shortcut("game type", "ui_type_text", "点击文本框并输入内容"),
  shortcut("game tap", "ui_tap_key", "按下单键或游戏选择项", { positionals: [{ field: "key" }] }),
  shortcut("game hold", "ui_hold_keys", "按住组合键指定毫秒"),
  shortcut("game scroll", "ui_scroll", "滚动游戏面板"),
  shortcut("game sequence", "ui_sequence", "执行有界动作序列", {
    fileArg: { flag: "steps-file", targetField: "steps", expect: "array" },
  }),

  shortcut("preset list", "list_presets", "列出已安装游戏预设"),
  shortcut("preset import", "import_extension", "导入本地轻量扩展", { positionals: [{ field: "path", required: true }] }),
  shortcut("preset select", "select_preset", "切换当前会话预设", { flagMap: PRESET_FLAGS, splitPreset: true }),

  shortcut("model health", "model_health", "检测当前推理接口连通性", { positionals: [{ field: "endpoint" }] }),
  shortcut("model verify", "verify_shards", "校验本地模型分片"),
  shortcut("model repair", "repair_shard", "修复单个本地模型分片", { positionals: [{ field: "shard" }] }),
  shortcut("model install", "model_job", "启动模型运行时安装任务", { defaults: { action: "install" } }),
  shortcut("model status", "model_job", "查询模型运行时任务状态", { defaults: { action: "status" } }),
  LAUNCH_SHORTCUT("model start", ["model", "start"], "start", "启动本地 Lumine 服务端"),
  LAUNCH_SHORTCUT("model restart", ["model", "restart"], "restart", "重启本地 Lumine 服务端"),
  shortcut("model stop", "control_server", "停止本地 Lumine 服务端", { defaults: { action: "stop" } }),
  shortcut("model config", "model_config", "读写执行模型与 API Profile 配置", {
    fileArg: { flag: "patch-file", expect: "object" },
    nestedFlags: {
      inference: { target: "inference_api", rename: { "api-profile": "id", protocol: "protocol", "thinking-mode": "thinking_mode", model: "model", "api-token": "api_token", label: "label" } },
    },
  }),
  shortcut("model tunnel start", "control_tunnel", "启动远端 GPU SSH 隧道", { defaults: { action: "start" }, nestedFlags: { ssh: SSH_FLAG_GROUP } }),
  shortcut("model tunnel stop", "control_tunnel", "关闭远端 GPU SSH 隧道", { defaults: { action: "stop" } }),
  shortcut("model tunnel status", "control_tunnel", "查询 SSH 隧道状态", { defaults: { action: "status" } }),
  shortcut("model test-frame", "test_single_frame", "执行零输入单帧诊断"),

  shortcut("motor start", "start_motor", "启动连续执行目标", { positionals: [{ field: "instruction", required: true, greedy: true }] }),
  shortcut("motor update", "update_goal", "更新连续执行目标", { positionals: [{ field: "instruction", required: true, greedy: true }] }),
  shortcut("motor pause", "pause_motor", "暂停连续执行", { defaults: { paused: true } }),
  shortcut("motor resume", "pause_motor", "恢复连续执行", { defaults: { paused: false } }),
  shortcut("motor stop", "stop_motor", "停止连续执行"),

  shortcut("access mode", "set_autonomy", "切换自主权挡位", { positionals: [{ field: "mode", required: true }] }),
  shortcut("access external", "set_external_access", "开关外部 CLI/MCP 执行权限", {
    positionals: [{ field: "allow_external", required: true, valueMap: { on: true, off: false } }],
  }),
  shortcut("access auto-focus", "set_auto_focus", "开关托管自动聚焦", {
    positionals: [{ field: "auto_focus", required: true, valueMap: { on: true, off: false } }],
  }),
  shortcut("access bypass", "set_bypass_permissions", "开关 Bypass 自动授权", {
    positionals: [{ field: "bypass", required: true, valueMap: { on: true, off: false } }],
  }),
  shortcut("access claim", "claim_delegate", "主动获取或恢复委托托管权限"),
  shortcut("access pause", "focus_pause", "暂停当前输入"),
  shortcut("access resume", "resume", "切回委托托管"),
  shortcut("approval resolve", "resolve_approval", "响应当前审批请求", {
    positionals: [{ field: "id", required: true }, { field: "approved", required: true }],
  }),

  shortcut("agent prompt", "delegate_goal", "向内置 Pi 下发玩家目标", { positionals: [{ field: "goal", required: true, greedy: true }] }),
  shortcut("agent status", "get_goal_status", "读取内置 Pi 运行状态", { positionals: [{ field: "run_id" }] }),
  shortcut("agent abort", "abort_goal", "中止内置 Pi 目标", { positionals: [{ field: "run_id" }] }),
  shortcut("agent models", "planner_models", "列出可用的 Pi 规划模型"),
  shortcut("agent config", "planner_config", "读写内置 Pi 规划配置", {
    flagMap: { thinking: "thinking_level" },
    nestedFlags: { fast: { target: "fast", rename: { "fast-provider": "provider", "fast-model": "model", "fast-thinking": "thinking_level", "fast-system-prompt": "system_prompt" } } },
    clearFlag: { flag: "clear-fast", target: "fast", conflictsWithPrefix: "fast-" },
  }),

  shortcut("goal list", "list_goals", "列出持久目标及检查点"),
  shortcut("goal status", "goal_status", "查询指定持久目标", { positionals: [{ field: "goal_id", required: true }] }),
  shortcut("goal resume", "resume_goal", "恢复执行持久目标", { positionals: [{ field: "goal_id", required: true }] }),
  shortcut("goal pause", "pause_goal", "暂停持久目标", { positionals: [{ field: "goal_id", required: true }] }),
  shortcut("goal cancel", "cancel_goal", "取消持久目标", { positionals: [{ field: "goal_id", required: true }] }),

  shortcut("task list", "list_tasks", "列出后台任务"),
  shortcut("task status", "task_status", "查询单个后台任务", { positionals: [{ field: "task_id", required: true }] }),
  shortcut("task cancel", "cancel_task", "取消指定后台任务", { positionals: [{ field: "task_id", required: true }] }),

  shortcut("session list", "list_sessions", "列出会话清单"),
  shortcut("session show", "session_replay", "查看会话回放摘要", { positionals: [{ field: "session_id", required: true }] }),
  shortcut("session replay", "session_replay", "读取会话回放索引", { positionals: [{ field: "session_id", required: true }] }),
  shortcut("session finish", "finish_session", "结束当前会话", { positionals: [{ field: "session_id" }] }),
  shortcut("session frame", "session_frame", "读取会话归档帧", {
    positionals: [{ field: "session_id", required: true }, { field: "frame_id", required: true }],
  }),
  shortcut("evidence inspect", "get_decision_evidence", "读取单次决策证据", {
    positionals: [{ field: "session_id", required: true }, { field: "request_id", required: true }],
  }),

  shortcut("logs tail", "get_logs", "查看持久化运行日志"),
  shortcut("logs clear", "clear_logs", "清空持久化运行日志"),
];

export function findCommand(tokens: string[]): { spec: ShortcutSpec; rest: string[] } | undefined {
  const sorted = [...RPC_SHORTCUTS].sort((a, b) => b.tokens.length - a.tokens.length);
  for (const spec of sorted) {
    if (spec.tokens.every((token, index) => tokens[index] === token)) {
      return { spec, rest: tokens.slice(spec.tokens.length) };
    }
  }
  return undefined;
}

export function groupCommands(group: string): ShortcutSpec[] {
  return RPC_SHORTCUTS.filter((spec) => spec.tokens[0] === group);
}

function readTokenValue(tokens: string[], index: number, flag: string): { value: string; next: number } {
  const token = tokens[index];
  const eq = token.indexOf("=");
  if (eq >= 0) {
    const value = token.slice(eq + 1);
    if (!value) throw new UsageError(`选项 --${flag} 需要非空值`);
    return { value, next: index + 1 };
  }
  const value = tokens[index + 1];
  if (value === undefined || value.startsWith("--")) throw new UsageError(`选项 --${flag} 需要值`);
  return { value, next: index + 2 };
}

function inferLiteral(raw: string, expectedType?: string): unknown {
  if (expectedType) return coerceParamValue(raw, "arg", { type: expectedType, description: "" });
  if (raw === "true") return true;
  if (raw === "false") return false;
  if (/^-?\d+$/.test(raw) && Number.isSafeInteger(Number(raw))) return Number(raw);
  if (/^-?\d+\.\d+$/.test(raw) && Number.isFinite(Number(raw))) return Number(raw);
  if ((raw.startsWith("{") && raw.endsWith("}")) || (raw.startsWith("[") && raw.endsWith("]"))) {
    try { return JSON.parse(raw); } catch { /* Keep string if not JSON. */ }
  }
  return raw;
}

/**
 * Translate a declarative shortcut + raw CLI tokens into a Control `{ operation, args }` invocation,
 * using Control's live `list_rpc` parameter spec whenever available.
 */
export function buildShortcutInvocation(spec: ShortcutSpec, rawTokens: string[], rpcSpec?: RpcOperationSpec): Invocation {
  const rawFlags: Record<string, string> = {};
  const positionals: string[] = [];
  let literal = false;
  for (let i = 0; i < rawTokens.length;) {
    const token = rawTokens[i];
    if (literal) { positionals.push(token); i += 1; continue; }
    if (token === "--") { literal = true; i += 1; continue; }
    if (!token.startsWith("--")) { positionals.push(token); i += 1; continue; }
    const flag = token.slice(2).split("=", 1)[0];
    if (flag in rawFlags) throw new UsageError(`选项 --${flag} 重复`);
    const nextToken = rawTokens[i + 1];
    if (!token.includes("=") && (nextToken === undefined || nextToken.startsWith("--"))) {
      rawFlags[flag] = "true";
      i += 1;
      continue;
    }
    const read = readTokenValue(rawTokens, i, flag);
    rawFlags[flag] = read.value;
    i = read.next;
  }

  let args: Record<string, unknown> = { ...(spec.defaults ?? {}) };
  if (rawFlags.args !== undefined) Object.assign(args, parseJsonObject(rawFlags.args, "--args"));
  const fileFlag = spec.fileArg?.flag ?? "file";
  if (rawFlags[fileFlag] !== undefined) {
    const fileText = readFileSync(rawFlags[fileFlag], "utf8").replace(/^\uFEFF/, "");
    let parsed: unknown;
    try { parsed = JSON.parse(fileText); } catch (error) {
      throw new UsageError(`文件 ${rawFlags[fileFlag]} 不是有效的 JSON：${error instanceof Error ? error.message : String(error)}`);
    }
    if (spec.fileArg?.targetField) {
      if (spec.fileArg.expect === "array" && !Array.isArray(parsed)) throw new UsageError(`文件 ${rawFlags[fileFlag]} 必须是 JSON 数组`);
      args[spec.fileArg.targetField] = parsed;
    } else {
      if (!isRecord(parsed)) throw new UsageError(`文件 ${rawFlags[fileFlag]} 必须是 JSON 对象`);
      if (Object.keys(rawFlags).some((k) => k !== fileFlag && k !== "args")) {
        throw new UsageError(`--${fileFlag} 不能与其他参数混用`);
      }
      args = { ...args, ...parsed };
    }
  }

  const clearConf = spec.clearFlag;
  if (clearConf && rawFlags[clearConf.flag] !== undefined) {
    if (rawFlags[clearConf.flag] === "true") {
      if (clearConf.conflictsWithPrefix && Object.keys(rawFlags).some((k) => k.startsWith(clearConf.conflictsWithPrefix!))) {
        throw new UsageError(`--${clearConf.flag} 与具体覆盖参数不能同时使用`);
      }
      args[clearConf.target] = null;
    } else if (rawFlags[clearConf.flag] !== "false") {
      throw new UsageError(`--${clearConf.flag} 只能是 true 或 false`);
    }
  }

  for (const [flag, raw] of Object.entries(rawFlags)) {
    if (flag === "args" || flag === fileFlag || flag === clearConf?.flag) continue;
    if (spec.splitPreset && flag === "preset") {
      const parts = raw.split("/");
      if (parts.length !== 2 || !parts[0] || !parts[1]) throw new UsageError("--preset 格式应为 <扩展>/<预设>");
      args.extension_id = parts[0];
      args.profile_id = parts[1];
      continue;
    }
    let handledNested = false;
    for (const group of Object.values(spec.nestedFlags ?? {})) {
      if (flag in (group.rename ?? {})) {
        const subKey = group.rename![flag];
        const bucket = isRecord(args[group.target]) ? (args[group.target] as Record<string, unknown>) : {};
        bucket[subKey] = inferLiteral(raw, NESTED_ONLY_FLAGS[flag]);
        args[group.target] = bucket;
        handledNested = true;
        break;
      }
    }
    if (handledNested) continue;
    const mapped = spec.flagMap?.[flag] ?? flag.replaceAll("-", "_");
    const schema = rpcSpec?.params?.[mapped];
    if (rpcSpec && !(mapped in rpcSpec.params)) {
      throw new UsageError(`RPC ${spec.operation} 不支持参数 --${flag}`);
    }
    args[mapped] = schema ? coerceParamValue(raw, mapped, schema) : inferLiteral(raw);
  }

  const mappings = spec.positionals ?? [];
  if (positionals.length && !mappings.length) {
    throw new UsageError(`${spec.key} 不接受位置参数`);
  }
  if (mappings.length === 1 && mappings[0].greedy) {
    if (positionals.length) args[mappings[0].field] = positionals.join(" ");
  } else {
    if (positionals.length > mappings.length) throw new UsageError(`${spec.key} 位置参数过多`);
    for (let i = 0; i < positionals.length; i += 1) {
      const map = mappings[i];
      const raw = positionals[i];
      if (map.valueMap && raw in map.valueMap) {
        args[map.field] = map.valueMap[raw];
      } else {
        const schema = rpcSpec?.params?.[map.field];
        args[map.field] = schema ? coerceParamValue(raw, map.field, schema) : inferLiteral(raw);
      }
    }
  }

  for (const map of mappings) {
    if (map.required && args[map.field] === undefined) {
      throw new UsageError(`${spec.key} 缺少参数 ${map.field}`);
    }
  }
  if (rpcSpec) {
    for (const [name, schema] of Object.entries(rpcSpec.params)) {
      if (schema.required && args[name] === undefined) {
        throw new UsageError(`RPC ${spec.operation} 缺少必填参数 --${name}`);
      }
    }
  }
  return { operation: spec.operation, args };
}

export function topHelp(): string {
  const lines = [
    `Lumine Play Studio 命令行遥控器 ${VERSION}`,
    "",
    "用法：lumine-cli rpc list | lumine-cli <operation> [--<param> <value> | --args '<json>'] [--json]",
    "",
    "动态 RPC 入口（直接与 Studio Control 交互，参数与超时由服务端 list_rpc 实时提供）：",
    "  rpc list              列出 Studio Control 暴露的全部 RPC",
    "  rpc describe <op>     查看指定 RPC 的实时参数契约",
    "  rpc call <op> [...]   按参数或 --args/--file 调用任意 RPC",
    "  <operation> [...]     直接按 RPC 名称调用",
    "",
    "快捷别名（直接映射并转发至对应 Control RPC）：",
  ];
  for (const s of RPC_SHORTCUTS) {
    lines.push(`  ${s.key.padEnd(22)} -> ${s.operation.padEnd(24)} ${s.summary}`);
  }
  lines.push(
    "",
    "全局选项：--json --url <url> --token <token> --lock <path> --timeout <ms> --help --version",
  );
  return lines.join("\n");
}

export function commandHelp(spec: ShortcutSpec, rpcSpec?: RpcOperationSpec): string {
  const header = [
    `lumine-cli ${spec.key} -> Studio RPC: ${spec.operation}`,
    "",
    spec.summary,
  ];
  if (rpcSpec) {
    return `${header.join("\n")}\n\n${formatRpcDescription(rpcSpec)}`;
  }
  return `${header.join("\n")}\n\n提示：连接到 Studio 后执行 lumine-cli rpc describe ${spec.operation} 可查看完整参数契约。`;
}

export function groupHelp(group: string): string {
  const specs = groupCommands(group);
  const lines = [`lumine-cli ${group}`, "", "可用快捷别名："];
  for (const spec of specs) lines.push(`  ${spec.key.padEnd(22)} -> ${spec.operation.padEnd(24)} ${spec.summary}`);
  return lines.join("\n");
}
