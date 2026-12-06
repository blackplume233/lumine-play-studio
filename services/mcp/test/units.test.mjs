import test from "node:test";
import assert from "node:assert/strict";
import { createServer, request as httpRequest } from "node:http";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { ControlClient, ControlError, lockCandidates, normalizeBaseUrl } from "../dist/control.js";
import { TOOL_DEFINITIONS, TOOL_NAMES } from "../dist/operations.js";
import { GAME_TOOLS, GAME_TOOL_NAMES, SEMANTIC_TOOLS, validateGameTool } from "../dist/game-tools.mjs";
import { UsageError, parseGlobal, parseOptions } from "../dist/cli-args.js";
import { findCommand } from "../dist/cli-spec.js";
import { redact } from "../dist/redact.js";
import { startHttpServer } from "../dist/mcp-http.js";
import { createMcpServer } from "../dist/mcp-server.js";
import { controlToolFailure, latestContext, parseTacticalProposal } from "../../planner/main.mjs";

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
  "get_game_context",
  "start_motor",
  "update_goal",
  "pause_motor",
  "stop_motor",
  "ui_click",
  "ui_type_text",
  "ui_tap_key",
  "ui_scroll",
];

test("normalizeBaseUrl accepts only loopback roots", () => {
  assert.equal(normalizeBaseUrl("http://127.0.0.1:43123/"), "http://127.0.0.1:43123");
  assert.equal(normalizeBaseUrl("http://localhost:8765"), "http://localhost:8765");
  assert.equal(normalizeBaseUrl("http://[::1]:8765/"), "http://[::1]:8765");
  assert.throws(() => normalizeBaseUrl("http://192.168.1.2:8765"), ControlError);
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

test("MCP exposes the legacy and game tools with unique names", () => {
  assert.equal(TOOL_DEFINITIONS.length, EXPECTED_TOOLS.length);
  assert.deepEqual([...TOOL_NAMES].sort(), [...EXPECTED_TOOLS].sort());
  assert.equal(new Set(TOOL_NAMES).size, TOOL_NAMES.length);
  const execute = TOOL_DEFINITIONS.find((definition) => definition.name === "execute_subgoal");
  assert.equal(execute?.operation, "execute_subgoal");
  assert.equal(execute?.annotations.readOnlyHint, false);
});

test("shared game tool contract validates epoch, targets, keys, text and defaults", () => {
  assert.deepEqual(GAME_TOOL_NAMES, new Set(GAME_TOOLS.map(({ name }) => name)));
  assert.deepEqual(SEMANTIC_TOOLS, new Set(["ui_click", "ui_type_text", "ui_tap_key", "ui_scroll"]));
  assert.deepEqual(validateGameTool("pause_motor", {}), { paused: true });
  assert.deepEqual(validateGameTool("pause_motor", { paused: false }), { paused: false });
  assert.deepEqual(validateGameTool("update_goal", { instruction: "  Next room  ", expected_epoch: 0 }),
    { instruction: "Next room", expected_epoch: 0 });
  assert.throws(() => validateGameTool("update_goal", { instruction: "Next room" }), TypeError);
  assert.throws(() => validateGameTool("update_goal", { instruction: "Next room", expected_epoch: "1" }), TypeError);
  assert.throws(() => validateGameTool("update_goal", { instruction: "Next room", expected_epoch: -1 }), TypeError);
  assert.throws(() => validateGameTool("ui_click", { target: { x: 1.01, y: 0 } }), TypeError);
  assert.throws(() => validateGameTool("ui_tap_key", { key: "space", choice: 1 }), TypeError);
  assert.throws(() => validateGameTool("ui_scroll", { delta: 0 }), TypeError);
  assert.equal(validateGameTool("ui_scroll", { delta: -2147483648 }).delta, -2147483648);
  const target = { x: 1, y: 0 };
  assert.equal(validateGameTool("ui_type_text", { target, text: " 你好🌻 " }).text, " 你好🌻 ");
  assert.throws(() => validateGameTool("ui_type_text", { target, text: "name\n" }), TypeError);
  assert.throws(() => validateGameTool("ui_type_text", { target, text: "\ud800" }), TypeError);
});

test("MCP advertises and forwards the shared game tool contract", async () => {
  const calls = [];
  const server = createMcpServer({ call: async (operation, args) => {
    calls.push({ operation, args });
    return { input_sent: false };
  } });
  const client = new Client({ name: "game-tools-test", version: "1" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  try {
    await client.connect(clientTransport);
    const { tools } = await client.listTools();
    for (const { name, properties, required, readOnly } of GAME_TOOLS) {
      const listed = tools.find((tool) => tool.name === name);
      assert.ok(listed, name);
      assert.deepEqual(Object.keys(listed.inputSchema.properties).sort(), Object.keys(properties).sort());
      assert.deepEqual([...(listed.inputSchema.required ?? [])].sort(), [...required].sort());
      assert.equal(listed.annotations.readOnlyHint, readOnly);
    }
    const invalid = await client.callTool({ name: "ui_tap_key", arguments: { key: "space", choice: 1 } });
    assert.equal(invalid.isError, true);
    assert.equal(invalid.structuredContent.error.code, "invalid_argument");
    assert.equal(invalid.structuredContent.error.input_sent, false);
    await client.callTool({ name: "ui_click", arguments: {
      target: { x: 0, y: 1 }, intent: " ADVANCE-DIALOGUE ", expected_epoch: 7,
      grant_id: "untrusted", source: "untrusted",
    } });
    await client.callTool({ name: "pause_motor", arguments: {} });
    assert.deepEqual(calls, [
      { operation: "ui_click", args: { target: { x: 0, y: 1 }, intent: "advance_dialogue", expected_epoch: 7 } },
      { operation: "pause_motor", args: { paused: true } },
    ]);
  } finally {
    await client.close();
    await server.close();
  }
});

test("strategic mailbox retains only the newest context and frame", () => {
  const initial = { runtime: { world_epoch: 2 }, preview: { frame_id: 3 } };
  const newest = { runtime: { world_epoch: 3 }, preview: { frame_id: 5 } };
  assert.strictEqual(latestContext(undefined, initial), initial);
  assert.strictEqual(latestContext(initial, newest), newest);
  assert.strictEqual(latestContext(newest, initial), newest);
  assert.strictEqual(latestContext(newest, undefined), newest);
  assert.strictEqual(latestContext(newest, { runtime: { world_epoch: 3 }, preview: { frame_id: 4 } }), newest);
});

test("strategic planner exposes stale epoch and zero input in tool failure metadata", () => {
  const failure = { error: "游戏状态已变化", code: "stale_world_epoch", input_sent: false };
  const result = controlToolFailure({ ...failure, result: { unrelated: true } });
  assert.deepEqual(result.details, failure);
  assert.deepEqual(JSON.parse(result.content[0].text), failure);
});

test("tactical planner returns one validated proposal without granting control or supplying epoch", () => {
  const call = { type: "toolCall", name: "ui_tap_key", arguments: {
    key: " SPACE ", session_id: "f".repeat(32), expected_epoch: 9, grant_id: "untrusted",
  } };
  const proposal = (...content) => parseTacticalProposal({ stopReason: "toolUse", content });
  assert.deepEqual(proposal(call), { operation: "ui_tap_key", args: { key: "space" } });
  assert.equal(proposal(call, call).operation, "request_handoff");
  assert.equal(proposal({ ...call, name: "start_motor" }).operation, "request_handoff");
  assert.equal(proposal({ ...call, arguments: { choice: 0 } }).operation, "request_handoff");
  assert.equal(parseTacticalProposal({ stopReason: "stop", content: [{ type: "text", text: "ui_tap_key" }] }).operation,
    "request_handoff");
  assert.deepEqual(proposal({ ...call, name: "request_handoff", arguments: { reason: "需要玩家确认" } }),
    { operation: "request_handoff", args: { reason: "需要玩家确认" } });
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

test("external CLI and MCP expose bounded execution and API profiles without grant controls", () => {
  const execute = findCommand(["execute", "Advance", "--max-steps", "40", "--max-seconds", "2.5", "--thinking-mode", "instant", "--reset", "true"]);
  assert.deepEqual(execute.spec.build(parseOptions(execute.rest, execute.spec.options)).args,
    { instruction: "Advance", max_steps: 40, max_seconds: 2.5, thinking_mode: "instant", reset: true });
  const config = findCommand(["model", "config", "--api-profile", "vision", "--protocol", "openai_compat", "--endpoint", "https://vision.example.com/v1"]);
  assert.deepEqual(config.spec.build(parseOptions(config.rest, config.spec.options)).args,
    { endpoint: "https://vision.example.com/v1", inference_api: { id: "vision", protocol: "openai_compat" } });
  const executeSchema = TOOL_DEFINITIONS.find(({ name }) => name === "execute_subgoal").schema;
  assert.equal(executeSchema.max_steps.safeParse(40).success, true);
  assert.equal(executeSchema.max_steps.safeParse(41).success, false);
  assert.equal(executeSchema.max_seconds.safeParse(2.5).success, true);
  assert.equal(executeSchema.reset.safeParse("true").success, false);
  const configSchema = TOOL_DEFINITIONS.find(({ name }) => name === "model_config").schema;
  assert.equal(configSchema.api_profiles.safeParse([{ id: "vision", protocol: "openai_compat" }]).success, true);
  assert.equal(configSchema.inference_api.safeParse({ protocol: "unsupported" }).success, false);
  assert.ok(!TOOL_NAMES.includes("set_autonomy") && !TOOL_NAMES.includes("set_external_access"));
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
