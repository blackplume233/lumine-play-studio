#!/usr/bin/env node
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { ControlClient } from "./control.js";
import { startHttpServer } from "./mcp-http.js";
import { createMcpServer } from "./mcp-server.js";
import { VERSION } from "./version.js";

interface McpOptions {
  help: boolean;
  version: boolean;
  http: boolean;
  stdio: boolean;
  port: number;
  token?: string;
}

function parseMcpArgs(argv: string[]): McpOptions {
  const options: McpOptions = { help: false, version: false, http: false, stdio: false, port: 8765 };
  for (let index = 0; index < argv.length;) {
    const token = argv[index];
    if (token === "--help" || token === "-h") {
      options.help = true;
      index += 1;
      continue;
    }
    if (token === "--version" || token === "-v") {
      options.version = true;
      index += 1;
      continue;
    }
    if (token === "--http") {
      options.http = true;
      index += 1;
      continue;
    }
    if (token === "--stdio") {
      options.stdio = true;
      index += 1;
      continue;
    }
    if (token === "--port" || token.startsWith("--port=")) {
      const value = token.startsWith("--port=") ? token.slice("--port=".length) : argv[index + 1];
      if (!value) throw new Error("--port 需要 0-65535 的整数");
      const port = Number(value);
      if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error("--port 需要 0-65535 的整数");
      options.port = port;
      index += token.startsWith("--port=") ? 1 : 2;
      continue;
    }
    if (token === "--token" || token.startsWith("--token=")) {
      const value = token.startsWith("--token=") ? token.slice("--token=".length) : argv[index + 1];
      if (!value) throw new Error("--token 需要非空值");
      options.token = value;
      index += token.startsWith("--token=") ? 1 : 2;
      continue;
    }
    throw new Error(`未知参数：${token}`);
  }
  if (options.http && options.stdio) throw new Error("--http 与 --stdio 不能同时使用");
  return options;
}

function help(): string {
  return [
    `Lumine Play Studio MCP Server ${VERSION}`,
    "",
    "用法：",
    "  lumine-mcp                使用 stdio 与 MCP 客户端通信（默认）",
    "  lumine-mcp --http         在本机回环启动 Streamable HTTP",
    "",
    "选项：",
    "  --http                启动 Streamable HTTP 传输",
    "  --port <端口>           HTTP 端口，默认 8765；0 表示随机端口",
    "  --token <令牌>          可选：要求 HTTP 客户端携带 Bearer 令牌（或 LUMINE_MCP_TOKEN）",
    "  --stdio                显式使用 stdio（默认）",
    "  --help, -h             显示帮助",
    "  --version, -v          显示版本",
    "",
    "连接控制服务：",
    "  依次读取 LUMINE_CONTROL_LOCK、LUMINE_STUDIO_DATA/runtime.json、",
    "  %LOCALAPPDATA%/LuminePlayStudio/runtime.json；也可用 LUMINE_CONTROL_URL",
    "  与 LUMINE_CONTROL_TOKEN 覆盖。CLI/MCP 始终以外部调用方身份访问控制服务。",
    "",
    "HTTP 安全：仅绑定 127.0.0.1，校验 Host/Origin，只接受本机回环来源。",
    "stdio 模式 stdout 仅传输 MCP 协议记录，诊断写入 stderr。",
    "",
    "示例 MCP 客户端配置：",
    '  {"command":"node","args":["<安装目录>/services/mcp/dist/mcp.js"]}',
  ].join("\n");
}

async function runStdio(): Promise<void> {
  const client = new ControlClient({}, "mcp");
  const server = createMcpServer(client);
  const transport = new StdioServerTransport();
  await server.connect(transport);
  process.stderr.write("lumine-mcp 已通过 stdio 启动（调用来源 mcp）\n");

  let closing = false;
  const shutdown = async (code: number) => {
    if (closing) return;
    closing = true;
    await server.close().catch(() => {});
    process.exitCode = code;
  };
  process.on("SIGINT", () => void shutdown(0));
  process.on("SIGTERM", () => void shutdown(0));
  process.stdin.on("end", () => void shutdown(0));
  process.stdin.on("close", () => void shutdown(0));
}

async function runHttp(port: number, token?: string): Promise<void> {
  const client = new ControlClient({}, "mcp");
  const running = await startHttpServer({ client, port, token });
  process.stderr.write(`LUMINE_MCP_HTTP=${running.url}\n`);
  process.stderr.write(
    `lumine-mcp 已启动 Streamable HTTP：${running.url}（仅回环，来源标记 mcp${token ? "，需要 Bearer 令牌" : ""}）\n`,
  );

  let closing = false;
  const shutdown = async (code: number) => {
    if (closing) return;
    closing = true;
    await running.close().catch(() => {});
    process.exitCode = code;
  };
  process.on("SIGINT", () => void shutdown(0));
  process.on("SIGTERM", () => void shutdown(0));
}

async function main(): Promise<void> {
  let options: McpOptions;
  try {
    options = parseMcpArgs(process.argv.slice(2));
  } catch (error) {
    process.stderr.write(`参数错误：${error instanceof Error ? error.message : String(error)}\n`);
    process.stderr.write(`${help()}\n`);
    process.exitCode = 2;
    return;
  }
  if (options.version) {
    process.stdout.write(`${VERSION}\n`);
    return;
  }
  if (options.help) {
    process.stdout.write(`${help()}\n`);
    return;
  }
  if (options.http) {
    await runHttp(options.port, options.token ?? process.env.LUMINE_MCP_TOKEN);
    return;
  }
  await runStdio();
}

main().catch((error: unknown) => {
  process.stderr.write(`lumine-mcp 启动失败：${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
});
