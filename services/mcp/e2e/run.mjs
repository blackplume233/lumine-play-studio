import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { ControlClient } from "../dist/control.js";

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, "..");
const mcpEntry = join(root, "dist", "mcp.js");
const cliEntry = join(root, "dist", "cli.js");

const EXPECTED_TOOLS = [
  "list_windows", "attach_window", "launch_game", "list_presets", "import_extension",
  "select_preset", "model_health", "verify_shards", "repair_shard", "control_server",
  "model_config", "control_tunnel", "list_planner_models",
  "test_single_frame", "observe_game", "execute_subgoal", "stop_execution",
  "request_handoff", "delegate_goal", "get_goal_status", "abort_goal",
  "list_sessions", "get_decision_evidence", "session_replay", "get_logs",
  "diag_snapshot", "get_game_context", "start_motor", "update_goal", "pause_motor", "stop_motor",
  "ui_click", "ui_type_text", "ui_tap_key", "ui_scroll",
];

const progress = [];
function pass(name, detail = "") {
  progress.push(`PASS ${name}${detail ? `：${detail}` : ""}`);
}

function textEnvelope(result) {
  const item = result.content?.find((entry) => entry.type === "text");
  assert.ok(item, "工具结果缺少文本内容");
  return JSON.parse(item.text);
}

function rawPost(url, origin) {
  const target = new URL(url);
  const settled = Promise.withResolvers();
  const request = httpRequest(target, {
    method: "POST",
    headers: { "content-type": "application/json", origin, "content-length": 2 },
  }, (response) => {
    response.resume();
    response.once("end", () => settled.resolve(response.statusCode));
  });
  request.once("error", settled.reject);
  request.end("{}");
  return settled.promise;
}

async function verifyTools(client, label) {
  const { tools } = await client.listTools();
  const names = tools.map((tool) => tool.name).sort();
  assert.equal(names.length, EXPECTED_TOOLS.length, `${label} 工具数量`);
  assert.deepEqual(names, [...EXPECTED_TOOLS].sort(), `${label} 工具清单`);
  pass(`${label} tools/list`, `${names.length} 个工具`);

  const templates = await client.listResourceTemplates();
  const uris = templates.resourceTemplates.map((template) => template.uriTemplate);
  assert.ok(uris.includes("resource://session/{id}/manifest"), `${label} 缺少会话清单资源`);
  assert.ok(uris.includes("resource://session/{id}/frame/{fid}"), `${label} 缺少帧资源`);
  pass(`${label} resources/templates/list`, `${uris.length} 个只读资源模板`);
}

async function verifyReadOnly(client, label) {
  const presets = await client.callTool({ name: "list_presets", arguments: {} });
  assert.equal(presets.isError, undefined);
  const presetEnvelope = textEnvelope(presets);
  assert.equal(presetEnvelope.ok, true);
  pass(`${label} list_presets`, "结构化成功响应");

  const sessions = await client.callTool({ name: "list_sessions", arguments: {} });
  assert.equal(sessions.isError, undefined);
  const sessionEnvelope = textEnvelope(sessions);
  assert.equal(sessionEnvelope.ok, true);
  pass(`${label} list_sessions`, "结构化成功响应");

  const rows = Array.isArray(sessionEnvelope.result)
    ? sessionEnvelope.result
    : Array.isArray(sessionEnvelope.result?.sessions)
      ? sessionEnvelope.result.sessions
      : [];
  const sessionId = rows.map((row) => row?.id).find((id) => typeof id === "string" && /^[a-f0-9]{32}$/i.test(id));
  if (sessionId) {
    const manifest = await client.readResource({ uri: `resource://session/${sessionId}/manifest` });
    const contents = manifest.contents?.[0];
    assert.ok(contents && "text" in contents, "会话清单资源缺少文本内容");
    JSON.parse(contents.text);
    pass(`${label} resource manifest`, sessionId);
  }
  return rows;
}

async function verifyDeniedExecution(client, label) {
  // 使用不存在的会话标识，确保无论如何都不会向真实游戏发送输入。
  const denied = await client.callTool({
    name: "execute_subgoal",
    arguments: {
      instruction: "E2E 安全边界验证：此调用必须被拒绝且零键鼠",
      session_id: "00000000000000000000000000000000",
    },
  });
  assert.equal(denied.isError, true, `${label} execute_subgoal 应被拒绝`);
  const envelope = textEnvelope(denied);
  assert.equal(envelope.ok, false);
  assert.equal(envelope.error?.input_sent, false);
  assert.equal(denied.structuredContent?.error?.input_sent, false);
  pass(`${label} execute_subgoal 拒绝`, String(envelope.error?.code ?? "error"));
}

async function withStdio() {
  const client = new Client({ name: "lumine-e2e-stdio", version: "0.1.0" });
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [mcpEntry],
    cwd: root,
    env: process.env,
    stderr: "pipe",
  });
  transport.stderr?.on("data", () => {});
  await client.connect(transport);
  try {
    await verifyTools(client, "stdio");
    await verifyReadOnly(client, "stdio");
    await verifyDeniedExecution(client, "stdio");
  } finally {
    await client.close().catch(() => {});
  }
}

async function withHttp() {
  const child = spawn(process.execPath, [mcpEntry, "--http", "--port", "0"], {
    cwd: root,
    env: process.env,
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
  });
  let stderr = "";
  let stdout = "";
  child.stdout.on("data", (chunk) => { stdout += chunk.toString(); });
  const ready = Promise.withResolvers();
  const timer = setTimeout(() => {
    ready.reject(new Error(`等待 lumine-mcp HTTP 就绪超时。stderr：${stderr.slice(-2000)}`));
  }, 20_000);
  child.stderr.on("data", (chunk) => {
    stderr += chunk.toString();
    const match = /^LUMINE_MCP_HTTP=(http:\/\/\S+)$/m.exec(stderr);
    if (match) ready.resolve(match[1]);
  });
  child.once("exit", (code) => {
    ready.reject(new Error(`lumine-mcp HTTP 提前退出（${code}）。stderr：${stderr.slice(-2000)}`));
  });
  let url;
  try {
    try {
      url = await ready.promise;
    } finally {
      clearTimeout(timer);
    }
    assert.equal(stdout, "", "HTTP 模式不应向 stdout 写协议以外的内容");

    const origin = await rawPost(url, "http://evil.example");
    assert.equal(origin, 403, "非回环 Origin 必须被拒绝");
    pass("HTTP Origin 检查", "evil.example 已拒绝");

    const client = new Client({ name: "lumine-e2e-http", version: "0.1.0" });
    const transport = new StreamableHTTPClientTransport(new URL(url));
    await client.connect(transport);
    try {
      await verifyTools(client, "http");
      await verifyReadOnly(client, "http");
      await verifyDeniedExecution(client, "http");
    } finally {
      await client.close().catch(() => {});
    }
  } finally {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill();
      const exited = Promise.withResolvers();
      child.once("exit", () => exited.resolve());
      const killTimer = setTimeout(() => {
        child.kill("SIGKILL");
        exited.resolve();
      }, 5000);
      await exited.promise;
      clearTimeout(killTimer);
    }
  }
}

async function runCli(args) {
  const child = spawn(process.execPath, [cliEntry, ...args], {
    cwd: root,
    env: process.env,
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
  });
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (chunk) => { stdout += chunk.toString(); });
  child.stderr.on("data", (chunk) => { stderr += chunk.toString(); });
  const exited = Promise.withResolvers();
  child.once("exit", (code) => exited.resolve(code));
  const code = await exited.promise;
  return { code, stdout, stderr };
}

async function withCli() {
  const presets = await runCli(["preset", "list", "--json"]);
  assert.equal(presets.code, 0, `CLI preset list 退出码异常。stderr：${presets.stderr}`);
  assert.equal(JSON.parse(presets.stdout).ok, true);
  pass("CLI preset list --json", "通过锁文件发现控制服务");

  const windows = await runCli(["window", "list", "--json"]);
  assert.equal(windows.code, 0, `CLI window list 退出码异常。stderr：${windows.stderr}`);
  const windowEnvelope = JSON.parse(windows.stdout);
  assert.equal(windowEnvelope.ok, true);
  assert.ok(Array.isArray(windowEnvelope.result), "window list 应返回窗口数组");
  pass("CLI window list --json", `${windowEnvelope.result.length} 个窗口`);

  const denied = await runCli([
    "execute", "E2E 命令行安全边界验证", "--session-id", "00000000000000000000000000000000", "--json",
  ]);
  assert.equal(denied.code, 1, "无授权 CLI 执行应返回失败退出码");
  const deniedEnvelope = JSON.parse(denied.stdout);
  assert.equal(deniedEnvelope.ok, false);
  assert.equal(deniedEnvelope.error.input_sent, false);
  pass("CLI execute 拒绝", deniedEnvelope.error.code);
}

async function main() {
  if (!existsSync(mcpEntry) || !existsSync(cliEntry)) {
    throw new Error("缺少 dist 构建产物；请先运行 npm run build");
  }
  const probe = new ControlClient({}, "cli");
  const endpoint = await probe.endpoint();
  await probe.call("list_presets", {});
  pass("控制服务发现", endpoint.url);

  await withStdio();
  await withHttp();
  await withCli();

  for (const line of progress) process.stdout.write(`${line}\n`);
  process.stdout.write(`\nE2E 全部通过（${progress.length} 项）\n`);
}

main().catch((error) => {
  process.stderr.write(`E2E 失败：${error instanceof Error ? error.stack ?? error.message : String(error)}\n`);
  if (progress.length) {
    process.stderr.write(`已通过 ${progress.length} 项：\n${progress.join("\n")}\n`);
  }
  process.stderr.write("请确认已运行 node services/control/main.mjs，并已执行 npm run build。\n");
  process.exitCode = 1;
});
