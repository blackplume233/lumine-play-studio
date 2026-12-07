import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { isRecord } from "./json.js";

export type Caller = "cli" | "mcp";

export interface ControlFailure {
  code: string;
  message: string;
  input_sent: false;
  [key: string]: unknown;
}

export interface ControlEndpoint {
  /** 控制服务根地址，例如 http://127.0.0.1:43123 */
  url: string;
  token: string;
  lockfile?: string;
}

export interface ControlClientOptions {
  url?: string;
  token?: string;
  lock?: string;
  env?: NodeJS.ProcessEnv;
}

export interface CallOptions {
  signal?: AbortSignal;
  timeoutMs?: number;
}

export interface RpcParamSpec {
  type: string;
  description: string;
  required?: boolean;
  enum?: string[];
}

export interface RpcOperationSpec {
  operation: string;
  category: string;
  summary: string;
  read_only: boolean;
  timeout_ms: number;
  params: Record<string, RpcParamSpec>;
}

export interface RpcCatalog {
  count: number;
  operations: RpcOperationSpec[];
}

const LOOPBACK: Record<string, true> = { "127.0.0.1": true, localhost: true, "::1": true };
const DEFAULT_TIMEOUT_MS = 60_000;

/** Long operations keep their own budget; everything else is a normal local RPC. */
export const OPERATION_TIMEOUTS: Record<string, number> = {
  list_windows: 30_000,
  attach_window: 30_000,
  launch_game: 30_000,
  list_presets: 30_000,
  import_extension: 30_000,
  select_preset: 30_000,
  model_health: 15_000,
  verify_shards: 900_000,
  repair_shard: 3_600_000,
  control_server: 240_000,
  test_single_frame: 180_000,
  observe_game: 20_000,
  execute_subgoal: 180_000,
  stop_execution: 15_000,
  request_handoff: 15_000,
  delegate_goal: 30_000,
  get_goal_status: 15_000,
  abort_goal: 15_000,
  list_sessions: 30_000,
  finish_session: 300_000,
  get_decision_evidence: 30_000,
  session_replay: 60_000,
  session_manifest: 30_000,
  session_frame: 30_000,
};

export class ControlError extends Error {
  readonly code: string;
  readonly details: Record<string, unknown>;

  constructor(code: string, message: string, details: Record<string, unknown> = {}) {
    super(message);
    this.name = "ControlError";
    this.code = code;
    this.details = details;
  }

  /** All control failures are zero-input by contract. */
  toEnvelope(): ControlFailure {
    return { ...this.details, code: this.code, message: this.message, input_sent: false };
  }
}

function failureFrom(raw: Record<string, unknown>, fallbackCode = "control_error"): ControlError {
  const code = typeof raw.code === "string" && raw.code.trim() ? raw.code : fallbackCode;
  const message = typeof raw.message === "string" && raw.message.trim()
    ? raw.message
    : "控制服务拒绝了请求";
  const { code: _code, message: _message, input_sent: _inputSent, ...details } = raw;
  return new ControlError(code, message, details);
}

/** Accept only a loopback HTTP endpoint, so the lock token cannot leave the machine. */
export function normalizeBaseUrl(raw: string): string {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new ControlError("invalid_endpoint", "控制服务地址无效");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new ControlError("invalid_endpoint", "控制服务地址必须使用 http 或 https");
  }
  const hostname = url.hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (!LOOPBACK[hostname]) {
    throw new ControlError("invalid_endpoint", "控制服务必须位于本机回环地址（127.0.0.1、localhost 或 ::1）");
  }
  if (url.username || url.password) {
    throw new ControlError("invalid_endpoint", "控制服务地址不能包含用户名或密码");
  }
  if ((url.pathname && url.pathname !== "/") || url.search || url.hash) {
    throw new ControlError("invalid_endpoint", "控制服务地址必须是根地址，不能包含路径、查询或片段");
  }
  return `${url.protocol}//${url.host}`;
}

/** Lock discovery order shared with the desktop shell and documentation. */
export function lockCandidates(env: NodeJS.ProcessEnv = process.env): string[] {
  const paths: string[] = [];
  if (env.LUMINE_CONTROL_LOCK?.trim()) paths.push(resolve(env.LUMINE_CONTROL_LOCK.trim()));
  if (env.LUMINE_STUDIO_DATA?.trim()) paths.push(join(resolve(env.LUMINE_STUDIO_DATA.trim()), "runtime.json"));
  const home = env.USERPROFILE?.trim() || env.HOME?.trim() || homedir();
  if (home) paths.push(join(resolve(home), ".lumine-play-studio", "runtime.json"));
  return [...new Set(paths)];
}

async function readLock(path: string, tokenOverride?: string): Promise<ControlEndpoint> {
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT") throw new ControlError("lock_missing", `锁文件不存在：${path}`);
    throw new ControlError("lock_unreadable", `无法读取控制服务锁文件：${path}`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new ControlError("invalid_lock", `控制服务锁文件不是有效 JSON：${path}`);
  }
  const record = isRecord(parsed) ? parsed : undefined;
  if (!record) throw new ControlError("invalid_lock", `控制服务锁文件结构无效：${path}`);
  if (record.version !== 1) throw new ControlError("invalid_lock", `不支持的控制服务锁文件版本：${path}`);
  if (typeof record.url !== "string") throw new ControlError("invalid_lock", `锁文件缺少服务地址：${path}`);
  const token = tokenOverride ?? record.token;
  if (typeof token !== "string" || !token.trim()) {
    throw new ControlError("invalid_lock", `锁文件缺少访问令牌：${path}`);
  }
  return { url: normalizeBaseUrl(record.url), token, lockfile: path };
}

/**
 * Resolve the local control endpoint.
 *
 * Explicit `url`/`token` (flags or LUMINE_CONTROL_URL/LUMINE_CONTROL_TOKEN) win,
 * then LUMINE_CONTROL_LOCK, LUMINE_STUDIO_DATA/runtime.json, and finally
 * ~/.lumine-play-studio/runtime.json. The private Tauri UI token is
 * intentionally never consulted here: CLI and MCP remain external callers.
 */
export async function discoverControl(options: ControlClientOptions = {}): Promise<ControlEndpoint> {
  const env = options.env ?? process.env;
  const explicitUrl = options.url ?? env.LUMINE_CONTROL_URL;
  const explicitToken = options.token ?? env.LUMINE_CONTROL_TOKEN;

  if (explicitUrl) {
    const url = normalizeBaseUrl(explicitUrl);
    if (!explicitToken || !explicitToken.trim()) {
      throw new ControlError(
        "missing_token",
        "使用 --url 时必须通过 --token、LUMINE_CONTROL_TOKEN 或 runtime.json 提供外部访问令牌",
      );
    }
    return { url, token: explicitToken };
  }

  if (options.lock) {
    return readLock(resolve(options.lock), explicitToken);
  }

  const candidates = lockCandidates(env);
  const failures: string[] = [];
  let sawLock = false;
  for (const path of candidates) {
    try {
      const endpoint = await readLock(path, explicitToken);
      sawLock = true;
      return endpoint;
    } catch (error) {
      if (error instanceof ControlError && error.code === "lock_missing") continue;
      sawLock = true;
      failures.push(error instanceof Error ? error.message : String(error));
    }
  }

  if (!candidates.length) {
    throw new ControlError(
      "control_not_running",
      "未找到控制服务。请先在仓库根目录运行 node services/control/main.mjs，或设置 LUMINE_CONTROL_LOCK / LUMINE_STUDIO_DATA。",
    );
  }
  if (sawLock && failures.length) {
    throw new ControlError(
      "invalid_lock",
      `控制服务锁文件不可用：${failures[failures.length - 1]}。请重启控制服务，或通过 --url 与 --token 指定。`,
    );
  }
  throw new ControlError(
    "control_not_running",
    `未找到控制服务锁文件。请先运行 node services/control/main.mjs，或设置 LUMINE_CONTROL_LOCK。已尝试：${candidates.join("、")}`,
  );
}

export class ControlClient {
  readonly #options: ControlClientOptions;
  readonly caller: Caller;

  constructor(options: ControlClientOptions = {}, caller: Caller = "cli") {
    this.#options = options;
    this.caller = caller;
  }

  async endpoint(): Promise<ControlEndpoint> {
    return discoverControl(this.#options);
  }

  async listRpc(filter: Record<string, unknown> = {}, options: CallOptions = {}): Promise<RpcCatalog> {
    const result = await this.call("list_rpc", filter, { timeoutMs: 10_000, ...options });
    if (!isRecord(result) || !Array.isArray(result.operations)) {
      throw new ControlError("invalid_response", "控制服务返回了无效的 RPC 列表", { operation: "list_rpc" });
    }
    return result as unknown as RpcCatalog;
  }

  async call(operation: string, args: Record<string, unknown> = {}, options: CallOptions = {}): Promise<unknown> {
    const endpoint = await this.endpoint();
    const timeoutMs = options.timeoutMs ?? OPERATION_TIMEOUTS[operation] ?? DEFAULT_TIMEOUT_MS;
    const controller = new AbortController();
    let timedOut = false;
    let cancelled = false;
    if (options.signal?.aborted) {
      throw new ControlError("cancelled", "请求已取消，未向控制服务提交任何操作", { operation });
    }
    const onAbort = () => {
      cancelled = true;
      controller.abort();
    };
    options.signal?.addEventListener("abort", onAbort, { once: true });
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, Math.max(1, timeoutMs));

    try {
      const response = await fetch(`${endpoint.url}/rpc`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${endpoint.token}`,
          "content-type": "application/json",
          accept: "application/json",
          "x-lumine-caller": this.caller,
        },
        body: JSON.stringify({ operation, args }),
        signal: controller.signal,
      });
      const text = await response.text();
      let payload: unknown;
      try {
        payload = text ? JSON.parse(text) : undefined;
      } catch {
        payload = undefined;
      }
      const record = isRecord(payload) ? payload : undefined;
      if (!response.ok) {
        const error = isRecord(record?.error) ? record.error : undefined;
        if (record?.ok === false && error) throw failureFrom(error, `http_${response.status}`);
        throw new ControlError(`http_${response.status}`, `控制服务返回 HTTP ${response.status}`, {
          operation,
          status: response.status,
        });
      }
      if (record?.ok === true) return record.result;
      if (record?.ok === false) {
        const error = isRecord(record.error) ? record.error : undefined;
        if (error) throw failureFrom(error);
        throw new ControlError("invalid_response", "控制服务返回了无效的错误结构", { operation });
      }
      throw new ControlError("invalid_response", "控制服务返回了无法识别的响应", { operation });
    } catch (error) {
      if (error instanceof ControlError) throw error;
      if (timedOut) {
        throw new ControlError(
          "timeout",
          `操作 ${operation} 超过 ${timeoutMs} 毫秒未完成；控制服务将按断连撤销在途请求`,
          { operation },
        );
      }
      if (cancelled) {
        throw new ControlError(
          "cancelled",
          "请求已取消；控制服务将按断连撤销在途授权并释放输入",
          { operation },
        );
      }
      const detail = error instanceof Error ? error.message : String(error);
      throw new ControlError("control_unavailable", `无法连接本地控制服务：${detail}`, { operation });
    } finally {
      clearTimeout(timer);
      options.signal?.removeEventListener("abort", onAbort);
    }
  }
}
