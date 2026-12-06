import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { WebSocket } from 'ws';
import { startControl } from './main.mjs';
import { AgentRun, EventType, redact } from './ag-ui.mjs';

const sessionId = '12'.repeat(16);
const preset = { extension_id: 'game', profile_id: 'default' };
const target = { hwnd: 123, pid: 456, started: 1, title: 'Game' };
const firstFrame = 'frames/00000001.jpg';
const afterFrame = 'frames/00000003.jpg';
const afterImage = 'anBlZw==';

async function setup(t) {
  const data = await mkdtemp(join(tmpdir(), 'lumine-control-'));
  const secret = 'fixture-private-desktop-key';
  const service = await startControl({ data, uiToken: secret });
  t.after(async () => {
    await service.close();
    await rm(data, { recursive: true, force: true });
  });
  async function call(operation, args = {}, { token = service.info.token, caller = 'cli', origin } = {}) {
    const response = await fetch(`${service.info.url}/rpc`, { method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'content-type': 'application/json', 'x-lumine-caller': caller, ...(origin ? { origin } : {}) },
      body: JSON.stringify({ operation, args }) });
    return { status: response.status, body: await response.json() };
  }
  return { data, secret, service, call };
}

function assertDenied({ status, body }) {
  assert.equal(status, 403);
  assert.deepEqual({ code: body.error.code, input_sent: body.error.input_sent }, { code: 'input_not_authorized', input_sent: false });
}

async function fakeSession(t, { data, service }) {
  const session = service.kernel.session;
  await mkdir(join(data, 'sessions', sessionId), { recursive: true });
  const requests = [];
  let grant;
  let motor;
  const fixture = {
    requests,
    focused: true,
    worldEpoch: 7,
    inflight: false,
    semanticFailure: undefined,
    startBarrier: undefined,
    event(event, fields = {}) {
      session.emit('record', { type: 'game_event', session_id: sessionId, event,
        world_epoch: fixture.worldEpoch, interaction_mode: 'ui_cursor_free', ...fields });
    },
    frame(file, frame_id) { session.emit('record', { type: 'frame', session_id: sessionId, file, frame_id }); },
    async focus() { fixture.focused = true; },
    loseFocus() { fixture.focused = false; update('suspended', '游戏窗口失去前台焦点'); },
    takeOver() { update('revoked', '玩家按 Ctrl+F12 接管'); },
  };
  function update(state, reason) {
    if (!grant) return;
    grant.state = state;
    session.emit('record', { type: 'grant', state, session_id: sessionId, grant_id: grant.id, mode: grant.mode, reason });
    if (state === 'revoked') grant = undefined;
  }
  t.mock.method(session, 'request', async (op, args) => {
    requests.push({ op, ...args });
    switch (op) {
      case 'library': return { extensions: [{ extension_id: preset.extension_id, profiles: [{ ...preset, label: 'Test game', controls: 'W', scenario: 'Hall' }] }] };
      case 'attach': return { session_id: sessionId, target };
      case 'grant':
        if (args.resume_grant_id) assert.deepEqual([grant.id, grant.state], [args.resume_grant_id, 'suspended']);
        grant = { id: args.resume_grant_id ?? args.grant_id, mode: args.mode };
        update(fixture.focused ? 'active' : 'pending');
        return { grant_id: grant.id };
      case 'status': return {
        session_id: sessionId, focused: fixture.focused, grant,
        granted: grant?.state === 'active', grant_pending: grant?.state === 'pending',
        inflight: fixture.inflight,
        suspended_grant_id: grant?.state === 'suspended' ? grant.id : null,
      };
      case 'focus':
        await fixture.focus();
        if (fixture.focused && grant?.state === 'pending') update('active');
        return { focused: fixture.focused };
      case 'stop':
        motor = undefined;
        update('revoked', args.reason);
        return { released: true };
      case 'finish': return { finished: true };
      case 'observe': return { file: afterFrame, frame_id: 3, image: afterImage };
      case 'replay': return fixture.replay;
      case 'get_game_context': return { session_id: sessionId, static: {}, capabilities: {},
        runtime: { world_epoch: fixture.worldEpoch }, motor: motor ? { state: 'running', request_id: motor } : { state: 'stopped' } };
      case 'start_motor':
      case 'update_goal':
      case 'pause_motor':
      case 'stop_motor':
      case 'ui_click':
      case 'ui_type_text':
      case 'ui_tap_key':
      case 'ui_scroll': {
        assert.equal(args.session_id, sessionId);
        assert.equal(args.grant_id, grant?.id);
        assert.equal(grant?.state, 'active');
        if (args.expected_epoch !== undefined && args.expected_epoch !== fixture.worldEpoch) {
          return { code: 'stale_world_epoch', error: 'world changed', input_sent: false };
        }
        if (op.startsWith('ui_')) return fixture.semanticFailure ?? { input_sent: true };
        assert.equal(grant.mode, 'delegate');
        if (op === 'start_motor') {
          motor = args.motor_id;
          await fixture.startBarrier?.();
          return { state: 'running', request_id: args.motor_id, input_sent: false };
        }
        assert.equal(args.motor_id, motor);
        if (op === 'stop_motor') motor = undefined;
        return { input_sent: false };
      }
      case 'set_endpoint': return { endpoint: args.endpoint };
      case 'tunnel_start': return { state: 'running', endpoint: 'http://127.0.0.1:8086' };
      case 'model_start': return { state: 'running', endpoint: 'http://127.0.0.1:8087' };
      case 'execute': {
        assert.equal(fixture.focused, true);
        assert.equal(grant?.state, 'active');
        assert.equal(args.grant_id, grant.id);
        const evidence = { request_id: 'decision-1', submission_session_id: sessionId, instruction: args.instruction,
          frame: firstFrame, frame_id: 1, elapsed: 0, input_sent: true, duration: 0.5, thoughts: ['Go forward'] };
        session.emit('record', { type: 'decision', session_id: sessionId, ...evidence, step: 1 });
        const result = { ...evidence, steps_executed: 2, stop_reason: 'max_steps', slices: [{ sent: true }],
          after_frame: afterFrame, after_frame_id: 3, after_image: afterImage, sash: { episode: '1/2' } };
        session.emit('record', { type: 'result', result });
        return result;
      }
      default: throw new Error(`Unexpected session request ${op}`);
    }
  });
  return fixture;
}

function fakePlanner(t, service) {
  const planner = service.kernel.planner;
  const { promise: done, resolve: finish } = Promise.withResolvers();
  const { promise: prompted, resolve: ready } = Promise.withResolvers();
  const fixture = { tactical: async () => ({}) };
  t.mock.method(planner, 'request', async (op, args) => {
    if (op === 'prompt') { ready(); return done; }
    if (op === 'tactical') return fixture.tactical(args);
    if (op === 'cancel') finish({});
    return {};
  });
  t.mock.method(planner, 'notify', (op, response) => planner.emit(op, response));
  return { prompted, planner, finish, fixture, async tool(name, args = {}) {
    const response = once(planner, 'tool_response');
    planner.emit('record', { type: 'tool', session_id: sessionId, id: name, call_id: `call-${name}`, name, args });
    const [reply] = await response;
    assert.equal(reply.tool_id, name);
    return reply;
  } };
}

async function attach(call) {
  assert.equal((await call('attach_window', { ...preset, hwnd: target.hwnd })).status, 200);
}

test('external callers cannot forge a player grant, even using the UI source label', async (t) => {
  const { data, secret, service, call } = await setup(t);
  for (const [operation, args] of [
    ['set_autonomy', { mode: 'delegate', allow_external: true }],
    ['set_external_access', { allow_external: true }],
    ['delegate_goal', { text: 'test' }],
    ['resolve_approval', { id: 'forged', approved: true }],
    ['execute_subgoal', { instruction: 'test', granted: true, caller: 'ui' }],
  ]) {
    const result = await call(operation, args, { caller: 'ui' });
    assert.equal(result.status, 403);
    assert.equal(result.body.error.code, 'input_not_authorized');
    assert.equal(result.body.error.input_sent, false);
  }
  const locked = JSON.parse(await readFile(join(data, 'runtime.json')));
  assert.equal(locked.url, service.info.url);
  assert.notEqual(locked.token, secret);
  assert.equal((await call('state', {}, { token: secret, origin: 'http://127.0.0.1:1420' })).status, 401);
  const audit = (await readFile(join(data, 'control-audit.jsonl'), 'utf8')).trim().split('\n').map(JSON.parse);
  assert.deepEqual(audit.map(({ caller, status }) => ({ caller, status })),
    Array(5).fill({ caller: 'cli', status: 'input_not_authorized' }));
});

test('runtime sends live AG-UI state and applies advise even to the trusted endpoint', async (t) => {
  const { secret, service, call } = await setup(t);
  const socket = new WebSocket(`${service.info.url.replace('http:', 'ws:')}/events?token=${service.info.token}`);
  t.after(() => socket.terminate());
  const [snapshot] = await once(socket, 'message');
  assert.equal(JSON.parse(snapshot).snapshot.autonomy, 'approve');
  const updates = [];
  socket.on('message', (message) => updates.push(JSON.parse(message)));
  assert.equal((await call('set_autonomy', { mode: 'advise' }, { token: secret })).body.ok, true);
  assert(updates.some((event) => event.type === EventType.STATE_DELTA && event.delta.some(({ path, value }) => path === '/autonomy' && value === 'advise')));
  const { body } = await call('execute_subgoal', { instruction: 'test' }, { token: secret });
  assert.equal(body.error.input_sent, false);
  assert.match(body.error.message, /仅建议/);
});

test('media ranges are authenticated and constrained to the resolved session directory', async (t) => {
  const { data, service, call } = await setup(t);
  const directory = join(data, 'sessions', sessionId);
  await mkdir(join(directory, 'frames'), { recursive: true });
  await writeFile(join(directory, 'recording.mp4'), '0123456789');
  await writeFile(join(directory, 'frames', '00000012.jpg'), 'jpeg');
  const video = `${service.info.url}/media/${sessionId}/recording.mp4`;
  assert.equal((await fetch(video)).status, 401);
  const partial = await fetch(`${video}?token=${service.info.token}`, { headers: { range: 'bytes=2-4' } });
  assert.equal(partial.status, 206);
  assert.equal(partial.headers.get('content-range'), 'bytes 2-4/10');
  assert.equal(await partial.text(), '234');
  const frame = await call('session_frame', { session_id: sessionId, frame_id: '12' }, { caller: 'mcp' });
  assert.deepEqual(frame.body.result, { mimeType: 'image/jpeg', blob: 'anBlZw==', url: `/media/${sessionId}/frames/00000012.jpg` });
  const invalid = await call('session_frame', { session_id: sessionId, frame_id: '../../recording.mp4' });
  assert.equal(invalid.body.ok, false);
});

test('AG-UI preserves reasoning, separate tool results and redaction in one run', () => {
  const events = [];
  const run = new AgentRun((event) => events.push(event), 'thread', 'run');
  run.start();
  run.delta('正在观察', true);
  run.tool('call', 'observe_game', {});
  run.toolResult('call', { target: '窗口', api_key: 'credential', error: 'Bearer secret-token-value' });
  run.delta('已观察');
  run.finish();
  assert.deepEqual(events.map(({ type }) => type), [
    EventType.RUN_STARTED, EventType.REASONING_START, EventType.REASONING_MESSAGE_START, EventType.REASONING_MESSAGE_CONTENT,
    EventType.REASONING_MESSAGE_END, EventType.REASONING_END, EventType.TOOL_CALL_START, EventType.TOOL_CALL_ARGS, EventType.TOOL_CALL_END,
    EventType.TOOL_CALL_RESULT, EventType.TEXT_MESSAGE_START, EventType.TEXT_MESSAGE_CONTENT, EventType.TEXT_MESSAGE_END, EventType.RUN_FINISHED,
  ]);
  assert.equal(events[9].toolCallId, 'call');
  assert.deepEqual(JSON.parse(events[9].content), { target: '窗口', error: '[已脱敏]' });
  assert.equal(redact('api_key="token123"'), 'api_key="[已脱敏]"');
});

test('model_config persists launch options, validates bounds, and protects restart on missing config.json', async (t) => {
  const { data, call } = await setup(t);
  const initial = await call('model_config', {});
  assert.equal(initial.status, 200);
  assert.equal(initial.body.ok, true);
  assert.equal(initial.body.result.launch_options.port, 8000);
  assert.equal(initial.body.result.launch_options.kv_cache_dtype, 'fp8');

  const updated = await call('model_config', {
    active_model_dir: 'C:\\path\\to\\Lumine2-A',
    saved_models: [
      { id: 'a', label: 'Lumine 2 A', path: 'C:\\path\\to\\Lumine2-A' },
      { id: 'b', label: 'Lumine 2 B', path: 'C:\\path\\to\\Lumine2-B' },
    ],
    launch_options: {
      mode: 'instant',
      port: 8012,
      max_len: 65536,
      action_window_frames: 90,
      kv_cache_dtype: 'bf16',
    },
  });
  assert.equal(updated.status, 200);
  assert.equal(updated.body.result.endpoint, 'http://127.0.0.1:8012');
  assert.equal(updated.body.result.launch_options.mode, 'instant');
  assert.equal(updated.body.result.saved_models.length, 2);

  const persisted = JSON.parse(await readFile(join(data, 'control-settings.json'), 'utf8'));
  assert.equal(persisted.active_model_dir, 'C:\\path\\to\\Lumine2-A');
  assert.equal(persisted.launch_options.max_len, 65536);

  const badPort = await call('model_config', { launch_options: { port: 80 } });
  assert.equal(badPort.status, 400);
  assert.equal(badPort.body.ok, false);

  const badMode = await call('model_config', { launch_options: { mode: 'turbo; rm -rf /' } });
  assert.equal(badMode.status, 400);
  assert.equal(badMode.body.ok, false);

  const badRestart = await call('control_server', { action: 'restart', model_dir: join(data, 'missing-model') });
  assert.equal(badRestart.status, 400);
  assert.equal(badRestart.body.ok, false);
  assert.match(badRestart.body.error.message, /config\.json/);
});

test('remote GPU endpoints, SSH tunnel validation, SSRF guards, and private api_token handling', async (t) => {
  const { call } = await setup(t);
  const remote = await call('model_config', {
    backend: 'remote',
    endpoint: 'https://gpu-8000.example.com/',
    api_token: 'secret-remote-bearer-token',
    saved_remotes: [
      { id: 'autodl', label: 'AutoDL 5090', mode: 'ssh', ssh: { host: 'gpu.example.com', ssh_port: 22222, user: 'root', remote_port: 8000, local_port: 8000 } },
      { id: 'lan', label: '客厅 4090', mode: 'direct', endpoint: 'http://192.0.2.50:8000' },
    ],
  });
  assert.equal(remote.status, 200);
  assert.equal(remote.body.ok, true);
  assert.equal(remote.body.result.backend, 'remote');
  assert.equal(remote.body.result.endpoint, 'https://gpu-8000.example.com');
  assert.equal(remote.body.result.has_api_token, true);
  assert.equal('api_token' in remote.body.result, false);
  assert.equal('remote_api_token' in remote.body.result, false);
  assert.equal(remote.body.result.saved_remotes.length, 2);

  const ssrf = await call('model_config', { endpoint: 'http://169.254.169.254' });
  assert.equal(ssrf.status, 400);
  assert.equal(ssrf.body.ok, false);

  const embedded = await call('model_config', { endpoint: 'https://u:p@gpu.example.com' });
  assert.equal(embedded.status, 400);

  const badSsh = await call('model_config', { ssh_config: { host: '-oProxyCommand=calc' } });
  assert.equal(badSsh.status, 400);
});

test('dedicated studio.log persists redacted entries, supports filtering, and restricts clear_logs to UI', async (t) => {
  const { call, data, secret } = await setup(t);
  await call('model_config', {
    backend: 'remote',
    endpoint: 'https://logs-test.example.com',
    api_token: 'super-secret-token-value-123456',
  });
  await call('model_config', { endpoint: 'http://169.254.169.254' });

  const allLogs = await call('get_logs', { limit: 50 });
  assert.equal(allLogs.status, 200);
  assert.equal(allLogs.body.ok, true);
  assert.equal(allLogs.body.result.path, join(data, 'logs', 'studio.log'));
  assert.ok(allLogs.body.result.entries.length >= 3);

  const rawFile = await readFile(join(data, 'logs', 'studio.log'), 'utf8');
  assert.equal(rawFile.includes('super-secret-token-value-123456'), false);

  const errorsOnly = await call('get_logs', { level: 'error', source: 'model' });
  assert.equal(errorsOnly.status, 200);
  assert.ok(errorsOnly.body.result.entries.some((item) => item.message.includes('model_config 失败')));

  const cliClear = await call('clear_logs', {}, { caller: 'cli' });
  assert.equal(cliClear.status, 403);
  assert.equal(cliClear.body.error.code, 'input_not_authorized');

  const uiClear = await call('clear_logs', {}, { token: secret, caller: 'ui' });
  assert.equal(uiClear.status, 200);
  assert.equal(uiClear.body.result.cleared, true);
  const afterClear = await call('get_logs', { limit: 10 });
  assert.equal(afterClear.body.result.entries.length, 1);
  assert.match(afterClear.body.result.entries[0].message, /已清空工作台日志文件/);
});

test('external access and autonomy persist independently through pause, stop and restart', async (t) => {
  const { data, secret, call, service } = await setup(t);
  const ui = { token: secret };
  assert.equal((await call('state')).body.result.allow_external, false);
  assert.equal((await call('set_external_access', { allow_external: true }, ui)).body.result.allow_external, true);
  for (const mode of ['advise', 'approve']) {
    assert.equal((await call('set_autonomy', { mode }, ui)).body.result.allow_external, true);
    assertDenied(await call('delegate_goal', { text: 'denied without delegate' }, { caller: 'mcp' }));
    assertDenied(await call('execute_subgoal', { instruction: 'denied without delegate' }));
  }
  assert.equal((await call('focus_pause', {}, ui)).status, 200);
  assert.equal((await call('stop_execution', {}, ui)).status, 200);
  await service.close();
  const restarted = await startControl({ data, uiToken: secret });
  try {
    const state = restarted.kernel.snapshot().snapshot;
    assert.deepEqual([state.autonomy, state.allow_external, state.owner], ['approve', true, 'player']);
    assert.equal((await restarted.kernel.call('set_external_access', { allow_external: false }, 'ui')).allow_external, false);
  } finally { await restarted.close(); }
});

test('delegate re-arms the same grant after focus loss and rejects hard takeover, rebind and disabled access', async (t) => {
  const studio = await setup(t);
  const { call, secret } = studio;
  const session = await fakeSession(t, studio);
  const ui = { token: secret };
  const delegate = () => call('set_autonomy', { mode: 'delegate' }, ui);
  const execute = () => call('execute_subgoal', { instruction: 'Advance', max_steps: 2, max_seconds: 1.5 }, { caller: 'mcp' });
  await attach(call);
  assert.equal((await delegate()).status, 200);
  assertDenied(await execute());
  assertDenied(await call('delegate_goal', { text: 'denied without allow_external' }));
  assert.equal((await call('set_external_access', { allow_external: true }, ui)).status, 200);
  const original = session.requests.find((item) => item.op === 'grant').grant_id;
  session.loseFocus();
  assert.deepEqual([(await call('state')).body.result.owner, (await call('state')).body.result.allow_external], ['player', true]);
  const executed = await execute();
  assert.equal(executed.body.result.after_frame_url, `/media/${sessionId}/${afterFrame}`);
  assert.deepEqual(session.requests.filter((item) => item.op === 'grant').at(-1).resume_grant_id, original);
  assert.deepEqual(session.requests.find((item) => item.op === 'execute').max_seconds, 1.5);
  assert.equal((await call('execute_subgoal', { instruction: 'Advance', max_steps: 41 })).status, 400);

  session.loseFocus();
  session.takeOver();
  assertDenied(await execute());
  assertDenied(await call('delegate_goal', { text: 'denied after hotkey' }));

  session.focused = true;
  assert.equal((await delegate()).status, 200);
  session.loseFocus();
  const { promise: focusing, resolve: attempted } = Promise.withResolvers();
  session.focus = async () => { attempted(); };
  const waiting = execute();
  await focusing;
  assert.equal((await call('stop_execution', {}, ui)).status, 200);
  assertDenied(await waiting);
  assertDenied(await execute());
  assert.equal(session.requests.filter((item) => item.op === 'execute').length, 1);

  session.focused = true;
  assert.equal((await delegate()).status, 200);
  await attach(call);
  assertDenied(await execute());
  const state = (await call('state')).body.result;
  assert.deepEqual([state.autonomy, state.allow_external, state.owner], ['delegate', true, 'player']);
});

test('delegate denial names the real cause and only external callers are told about CLI/MCP', async (t) => {
  const studio = await setup(t);
  const { call, secret } = studio;
  const session = await fakeSession(t, studio);
  const ui = { token: secret };
  await attach(call);

  const approve = await call('start_motor', { instruction: 'Go' }, ui);
  assert.equal(approve.body.error.code, 'input_not_authorized');
  assert.match(approve.body.error.message, /委托托管/);
  assert.doesNotMatch(approve.body.error.message, /CLI\/MCP/);

  assert.equal((await call('set_autonomy', { mode: 'delegate' }, ui)).status, 200);
  session.takeOver();
  const lapsed = await call('start_motor', { instruction: 'Go' }, ui);
  assert.equal(lapsed.body.error.code, 'input_not_authorized');
  assert.match(lapsed.body.error.message, /委托授权/);
  assert.match(lapsed.body.error.message, /玩家按 Ctrl\+F12 接管/);
  assert.doesNotMatch(lapsed.body.error.message, /CLI\/MCP/);

  assert.equal((await call('set_autonomy', { mode: 'delegate' }, ui)).status, 200);
  const external = await call('start_motor', { instruction: 'Go' });
  assert.equal(external.body.error.code, 'input_not_authorized');
  assert.match(external.body.error.message, /CLI\/MCP/);
});

test('model_config migrates legacy fields, selects independent API profiles and adopts deployment endpoints', async (t) => {
  const data = await mkdtemp(join(tmpdir(), 'lumine-model-config-'));
  const legacyToken = 'fixture-legacy-private-bearer';
  await writeFile(join(data, 'control-settings.json'), JSON.stringify({ endpoint: 'https://sash.example.com', remote_api_token: legacyToken }));
  const service = await startControl({ data, uiToken: 'fixture-ui' });
  t.after(async () => { await service.close(); await rm(data, { recursive: true, force: true }); });
  const fake = await fakeSession(t, { data, service });
  const call = (op, args = {}) => service.kernel.call(op, args, 'cli');
  let config = await call('model_config');
  assert.equal(config.inference_api.base_url, 'https://sash.example.com');
  assert.equal(config.inference_api.has_api_token, true);
  const apiToken = 'fixture-api-private-bearer';
  config = await call('model_config', { inference_api: { id: 'vision', label: 'Vision API',
    protocol: 'openai_compat', base_url: 'https://vision.example.com/v1/', thinking_mode: 'instant', model: 'vision', api_token: apiToken } });
  assert.equal(config.backend, 'local');
  assert.equal(config.ssh_config.host, '');
  assert.equal(config.active_api_profile, 'vision');
  assert.deepEqual(config.api_profiles.map(({ id, has_api_token }) => [id, has_api_token]), [['default', true], ['vision', true]]);
  assert.equal(JSON.stringify(config).includes(apiToken), false);
  assert.equal(JSON.stringify(config).includes(legacyToken), false);
  assert.equal(fake.requests.length, 0);
  await call('attach_window', { ...preset, hwnd: target.hwnd });
  assert.deepEqual(fake.requests.find((item) => item.op === 'set_endpoint'), { op: 'set_endpoint', caller: 'cli',
    endpoint: 'https://vision.example.com/v1', protocol: 'openai_compat', thinking_mode: 'instant', model: 'vision', api_token: apiToken });
  await assert.rejects(call('model_config', { active_api_profile: 'missing' }), { code: 'invalid_argument' });
  await assert.rejects(call('model_config', { api_profiles: [config.inference_api, config.inference_api] }), { code: 'invalid_argument' });
  await call('model_config', { active_api_profile: 'default' });
  await call('control_tunnel', { action: 'start', ssh: { host: 'gpu.example.com' } });
  config = await call('model_config');
  assert.equal(config.inference_api.base_url, 'http://127.0.0.1:8086');
  assert.equal(config.has_api_token, false);
  await call('control_server', { action: 'start', model_dir: 'model', launch_options: { mode: 'instant' } });
  config = await call('model_config');
  assert.equal(config.inference_api.base_url, 'http://127.0.0.1:8087');
  assert.equal(config.inference_api.protocol, 'lumine_sash');
  assert.equal(config.inference_api.thinking_mode, 'instant');
  const persisted = JSON.parse(await readFile(join(data, 'control-settings.json'), 'utf8'));
  assert.equal(persisted.api_profiles.find(({ id }) => id === 'vision').api_token, apiToken);
});

test('an external Pi goal receives multi-step evidence and produces a monotonic redacted trace', async (t) => {
  const studio = await setup(t);
  const { call, data, secret, service } = studio;
  const session = await fakeSession(t, studio);
  const pi = fakePlanner(t, service);
  const ui = { token: secret };
  const apiToken = 'opaque-fixture-token';
  await call('model_config', { api_token: apiToken });
  await attach(call);
  await call('set_external_access', { allow_external: true }, ui);
  await call('set_autonomy', { mode: 'delegate' }, ui);
  session.loseFocus();
  assertDenied(await call('delegate_goal', { text: 'Browser bypass' }, { origin: 'http://localhost:1420' }));
  assert.equal((await call('delegate_goal', { text: 'Reach the next room' }, { caller: 'mcp' })).status, 200);
  await pi.prompted;
  const context = (await pi.tool('get_studio_context')).result;
  assert.deepEqual(context.preset, { label: 'Test game', controls: 'W', scenario: 'Hall' });
  assert.ok(context.timeline.length <= 8);
  assert.deepEqual([context.owner, context.allow_external], ['player', true]);
  const observation = (await pi.tool('wait_and_observe', { seconds: 0.5 })).result;
  assert.equal(observation.image, afterImage);
  assert.equal((await pi.tool('focus_game')).result.focused, true);
  const execute = await pi.tool('execute_subgoal', { instruction: `Go forward (${apiToken})`, max_steps: 2, max_seconds: 2, reset: true });
  assert.equal(execute.error, undefined);
  assert.deepEqual(execute.result.thoughts, ['Go forward']);
  assert.equal(execute.result.steps_executed, 2);
  assert.equal(execute.result.after_image, afterImage);
  assert.equal(execute.result.stop_reason, 'max_steps');
  assert.equal(execute.result.sash.episode, '1/2');
  assert.equal(execute.result.input_sent, true);
  assert.equal(session.requests.find((item) => item.op === 'execute').reset, true);
  const recent = (await pi.tool('inspect_recent_decisions', { limit: 1 })).result.decisions;
  assert.equal(recent[0].steps_executed, 2);
  pi.planner.emit('record', { type: 'assistant_turn', text: 'Reached the room.', thinking: `Use the doorway. api_token=${apiToken}` });
  const finished = new Promise((resolve) => {
    const listener = (event) => {
      if (event.type === EventType.RUN_FINISHED) { service.kernel.off('event', listener); resolve(); }
    };
    service.kernel.on('event', listener);
  });
  pi.finish({ text: 'Reached the room.' });
  await finished;
  await call('request_handoff', { reason: 'Player takes over' }, ui);
  const state = (await call('state')).body.result;
  const trace = await readFile(join(data, 'sessions', sessionId, 'control-events.jsonl'), 'utf8');
  const timeline = trace.trim().split('\n').map(JSON.parse);
  assert.deepEqual(state.timeline, timeline);
  assert.ok(timeline.every((item, index) => index === 0 || item.elapsed >= timeline[index - 1].elapsed));
  for (const kind of ['attached', 'external_access', 'autonomy', 'external_op', 'goal', 'tool', 'decision', 'tool_result', 'assistant_turn', 'handoff', 'stop']) {
    assert.ok(timeline.some((event) => event.type === kind), kind);
  }
  assert.ok(timeline.some((item) => item.type === 'external_op' && item.caller === 'mcp' && item.operation === 'delegate_goal'));
  const result = timeline.find((item) => item.type === 'tool_result' && item.name === 'execute_subgoal');
  assert.deepEqual([result.tool_call_id, result.frame, result.frame_id, result.frame_url, result.input_sent],
    ['call-execute_subgoal', afterFrame, 3, `/media/${sessionId}/${afterFrame}`, true]);
  assert.ok(timeline.some((item) => item.phase === 'response' && item.steps_executed === 2 && item.frame_elapsed === 0));
  assert.match(timeline.find((item) => item.type === 'assistant_turn').thinking_summary, /Use the doorway/);
  assert.ok(!trace.includes(apiToken) && !trace.includes(afterImage));
});

test('Pi approvals appear in the trace and a denied approval sends zero input', async (t) => {
  const studio = await setup(t);
  const { call, secret, service } = studio;
  const session = await fakeSession(t, studio);
  const pi = fakePlanner(t, service);
  const ui = { token: secret };
  await attach(call);
  assert.equal((await call('delegate_goal', { text: 'Open the door' }, ui)).status, 200);
  await pi.prompted;
  const tool = pi.tool('execute_subgoal', { instruction: 'Press E' });
  const { approval } = (await call('state')).body.result;
  assert.equal(approval.instruction, 'Press E');
  assert.equal((await call('resolve_approval', { id: approval.id, approved: false }, ui)).status, 200);
  assert.match((await tool).error, /未放行/);
  const { timeline } = (await call('state')).body.result;
  assert.match(timeline.find((item) => item.type === 'requires-action').instruction, /Press E/);
  assert.equal(timeline.find((item) => item.type === 'approval').approved, false);
  assert.equal(timeline.find((item) => item.type === 'tool_result').input_sent, false);
  assert.ok(!session.requests.some((item) => item.op === 'execute'));
  pi.finish({ text: 'Waiting for player.' });
});

test('aborting a Pi wait cancels observation and records the interrupted tool', { timeout: 3000 }, async (t) => {
  const studio = await setup(t);
  const { call, secret, service } = studio;
  const { requests } = await fakeSession(t, studio);
  const pi = fakePlanner(t, service);
  await attach(call);
  const goal = await call('delegate_goal', { text: 'Wait for the room to load' }, { token: secret });
  await pi.prompted;
  const interrupted = new Promise((resolve) => {
    const listener = (event) => {
      if (event.type !== EventType.STATE_DELTA) return;
      const item = event.delta.find(({ path }) => path === '/timeline')?.value.at(-1);
      if (item?.type === 'tool_result' && item.name === 'wait_and_observe') {
        service.kernel.off('event', listener);
        resolve(item);
      }
    };
    service.kernel.on('event', listener);
  });
  pi.planner.emit('record', { type: 'tool', session_id: sessionId, id: 'wait', name: 'wait_and_observe', args: { seconds: 15 } });
  assert.equal((await call('abort_goal', { run_id: goal.body.result.run_id })).status, 200);
  assert.match((await interrupted).error, /aborted/i);
  assert.ok(!requests.some(({ op }) => op === 'observe'));
});

test('new game input operations apply trusted grants and expose structured worker failures', async (t) => {
  const studio = await setup(t);
  const { call, secret, data } = studio;
  const ui = { token: secret };
  const session = await fakeSession(t, studio);
  await attach(call);
  const target = { x: 0.4, y: 0.6 };
  assertDenied(await call('ui_click', { target }, ui));
  assertDenied(await call('ui_tap_key', {}, ui));
  assertDenied(await call('start_motor', { instruction: 'Move forward' }, ui));
  await call('set_autonomy', { mode: 'delegate' }, ui);
  assertDenied(await call('ui_click', { target }));
  await call('set_external_access', { allow_external: true }, ui);
  assertDenied(await call('ui_click', { target }, { origin: 'http://localhost:1420' }));

  session.inflight = true;
  const sent = await call('ui_click', { target, grant_id: 'spoof', source: 'tactical_ui', expected_epoch: 7 });
  assert.deepEqual([sent.status, sent.body.result.input_sent], [200, true]);
  assert.equal(session.requests.find(({ op }) => op === 'ui_click').source, 'user');
  session.inflight = false;
  assert.equal((await call('start_motor', { instruction: 'Move forward' })).status, 200);
  const stale = await call('update_goal', { instruction: 'Turn', expected_epoch: 6 });
  assert.deepEqual([stale.status, stale.body.error.code, stale.body.error.input_sent], [409, 'stale_world_epoch', false]);
  assert.equal((await call('update_goal', { instruction: 'Turn', expected_epoch: 7 })).status, 200);
  assert.equal((await call('pause_motor', {}, ui)).status, 200);
  session.semanticFailure = { code: 'input_not_authorized', error: 'focus lost', input_sent: false };
  assertDenied(await call('ui_click', { target }));

  const audit = (await readFile(join(data, 'control-audit.jsonl'), 'utf8')).trim().split('\n').map(JSON.parse);
  assert.ok(audit.some(({ operation, status, input_sent }) => operation === 'ui_click' && status === 'ok' && input_sent === true));
  assert.ok(audit.some(({ operation, status, input_sent }) => operation === 'update_goal' && status === 'stale_world_epoch' && input_sent === false));
  assert.ok(audit.some(({ operation, status, input_sent }) => operation === 'ui_click' && status === 'input_not_authorized' && input_sent === false));
  assert.equal((await call('set_external_access', { allow_external: false }, ui)).status, 200);
  assert.match(session.requests.filter(({ op }) => op === 'stop').at(-1).reason, /外部/);
});

test('a Pi semantic approval is consumed once and cannot authorize continuous motor start', async (t) => {
  const studio = await setup(t);
  const { call, secret, service } = studio;
  const session = await fakeSession(t, studio);
  const pi = fakePlanner(t, service);
  const ui = { token: secret };
  await attach(call);
  await call('delegate_goal', { text: 'Open the door' }, ui);
  await pi.prompted;
  const tool = pi.tool('ui_click', { target: { x: 0.4, y: 0.6 } });
  const { approval } = (await call('state')).body.result;
  assert.match(approval.instruction, /ui_click/);
  assert.equal((await call('resolve_approval', { id: approval.id, approved: true }, ui)).status, 200);
  assert.equal((await tool).result.input_sent, true);
  assert.equal(session.requests.filter(({ op }) => op === 'grant').at(-1).mode, 'once');
  assert.equal((await pi.tool('start_motor', { instruction: 'Go' })).code, 'input_not_authorized');
  assert.equal(session.requests.filter(({ op }) => op === 'ui_click').length, 1);
  assert.equal((await call('state')).body.result.approval, null);
  pi.finish({});
});

test('external disable revokes a motor whose start response is still pending', async (t) => {
  const studio = await setup(t);
  const { call, secret } = studio;
  const session = await fakeSession(t, studio);
  const ui = { token: secret };
  const barrier = Promise.withResolvers();
  const entered = Promise.withResolvers();
  session.startBarrier = () => { entered.resolve(); return barrier.promise; };
  await attach(call);
  await call('set_autonomy', { mode: 'delegate', allow_external: true }, ui);
  const starting = call('start_motor', { instruction: 'Go' });
  await entered.promise;
  assert.equal((await call('set_external_access', { allow_external: false }, ui)).status, 200);
  barrier.resolve();
  assertDenied(await starting);
});

test('tactical planning runs beside Pi, coalesces events and never resumes a revoked motor', async (t) => {
  const studio = await setup(t);
  const { call, secret, service, data } = studio;
  const ui = { token: secret };
  const session = await fakeSession(t, studio);
  const pi = fakePlanner(t, service);
  const first = Promise.withResolvers();
  const second = Promise.withResolvers();
  const releaseFirst = Promise.withResolvers();
  const releaseSecond = Promise.withResolvers();
  const proposals = [];
  pi.fixture.tactical = (payload) => {
    proposals.push(payload);
    if (proposals.length === 1) { first.resolve(); return releaseFirst.promise; }
    second.resolve(); return releaseSecond.promise;
  };
  await attach(call);
  await call('set_autonomy', { mode: 'delegate', allow_external: true }, ui);
  await call('delegate_goal', { text: 'Explore' }, ui);
  await pi.prompted;
  assert.equal((await call('start_motor', { instruction: 'Go' })).status, 200);
  await mkdir(join(data, 'sessions', sessionId, 'frames'), { recursive: true });
  await writeFile(join(data, 'sessions', sessionId, afterFrame), Buffer.from(afterImage, 'base64'));
  session.frame(afterFrame, 3);
  session.event('ui_mode_entered');
  await first.promise;
  session.worldEpoch = 8;
  session.event('motor_stalled', { reason: 'first stalled report' });
  session.worldEpoch = 9;
  session.event('cursor_visibility_changed', { reason: 'latest cursor report' });
  releaseFirst.resolve({ operation: 'ui_tap_key', args: { key: 'enter' } });
  await second.promise;
  assert.equal(proposals[1].event.reason, 'latest cursor report');
  assert.equal(proposals[1].context.runtime.world_epoch, 9);
  assert.equal(proposals[1].observation.frame_id, 3);
  assert.equal(await readFile(proposals[1].observation.file, 'base64'), afterImage);
  assert.equal(session.requests.filter(({ op, paused, tactical }) => op === 'pause_motor' && paused && tactical).length, 1);
  assert.equal((await call('set_external_access', { allow_external: false }, ui)).status, 200);
  releaseSecond.resolve({ operation: 'ui_tap_key', args: { key: 'enter' } });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(session.requests.filter(({ op }) => op === 'ui_tap_key').length, 0);
  assert.equal(session.requests.filter(({ op, paused, tactical }) => op === 'pause_motor' && !paused && tactical).length, 0);
});

test('tactical semantic input uses the observed epoch and resumes only the paused motor', async (t) => {
  const studio = await setup(t);
  const { call, secret, service } = studio;
  const session = await fakeSession(t, studio);
  const pi = fakePlanner(t, service);
  const ui = { token: secret };
  const proposed = Promise.withResolvers();
  pi.fixture.tactical = async ({ context }) => {
    proposed.resolve(context.runtime.world_epoch);
    return { operation: 'ui_tap_key', args: { key: 'enter', expected_epoch: 1 } };
  };
  await attach(call);
  await call('set_autonomy', { mode: 'delegate' }, ui);
  const { body } = await call('start_motor', { instruction: 'Go' }, ui);
  session.inflight = true;
  const stoppedAt = session.requests.length;
  session.event('ui_mode_entered');
  assert.equal(await proposed.promise, 7);
  await new Promise((resolve) => setImmediate(resolve));
  const commands = session.requests.slice(stoppedAt).filter(({ op }) => op === 'pause_motor' || op === 'ui_tap_key');
  assert.deepEqual(commands.map(({ op, paused, expected_epoch, motor_id }) => [op, paused, expected_epoch, motor_id]), [
    ['pause_motor', true, undefined, body.result.request_id],
    ['ui_tap_key', undefined, 7, body.result.request_id],
    ['pause_motor', false, undefined, body.result.request_id],
  ]);
});

test('caller abort sends a scoped stop even before a motor start response arrives', async (t) => {
  const studio = await setup(t);
  const { call, secret, service } = studio;
  const session = await fakeSession(t, studio);
  const ui = { token: secret };
  const barrier = Promise.withResolvers();
  const entered = Promise.withResolvers();
  session.startBarrier = () => { entered.resolve(); return barrier.promise; };
  await attach(call);
  await call('set_autonomy', { mode: 'delegate' }, ui);
  const controller = new AbortController();
  const start = service.kernel.call('start_motor', { instruction: 'Go' }, 'ui', controller.signal);
  const denied = assert.rejects(start, { status: 403, code: 'input_not_authorized' });
  await entered.promise;
  controller.abort();
  barrier.resolve();
  await denied;
  const started = session.requests.find(({ op }) => op === 'start_motor');
  const stopped = session.requests.find(({ op }) => op === 'stop_motor');
  assert.deepEqual([stopped.motor_id, stopped.grant_id], [started.motor_id, started.grant_id]);
});

test('replay retains individual continuous decisions and the existing bounded evidence contract', async (t) => {
  const studio = await setup(t);
  const { data, call, service } = studio;
  const session = await fakeSession(t, studio);
  await attach(call);
  const base = { frame: firstFrame, frame_id: 1, input_sent: true };
  const motor = { ...base, request_id: 'motor-id:3', motor_id: 'motor-id', step: 3, phase: 'step',
    source: 'motor_slice', world_epoch: 7, goal_epoch: 2, slices: [{ input_sent: true }] };
  const legacy = { ...base, request_id: 'bounded', phase: 'response' };
  session.replay = { events: [], decisions: [{ ...legacy, phase: 'step' }, legacy, motor] };
  service.kernel.session.emit('record', { ...motor, type: 'decision', session_id: sessionId });
  const { body } = await call('session_replay', { session_id: sessionId });
  assert.deepEqual(body.result.decisions.map(({ request_id }) => request_id), ['bounded', 'motor-id:3']);
  assert.equal(body.result.events.find(({ request_id }) => request_id === motor.request_id).world_epoch, 7);
  const evidence = await call('get_decision_evidence', { session_id: sessionId, request_id: motor.request_id });
  assert.deepEqual(evidence.body.result.slices, motor.slices);
  assert.ok((await readFile(join(data, 'sessions', sessionId, 'control-events.jsonl'), 'utf8')).includes('motor_slice'));
});
