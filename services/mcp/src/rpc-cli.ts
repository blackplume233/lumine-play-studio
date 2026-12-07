import { readFileSync } from "node:fs";
import { UsageError } from "./cli-args.js";
import type { RpcCatalog, RpcOperationSpec, RpcParamSpec } from "./control.js";
import { isRecord } from "./json.js";

export function parseJsonObject(raw: string, source: string): Record<string, unknown> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw new UsageError(`${source} 不是有效的 JSON：${error instanceof Error ? error.message : String(error)}`);
  }
  if (!isRecord(parsed)) throw new UsageError(`${source} 必须是 JSON 对象`);
  return parsed;
}

function readNextFlagValue(tokens: string[], index: number, flag: string): { value: string; next: number } {
  const token = tokens[index];
  const eq = token.indexOf("=");
  if (eq >= 0) {
    const value = token.slice(eq + 1);
    if (!value) throw new UsageError(`选项 --${flag} 需要非空值`);
    return { value, next: index + 1 };
  }
  const value = tokens[index + 1];
  if (value === undefined || value.startsWith("--")) {
    throw new UsageError(`选项 --${flag} 需要值`);
  }
  return { value, next: index + 2 };
}

function resolveParamKey(flag: string, spec?: RpcOperationSpec): { key: string; schema?: RpcParamSpec } {
  if (!spec) return { key: flag.replaceAll("-", "_") };
  if (flag in spec.params) return { key: flag, schema: spec.params[flag] };
  const snake = flag.replaceAll("-", "_");
  if (snake in spec.params) return { key: snake, schema: spec.params[snake] };
  throw new UsageError(`RPC ${spec.operation} 不支持参数 --${flag}（可执行 rpc describe ${spec.operation} 查看参数）`);
}

export function coerceParamValue(raw: string, key: string, schema?: RpcParamSpec): unknown {
  const kind = schema?.type;
  let value: unknown = raw;
  if (kind === "boolean") {
    if (raw === "true") value = true;
    else if (raw === "false") value = false;
    else throw new UsageError(`参数 --${key} 必须是 true 或 false`);
  } else if (kind === "integer") {
    if (!/^-?\d+$/.test(raw)) throw new UsageError(`参数 --${key} 必须是整数`);
    const n = Number(raw);
    if (!Number.isSafeInteger(n)) throw new UsageError(`参数 --${key} 超出安全整数范围`);
    value = n;
  } else if (kind === "number") {
    const n = Number(raw);
    if (!Number.isFinite(n)) throw new UsageError(`参数 --${key} 必须是有效数字`);
    value = n;
  } else if (kind === "object" || kind === "array") {
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch (error) {
      throw new UsageError(`参数 --${key} 必须是合法 JSON：${error instanceof Error ? error.message : String(error)}`);
    }
    if (kind === "object" && !isRecord(parsed)) throw new UsageError(`参数 --${key} 必须是 JSON 对象`);
    if (kind === "array" && !Array.isArray(parsed)) throw new UsageError(`参数 --${key} 必须是 JSON 数组`);
    value = parsed;
  }
  if (schema?.enum?.length && (typeof value !== "string" || !schema.enum.includes(value))) {
    throw new UsageError(`参数 --${key} 仅支持：${schema.enum.join(" | ")}`);
  }
  return value;
}

export function parseRpcListOptions(tokens: string[]): Record<string, unknown> {
  const args: Record<string, unknown> = {};
  for (let index = 0; index < tokens.length;) {
    const token = tokens[index];
    if (token === "--readonly" || token === "--read-only") {
      args.read_only = true;
      index += 1;
      continue;
    }
    if (token === "--rw" || token === "--mutating") {
      args.read_only = false;
      index += 1;
      continue;
    }
    if (token === "--category" || token.startsWith("--category=")) {
      const parsed = readNextFlagValue(tokens, index, "category");
      args.category = parsed.value;
      index = parsed.next;
      continue;
    }
    if (token === "--search" || token.startsWith("--search=")) {
      const parsed = readNextFlagValue(tokens, index, "search");
      args.search = parsed.value;
      index = parsed.next;
      continue;
    }
    throw new UsageError(`rpc list 不支持参数：${token}`);
  }
  return args;
}

export function parseRpcInvocation(tokens: string[], spec?: RpcOperationSpec): Record<string, unknown> {
  const payload: Record<string, unknown> = {};
  const flagOverrides: Record<string, unknown> = {};
  for (let index = 0; index < tokens.length;) {
    const token = tokens[index];
    if (!token.startsWith("--") || token === "--") {
      throw new UsageError(`RPC 调用不接受位置参数：${token}；请使用 --参数名 值 或 --args '{...}'`);
    }
    const rawName = token.slice(2).split("=", 1)[0];
    if (rawName === "args") {
      const parsed = readNextFlagValue(tokens, index, "args");
      Object.assign(payload, parseJsonObject(parsed.value, "--args"));
      index = parsed.next;
      continue;
    }
    if (rawName === "file") {
      const parsed = readNextFlagValue(tokens, index, "file");
      let rawFile: string;
      try {
        rawFile = readFileSync(parsed.value, "utf8").replace(/^\uFEFF/, "");
      } catch (error) {
        throw new UsageError(`无法读取文件 ${parsed.value}：${error instanceof Error ? error.message : String(error)}`);
      }
      Object.assign(payload, parseJsonObject(rawFile, `文件 ${parsed.value}`));
      index = parsed.next;
      continue;
    }
    const { key, schema } = resolveParamKey(rawName, spec);
    if (schema?.type === "boolean" && !token.includes("=") && (tokens[index + 1] === undefined || tokens[index + 1].startsWith("--"))) {
      flagOverrides[key] = true;
      index += 1;
      continue;
    }
    const parsed = readNextFlagValue(tokens, index, rawName);
    flagOverrides[key] = coerceParamValue(parsed.value, key, schema);
    index = parsed.next;
  }
  const merged = { ...payload, ...flagOverrides };
  if (spec) {
    for (const [key, schema] of Object.entries(spec.params)) {
      if (schema.required && merged[key] === undefined) {
        throw new UsageError(`RPC ${spec.operation} 缺少必填参数 --${key}`);
      }
    }
  }
  return merged;
}

export function formatRpcCatalog(catalog: RpcCatalog): string {
  if (!catalog.operations.length) return "未匹配到任何 RPC 操作。";
  const groups = new Map<string, RpcOperationSpec[]>();
  for (const op of catalog.operations) {
    groups.set(op.category, [...(groups.get(op.category) ?? []), op]);
  }
  const lines = [`可用 Control RPC（共 ${catalog.count} 项）：`];
  for (const [category, ops] of groups) {
    lines.push("", `[${category}]`);
    for (const op of ops) {
      const mode = op.read_only ? "RO" : "RW";
      lines.push(`  ${op.operation.padEnd(26)} [${mode}] ${op.summary}`);
    }
  }
  lines.push("", "用法：lumine-cli rpc describe <operation> | lumine-cli <operation> [--<param> <value> | --args '<json>'] [--json]");
  return lines.join("\n");
}

export function formatRpcDescription(spec: RpcOperationSpec): string {
  const lines = [
    `RPC: ${spec.operation} (${spec.category}, ${spec.read_only ? "只读" : "变更"}, 超时 ${spec.timeout_ms}ms)`,
    "",
    spec.summary,
    "",
    "调用方式：",
    `  lumine-cli ${spec.operation} [--args '<json>'] [--<参数> <值>] [--json]`,
    `  lumine-cli rpc call ${spec.operation} [--args '<json>'] [--<参数> <值>] [--json]`,
  ];
  const entries = Object.entries(spec.params);
  if (entries.length) {
    lines.push("", "参数：");
    for (const [name, param] of entries) {
      const req = param.required ? "必填" : "可选";
      const choices = param.enum?.length ? ` (${param.enum.join(" | ")})` : "";
      lines.push(`  --${name.padEnd(22)} <${param.type}> [${req}]${choices} ${param.description}`);
    }
  } else {
    lines.push("", "参数：无");
  }
  return lines.join("\n");
}

export function rpcHelp(): string {
  return [
    "lumine-cli rpc — 控制服务动态 RPC 发现与调用（薄层）",
    "",
    "用法：",
    "  lumine-cli rpc list [--category <分类>] [--readonly|--rw] [--search <关键词>] [--json]",
    "  lumine-cli rpc describe <operation> [--json]",
    "  lumine-cli rpc call <operation> [--args '<json>'] [--file <path>] [--<param> <value>...] [--json]",
    "  lumine-cli <operation> [--args '<json>'] [--<param> <value>...] [--json]",
    "",
    "说明：CLI 直接向 Control 获取实时 RPC 列表并按服务端参数契约发起调用，无需在 CLI 硬编码接口清单。",
  ].join("\n");
}
