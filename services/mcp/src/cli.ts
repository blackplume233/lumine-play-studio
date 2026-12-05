#!/usr/bin/env node
import { UsageError, parseGlobal, parseOptions, type ParsedGlobal } from "./cli-args.js";
import { commandHelp, findCommand, groupCommands, groupHelp, topHelp, type Invocation } from "./cli-spec.js";
import { ControlClient, ControlError } from "./control.js";
import { redact } from "./redact.js";
import { VERSION } from "./version.js";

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

  const match = findCommand(commandTokens);
  if (!match) {
    const group = commandTokens[0];
    if (groupCommands(group).length) {
      if (global.help || explicitHelp) {
        process.stdout.write(`${groupHelp(group)}\n`);
        return;
      }
      throw new UsageError(`请指定 ${group} 的子命令`, groupHelp(group));
    }
    throw new UsageError(`未知命令：${commandTokens.join(" ")}`, topHelp());
  }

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

  const client = new ControlClient(
    { url: global.url, token: global.token, lock: global.lock },
    "cli",
  );
  const result = await client.call(invocation.operation, invocation.args, {
    timeoutMs: global.timeoutMs,
  });
  const safe = redact(result);
  if (global.json) {
    process.stdout.write(`${JSON.stringify({ ok: true, result: safe }, null, 2)}\n`);
  } else {
    process.stdout.write(`${match.spec.format(safe)}\n`);
  }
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
