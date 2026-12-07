#!/usr/bin/env node
import { UsageError, parseGlobal, parseOptions, type GlobalOptions, type ParsedGlobal } from "./cli-args.js";
import { commandHelp, findCommand, groupCommands, groupHelp, topHelp, type Invocation } from "./cli-spec.js";
import { ControlClient, ControlError, type RpcOperationSpec } from "./control.js";
import { redact } from "./redact.js";
import {
  formatRpcCatalog,
  formatRpcDescription,
  parseRpcInvocation,
  parseRpcListOptions,
  rpcHelp,
} from "./rpc-cli.js";
import { VERSION } from "./version.js";

const RPC_NAME = /^[a-z][a-z0-9_]{0,39}$/;

function jsonMode(argv: string[]): boolean {
  return argv.includes("--json");
}

function failure(code: string, message: string): Record<string, unknown> {
  return { ok: false, error: { code, message, input_sent: false } };
}

function emitFailure(useJson: boolean, code: string, message: string, usage?: string): void {
  if (useJson) {
    process.stdout.write(`${JSON.stringify(failure(code, message), null, 2)}\n`);
    return;
  }
  process.stderr.write(`错误：${message}\n`);
  if (usage) process.stderr.write(`${usage}\n`);
}

function emitResult(useJson: boolean, result: unknown, format?: (value: unknown) => string): void {
  const safe = redact(result);
  if (useJson) {
    process.stdout.write(`${JSON.stringify({ ok: true, result: safe }, null, 2)}\n`);
    return;
  }
  const text = format ? format(safe) : JSON.stringify(safe, null, 2);
  process.stdout.write(`${text}\n`);
}

function createClient(global: GlobalOptions): ControlClient {
  return new ControlClient({ url: global.url, token: global.token, lock: global.lock }, "cli");
}

async function lookupRpc(client: ControlClient, operation: string, global: GlobalOptions): Promise<RpcOperationSpec | undefined> {
  const catalog = await client.listRpc({}, { timeoutMs: global.timeoutMs });
  return catalog.operations.find((entry) => entry.operation === operation);
}

async function handleRpcCommand(
  client: ControlClient,
  tokens: string[],
  global: GlobalOptions,
  explicitHelp: boolean,
): Promise<boolean> {
  if (tokens[0] !== "rpc") return false;
  const sub = tokens[1];
  if (!sub || ((sub === "--help" || sub === "-h") && tokens.length === 2) || ((global.help || explicitHelp) && !sub)) {
    process.stdout.write(`${rpcHelp()}\n`);
    return true;
  }
  if (sub === "list") {
    if (global.help || explicitHelp) {
      process.stdout.write(`${rpcHelp()}\n`);
      return true;
    }
    const filter = parseRpcListOptions(tokens.slice(2));
    const catalog = await client.listRpc(filter, { timeoutMs: global.timeoutMs });
    emitResult(global.json, catalog, (safe) => formatRpcCatalog(safe as typeof catalog));
    return true;
  }
  if (sub === "describe" || sub === "info") {
    const operation = tokens[2];
    if (!operation || tokens.length > 3) throw new UsageError("rpc describe 需要一个 RPC 名称", rpcHelp());
    const spec = await lookupRpc(client, operation, global);
    if (!spec) throw new UsageError(`控制服务未暴露 RPC：${operation}（可执行 rpc list 查看全部）`);
    emitResult(global.json, spec, (safe) => formatRpcDescription(safe as RpcOperationSpec));
    return true;
  }
  const isCall = sub === "call";
  const operation = isCall ? tokens[2] : sub;
  const rest = tokens.slice(isCall ? 3 : 2);
  if (!operation || !RPC_NAME.test(operation)) {
    throw new UsageError(`未知 rpc 子命令或操作名：${operation ?? ""}`, rpcHelp());
  }
  const spec = await lookupRpc(client, operation, global);
  if (!spec) {
    throw new UsageError(`控制服务未暴露 RPC：${operation}（可执行 rpc list 查看全部）`);
  }
  if (global.help || explicitHelp) {
    process.stdout.write(`${formatRpcDescription(spec)}\n`);
    return true;
  }
  const args = parseRpcInvocation(rest, spec);
  const result = await client.call(spec.operation, args, { timeoutMs: global.timeoutMs ?? spec.timeout_ms });
  emitResult(global.json, result);
  return true;
}

async function main(argv: string[]): Promise<void> {
  const wantsJson = jsonMode(argv);
  let parsed: ParsedGlobal;
  try {
    parsed = parseGlobal(argv);
  } catch (error) {
    if (error instanceof UsageError) {
      emitFailure(wantsJson, "usage", error.message);
      process.exitCode = 2;
      return;
    }
    throw error;
  }
  const { global, tokens } = parsed;

  if (global.version) {
    process.stdout.write(`${VERSION}\n`);
    return;
  }

  const explicitHelp = tokens[0] === "help";
  const commandTokens = explicitHelp ? tokens.slice(1) : tokens;

  if (!commandTokens.length) {
    process.stdout.write(`${topHelp()}\n`);
    return;
  }

  if (commandTokens[0] === "rpc") {
    await handleRpcCommand(createClient(global), commandTokens, global, explicitHelp);
    return;
  }

  const match = findCommand(commandTokens);
  if (match) {
    if (global.help || explicitHelp) {
      process.stdout.write(`${commandHelp(match.spec)}\n`);
      return;
    }
    const parsedOptions = parseOptions(match.rest, match.spec.options);
    let invocation: Invocation;
    try {
      invocation = match.spec.build(parsedOptions);
    } catch (error) {
      if (error instanceof UsageError && !error.usage) {
        error.usage = match.spec.usage;
      }
      throw error;
    }
    const result = await createClient(global).call(invocation.operation, invocation.args, {
      timeoutMs: global.timeoutMs,
    });
    emitResult(global.json, result, match.spec.format);
    return;
  }

  const group = commandTokens[0];
  if (groupCommands(group).length) {
    if (global.help || explicitHelp) {
      process.stdout.write(`${groupHelp(group)}\n`);
      return;
    }
    throw new UsageError(`请指定 ${group} 的子命令`, groupHelp(group));
  }

  // Fallback to live RPC discovery: any Control RPC can be invoked directly as `<operation> [flags]`.
  if (RPC_NAME.test(group)) {
    const client = createClient(global);
    const spec = await lookupRpc(client, group, global);
    if (spec) {
      if (global.help || explicitHelp) {
        process.stdout.write(`${formatRpcDescription(spec)}\n`);
        return;
      }
      const args = parseRpcInvocation(commandTokens.slice(1), spec);
      const result = await client.call(spec.operation, args, { timeoutMs: global.timeoutMs ?? spec.timeout_ms });
      emitResult(global.json, result);
      return;
    }
  }

  throw new UsageError(`未知命令：${commandTokens.join(" ")}`, topHelp());
}

main(process.argv.slice(2)).catch((error: unknown) => {
  const useJson = jsonMode(process.argv.slice(2));
  if (error instanceof UsageError) {
    emitFailure(useJson, "usage", error.message, error.usage);
    process.exitCode = 2;
    return;
  }
  if (error instanceof ControlError) {
    if (useJson) {
      process.stdout.write(`${JSON.stringify({ ok: false, error: redact(error.toEnvelope()) }, null, 2)}\n`);
    } else {
      const message = redact(error.message);
      emitFailure(false, error.code, typeof message === "string" ? message : error.message);
    }
    process.exitCode = 1;
    return;
  }
  const message = error instanceof Error ? error.message : String(error);
  emitFailure(useJson, "internal", `内部错误：${message}`);
  if (process.env.LUMINE_DEBUG === "1" && error instanceof Error && error.stack) {
    process.stderr.write(`${error.stack}\n`);
  }
  process.exitCode = 1;
});

process.stdout.on("error", (error: NodeJS.ErrnoException) => {
  if (error.code === "EPIPE") process.exit(0);
});
