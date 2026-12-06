import test from "node:test";
import assert from "node:assert/strict";
import { createServer, request as httpRequest } from "node:http";
import { ControlClient, ControlError, lockCandidates, normalizeBaseUrl } from "../dist/control.js";
import { TOOL_DEFINITIONS, TOOL_NAMES } from "../dist/operations.js";
import { UsageError, parseGlobal, parseOptions } from "../dist/cli-args.js";
import { findCommand } from "../dist/cli-spec.js";
import { redact } from "../dist/redact.js";
import { startHttpServer } from "../dist/mcp-http.js";

const EXPECTED_TOOLS = [
  "list_windows",
  "attach_window",
  "launch_game",
  "list_presets",
  "import_extension",
  "select_preset",
  "model_health",
  "verify_shards",
  "repair_shard",
  "control_server",
  "model_config",
  "control_tunnel",
  "list_planner_models",
  "test_single_frame",
  "observe_game",
  "execute_subgoal",
  "stop_execution",
  "request_handoff",
  "delegate_goal",
  "get_goal_status",
  "abort_goal",
  "list_sessions",
  "get_decision_evidence",
  "session_replay",
  "get_logs",
];

test("normalizeBaseUrl accepts only loopback roots", () => {
  assert.equal(normalizeBaseUrl("http://127.0.0.1:43123/"), "http://127.0.0.1:43123");
  assert.equal(normalizeBaseUrl("http://localhost:8765"), "http://localhost:8765");
  assert.equal(normalizeBaseUrl("http://[::1]:8765/"), "http://[::1]:8765");
  assert.throws(() => normalizeBaseUrl("http://192.0.2.2:8765"), ControlError);
  assert.throws(() => normalizeBaseUrl("https://example.com"), ControlError);
  assert.throws(() => normalizeBaseUrl("http://127.0.0.1:8765/rpc"), ControlError);
  assert.throws(() => normalizeBaseUrl(["http://user", "dummy", "@127.0.0.1:8765"].join(":")), ControlError);
});

test("lock discovery order matches the documented contract", () => {
  const paths = lockCandidates({
    LUMINE_CONTROL_LOCK: "C:\\temp\\custom.json",
    LUMINE_STUDIO_DATA: "D:\\data",
    LOCALAPPDATA: "C:\\Users\\player\\AppData\\Local",
  });
  assert.equal(paths.length, 3);
  assert.match(paths[0], /custom\.json$/);
  assert.match(paths[1], /data[\\/]runtime\.json$/);
  assert.match(paths[2], /LuminePlayStudio[\\/]runtime\.json$/);
});

test("MCP exposes 25 official tools with unique names", () => {
  assert.equal(TOOL_DEFINITIONS.length, 25);
  assert.deepEqual([...TOOL_NAMES].sort(), [...EXPECTED_TOOLS].sort());
  assert.equal(new Set(TOOL_NAMES).size, TOOL_NAMES.length);
  const execute = TOOL_DEFINITIONS.find((definition) => definition.name === "execute_subgoal");
  assert.equal(execute?.operation, "execute_subgoal");
  assert.equal(execute?.annotations.readOnlyHint, false);
});

test("CLI parses model restart, tunnel and launch options cleanly", () => {
  const restart = findCommand(["model", "restart", "--mode", "instant", "--max-len", "32768", "--port", "8008"]);
  assert.ok(restart);
  const parsed = parseOptions(restart.rest, restart.spec.options);
  const invocation = restart.spec.build(parsed);
  assert.equal(invocation.operation, "control_server");
  assert.deepEqual(invocation.args, {
    action: "restart",
    launch_options: { mode: "instant", max_len: 32768, port: 8008 },
  });

  const tunnel = findCommand(["model", "tunnel", "start", "--host", "gpu.example.com", "--ssh-port", "22222", "--user", "root", "--remote-port", "8000", "--local-port", "8001"]);
  assert.ok(tunnel);
  const tParsed = parseOptions(tunnel.rest, tunnel.spec.options);
  const tInvocation = tunnel.spec.build(tParsed);
  assert.equal(tInvocation.operation, "control_tunnel");
  assert.deepEqual(tInvocation.args, {
    action: "start",
    ssh: { host: "gpu.example.com", ssh_port: 22222, user: "root", remote_port: 8000, local_port: 8001 },
  });

  const logs = findCommand(["logs", "tail", "--limit", "50", "--level", "error", "--source", "model", "--search", "health"]);
  assert.ok(logs);
  const lParsed = parseOptions(logs.rest, logs.spec.options);
  const lInvocation = logs.spec.build(lParsed);
  assert.equal(lInvocation.operation, "get_logs");
  assert.deepEqual(lInvocation.args, {
    limit: 50,
    level: "error",
    source: "model",
    search: "health",
  });
});

test("CLI accepts --json anywhere and keeps friendly positionals", () => {
  const parsed = parseGlobal(["window", "list", "--json", "--timeout", "5000"]);
  assert.equal(parsed.global.json, true);
  assert.equal(parsed.global.timeoutMs, 5000);
  assert.deepEqual(parsed.tokens, ["window", "list"]);

  const command = findCommand(["execute", "打开", "背包"]);
  assert.ok(command);
  const options = parseOptions(command.rest, command.spec.options);
  const invocation = command.spec.build(options);
  assert.equal(invocation.operation, "execute_subgoal");
  assert.equal(invocation.args.instruction, "打开 背包");

  const attach = findCommand(["window", "attach", "12345", "--preset", "azur-promilia/azur-pc"]);
  assert.ok(attach);
  const attachOptions = parseOptions(attach.rest, attach.spec.options);
  const attachInvocation = attach.spec.build(attachOptions);
  assert.equal(attachInvocation.operation, "attach_window");
  assert.deepEqual(attachInvocation.args, {
    extension_id: "azur-promilia",
    profile_id: "azur-pc",
    hwnd: 12345,
  });
});

test("CLI rejects ambiguous or incomplete arguments", () => {
  assert.throws(() => parseGlobal(["--timeout", "-1"]), UsageError);
  const list = findCommand(["window", "list"]);
  assert.ok(list);
  const half = parseOptions(["--extension", "only"], list.spec.options);
  assert.throws(() => list.spec.build(half), UsageError);
  const attach = findCommand(["window", "attach"]);
  assert.ok(attach);
  assert.throws(() => attach.spec.build(parseOptions([], attach.spec.options)), UsageError);
  assert.throws(() => parseOptions(["--nope", "x"], []), UsageError);
});

test("redact hides provider credentials without touching ordinary text", () => {
  const safe = redact({
    api_key: "sk-should-not-leak",
    nested: { authorization: "Bearer abcdefghijklmnop", message: "Bearer abcdefghijklmnop" },
    title: "蓝色星原",
  });
  assert.deepEqual(safe, {
    nested: { message: "[已脱敏]" },
    title: "蓝色星原",
  });
});

test("aborting a call closes the Control request so input can be released", async () => {
  const server = createServer((request) => {
    request.resume();
  });
  const listening = Promise.withResolvers();
  server.once("error", listening.reject);
  server.listen(0, "127.0.0.1", listening.resolve);
  await listening.promise;
  const { port } = server.address();
  const connectionClosed = Promise.withResolvers();
  server.once("request", (request) => {
    request.once("close", () => connectionClosed.resolve());
  });
  const client = new ControlClient({ url: `http://127.0.0.1:${port}`, token: "local" }, "cli");
  const controller = new AbortController();
  const pending = client.call("observe_game", {}, { signal: controller.signal, timeoutMs: 5000 });
  setTimeout(() => controller.abort(), 50);
  await assert.rejects(pending, (error) => {
    assert.ok(error instanceof ControlError);
    assert.equal(error.code, "cancelled");
    assert.equal(error.toEnvelope().input_sent, false);
    return true;
  });
  await connectionClosed.promise;
  const stopped = Promise.withResolvers();
  server.close(() => stopped.resolve());
  await stopped.promise;
});

test("HTTP MCP transport rejects non-loopback Origin and honours bearer auth", async () => {
  const client = new ControlClient({ url: "http://127.0.0.1:1", token: "unused" });
  const plain = await startHttpServer({ client, port: 0 });
  try {
    const health = await fetch(`http://127.0.0.1:${plain.port}/healthz`);
    assert.equal(health.status, 200);
    const statusResult = Promise.withResolvers();
    const request = httpRequest(`http://127.0.0.1:${plain.port}/mcp`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: "http://evil.example", "content-length": 2 },
    }, (response) => {
      response.resume();
      response.once("end", () => statusResult.resolve(response.statusCode));
    });
    request.once("error", statusResult.reject);
    request.end("{}");
    assert.equal(await statusResult.promise, 403);
  } finally {
    await plain.close();
  }

  const guarded = await startHttpServer({ client, port: 0, token: "local-test-token" });
  try {
    const unauthorized = await fetch(`http://127.0.0.1:${guarded.port}/mcp`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
    });
    assert.equal(unauthorized.status, 401);
  } finally {
    await guarded.close();
  }
});
