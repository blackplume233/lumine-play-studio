import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { createServer, request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { ControlClient, ControlError, lockCandidates, normalizeBaseUrl, OPERATION_TIMEOUTS } from "../dist/control.js";
import { TOOL_DEFINITIONS, TOOL_NAMES } from "../dist/operations.js";
import { GAME_TOOLS, GAME_TOOL_NAMES, SEMANTIC_TOOLS, validateGameTool } from "../dist/game-tools.mjs";
import { UsageError, parseGlobal, parseOptions } from "../dist/cli-args.js";
import { findCommand } from "../dist/cli-spec.js";
import { formatRpcCatalog, formatRpcDescription, parseRpcInvocation, parseRpcListOptions } from "../dist/rpc-cli.js";

const execFileAsync = promisify(execFile);
import { redact } from "../dist/redact.js";
import { startHttpServer } from "../dist/mcp-http.js";
import { createMcpServer } from "../dist/mcp-server.js";
import { controlToolFailure, latestContext, parseTacticalProposal } from "../../planner/main.mjs";

const EXPECTED_TOOLS = [
  "list_rpc",
  "diag_snapshot",
  "list_windows",
  "attach_window",
  "focus_game",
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
  "planner_config",
  "set_autonomy",
  "set_external_access",
  "set_auto_focus",
  "set_bypass_permissions",
  "claim_delegate",
  "focus_pause",
  "resume",
  "resolve_approval",
  "test_single_frame",
  "observe_game",
  "execute_subgoal",
  "stop_execution",
  "request_handoff",
  "delegate_goal",
  "get_goal_status",
  "abort_goal",
  "list_goals",
  "goal_status",
  "resume_goal",
  "pause_goal",
  "cancel_goal",
  "list_tasks",
  "task_status",
  "cancel_task",
  "list_sessions",
  "finish_session",
  "get_decision_evidence",
  "session_replay",
  "get_logs",
  "clear_logs",
  "get_game_context",
  "start_motor",
  "update_goal",
  "pause_motor",
  "stop_motor",
  "ui_click",
  "ui_type_text",
  "ui_tap_key",
  "ui_hold_keys",
  "ui_scroll",
  "ui_sequence",
];

function invokeCli(...tokens) {
  const match = findCommand(tokens);
  assert.ok(match, tokens.join(" "));
  return match.spec.build(parseOptions(match.rest, match.spec.options));
}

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

test("MCP registers the required operations under unique tool names", () => {
  const registeredNames = new Set(TOOL_NAMES);
  assert.equal(registeredNames.size, TOOL_DEFINITIONS.length);
  for (const name of EXPECTED_TOOLS) assert.ok(registeredNames.has(name), `missing MCP tool ${name}`);
  const execute = TOOL_DEFINITIONS.find((definition) => definition.name === "execute_subgoal");
  assert.equal(execute?.operation, "execute_subgoal");
  assert.equal(execute?.annotations.readOnlyHint, false);
  assert.equal(TOOL_DEFINITIONS.find(({ name }) => name === "diag_snapshot")?.annotations.readOnlyHint, true);
  const diag = findCommand(["diag"]);
  assert.deepEqual(diag.spec.build({ positionals: [], options: {} }), { operation: "diag_snapshot", args: {} });
});

test("shared game tool contract validates epoch, targets, keys, text and defaults", () => {
  assert.deepEqual(GAME_TOOL_NAMES, new Set(GAME_TOOLS.map(({ name }) => name)));
  assert.deepEqual(SEMANTIC_TOOLS, new Set(["perform_action", "ui_click", "ui_type_text", "ui_tap_key", "ui_hold_keys", "ui_scroll", "ui_sequence"]));
  assert.deepEqual(validateGameTool("perform_action", { action: " Advance-Dialogue ", repeat: 4, expected_epoch: 7 }),
    { action: "advance_dialogue", repeat: 4, expected_epoch: 7 });
  assert.deepEqual(validateGameTool("pause_motor", {}), { paused: true });
  assert.deepEqual(validateGameTool("pause_motor", { paused: false }), { paused: false });
  assert.deepEqual(validateGameTool("update_goal", { instruction: "  Next room  ", expected_epoch: 0 }),
    { instruction: "Next room", expected_epoch: 0 });
  assert.throws(() => validateGameTool("update_goal", { instruction: "Next room" }), TypeError);
  assert.throws(() => validateGameTool("update_goal", { instruction: "Next room", expected_epoch: "1" }), TypeError);
  assert.throws(() => validateGameTool("update_goal", { instruction: "Next room", expected_epoch: -1 }), TypeError);
  assert.throws(() => validateGameTool("ui_click", { target: { x: 1.01, y: 0 } }), TypeError);
  assert.throws(() => validateGameTool("ui_tap_key", { key: "space", choice: 1 }), TypeError);
  assert.deepEqual(validateGameTool("ui_hold_keys", { keys: ["shift", "w"], duration_ms: 1200, expected_epoch: 4 }),
    { keys: ["shift", "w"], duration_ms: 1200, expected_epoch: 4 });
  for (const keys of [[], ["w", "w"], ["alt", "tab"], ["f12"], ["win"]]) {
    assert.throws(() => validateGameTool("ui_hold_keys", { keys, duration_ms: 1200, expected_epoch: 4 }), TypeError);
  }
  for (const duration_ms of [0, 1.5, 3001]) {
    assert.throws(() => validateGameTool("ui_hold_keys", { keys: ["w"], duration_ms, expected_epoch: 4 }), TypeError);
  }
  assert.throws(() => validateGameTool("ui_hold_keys", { keys: ["w"], duration_ms: 1200 }), TypeError);
  assert.throws(() => validateGameTool("ui_scroll", { delta: 0 }), TypeError);
  assert.equal(validateGameTool("ui_scroll", { delta: -2147483648 }).delta, -2147483648);
  const target = { x: 1, y: 0 };
  assert.equal(GAME_TOOLS.find(({ name }) => name === "ui_type_text").properties.text.pattern, undefined);
  assert.equal(validateGameTool("ui_type_text", { target, text: " 你好🌻 " }).text, " 你好🌻 ");
  assert.throws(() => validateGameTool("ui_type_text", { target, text: "name\n" }), TypeError);
  assert.throws(() => validateGameTool("ui_type_text", { target, text: "name\u0085" }), TypeError);
  assert.throws(() => validateGameTool("ui_type_text", { target, text: "\ud800" }), TypeError);
  assert.throws(() => validateGameTool("ui_type_text", { target, text: "\udfff" }), TypeError);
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
      assert.ok(listed.title, name);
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
    await client.callTool({ name: "ui_sequence", arguments: {
      expected_epoch: 7, steps: [{ type: "wait", duration_ms: 150 }],
    } });
    const session = "0".repeat(32);
    await client.callTool({ name: "get_decision_evidence", arguments: { session_id: session, request_id: "request-1", step: 2 } });
    await client.callTool({ name: "stop_execution", arguments: { session_id: session, reason: "用户停止", preserve_delegate: true } });
    assert.deepEqual(calls, [
      { operation: "ui_click", args: { target: { x: 0, y: 1 }, intent: "advance_dialogue", expected_epoch: 7 } },
      { operation: "pause_motor", args: { paused: true } },
      { operation: "ui_sequence", args: { expected_epoch: 7, steps: [{ type: "wait", duration_ms: 150 }],
        stop_on_epoch_change: true, max_duration_ms: 8000, background: false } },
      { operation: "get_decision_evidence", args: { session_id: session, request_id: "request-1", step: 2 } },
      { operation: "stop_execution", args: { session_id: session, reason: "用户停止" } },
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

test("external CLI and MCP expose bounded execution and API profiles", () => {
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
});

test("CLI can read one decision step and keeps stop scoped to the public arguments", () => {
  const session = "0".repeat(32);
  assert.deepEqual(invokeCli("evidence", "inspect", session, "request-1"),
    { operation: "get_decision_evidence", args: { session_id: session, request_id: "request-1" } });
  assert.deepEqual(invokeCli("evidence", "inspect", session, "request-1", "--step", "4"),
    { operation: "get_decision_evidence", args: { session_id: session, request_id: "request-1", step: 4 } });
  assert.throws(() => invokeCli("evidence", "inspect", session, "request-1", "--step", "0"), UsageError);
  assert.deepEqual(invokeCli("stop", "--session-id", session, "--reason", "用户停止"),
    { operation: "stop_execution", args: { session_id: session, reason: "用户停止" } });
  assert.throws(() => invokeCli("stop", "--preserve-delegate", "true"), UsageError);
});

test("agent config reads and applies partial planner patches", () => {
  assert.deepEqual(invokeCli("agent", "config"), { operation: "planner_config", args: {} });
  assert.deepEqual(invokeCli("agent", "config", "--provider", "pi-provider", "--model", "planner", "--thinking", "xhigh",
    "--system-prompt", "Plan carefully", "--fast-provider", "pi-provider", "--fast-model", "quick", "--fast-thinking", "minimal",
    "--fast-system-prompt", "Respond briefly"), {
    operation: "planner_config", args: {
      provider: "pi-provider", model: "planner", thinking_level: "xhigh", system_prompt: "Plan carefully",
      fast: { provider: "pi-provider", model: "quick", thinking_level: "minimal", system_prompt: "Respond briefly" },
    },
  });
  assert.deepEqual(invokeCli("agent", "config", "--clear-fast", "true"), { operation: "planner_config", args: { fast: null } });
  assert.throws(() => invokeCli("agent", "config", "--clear-fast", "true", "--fast-model", "quick"), UsageError);
  assert.throws(() => invokeCli("agent", "config", "--fast-thinking", "adaptive"), UsageError);
  assert.throws(() => invokeCli("agent", "config", "--provider", "p".repeat(121)), UsageError);
  const schema = TOOL_DEFINITIONS.find(({ name }) => name === "planner_config").schema;
  assert.equal(schema.fast.safeParse(null).success, true);
  assert.equal(schema.slow.safeParse({ thinking_level: "off", system_prompt: "" }).success, true);
  assert.equal(schema.fast.safeParse({ model: "m".repeat(221) }).success, false);
  assert.equal(schema.system_prompt.safeParse("x".repeat(8001)).success, false);
  assert.equal(schema.thinking_level.safeParse("adaptive").success, false);
});

test("external access, approval and log commands forward typed Control arguments", () => {
  const cases = [
    [["access", "mode", "delegate", "--allow-external", "false"], "set_autonomy", { mode: "delegate", allow_external: false }],
    [["access", "external", "false"], "set_external_access", { allow_external: false }],
    [["access", "auto-focus", "false"], "set_auto_focus", { auto_focus: false }],
    [["access", "bypass", "on"], "set_bypass_permissions", { bypass: true }],
    [["access", "bypass", "off"], "set_bypass_permissions", { bypass: false }],
    [["access", "pause"], "focus_pause", {}],
    [["access", "resume", "--allow-external", "true"], "resume", { allow_external: true }],
    [["approval", "resolve", "approval-1", "false"], "resolve_approval", { id: "approval-1", approved: false }],
    [["logs", "clear"], "clear_logs", {}],
  ];
  for (const [tokens, operation, args] of cases) {
    assert.deepEqual(invokeCli(...tokens), { operation, args });
    const definition = TOOL_DEFINITIONS.find(({ name }) => name === operation);
    assert.equal(definition.operation, operation);
    assert.equal(definition.annotations.readOnlyHint, false);
    for (const [field, value] of Object.entries(args)) {
      assert.deepEqual(definition.schema[field].parse(value), value);
      if (typeof value === "boolean") assert.equal(definition.schema[field].safeParse(String(value)).success, false);
    }
  }
  assert.throws(() => invokeCli("access", "mode", "automatic"), UsageError);
  assert.throws(() => invokeCli("access", "external", "1"), UsageError);
  assert.throws(() => invokeCli("access", "bypass", "maybe"), UsageError);
  assert.throws(() => invokeCli("access", "resume", "--allow-external", "yes"), UsageError);
  assert.throws(() => invokeCli("approval", "resolve", "approval-1"), UsageError);
});

test("CLI maps session, model install and Motor lifecycle operations", () => {
  const id = "a".repeat(32);
  const cases = [
    [["window", "focus", "--session-id", id], "focus_game", { session_id: id }],
    [["session", "finish"], "finish_session", {}],
    [["session", "finish", "--session-id", id], "finish_session", { session_id: id }],
    [["session", "frame", id, "frames/00000042.jpg"], "session_frame", { session_id: id, frame_id: "frames/00000042.jpg" }],
    [["model", "install", "--model-dir", "D:/models"], "model_job", { action: "install", model_dir: "D:/models" }],
    [["game", "context", "--session-id", id], "get_game_context", { session_id: id }],
    [["motor", "start", "Advance", "--thinking-mode", "instant"], "start_motor", { instruction: "Advance", thinking_mode: "instant" }],
    [["motor", "update", "Next room", "--expected-epoch", "0"], "update_goal", { instruction: "Next room", expected_epoch: 0 }],
    [["motor", "pause"], "pause_motor", { paused: true }],
    [["motor", "resume"], "pause_motor", { paused: false }],
    [["motor", "stop", "--reason", "Done"], "stop_motor", { reason: "Done" }],
  ];
  for (const [tokens, operation, args] of cases) assert.deepEqual(invokeCli(...tokens), { operation, args });
  assert.throws(() => invokeCli("session", "frame", id, "../recording.mp4"), UsageError);
  assert.throws(() => invokeCli("motor", "update", "Next room"), UsageError);
  assert.throws(() => invokeCli("motor", "start", "Advance", "--expected-epoch", "9007199254740992"), UsageError);
  assert.equal(OPERATION_TIMEOUTS.finish_session, 300_000);
});

test("CLI reads model patches and game sequences from JSON files", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "lumine-cli-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "arguments.json");
  const patchArgs = ["model", "config", "--patch-file", path];
  const patch = {
    backend: "remote", active_model_dir: "D:/models", saved_models: [], saved_remotes: [],
    launch_options: { port: 8008 }, ssh_config: { host: "gpu.example.com" },
    api_profiles: [{ id: "vision", protocol: "openai_compat" }], active_api_profile: "vision",
  };
  writeFileSync(path, `\uFEFF${JSON.stringify(patch)}`);
  assert.deepEqual(invokeCli(...patchArgs), { operation: "model_config", args: patch });
  assert.throws(() => invokeCli(...patchArgs, "--backend", "local"), UsageError);
  writeFileSync(path, '{"__proto__":{},"caller":"ui"}');
  assert.throws(() => invokeCli(...patchArgs), UsageError);

  const steps = [{ type: "tap", key: "enter" }, { type: "wait", duration_ms: 200 }];
  const sequenceArgs = ["game", "sequence", "--steps-file", path];
  writeFileSync(path, JSON.stringify(steps));
  assert.deepEqual(invokeCli(...sequenceArgs, "--expected-epoch", "0", "--background", "true",
    "--max-duration-ms", "3000", "--stop-on-epoch-change", "false"), {
    operation: "ui_sequence", args: {
      steps, expected_epoch: 0, background: true, max_duration_ms: 3000, stop_on_epoch_change: false,
    },
  });
  assert.throws(() => invokeCli(...sequenceArgs), UsageError);
  assert.throws(() => invokeCli(...sequenceArgs, "--expected-epoch", "0", "--max-duration-ms", "199"), UsageError);
  assert.throws(() => invokeCli(...sequenceArgs, "--expected-epoch", "0", "--background", "yes"), UsageError);
  assert.throws(() => invokeCli(...patchArgs), UsageError);
  writeFileSync(path, "[");
  assert.throws(() => invokeCli(...sequenceArgs, "--expected-epoch", "0"), UsageError);
});

test("persistent goal and background task CLI contracts validate IDs and filters", () => {
  const goal = "f".repeat(32);
  const task = "11111111-2222-3333-4444-555555555555";
  const invoke = (...args) => {
    const command = findCommand(args);
    return command.spec.build(parseOptions(command.rest, command.spec.options));
  };
  assert.deepEqual(invoke("goal", "resume", goal, "--session-id", "a".repeat(32)), {
    operation: "resume_goal", args: { goal_id: goal, session_id: "a".repeat(32) },
  });
  assert.deepEqual(invoke("task", "list", "--goal-id", goal, "--active", "true"), {
    operation: "list_tasks", args: { goal_id: goal, active: true },
  });
  assert.deepEqual(invoke("task", "cancel", task), { operation: "cancel_task", args: { task_id: task } });
  assert.throws(() => invoke("goal", "status", task), UsageError);
  assert.throws(() => invoke("task", "list", "--active", "invalid"), UsageError);
  assert.equal(TOOL_DEFINITIONS.find(({ name }) => name === "task_status").schema.task_id.safeParse(task).success, true);
  assert.equal(TOOL_DEFINITIONS.find(({ name }) => name === "resume_goal").schema.goal_id.safeParse(task).success, false);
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

test("thin RPC CLI parses dynamic schemas and executes live Control RPCs", async () => {
  const sampleSpec = {
    operation: "set_bypass_permissions",
    category: "access",
    summary: "开启或关闭 Bypass 自动委托授权",
    read_only: false,
    timeout_ms: 25_000,
    params: {
      bypass: { type: "boolean", required: true, description: "是否启用 Bypass" },
      note: { type: "string", description: "备注" },
      retries: { type: "integer", description: "重试次数" },
      threshold: { type: "number", description: "阈值" },
      tags: { type: "array", description: "标签" },
      mode: { type: "string", enum: ["auto", "manual"], description: "模式" },
    },
  };

  assert.deepEqual(parseRpcInvocation(["--bypass", "--retries", "3", "--threshold", "0.75", "--tags", '["a"]', "--mode", "auto"], sampleSpec), {
    bypass: true, retries: 3, threshold: 0.75, tags: ["a"], mode: "auto",
  });
  assert.deepEqual(parseRpcInvocation(["--args", '{"bypass":false,"note":"ok"}', "--bypass", "true"], sampleSpec), {
    bypass: true, note: "ok",
  });
  assert.deepEqual(parseRpcListOptions(["--category", "access", "--readonly", "--search", "bypass"]), {
    category: "access", read_only: true, search: "bypass",
  });
  assert.throws(() => parseRpcInvocation([], sampleSpec), UsageError);
  assert.throws(() => parseRpcInvocation(["--unknown", "1"], sampleSpec), UsageError);
  assert.throws(() => parseRpcInvocation(["--bypass", "--mode", "bad"], sampleSpec), UsageError);
  assert.match(formatRpcDescription(sampleSpec), /set_bypass_permissions/);
  assert.match(formatRpcCatalog({ count: 1, operations: [sampleSpec] }), /set_bypass_permissions/);

  const calls = [];
  const server = createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const { operation, args } = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      calls.push({ operation, args });
      let result = {};
      if (operation === "list_rpc") {
        result = { count: 2, operations: [sampleSpec, { operation: "claim_delegate", category: "access", summary: "主动申请委托权限", read_only: false, timeout_ms: 15_000, params: {} }] };
      } else if (operation === "set_bypass_permissions") {
        result = { bypass_permissions: args.bypass, autonomy: "delegate" };
      } else if (operation === "claim_delegate") {
        result = { granted: true, session_id: "mock" };
      }
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ ok: true, result }));
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  const baseArgs = [join(import.meta.dirname, "..", "dist", "cli.js"), "--url", `http://127.0.0.1:${port}`, "--token", "local"];
  try {
    const listOut = await execFileAsync(process.execPath, [...baseArgs, "rpc", "list", "--json"]);
    assert.equal(JSON.parse(listOut.stdout).result.count, 2);

    const descOut = await execFileAsync(process.execPath, [...baseArgs, "rpc", "describe", "set_bypass_permissions"]);
    assert.match(descOut.stdout, /--bypass/);

    const callOut = await execFileAsync(process.execPath, [...baseArgs, "rpc", "call", "set_bypass_permissions", "--bypass", "--json"]);
    assert.deepEqual(JSON.parse(callOut.stdout), { ok: true, result: { bypass_permissions: true, autonomy: "delegate" } });

    const directOut = await execFileAsync(process.execPath, [...baseArgs, "claim_delegate", "--json"]);
    assert.deepEqual(JSON.parse(directOut.stdout), { ok: true, result: { granted: true, session_id: "mock" } });

    assert.deepEqual(
      calls.filter((c) => c.operation !== "list_rpc"),
      [
        { operation: "set_bypass_permissions", args: { bypass: true } },
        { operation: "claim_delegate", args: {} },
      ],
    );
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});
