export class UsageError extends Error {
  usage?: string;

  constructor(message: string, usage?: string) {
    super(message);
    this.name = "UsageError";
    this.usage = usage;
  }
}

export interface GlobalOptions {
  json: boolean;
  help: boolean;
  version: boolean;
  url?: string;
  token?: string;
  lock?: string;
  timeoutMs?: number;
}

export interface ParsedGlobal {
  global: GlobalOptions;
  tokens: string[];
}

export interface OptionSpec {
  name: string;
  placeholder?: string;
  description: string;
}

export interface ParsedOptions {
  options: Record<string, string>;
  positionals: string[];
}

function optionValue(argv: string[], index: number, name: string): { value: string; next: number } {
  const token = argv[index];
  const inline = token.startsWith(`--${name}=`) ? token.slice(name.length + 3) : undefined;
  if (inline !== undefined) {
    if (!inline) throw new UsageError(`选项 --${name} 需要非空值`);
    return { value: inline, next: index + 1 };
  }
  const value = argv[index + 1];
  if (value === undefined || value === "--" || value.startsWith("--")) {
    throw new UsageError(`选项 --${name} 需要值`);
  }
  return { value, next: index + 2 };
}

/**
 * `--json`, `--help`, `--version`, and connection overrides are accepted
 * anywhere before an explicit `--`, so scripts can append --json freely.
 */
export function parseGlobal(argv: string[]): ParsedGlobal {
  const global: GlobalOptions = { json: false, help: false, version: false };
  const tokens: string[] = [];
  for (let index = 0; index < argv.length;) {
    const token = argv[index];
    if (token === "--") {
      tokens.push(...argv.slice(index));
      break;
    }
    if (token === "--json") {
      global.json = true;
      index += 1;
      continue;
    }
    if (token === "--help" || token === "-h") {
      global.help = true;
      index += 1;
      continue;
    }
    if (token === "--version" || token === "-v") {
      global.version = true;
      index += 1;
      continue;
    }
    if (token === "--url" || token.startsWith("--url=")) {
      const parsed = optionValue(argv, index, "url");
      global.url = parsed.value;
      index = parsed.next;
      continue;
    }
    if (token === "--token" || token.startsWith("--token=")) {
      const parsed = optionValue(argv, index, "token");
      global.token = parsed.value;
      index = parsed.next;
      continue;
    }
    if (token === "--lock" || token.startsWith("--lock=")) {
      const parsed = optionValue(argv, index, "lock");
      global.lock = parsed.value;
      index = parsed.next;
      continue;
    }
    if (token === "--timeout" || token.startsWith("--timeout=")) {
      const parsed = optionValue(argv, index, "timeout");
      const timeoutMs = Number(parsed.value);
      if (!Number.isInteger(timeoutMs) || timeoutMs <= 0) {
        throw new UsageError("--timeout 必须是正整数毫秒值");
      }
      global.timeoutMs = timeoutMs;
      index = parsed.next;
      continue;
    }
    tokens.push(token);
    index += 1;
  }
  return { global, tokens };
}

export function parseOptions(tokens: string[], specs: OptionSpec[]): ParsedOptions {
  const known = new Map(specs.map((spec) => [spec.name, spec]));
  const options: Record<string, string> = {};
  const positionals: string[] = [];
  let literal = false;
  for (let index = 0; index < tokens.length;) {
    const token = tokens[index];
    if (literal) {
      positionals.push(token);
      index += 1;
      continue;
    }
    if (token === "--") {
      literal = true;
      index += 1;
      continue;
    }
    if (!token.startsWith("--") || token === "--") {
      positionals.push(token);
      index += 1;
      continue;
    }
    const name = token.slice(2).split("=", 1)[0];
    if (!known.has(name)) throw new UsageError(`未知选项 --${name}`);
    if (name in options) throw new UsageError(`选项 --${name} 重复`);
    const parsed = optionValue(tokens, index, name);
    options[name] = parsed.value;
    index = parsed.next;
  }
  return { options, positionals };
}

export function optionLine(spec: OptionSpec & { required?: boolean }): string {
  const value = spec.placeholder ? ` ${spec.placeholder}` : "";
  return `  --${spec.name}${value}`.padEnd(34) + `${spec.description}${spec.required ? "（必填）" : ""}`;
}
