import { readFileSync } from "node:fs";
import { UsageError, optionLine, type OptionSpec } from "./cli-args.js";
import { validateGameTool } from "./game-tools.mjs";
import { isRecord } from "./json.js";
import { VERSION } from "./version.js";

export interface PositionalSpec {
  name: string;
  description: string;
  required?: boolean;
}

export interface BuildInput {
  options: Record<string, string>;
  positionals: string[];
}

export interface Invocation {
  operation: string;
  args: Record<string, unknown>;
}

export interface CommandSpec {
  key: string;
  tokens: string[];
  summary: string;
  usage: string;
  options: OptionSpec[];
  positionals: PositionalSpec[];
  build: (input: BuildInput) => Invocation;
  format: (result: unknown) => string;
}

const PRESET_OPTIONS: OptionSpec[] = [
  { name: "extension", placeholder: "<id>", description: "扩展标识" },
  { name: "profile", placeholder: "<id>", description: "预设标识" },
  { name: "preset", placeholder: "<扩展>/<预设>", description: "同时指定扩展与预设" },
];

const SESSION_OPTION: OptionSpec = {
  name: "session-id",
  placeholder: "<id>",
  description: "会话标识（32 位十六进制）",
};

const EXPECTED_EPOCH_OPTION: OptionSpec = {
  name: "expected-epoch", placeholder: "<n>", description: "观察时的 runtime.world_epoch",
};
const ALLOW_EXTERNAL_OPTION: OptionSpec = {
  name: "allow-external", placeholder: "<true|false>", description: "允许外部执行",
};
const PLANNER_FIELDS = [
  { name: "provider", field: "provider", limit: 120, placeholder: "<id>", description: "Pi 模型提供方" },
  { name: "model", field: "model", limit: 220, placeholder: "<id>", description: "Pi 模型标识" },
  { name: "thinking", field: "thinking_level", limit: 7, placeholder: "<off|minimal|low|medium|high|xhigh>", description: "Pi 思考档位" },
  { name: "system-prompt", field: "system_prompt", limit: 8000, placeholder: "<text>", description: "Pi 系统提示" },
] as const;
const PLANNER_THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh"];

// Keep the file input restricted to the fields accepted by Control's model_config.
const MODEL_CONFIG_FIELDS: Record<string, true> = {
  backend: true, active_model_dir: true, saved_models: true, saved_remotes: true, launch_options: true,
  ssh_config: true, endpoint: true, api_token: true, inference_api: true, api_profiles: true, active_api_profile: true,
};

const LAUNCH_OPTIONS: OptionSpec[] = [
  { name: "mode", placeholder: "<reasoning|instant>", description: "启动模式（reasoning / instant）" },
  { name: "port", placeholder: "<端口>", description: "服务端口（1024-65535）" },
  { name: "max-len", placeholder: "<tokens>", description: "KV 缓存最大长度（8192-131072）" },
  { name: "kv-cache-dtype", placeholder: "<fp8|bf16>", description: "KV 缓存数据类型" },
  { name: "action-window-frames", placeholder: "<帧数>", description: "动作窗口保留帧数（15-300）" },
  { name: "reasoning-history-rounds", placeholder: "<轮数>", description: "思考历史保留轮数（0-64）" },
  { name: "force-thinking-steps", placeholder: "<步数>", description: "强制思考步数（-1 禁用）" },
  { name: "reasoning-temperature", placeholder: "<数值>", description: "思考采样温度" },
  { name: "reasoning-top-p", placeholder: "<数值>", description: "思考 top-p" },
  { name: "action-temperature", placeholder: "<数值>", description: "动作采样温度" },
  { name: "action-top-p", placeholder: "<数值>", description: "动作 top-p" },
  { name: "idle-reset-secs", placeholder: "<秒数>", description: "空闲重置秒数" },
];

function parseIntOpt(value: string | undefined, name: string): number | undefined {
  if (value === undefined) return undefined;
  if (!/^-?\d+$/.test(value)) throw new UsageError(`--${name} 必须是整数`);
  return Number(value);
}

function parseFloatOpt(value: string | undefined, name: string): number | undefined {
  if (value === undefined) return undefined;
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) throw new UsageError(`--${name} 必须是有效数值`);
  return parsed;
}

function parseThinkingMode(value: string): "adaptive" | "instant" {
  if (value === "adaptive" || value === "instant") return value;
  throw new UsageError("--thinking-mode 只能是 adaptive 或 instant");
}

function parseBoolean(value: string | undefined, name: string): boolean {
  if (value === "true") return true;
  if (value === "false") return false;
  throw new UsageError(`${name} 只能是 true 或 false`);
}

function readJsonOption(path: string | undefined, name: string): unknown {
  if (!path) throw new UsageError(`需要 --${name} <json>`);
  try {
    return JSON.parse(readFileSync(path, "utf8").replace(/^\uFEFF/, ""));
  } catch {
    throw new UsageError(`无法读取或解析 --${name} 指定的 JSON 文件`);
  }
}

function plannerPatch(options: BuildInput["options"], prefix: string): Record<string, string> {
  const patch: Record<string, string> = {};
  for (const { name, field, limit } of PLANNER_FIELDS) {
    const raw = options[`${prefix}${name}`];
    const value = field === "system_prompt" ? raw : raw?.trim();
    if (value === undefined) continue;
    if (field === "thinking_level" && !PLANNER_THINKING_LEVELS.includes(value)) {
      throw new UsageError(`--${prefix}${name} 只能是 off、minimal、low、medium、high 或 xhigh`);
    }
    if ((field === "provider" || field === "model") && !value.trim()) {
      throw new UsageError(`--${prefix}${name} 不能为空`);
    }
    if (value.length > limit) throw new UsageError(`--${prefix}${name} 最多 ${limit} 个字符`);
    patch[field] = value;
  }
  return patch;
}

function gameInvocation(operation: string, args: Record<string, unknown>): Invocation {
  try {
    return { operation, args: validateGameTool(operation, args) };
  } catch (error) {
    if (!(error instanceof TypeError)) throw error;
    throw new UsageError(error.message);
  }
}

function externalArgs(ctx: BuildInput): Record<string, boolean> {
  const value = ctx.options["allow-external"];
  return value === undefined ? {} : { allow_external: parseBoolean(value, "--allow-external") };
}

function motorGoalCommand(command: "start" | "update", operation: "start_motor" | "update_goal", summary: string): CommandSpec {
  const key = `motor ${command}`;
  const start = command === "start";
  return {
    key, tokens: ["motor", command], summary,
    usage: start
      ? "lumine-cli motor start <指令> [--expected-epoch <n>] [--thinking-mode adaptive|instant] [--session-id <id>]"
      : "lumine-cli motor update <指令> --expected-epoch <n> [--session-id <id>]",
    options: start
      ? [SESSION_OPTION, EXPECTED_EPOCH_OPTION, { name: "thinking-mode", placeholder: "<adaptive|instant>", description: "执行模型思考模式" }]
      : [SESSION_OPTION, EXPECTED_EPOCH_OPTION],
    positionals: [{ name: "instruction", description: "可通过画面验证的指令", required: true }],
    build(ctx) {
      const args: Record<string, unknown> = {
        ...sessionArgs(ctx),
        instruction: ctx.positionals.join(" "),
        expected_epoch: parseIntOpt(ctx.options["expected-epoch"], "expected-epoch"),
      };
      const mode = ctx.options["thinking-mode"];
      if (mode !== undefined) args.thinking_mode = parseThinkingMode(mode);
      return gameInvocation(operation, args);
    },
    format: formatJson,
  };
}

function motorPauseCommand(command: "pause" | "resume", summary: string): CommandSpec {
  const key = `motor ${command}`;
  return {
    key, tokens: ["motor", command], summary,
    usage: `lumine-cli ${key} [--session-id <id>]`,
    options: [SESSION_OPTION], positionals: [],
    build(ctx) {
      noArguments(ctx, key);
      return gameInvocation("pause_motor", { ...sessionArgs(ctx), paused: command === "pause" });
    },
    format: formatJson,
  };
}

const SSH_OPTIONS: OptionSpec[] = [
  { name: "host", placeholder: "<主机>", description: "远端 SSH 主机名或 IP" },
  { name: "ssh-port", placeholder: "<端口>", description: "SSH 端口（默认 22）" },
  { name: "user", placeholder: "<用户名>", description: "SSH 用户名（默认 root）" },
  { name: "remote-host", placeholder: "<地址>", description: "远端转发目标（默认 127.0.0.1）" },
  { name: "remote-port", placeholder: "<端口>", description: "远端模型端口（默认 8000）" },
  { name: "local-port", placeholder: "<端口>", description: "本地映射端口（默认 8000）" },
  { name: "identity-file", placeholder: "<私钥>", description: "可选 SSH 私钥文件路径" },
];

function parseSshOptions(ctx: BuildInput): Record<string, unknown> | undefined {
  const out: Record<string, unknown> = {};
  if (ctx.options.host) out.host = ctx.options.host;
  if (ctx.options.user) out.user = ctx.options.user;
  if (ctx.options["remote-host"]) out.remote_host = ctx.options["remote-host"];
  if (ctx.options["identity-file"]) out.identity_file = ctx.options["identity-file"];
  const ints: Array<[string, string]> = [
    ["ssh-port", "ssh_port"],
    ["remote-port", "remote_port"],
    ["local-port", "local_port"],
  ];
  for (const [flag, key] of ints) {
    const parsed = parseIntOpt(ctx.options[flag], flag);
    if (parsed !== undefined) out[key] = parsed;
  }
  return Object.keys(out).length ? out : undefined;
}

function parseLaunchOptions(ctx: BuildInput): Record<string, unknown> | undefined {
  const out: Record<string, unknown> = {};
  if (ctx.options.mode) out.mode = ctx.options.mode;
  if (ctx.options["kv-cache-dtype"]) out.kv_cache_dtype = ctx.options["kv-cache-dtype"];
  const ints: Array<[string, string]> = [
    ["port", "port"],
    ["max-len", "max_len"],
    ["action-window-frames", "action_window_frames"],
    ["reasoning-history-rounds", "reasoning_history_rounds"],
    ["force-thinking-steps", "force_thinking_steps"],
    ["idle-reset-secs", "idle_reset_secs"],
  ];
  for (const [flag, key] of ints) {
    const parsed = parseIntOpt(ctx.options[flag], flag);
    if (parsed !== undefined) out[key] = parsed;
  }
  const floats: Array<[string, string]> = [
    ["reasoning-temperature", "reasoning_temperature"],
    ["reasoning-top-p", "reasoning_top_p"],
    ["action-temperature", "action_temperature"],
    ["action-top-p", "action_top_p"],
  ];
  for (const [flag, key] of floats) {
    const parsed = parseFloatOpt(ctx.options[flag], flag);
    if (parsed !== undefined) out[key] = parsed;
  }
  return Object.keys(out).length ? out : undefined;
}

const SESSION_ID = /^[a-f0-9]{32}$/i;
const TASK_ID = /^(?:[a-f0-9]{32}|[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})$/i;

function lifecycleCommand(group: 'goal' | 'task', command: string, operation: string, summary: string): CommandSpec {
  const key = `${group} ${command}`;
  const idName = `${group}-id`;
  const needsSession = operation === 'resume_goal';
  return {
    key, tokens: [group, command], summary,
    usage: `lumine-cli ${key} <${idName}>${needsSession ? ' [--session-id <id>]' : ''}`,
    options: needsSession ? [SESSION_OPTION] : [],
    positionals: [{ name: idName, description: group === 'goal' ? '持久目标标识' : '后台任务标识', required: true }],
    build(ctx) {
      const [id] = ctx.positionals;
      if (ctx.positionals.length !== 1 || !(group === 'goal' ? SESSION_ID : TASK_ID).test(id)) {
        throw new UsageError(`${key} 需要一个有效的 ${idName}`);
      }
      return { operation, args: { [`${group}_id`]: id, ...(needsSession ? sessionArgs(ctx) : {}) } };
    },
    format: formatJson,
  };
}

function noArguments(ctx: BuildInput, key: string): void {
  if (ctx.positionals.length) throw new UsageError(`${key} 不接受位置参数`);
}

function presetArgs(ctx: BuildInput, required: boolean): Record<string, string> {
  let extension = ctx.options.extension;
  let profile = ctx.options.profile;
  if (ctx.options.preset) {
    if (extension || profile) throw new UsageError("--preset 不能与 --extension/--profile 同时使用");
    const parts = ctx.options.preset.split("/");
    if (parts.length !== 2 || !parts[0] || !parts[1]) {
      throw new UsageError("--preset 必须是 <扩展标识>/<预设标识>");
    }
    extension = parts[0];
    profile = parts[1];
  }
  if (Boolean(extension) !== Boolean(profile)) {
    throw new UsageError("必须同时提供 --extension 与 --profile，或使用 --preset");
  }
  if (!extension || !profile) {
    if (required) throw new UsageError("必须提供 --preset，或同时提供 --extension 与 --profile");
    return {};
  }
  return { extension_id: extension, profile_id: profile };
}

function sessionArgs(ctx: BuildInput): Record<string, string> {
  const value = ctx.options["session-id"];
  if (!value) return {};
  if (!SESSION_ID.test(value)) throw new UsageError("--session-id 必须是 32 位十六进制会话标识");
  return { session_id: value };
}

function formatJson(value: unknown): string {
  return JSON.stringify(value, null, 2);
}

function display(value: unknown, fallback = ""): string {
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean" || typeof value === "bigint") return String(value);
  return fallback;
}

function formatPresets(result: unknown): string {
  const extensions = Array.isArray(result)
    ? result
    : isRecord(result) && Array.isArray(result.extensions)
      ? result.extensions
      : [];
  const errors = isRecord(result) && Array.isArray(result.errors) ? result.errors : [];
  const lines: string[] = [];
  for (const item of extensions) {
    if (!isRecord(item)) continue;
    const label = typeof item.label === "string" ? item.label : String(item.extension_id ?? "未命名扩展");
    const identity = [item.extension_id, item.version].filter((part) => typeof part === "string").join(" · ");
    lines.push(`${label}${identity ? `（${identity}）` : ""}`);
    const profiles = Array.isArray(item.profiles) ? item.profiles : [];
    for (const profile of profiles) {
      if (!isRecord(profile)) continue;
      lines.push(`  - ${display(profile.label, display(profile.profile_id, "未命名预设"))}  [${display(profile.profile_id)}]`);
    }
  }
  if (errors.length) {
    lines.push(`扩展错误 ${errors.length} 项：`);
    for (const error of errors) {
      if (isRecord(error)) lines.push(`  - ${display(error.file, "未知文件")}：${display(error.error, "未知错误")}`);
    }
  }
  return lines.length ? lines.join("\n") : "预设库为空";
}

function formatWindows(result: unknown): string {
  const rows = Array.isArray(result)
    ? result
    : isRecord(result) && Array.isArray(result.windows)
      ? result.windows
      : isRecord(result) && Array.isArray(result.results)
        ? result.results
        : [];
  if (!rows.length) return isRecord(result) ? formatJson(result) : "未找到匹配的游戏窗口";
  return rows.map((row) => {
    if (!isRecord(row)) return String(row);
    const title = display(row.title, display(row.name, "未命名窗口"));
    const hwnd = row.hwnd !== undefined ? `HWND ${display(row.hwnd)}` : "";
    const pid = row.pid !== undefined ? `PID ${display(row.pid)}` : "";
    const extra = [hwnd, pid].filter(Boolean).join(" · ");
    return `${title}${extra ? `（${extra}）` : ""}`;
  }).join("\n");
}

function formatSessions(result: unknown): string {
  const rows = Array.isArray(result)
    ? result
    : isRecord(result) && Array.isArray(result.sessions)
      ? result.sessions
      : [];
  if (!rows.length) return "暂无会话";
  return rows.map((row) => {
    if (!isRecord(row)) return String(row);
    const manifest: Record<string, unknown> = isRecord(row.manifest) ? row.manifest : {};
    const targetInfo = isRecord(manifest.target) ? manifest.target : undefined;
    const target = targetInfo && typeof targetInfo.title === "string" ? targetInfo.title : "";
    const preset = [manifest.extension_id, manifest.profile_id].filter((part) => typeof part === "string").join("/");
    return `${display(row.id, "未知会话")}${target ? ` · ${target}` : ""}${preset ? ` · ${preset}` : ""}`;
  }).join("\n");
}

function formatObservation(result: unknown): string {
  if (!isRecord(result)) return formatJson(result);
  const image = typeof result.image === "string" ? ` · JPEG ${Math.round(result.image.length * 3 / 4 / 1024)} KiB` : "";
  const lines = [
    `会话 ${display(result.session_id, "当前")} · ${typeof result.elapsed === "number" ? `${result.elapsed.toFixed(3)} 秒` : "时间未知"}${image}`,
  ];
  if (typeof result.title === "string") lines.push(`窗口：${result.title}`);
  if (typeof result.file === "string") lines.push(`画面：${result.file}`);
  return lines.join("\n");
}

function formatLogs(result: unknown): string {
  if (!isRecord(result)) return formatJson(result);
  const path = typeof result.path === "string" ? result.path : "";
  const entries = Array.isArray(result.entries) ? result.entries : [];
  const lines: string[] = [];
  if (path) lines.push(`日志文件：${path}（共 ${display(result.total, String(entries.length))} 条）`);
  if (!entries.length) {
    lines.push("暂无匹配的日志记录");
    return lines.join("\n");
  }
  for (const item of entries) {
    if (!isRecord(item)) continue;
    const rawTs = typeof item.ts === "string" ? item.ts : "";
    const time = rawTs.length >= 19 ? rawTs.slice(11, 19) : rawTs || "--:--:--";
    const level = display(item.level, "info").toUpperCase().padEnd(5);
    const source = display(item.source, "control");
    lines.push(`[${time}] [${level}] [${source}] ${display(item.message, "")}`);
  }
  return lines.join("\n");
}

function formatExecution(result: unknown): string {
  if (!isRecord(result)) return formatJson(result);
  const lines = [
    `请求 ${display(result.request_id, "未知")}${result.submission_session_id ? ` · 会话 ${display(result.submission_session_id)}` : ""}`,
    `输入发送：${result.input_sent === true ? "是" : "否（零键鼠）"}`,
  ];
  if (Array.isArray(result.slices)) lines.push(`动作切片：${result.slices.length}`);
  if (typeof result.steps_executed === "number") lines.push(`执行步数：${result.steps_executed}`);
  if (result.stop_reason) lines.push(`结束原因：${String(result.stop_reason)}`);
  if (result.after_frame_url) lines.push(`执行后画面：${String(result.after_frame_url)}`);
  if (typeof result.duration === "number") lines.push(`耗时：${result.duration} 秒`);
  if (result.error) lines.push(`错误：${String(result.error)}`);
  if (result.released === true) lines.push("已释放按键");
  return lines.join("\n");
}

function formatShards(result: unknown): string {
  const rows = Array.isArray(result)
    ? result
    : isRecord(result) && Array.isArray(result.shards)
      ? result.shards
      : [];
  if (!rows.length) return formatJson(result);
  return rows.map((row) => {
    if (!isRecord(row)) return String(row);
    const mark = row.verified === true ? "通过" : "不匹配";
    return `${display(row.file, "未知分片")}：${mark}${row.repaired === true ? "，已修复" : ""}`;
  }).join("\n");
}

export const COMMANDS: CommandSpec[] = [
  {
    key: "diag",
    tokens: ["diag"],
    summary: "读取工作台诊断快照",
    usage: "lumine-cli diag [--json]",
    options: [],
    positionals: [],
    build(ctx) {
      noArguments(ctx, "diag");
      return { operation: "diag_snapshot", args: {} };
    },
    format: formatJson,
  },
  {
    key: "window list",
    tokens: ["window", "list"],
    summary: "列出匹配的游戏窗口",
    usage: "lumine-cli window list [--extension <id> --profile <id> | --preset <扩展>/<预设>]",
    options: PRESET_OPTIONS,
    positionals: [],
    build(ctx) {
      noArguments(ctx, "window list");
      return { operation: "list_windows", args: presetArgs(ctx, false) };
    },
    format: formatWindows,
  },
  {
    key: "window attach",
    tokens: ["window", "attach"],
    summary: "把游戏窗口绑定到当前会话",
    usage: "lumine-cli window attach <hwnd> (--preset <扩展>/<预设> | --extension <id> --profile <id>)",
    options: [...PRESET_OPTIONS, { name: "hwnd", placeholder: "<句柄>", description: "窗口句柄" }],
    positionals: [{ name: "hwnd", description: "目标窗口句柄", required: true }],
    build(ctx) {
      if (ctx.positionals.length > 1) throw new UsageError("window attach 只接受一个 hwnd 参数");
      if (ctx.positionals[0] && ctx.options.hwnd) throw new UsageError("hwnd 只能提供一次");
      const raw = ctx.positionals[0] ?? ctx.options.hwnd;
      if (!raw) throw new UsageError("window attach 需要 hwnd");
      if (!/^\d+$/.test(raw) || Number(raw) <= 0) throw new UsageError("hwnd 必须是正整数");
      return {
        operation: "attach_window",
        args: { ...presetArgs(ctx, true), hwnd: Number(raw) },
      };
    },
    format: (result) => isRecord(result) && result.session_id
      ? `已附加 ${isRecord(result.target) ? display(result.target.title) : ""} · 会话 ${display(result.session_id)}`
      : formatJson(result),
  },
  {
    key: "window focus",
    tokens: ["window", "focus"],
    summary: "请求将当前绑定的游戏窗口切到前台",
    usage: "lumine-cli window focus [--session-id <id>]",
    options: [SESSION_OPTION],
    positionals: [],
    build(ctx) {
      noArguments(ctx, "window focus");
      return { operation: "focus_game", args: sessionArgs(ctx) };
    },
    format: formatJson,
  },
  {
    key: "game launch",
    tokens: ["game", "launch"],
    summary: "按预设启动游戏",
    usage: "lumine-cli game launch [可执行文件] (--preset <扩展>/<预设> | --extension <id> --profile <id>)",
    options: [...PRESET_OPTIONS, { name: "path", placeholder: "<exe>", description: "游戏可执行文件路径" }],
    positionals: [{ name: "path", description: "游戏可执行文件路径" }],
    build(ctx) {
      if (ctx.positionals.length > 1) throw new UsageError("game launch 只接受一个可执行文件参数");
      if (ctx.positionals[0] && ctx.options.path) throw new UsageError("游戏路径只能提供一次");
      const args: Record<string, unknown> = presetArgs(ctx, true);
      const path = ctx.positionals[0] ?? ctx.options.path;
      if (path) args.path = path;
      return { operation: "launch_game", args };
    },
    format: (result) => isRecord(result) && result.launched === true ? "游戏启动请求已提交" : formatJson(result),
  },
  {
    key: "game context",
    tokens: ["game", "context"],
    summary: "读取游戏操作契约、世界版本与连续执行状态",
    usage: "lumine-cli game context [--session-id <id>]",
    options: [SESSION_OPTION],
    positionals: [],
    build(ctx) {
      noArguments(ctx, "game context");
      return gameInvocation("get_game_context", sessionArgs(ctx));
    },
    format: formatJson,
  },
  {
    key: "game sequence",
    tokens: ["game", "sequence"],
    summary: "按当前世界版本执行有界游戏动作序列",
    usage: "lumine-cli game sequence --expected-epoch <n> --steps-file <json> [--background true|false] [--max-duration-ms <n>] [--stop-on-epoch-change true|false] [--session-id <id>]",
    options: [
      SESSION_OPTION, EXPECTED_EPOCH_OPTION,
      { name: "steps-file", placeholder: "<json>", description: "包含动作数组的本地 JSON 文件" },
      { name: "background", placeholder: "<true|false>", description: "作为后台任务运行" },
      { name: "max-duration-ms", placeholder: "<n>", description: "序列最长运行时间（毫秒）" },
      { name: "stop-on-epoch-change", placeholder: "<true|false>", description: "世界版本变化时停止序列" },
    ],
    positionals: [],
    build(ctx) {
      noArguments(ctx, "game sequence");
      const { options } = ctx;
      const args: Record<string, unknown> = {
        ...sessionArgs(ctx),
        expected_epoch: parseIntOpt(options["expected-epoch"], "expected-epoch"),
        steps: readJsonOption(options["steps-file"], "steps-file"),
        max_duration_ms: parseIntOpt(options["max-duration-ms"], "max-duration-ms"),
      };
      if (options.background !== undefined) args.background = parseBoolean(options.background, "--background");
      if (options["stop-on-epoch-change"] !== undefined) {
        args.stop_on_epoch_change = parseBoolean(options["stop-on-epoch-change"], "--stop-on-epoch-change");
      }
      return gameInvocation("ui_sequence", args);
    },
    format: formatJson,
  },
  {
    key: "game action",
    tokens: ["game", "action"],
    summary: "按游戏预设的语义动作契约执行程序拆解动作",
    usage: "lumine-cli game action <action> --expected-epoch <n> [--repeat <1..6>] [--choice <n>] [--session-id <id>]",
    options: [
      SESSION_OPTION, EXPECTED_EPOCH_OPTION,
      { name: "action", placeholder: "<id>", description: "语义动作标识" },
      { name: "repeat", placeholder: "<1..6>", description: "对白或连续推进次数" },
      { name: "choice", placeholder: "<n>", description: "select_choice 的选项编号" },
    ],
    positionals: [{ name: "action", description: "语义动作标识" }],
    build(ctx) {
      if (ctx.positionals.length > 1) throw new UsageError("game action 只接受一个动作标识参数");
      const action = ctx.positionals[0] ?? ctx.options.action;
      const args: Record<string, unknown> = {
        ...sessionArgs(ctx),
        action,
        expected_epoch: parseIntOpt(ctx.options["expected-epoch"], "expected-epoch"),
      };
      if (ctx.options.repeat !== undefined) args.repeat = parseIntOpt(ctx.options.repeat, "repeat");
      if (ctx.options.choice !== undefined) args.choice = parseIntOpt(ctx.options.choice, "choice");
      return gameInvocation("perform_action", args);
    },
    format: formatJson,
  },
  {
    key: "preset list",
    tokens: ["preset", "list"],
    summary: "列出扩展与游戏预设",
    usage: "lumine-cli preset list",
    options: [],
    positionals: [],
    build(ctx) {
      noArguments(ctx, "preset list");
      return { operation: "list_presets", args: {} };
    },
    format: formatPresets,
  },
  {
    key: "preset import",
    tokens: ["preset", "import"],
    summary: "导入轻量扩展 JSON",
    usage: "lumine-cli preset import <扩展.json>",
    options: [{ name: "path", placeholder: "<json>", description: "扩展 JSON 路径" }],
    positionals: [{ name: "path", description: "扩展 JSON 路径", required: true }],
    build(ctx) {
      if (ctx.positionals.length > 1) throw new UsageError("preset import 只接受一个文件路径");
      if (ctx.positionals[0] && ctx.options.path) throw new UsageError("扩展路径只能提供一次");
      const path = ctx.positionals[0] ?? ctx.options.path;
      if (!path) throw new UsageError("preset import 需要扩展 JSON 路径");
      return { operation: "import_extension", args: { path } };
    },
    format: (result) => isRecord(result) && result.extension_id
      ? `已导入 ${display(result.label, display(result.extension_id, "扩展"))} ${display(result.version)}`.trim()
      : formatJson(result),
  },
  {
    key: "preset select",
    tokens: ["preset", "select"],
    summary: "锁定当前扩展与预设",
    usage: "lumine-cli preset select (<扩展>/<预设> | --preset <扩展>/<预设> | --extension <id> --profile <id>)",
    options: PRESET_OPTIONS,
    positionals: [{ name: "preset", description: "扩展标识/预设标识" }],
    build(ctx) {
      if (ctx.positionals.length > 1) throw new UsageError("preset select 只接受一个预设参数");
      if (ctx.positionals[0]) {
        if (ctx.options.preset || ctx.options.extension || ctx.options.profile) {
          throw new UsageError("位置参数预设不能与 --preset/--extension/--profile 同时使用");
        }
        const parts = ctx.positionals[0].split("/");
        if (parts.length !== 2 || !parts[0] || !parts[1]) {
          throw new UsageError("预设位置参数必须是 <扩展标识>/<预设标识>");
        }
        return {
          operation: "select_preset",
          args: { extension_id: parts[0], profile_id: parts[1] },
        };
      }
      return { operation: "select_preset", args: presetArgs(ctx, true) };
    },
    format: (result) => isRecord(result) && result.extension_id
      ? `已选择 ${display(result.extension_id)}/${display(result.profile_id)}`
      : formatJson(result),
  },
  {
    key: "model health",
    tokens: ["model", "health"],
    summary: "检查本机或远端 Lumine 2 健康与 RTT 延迟",
    usage: "lumine-cli model health [--endpoint http://127.0.0.1:8000 | https://...]",
    options: [{ name: "endpoint", placeholder: "<url>", description: "本机、局域网或远端 HTTP(S) 端点" }],
    positionals: [],
    build(ctx) {
      noArguments(ctx, "model health");
      const args: Record<string, unknown> = {};
      if (ctx.options.endpoint) args.endpoint = ctx.options.endpoint;
      return { operation: "model_health", args };
    },
    format: formatJson,
  },
  {
    key: "model verify",
    tokens: ["model", "verify"],
    summary: "校验模型分片 SHA-256",
    usage: "lumine-cli model verify --model-dir <目录> [--manifest <json>]",
    options: [
      { name: "model-dir", placeholder: "<目录>", description: "模型目录" },
      { name: "manifest", placeholder: "<json>", description: "分片校验清单" },
    ],
    positionals: [],
    build(ctx) {
      noArguments(ctx, "model verify");
      const args: Record<string, unknown> = {};
      if (!ctx.options["model-dir"]) throw new UsageError("model verify 需要 --model-dir");
      args.model_dir = ctx.options["model-dir"];
      if (ctx.options.manifest) args.manifest = ctx.options.manifest;
      return { operation: "verify_shards", args };
    },
    format: formatShards,
  },
  {
    key: "model repair",
    tokens: ["model", "repair"],
    summary: "修复不匹配的模型分片",
    usage: "lumine-cli model repair --model-dir <目录> [--manifest <json>] [--shard <名称>]",
    options: [
      { name: "model-dir", placeholder: "<目录>", description: "模型目录" },
      { name: "manifest", placeholder: "<json>", description: "分片校验清单" },
      { name: "shard", placeholder: "<名称>", description: "只修复指定分片" },
    ],
    positionals: [],
    build(ctx) {
      noArguments(ctx, "model repair");
      const args: Record<string, unknown> = {};
      if (!ctx.options["model-dir"]) throw new UsageError("model repair 需要 --model-dir");
      args.model_dir = ctx.options["model-dir"];
      if (ctx.options.manifest) args.manifest = ctx.options.manifest;
      if (ctx.options.shard) args.shard = ctx.options.shard;
      return { operation: "repair_shard", args };
    },
    format: formatShards,
  },
  {
    key: "model install",
    tokens: ["model", "install"],
    summary: "安装工作台托管的 Lumine 2 服务环境",
    usage: "lumine-cli model install [--model-dir <目录>]",
    options: [{ name: "model-dir", placeholder: "<目录>", description: "模型目录，省略时使用已保存目录" }],
    positionals: [],
    build(ctx) {
      noArguments(ctx, "model install");
      const modelDir = ctx.options["model-dir"];
      return { operation: "model_job", args: { action: "install", ...(modelDir && { model_dir: modelDir }) } };
    },
    format: formatJson,
  },
  {
    key: "model start",
    tokens: ["model", "start"],
    summary: "启动本产品托管的 Lumine 2 服务",
    usage: "lumine-cli model start [--model-dir <目录>] [--mode reasoning|instant] [--max-len <tokens>] [--port <端口>]",
    options: [{ name: "model-dir", placeholder: "<目录>", description: "模型目录（省略时使用已保存默认目录）" }, ...LAUNCH_OPTIONS],
    positionals: [],
    build(ctx) {
      noArguments(ctx, "model start");
      const args: Record<string, unknown> = { action: "start" };
      if (ctx.options["model-dir"]) args.model_dir = ctx.options["model-dir"];
      const launchOptions = parseLaunchOptions(ctx);
      if (launchOptions) args.launch_options = launchOptions;
      return { operation: "control_server", args };
    },
    format: formatJson,
  },
  {
    key: "model restart",
    tokens: ["model", "restart"],
    summary: "切换模型或参数并重启 Lumine 2 服务",
    usage: "lumine-cli model restart [--model-dir <目录>] [--mode reasoning|instant] [--max-len <tokens>] [--port <端口>]",
    options: [{ name: "model-dir", placeholder: "<目录>", description: "切换后的模型目录（省略时沿用当前）" }, ...LAUNCH_OPTIONS],
    positionals: [],
    build(ctx) {
      noArguments(ctx, "model restart");
      const args: Record<string, unknown> = { action: "restart" };
      if (ctx.options["model-dir"]) args.model_dir = ctx.options["model-dir"];
      const launchOptions = parseLaunchOptions(ctx);
      if (launchOptions) args.launch_options = launchOptions;
      return { operation: "control_server", args };
    },
    format: formatJson,
  },
  {
    key: "model stop",
    tokens: ["model", "stop"],
    summary: "停止本产品托管的 Lumine 2 服务",
    usage: "lumine-cli model stop",
    options: [],
    positionals: [],
    build(ctx) {
      noArguments(ctx, "model stop");
      return { operation: "control_server", args: { action: "stop" } };
    },
    format: formatJson,
  },
  {
    key: "model status",
    tokens: ["model", "status"],
    summary: "查看工作台托管的 Lumine 2 进程状态",
    usage: "lumine-cli model status",
    options: [],
    positionals: [],
    build(ctx) {
      noArguments(ctx, "model status");
      return { operation: "model_job", args: { action: "status" } };
    },
    format: formatJson,
  },
  {
    key: "model config",
    tokens: ["model", "config"],
    summary: "读取或保存推理 API 档案和部署参数",
    usage: "lumine-cli model config [--patch-file <json> | --api-profile <id> --endpoint <url> …]",
    options: [
      { name: "patch-file", placeholder: "<json>", description: "仅包含 model_config 字段的 JSON 对象，与其他配置选项互斥" },
      { name: "backend", placeholder: "<local|remote>", description: "运行模式（local / remote）" },
      { name: "model-dir", placeholder: "<目录>", description: "设为默认本地模型目录" },
      { name: "endpoint", placeholder: "<url>", description: "本机或远端 HTTP(S) 端点" },
      { name: "api-profile", placeholder: "<id>", description: "选择档案，或配合 API 选项保存该档案" },
      { name: "api-label", placeholder: "<名称>", description: "档案显示名称" },
      { name: "protocol", placeholder: "<lumine_sash|openai_compat>", description: "推理 API 协议" },
      { name: "thinking-mode", placeholder: "<adaptive|instant>", description: "默认推理思考模式" },
      { name: "api-model", placeholder: "<模型>", description: "OpenAI 兼容接口的模型标识" },
      { name: "api-token-env", placeholder: "<变量>", description: "从指定环境变量读取 API 令牌，空值清除" },
      ...LAUNCH_OPTIONS,
      ...SSH_OPTIONS,
    ],
    positionals: [],
    build(ctx) {
      noArguments(ctx, "model config");
      if (ctx.options["patch-file"] !== undefined) {
        if (Object.keys(ctx.options).length > 1) throw new UsageError("--patch-file 不能与其他模型配置选项同时使用");
        const patch = readJsonOption(ctx.options["patch-file"], "patch-file");
        if (!isRecord(patch) || Object.keys(patch).some((field) => !Object.hasOwn(MODEL_CONFIG_FIELDS, field))) {
          throw new UsageError("--patch-file 必须是仅包含 model_config 字段的 JSON 对象");
        }
        return { operation: "model_config", args: patch };
      }
      const args: Record<string, unknown> = {};
      if (ctx.options.backend) args.backend = ctx.options.backend;
      if (ctx.options["model-dir"]) args.active_model_dir = ctx.options["model-dir"];
      if (ctx.options.endpoint) args.endpoint = ctx.options.endpoint;
      const { options } = ctx;
      const profile = options["api-profile"];
      const inference: Record<string, string> = {};
      if (options["api-label"]) inference.label = options["api-label"];
      if (options.protocol) {
        if (!["lumine_sash", "openai_compat"].includes(options.protocol)) throw new UsageError("--protocol 无效");
        inference.protocol = options.protocol;
      }
      if (options["thinking-mode"]) inference.thinking_mode = parseThinkingMode(options["thinking-mode"]);
      if (options["api-model"]) inference.model = options["api-model"];
      if (options["api-token-env"]) {
        const token = process.env[options["api-token-env"]];
        if (token === undefined) throw new UsageError("--api-token-env 指定的环境变量未设置");
        args.api_token = token;
      }
      if (Object.keys(inference).length || (profile && options.endpoint)) {
        if (profile) inference.id = profile;
        args.inference_api = inference;
      } else if (profile) args.active_api_profile = profile;
      const launchOptions = parseLaunchOptions(ctx);
      if (launchOptions) args.launch_options = launchOptions;
      const sshConfig = parseSshOptions(ctx);
      if (sshConfig) args.ssh_config = sshConfig;
      return { operation: "model_config", args };
    },
    format: formatJson,
  },
  {
    key: "model tunnel start",
    tokens: ["model", "tunnel", "start"],
    summary: "建立到远端 GPU 的 SSH 端口转发隧道",
    usage: "lumine-cli model tunnel start --host <主机> [--ssh-port 22] [--user root] [--remote-port 8000] [--local-port 8000]",
    options: SSH_OPTIONS,
    positionals: [],
    build(ctx) {
      noArguments(ctx, "model tunnel start");
      const ssh = parseSshOptions(ctx);
      return { operation: "control_tunnel", args: ssh ? { action: "start", ssh } : { action: "start" } };
    },
    format: formatJson,
  },
  {
    key: "model tunnel stop",
    tokens: ["model", "tunnel", "stop"],
    summary: "断开工作台托管的远端 SSH 隧道",
    usage: "lumine-cli model tunnel stop",
    options: [],
    positionals: [],
    build(ctx) {
      noArguments(ctx, "model tunnel stop");
      return { operation: "control_tunnel", args: { action: "stop" } };
    },
    format: formatJson,
  },
  {
    key: "model tunnel status",
    tokens: ["model", "tunnel", "status"],
    summary: "查询工作台托管的远端 SSH 隧道状态",
    usage: "lumine-cli model tunnel status",
    options: [],
    positionals: [],
    build(ctx) {
      noArguments(ctx, "model tunnel status");
      return { operation: "control_tunnel", args: { action: "status" } };
    },
    format: formatJson,
  },
  {
    key: "model test-frame",
    tokens: ["model", "test-frame"],
    summary: "用当前画面执行单帧推理测试",
    usage: "lumine-cli model test-frame [--session-id <id>]",
    options: [SESSION_OPTION],
    positionals: [],
    build(ctx) {
      noArguments(ctx, "model test-frame");
      return { operation: "test_single_frame", args: sessionArgs(ctx) };
    },
    format: formatExecution,
  },
  {
    key: "observe",
    tokens: ["observe"],
    summary: "观察当前游戏画面",
    usage: "lumine-cli observe [--session-id <id>]",
    options: [SESSION_OPTION],
    positionals: [],
    build(ctx) {
      noArguments(ctx, "observe");
      return { operation: "observe_game", args: sessionArgs(ctx) };
    },
    format: formatObservation,
  },
  {
    key: "execute",
    tokens: ["execute"],
    summary: "在可信工作台的委托和外部授权下执行多步子目标",
    usage: "lumine-cli execute <指令> [--session-id <id>] [--max-steps <步数>] [--max-seconds <秒>]",
    options: [
      { name: "instruction", placeholder: "<文本>", description: "短时指令" },
      SESSION_OPTION,
      { name: "max-steps", placeholder: "<1..40>", description: "最多推理步数" },
      { name: "max-seconds", placeholder: "<1..25>", description: "执行时间上限（秒）" },
      { name: "thinking-mode", placeholder: "<adaptive|instant>", description: "覆盖默认思考模式" },
      { name: "reset", placeholder: "<true|false>", description: "执行前重置 SASH 上下文" },
    ],
    positionals: [{ name: "instruction", description: "短时指令", required: true }],
    build(ctx) {
      if (ctx.options.instruction && ctx.positionals.length) {
        throw new UsageError("指令只能通过位置参数或 --instruction 提供一次");
      }
      const instruction = ctx.positionals.length
        ? ctx.positionals.join(" ")
        : ctx.options.instruction;
      if (!instruction) throw new UsageError("execute 需要短时指令");
      const args: Record<string, unknown> = { ...sessionArgs(ctx), instruction };
      const steps = parseIntOpt(ctx.options["max-steps"], "max-steps");
      if (steps !== undefined) {
        if (steps < 1 || steps > 40) throw new UsageError("--max-steps 必须在 1 到 40 之间");
        args.max_steps = steps;
      }
      const seconds = parseFloatOpt(ctx.options["max-seconds"], "max-seconds");
      if (seconds !== undefined) {
        if (seconds < 1 || seconds > 25) throw new UsageError("--max-seconds 必须在 1 到 25 之间");
        args.max_seconds = seconds;
      }
      if (ctx.options["thinking-mode"]) args.thinking_mode = parseThinkingMode(ctx.options["thinking-mode"]);
      if (ctx.options.reset !== undefined) {
        if (!["true", "false"].includes(ctx.options.reset)) throw new UsageError("--reset 只能是 true 或 false");
        args.reset = ctx.options.reset === "true";
      }
      return { operation: "execute_subgoal", args };
    },
    format: formatExecution,
  },
  {
    key: "stop",
    tokens: ["stop"],
    summary: "停止执行并释放全部键鼠",
    usage: "lumine-cli stop [--session-id <id>] [--reason <原因>]",
    options: [SESSION_OPTION, { name: "reason", placeholder: "<原因>", description: "停止原因" }],
    positionals: [],
    build(ctx) {
      noArguments(ctx, "stop");
      const args: Record<string, unknown> = sessionArgs(ctx);
      if (ctx.options.reason) args.reason = ctx.options.reason;
      return { operation: "stop_execution", args };
    },
    format: formatJson,
  },
  {
    key: "handoff",
    tokens: ["handoff"],
    summary: "把控制权交还玩家",
    usage: "lumine-cli handoff [原因] [--session-id <id>]",
    options: [
      { name: "reason", placeholder: "<原因>", description: "交接原因" },
      SESSION_OPTION,
    ],
    positionals: [{ name: "reason", description: "交接原因" }],
    build(ctx) {
      if (ctx.options.reason && ctx.positionals.length) {
        throw new UsageError("交接原因只能通过位置参数或 --reason 提供一次");
      }
      const reason = ctx.positionals.length ? ctx.positionals.join(" ") : ctx.options.reason;
      const args: Record<string, unknown> = sessionArgs(ctx);
      if (reason) args.reason = reason;
      return { operation: "request_handoff", args };
    },
    format: formatJson,
  },
  motorGoalCommand("start", "start_motor", "启动连续执行"),
  motorGoalCommand("update", "update_goal", "更新连续执行目标"),
  motorPauseCommand("pause", "暂停连续执行"),
  motorPauseCommand("resume", "恢复连续执行"),
  {
    key: "motor stop",
    tokens: ["motor", "stop"],
    summary: "停止连续执行并释放其输入",
    usage: "lumine-cli motor stop [--reason <原因>] [--session-id <id>]",
    options: [SESSION_OPTION, { name: "reason", placeholder: "<原因>", description: "停止原因" }],
    positionals: [],
    build(ctx) {
      noArguments(ctx, "motor stop");
      return gameInvocation("stop_motor", { ...sessionArgs(ctx), reason: ctx.options.reason });
    },
    format: formatJson,
  },
  {
    key: "access mode",
    tokens: ["access", "mode"],
    summary: "设置自主权限挡位",
    usage: "lumine-cli access mode <advise|approve|delegate> [--allow-external true|false]",
    options: [ALLOW_EXTERNAL_OPTION],
    positionals: [{ name: "mode", description: "自主挡位", required: true }],
    build(ctx) {
      const [mode] = ctx.positionals;
      if (ctx.positionals.length !== 1 || !["advise", "approve", "delegate"].includes(mode)) {
        throw new UsageError("access mode 需要一个挡位：advise、approve 或 delegate");
      }
      return { operation: "set_autonomy", args: { mode, ...externalArgs(ctx) } };
    },
    format: formatJson,
  },
  {
    key: "access external",
    tokens: ["access", "external"],
    summary: "设置外部执行开关",
    usage: "lumine-cli access external <true|false>",
    options: [],
    positionals: [{ name: "allow-external", description: "允许外部执行", required: true }],
    build(ctx) {
      if (ctx.positionals.length !== 1) throw new UsageError("access external 需要一个布尔值");
      const allow_external = parseBoolean(ctx.positionals[0], "allow-external");
      return { operation: "set_external_access", args: { allow_external } };
    },
    format: formatJson,
  },
  {
    key: "access auto-focus",
    tokens: ["access", "auto-focus"],
    summary: "设置委托托管时自动聚焦游戏窗口",
    usage: "lumine-cli access auto-focus <true|false>",
    options: [],
    positionals: [{ name: "auto-focus", description: "自动聚焦游戏窗口", required: true }],
    build(ctx) {
      if (ctx.positionals.length !== 1) throw new UsageError("access auto-focus 需要一个布尔值");
      return { operation: "set_auto_focus", args: { auto_focus: parseBoolean(ctx.positionals[0], "auto-focus") } };
    },
    format: formatJson,
  },
  {
    key: "access bypass",
    tokens: ["access", "bypass"],
    summary: "设置 Bypass 自动委托授权开关",
    usage: "lumine-cli access bypass <on|off>",
    options: [],
    positionals: [{ name: "bypass", description: "on 或 off", required: true }],
    build(ctx) {
      if (ctx.positionals.length !== 1) throw new UsageError("access bypass 需要 on 或 off");
      const raw = ctx.positionals[0];
      if (raw === "on" || raw === "true") return { operation: "set_bypass_permissions", args: { bypass: true } };
      if (raw === "off" || raw === "false") return { operation: "set_bypass_permissions", args: { bypass: false } };
      throw new UsageError("access bypass 只能是 on 或 off");
    },
    format: formatJson,
  },
  {
    key: "access pause",
    tokens: ["access", "pause"],
    summary: "暂停当前输入并释放键鼠",
    usage: "lumine-cli access pause",
    options: [], positionals: [],
    build(ctx) {
      noArguments(ctx, "access pause");
      return { operation: "focus_pause", args: {} };
    },
    format: formatJson,
  },
  {
    key: "access resume",
    tokens: ["access", "resume"],
    summary: "为当前会话请求委托托管",
    usage: "lumine-cli access resume [--allow-external true|false]",
    options: [ALLOW_EXTERNAL_OPTION], positionals: [],
    build(ctx) {
      noArguments(ctx, "access resume");
      return { operation: "resume", args: externalArgs(ctx) };
    },
    format: formatJson,
  },
  {
    key: "approval resolve",
    tokens: ["approval", "resolve"],
    summary: "批准或拒绝当前会话的指定审批",
    usage: "lumine-cli approval resolve <id> <true|false>",
    options: [],
    positionals: [
      { name: "id", description: "审批标识", required: true },
      { name: "approved", description: "审批结论", required: true },
    ],
    build(ctx) {
      const id = ctx.positionals[0]?.trim();
      if (ctx.positionals.length !== 2 || !id || id.length > 200) {
        throw new UsageError("approval resolve 需要有效的审批标识和审批结论");
      }
      return { operation: "resolve_approval", args: { id, approved: parseBoolean(ctx.positionals[1], "approved") } };
    },
    format: formatJson,
  },
  {
    key: "agent prompt",
    tokens: ["agent", "prompt"],
    summary: "把长时目标交给当前游戏会话的内置 Pi",
    usage: "lumine-cli agent prompt <目标> [--session-id <id>] [--run-id <id>] [--thread-id <id>]",
    options: [
      { name: "text", placeholder: "<目标>", description: "委托目标" },
      { name: "run-id", placeholder: "<id>", description: "指定运行标识" },
      { name: "thread-id", placeholder: "<id>", description: "指定对话线程" },
      SESSION_OPTION,
    ],
    positionals: [{ name: "text", description: "委托目标", required: true }],
    build(ctx) {
      if (ctx.options.text && ctx.positionals.length) {
        throw new UsageError("目标只能通过位置参数或 --text 提供一次");
      }
      const text = ctx.positionals.length ? ctx.positionals.join(" ") : ctx.options.text;
      if (!text) throw new UsageError("agent prompt 需要委托目标");
      const args: Record<string, unknown> = { ...sessionArgs(ctx), text };
      if (ctx.options["run-id"]) args.run_id = ctx.options["run-id"];
      if (ctx.options["thread-id"]) args.thread_id = ctx.options["thread-id"];
      return { operation: "delegate_goal", args };
    },
    format: formatJson,
  },
  {
    key: "agent status",
    tokens: ["agent", "status"],
    summary: "查询内置 Pi 目标状态",
    usage: "lumine-cli agent status [--run-id <id>]",
    options: [{ name: "run-id", placeholder: "<id>", description: "指定运行标识" }],
    positionals: [],
    build(ctx) {
      noArguments(ctx, "agent status");
      return {
        operation: "get_goal_status",
        args: ctx.options["run-id"] ? { run_id: ctx.options["run-id"] } : {},
      };
    },
    format: formatJson,
  },
  {
    key: "agent abort",
    tokens: ["agent", "abort"],
    summary: "中止内置 Pi 目标",
    usage: "lumine-cli agent abort [--run-id <id>]",
    options: [{ name: "run-id", placeholder: "<id>", description: "指定运行标识" }],
    positionals: [],
    build(ctx) {
      noArguments(ctx, "agent abort");
      return {
        operation: "abort_goal",
        args: ctx.options["run-id"] ? { run_id: ctx.options["run-id"] } : {},
      };
    },
    format: formatJson,
  },
  {
    key: "agent models",
    tokens: ["agent", "models"],
    summary: "列出本机 Pi SDK 已认证可用模型",
    usage: "lumine-cli agent models",
    options: [],
    positionals: [],
    build(ctx) {
      noArguments(ctx, "agent models");
      return { operation: "planner_models", args: {} };
    },
    format: formatJson,
  },
  {
    key: "agent config",
    tokens: ["agent", "config"],
    summary: "读取或更新 Pi 规划模型、思考档和系统提示",
    usage: "lumine-cli agent config [--provider <id>] [--model <id>] [--thinking <level>] [--system-prompt <text>] [--fast-provider <id>] [--fast-model <id>] [--fast-thinking <level>] [--fast-system-prompt <text> | --clear-fast true]",
    options: [
      ...PLANNER_FIELDS,
      ...PLANNER_FIELDS.map((field) => ({ ...field, name: `fast-${field.name}`, description: `快脑 · ${field.description}` })),
      { name: "clear-fast", placeholder: "<true>", description: "清除快脑配置" },
    ],
    positionals: [],
    build(ctx) {
      noArguments(ctx, "agent config");
      const args: Record<string, unknown> = plannerPatch(ctx.options, "");
      const fast = plannerPatch(ctx.options, "fast-");
      if (ctx.options["clear-fast"] !== undefined) {
        if (ctx.options["clear-fast"] !== "true") throw new UsageError("--clear-fast 只接受 true");
        if (Object.keys(fast).length) throw new UsageError("--clear-fast 不能与 --fast-* 同时使用");
        args.fast = null;
      } else if (Object.keys(fast).length) args.fast = fast;
      return { operation: "planner_config", args };
    },
    format: formatJson,
  },
  {
    key: "goal list", tokens: ["goal", "list"], summary: "列出持久目标及其检查点",
    usage: "lumine-cli goal list", options: [], positionals: [],
    build(ctx) {
      noArguments(ctx, "goal list");
      return { operation: "list_goals", args: {} };
    },
    format: formatJson,
  },
  lifecycleCommand("goal", "status", "goal_status", "查询持久目标状态与验证进度"),
  lifecycleCommand("goal", "resume", "resume_goal", "重新观察当前游戏并恢复原目标"),
  lifecycleCommand("goal", "pause", "pause_goal", "暂停目标并释放当前输入"),
  lifecycleCommand("goal", "abort", "cancel_goal", "取消目标并清理其后台任务"),
  {
    key: "task list", tokens: ["task", "list"], summary: "按目标、会话及运行状态查询后台任务",
    usage: "lumine-cli task list [--goal-id <id>] [--session-id <id>] [--active true|false]",
    options: [SESSION_OPTION, { name: "goal-id", placeholder: "<id>", description: "持久目标标识" },
      { name: "active", placeholder: "<true|false>", description: "只列出运行中或已结束的任务" }],
    positionals: [],
    build(ctx) {
      noArguments(ctx, "task list");
      const goalId = ctx.options["goal-id"];
      const active = ctx.options.active;
      if (goalId !== undefined && !SESSION_ID.test(goalId)) throw new UsageError("目标标识必须是 32 位十六进制");
      if (active !== undefined && !["true", "false"].includes(active)) throw new UsageError("--active 只能是 true 或 false");
      return { operation: "list_tasks", args: { ...sessionArgs(ctx), ...(goalId && { goal_id: goalId }),
        ...(active !== undefined && { active: active === "true" }) } };
    },
    format: formatJson,
  },
  lifecycleCommand("task", "status", "task_status", "查询后台任务状态与回执"),
  lifecycleCommand("task", "cancel", "cancel_task", "取消后台任务并释放该任务的输入"),
  {
    key: "session list",
    tokens: ["session", "list"],
    summary: "列出本地会话与回放清单",
    usage: "lumine-cli session list",
    options: [],
    positionals: [],
    build(ctx) {
      noArguments(ctx, "session list");
      return { operation: "list_sessions", args: {} };
    },
    format: formatSessions,
  },
  {
    key: "session show",
    tokens: ["session", "show"],
    summary: "读取会话清单（manifest）",
    usage: "lumine-cli session show <会话标识>",
    options: [SESSION_OPTION],
    positionals: [{ name: "session-id", description: "会话标识", required: true }],
    build(ctx) {
      if (ctx.positionals.length > 1) throw new UsageError("session show 只接受一个会话标识");
      if (ctx.positionals[0] && ctx.options["session-id"]) {
        throw new UsageError("会话标识只能通过位置参数或 --session-id 提供一次");
      }
      const sessionId = ctx.positionals[0] ?? ctx.options["session-id"];
      if (!sessionId) throw new UsageError("session show 需要会话标识");
      if (!SESSION_ID.test(sessionId)) throw new UsageError("会话标识必须是 32 位十六进制");
      return { operation: "session_manifest", args: { session_id: sessionId } };
    },
    format: formatJson,
  },
  {
    key: "session replay",
    tokens: ["session", "replay"],
    summary: "读取会话回放与时间索引",
    usage: "lumine-cli session replay <会话标识>",
    options: [SESSION_OPTION],
    positionals: [{ name: "session-id", description: "会话标识", required: true }],
    build(ctx) {
      if (ctx.positionals.length > 1) throw new UsageError("session replay 只接受一个会话标识");
      if (ctx.positionals[0] && ctx.options["session-id"]) {
        throw new UsageError("会话标识只能通过位置参数或 --session-id 提供一次");
      }
      const sessionId = ctx.positionals[0] ?? ctx.options["session-id"];
      if (!sessionId) throw new UsageError("session replay 需要会话标识");
      if (!SESSION_ID.test(sessionId)) throw new UsageError("会话标识必须是 32 位十六进制");
      return { operation: "session_replay", args: { session_id: sessionId } };
    },
    format: formatJson,
  },
  {
    key: "session finish",
    tokens: ["session", "finish"],
    summary: "结束当前会话、释放输入并收尾录像",
    usage: "lumine-cli session finish [--session-id <id>]",
    options: [SESSION_OPTION],
    positionals: [],
    build(ctx) {
      noArguments(ctx, "session finish");
      return { operation: "finish_session", args: sessionArgs(ctx) };
    },
    format: formatJson,
  },
  {
    key: "session frame",
    tokens: ["session", "frame"],
    summary: "读取归档帧的 JPEG 数据",
    usage: "lumine-cli session frame <session_id> <frame_id>",
    options: [],
    positionals: [
      { name: "session_id", description: "会话标识", required: true },
      { name: "frame_id", description: "帧编号或 frames/00000000.jpg", required: true },
    ],
    build(ctx) {
      const [sessionId, frameId] = ctx.positionals;
      if (ctx.positionals.length !== 2) throw new UsageError("session frame 需要会话与帧标识");
      if (!SESSION_ID.test(sessionId)) throw new UsageError("会话标识必须是 32 位十六进制");
      if (!/^(?:\d{1,8}|frames\/\d{8}\.jpg)$/.test(frameId)) throw new UsageError("帧标识无效");
      return { operation: "session_frame", args: { session_id: sessionId, frame_id: frameId } };
    },
    format: formatJson,
  },
  {
    key: "evidence inspect",
    tokens: ["evidence", "inspect"],
    summary: "读取一次决策的完整证据",
    usage: "lumine-cli evidence inspect <会话标识> <请求标识> [--step <步号>]",
    options: [
      SESSION_OPTION,
      { name: "request-id", placeholder: "<id>", description: "决策请求标识" },
      { name: "step", placeholder: "<步号>", description: "读取有界或连续执行的指定步骤，从 1 开始" },
    ],
    positionals: [
      { name: "session-id", description: "会话标识", required: true },
      { name: "request-id", description: "决策请求标识", required: true },
    ],
    build(ctx) {
      if (ctx.positionals.length > 2) throw new UsageError("evidence inspect 只接受会话与请求标识");
      const sessionId = ctx.positionals[0] ?? ctx.options["session-id"];
      const requestId = ctx.positionals[1] ?? ctx.options["request-id"];
      if (!sessionId) throw new UsageError("evidence inspect 需要会话标识");
      if (!requestId) throw new UsageError("evidence inspect 需要请求标识");
      if (!SESSION_ID.test(sessionId)) throw new UsageError("会话标识必须是 32 位十六进制");
      const step = parseIntOpt(ctx.options.step, "step");
      if (step !== undefined && (!Number.isSafeInteger(step) || step < 1)) {
        throw new UsageError("--step 必须是正整数");
      }
      return {
        operation: "get_decision_evidence",
        args: { session_id: sessionId, request_id: requestId, ...(step !== undefined && { step }) },
      };
    },
    format: formatJson,
  },
  {
    key: "logs tail",
    tokens: ["logs", "tail"],
    summary: "查看工作台持久化运行日志（studio.log）",
    usage: "lumine-cli logs tail [--limit 100] [--level info|warn|error] [--source control|model|tunnel|planner|session|rpc] [--search <关键词>]",
    options: [
      { name: "limit", placeholder: "<n>", description: "返回条数上限（1-500）" },
      { name: "level", placeholder: "<level>", description: "级别过滤：info | warn | error" },
      { name: "source", placeholder: "<source>", description: "模块过滤：control | model | tunnel | planner | session | rpc" },
      { name: "search", placeholder: "<text>", description: "按关键词过滤" },
    ],
    positionals: [],
    build(ctx) {
      if (ctx.positionals.length) throw new UsageError("logs tail 不接受位置参数");
      const args: Record<string, unknown> = {};
      if (ctx.options.limit !== undefined) {
        const limit = Number.parseInt(ctx.options.limit, 10);
        if (!Number.isInteger(limit) || limit < 1 || limit > 500) {
          throw new UsageError("--limit 必须是 1 到 500 之间的整数");
        }
        args.limit = limit;
      }
      if (ctx.options.level) {
        if (!["info", "warn", "error"].includes(ctx.options.level)) {
          throw new UsageError("--level 只支持 info、warn 或 error");
        }
        args.level = ctx.options.level;
      }
      if (ctx.options.source) {
        if (!["control", "model", "tunnel", "planner", "session", "rpc"].includes(ctx.options.source)) {
          throw new UsageError("--source 只支持 control、model、tunnel、planner、session 或 rpc");
        }
        args.source = ctx.options.source;
      }
      if (ctx.options.search) args.search = ctx.options.search;
      return { operation: "get_logs", args };
    },
    format: formatLogs,
  },
  {
    key: "logs clear",
    tokens: ["logs", "clear"],
    summary: "清空工作台持久化运行日志",
    usage: "lumine-cli logs clear",
    options: [], positionals: [],
    build(ctx) {
      noArguments(ctx, "logs clear");
      return { operation: "clear_logs", args: {} };
    },
    format: formatJson,
  },
];

export function findCommand(tokens: string[]): { spec: CommandSpec; rest: string[] } | undefined {
  const sorted = [...COMMANDS].sort((left, right) => right.tokens.length - left.tokens.length);
  for (const spec of sorted) {
    if (spec.tokens.every((token, index) => tokens[index] === token)) {
      return { spec, rest: tokens.slice(spec.tokens.length) };
    }
  }
  return undefined;
}

export function groupCommands(group: string): CommandSpec[] {
  return COMMANDS.filter((spec) => spec.tokens[0] === group);
}

export function topHelp(): string {
  const groups = new Map<string, CommandSpec[]>();
  for (const spec of COMMANDS) {
    const group = spec.tokens[0];
    groups.set(group, [...(groups.get(group) ?? []), spec]);
  }
  const lines = [
    `Lumine Play Studio 命令行 ${VERSION}`,
    "",
    "用法：lumine-cli rpc list | lumine-cli <operation> [--<param> <value> | --args '<json>'] [--json]",
    "",
    "动态 RPC 入口（从 Control 实时获取并调用全部 Studio RPC）：",
    "  rpc list              查看 Control 暴露的全部 RPC 操作清单",
    "  rpc describe <op>     查看指定 RPC 的参数契约与用法",
    "  rpc call <op> [...]   按参数或 --args/--file 调用任意 Control RPC",
    "  <operation> [...]     直接按 RPC 名称调用（支持所有 Studio/Control/Game RPC）",
    "",
    "兼容快捷别名：",
  ];
  for (const specs of groups.values()) {
    for (const spec of specs) {
      lines.push(`  ${spec.key.padEnd(22)}${spec.summary}`);
    }
  }
  lines.push(
    "",
    "全局选项：",
    "  --json                输出机器可读 JSON 信封 {ok,result} 或 {ok:false,error}",
    "  --url <url>           覆盖控制服务地址（必须为本机回环）",
    "  --token <token>       覆盖外部访问令牌",
    "  --lock <path>         指定 runtime.json 锁文件",
    "  --timeout <毫秒>       覆盖本次 RPC 超时",
    "  --help, -h            显示帮助",
    "  --version, -v         显示版本",
    "",
    "退出码：0 成功，1 控制服务拒绝或不可用，2 参数错误。",
  );
  return lines.join("\n");
}

export function commandHelp(spec: CommandSpec): string {
  const lines = [
    `lumine-cli ${spec.key}`,
    "",
    spec.summary,
    "",
    `用法：${spec.usage} [--json]`,
  ];
  if (spec.positionals.length) {
    lines.push("", "位置参数：");
    for (const positional of spec.positionals) {
      lines.push(`  ${positional.name.padEnd(16)}${positional.description}${positional.required ? "（必填）" : ""}`);
    }
  }
  if (spec.options.length) {
    lines.push("", "选项：");
    for (const option of spec.options) lines.push(optionLine(option));
  }
  lines.push(
    "",
    "全局选项：--json --url --token --lock --timeout --help --version",
  );
  return lines.join("\n");
}

export function groupHelp(group: string): string {
  const specs = groupCommands(group);
  const lines = [`lumine-cli ${group}`, "", "可用子命令："];
  for (const spec of specs) lines.push(`  ${spec.key.padEnd(22)}${spec.summary}`);
  return lines.join("\n");
}

