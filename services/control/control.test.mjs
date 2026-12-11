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
    semanticResult: undefined,
    observeFailure: undefined,
    observeResult: undefined,
    startBarrier: undefined,
    event(event, fields = {}) {
      session.emit('record', { type: 'game_event', session_id: sessionId, event,
        world_epoch: fixture.worldEpoch, interaction_mode: 'ui_cursor_free', ...fields });
    },
    frame(file, frame_id) { session.emit('obs', { session_id: sessionId, latest: { file, frame_id } }); },
    async focus() {
      fixture.focused = true;
      if (grant?.state === 'pending' || grant?.state === 'suspended') update('active');
    },
    loseFocus() {
      fixture.focused = false;
      if (grant?.state === 'active') update('suspended', '游戏窗口失去前台焦点');
    },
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
      case 'library': return { extensions: [{ extension_id: preset.extension_id,
        profiles: [{ ...preset, label: 'Test game', controls: 'W', scenario: 'Hall', ...fixture.profile }] }] };
      case 'attach': return { session_id: sessionId, target };
      case 'grant':
        grant = { id: args.grant_id, mode: args.mode };
        update(fixture.focused ? 'active' : 'pending');
        return { grant_id: grant.id };
      case 'status':
        await fixture.onStatus?.();
        return {
          session_id: sessionId, focused: fixture.focused, grant,
          granted: grant?.state === 'active', grant_pending: grant?.state === 'pending',
          inflight: fixture.inflight,
          suspended_grant_id: grant?.state === 'suspended' ? grant.id : null,
        };
      case 'focus':
        await fixture.focus();
        return { focused: fixture.focused };
      case 'stop':
        if (args.preserve_delegate) {
          assert.equal(args.session_id, sessionId);
          assert.equal(args.grant_id, grant?.id);
          assert.equal(grant?.mode, 'delegate');
          if (motor) session.emit('record', { type: 'motor', session_id: sessionId, motor_id: motor, state: 'stopped' });
          motor = undefined;
          await fixture.scopedStop?.();
          return { released: true, granted: grant.state === 'active', input_sent: false };
        }
        motor = undefined;
        update('revoked', args.reason);
        return { released: true };
      case 'finish': return { finished: true };
      case 'observe':
        if (fixture.observeFailure) throw fixture.observeFailure;
        return fixture.observeResult ?? { file: afterFrame, frame_id: 3, image: afterImage };
      case 'replay': return fixture.replay;
      case 'analyze': return {
        agent_id: args.agent_id,
        role: args.role ?? 'analyzer',
        question: args.question,
        frame: args.frame?.file ?? afterFrame,
        frame_id: args.frame?.frame_id ?? 3,
        elapsed: 0.4,
        thought: `Analyzed (${args.role ?? 'analyzer'}): ${args.question}`,
        proposed_actions: [[[0, 0, 0], []]],
        duration_ms: 12,
        read_only: true,
        has_input_authority: false,
        input_sent: false,
      };
      case 'get_game_context': return { session_id: sessionId, static: {}, capabilities: {},
        runtime: { world_epoch: fixture.worldEpoch,
          ...(fixture.interactionMode && { interaction_mode: fixture.interactionMode }),
          ...(fixture.cursorVisible !== undefined && { cursor_state: { visible: fixture.cursorVisible } }) },
        motor: motor ? { state: 'running', request_id: motor } : { state: 'stopped' } };
      case 'start_motor':
      case 'update_goal':
      case 'pause_motor':
      case 'stop_motor':
      case 'ui_click':
      case 'ui_type_text':
      case 'ui_tap_key':
      case 'ui_hold_keys':
      case 'ui_sequence':
      case 'ui_scroll': {
        assert.equal(args.session_id, sessionId);
        if (args.mode === 'observe' && op === 'start_motor') {
          assert.equal(args.grant_id, undefined);
          motor = args.motor_id;
          return { state: 'running', request_id: motor, input_sent: false };
        }
        if (op === 'stop_motor' && args.grant_id === undefined) {
          assert.equal(args.motor_id, motor);
          motor = undefined;
          return { input_sent: false };
        }
        assert.equal(args.grant_id, grant?.id);
        assert.equal(grant?.state, 'active');
        if (args.expected_epoch !== undefined && args.expected_epoch !== fixture.worldEpoch) {
          return { code: 'stale_world_epoch', error: 'world changed', input_sent: false };
        }
        if (op === 'ui_sequence' && fixture.sequence) return fixture.sequence(args);
        if (op.startsWith('ui_')) return fixture.semanticFailure ?? fixture.semanticResult ?? { input_sent: true };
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
      case 'cancel_ui_sequence': return fixture.cancelSequence?.(args) ?? { released: true };
      case 'set_endpoint': return { endpoint: args.endpoint };
      case 'tunnel_start': return { state: 'running', endpoint: 'http://127.0.0.1:8086' };
      case 'model_start': return { state: 'running', endpoint: 'http://127.0.0.1:8087' };
      case 'execute': {
        assert.equal(fixture.focused, true);
        assert.equal(grant?.state, 'active');
        assert.equal(args.grant_id, grant.id);
        if (fixture.execute) return fixture.execute(args);
        const { run_id, tool_call_id, goal_id, request_id } = args;
        const evidence = { request_id, run_id, tool_call_id, goal_id, submission_session_id: sessionId, instruction: args.instruction,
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
  return { prompted, planner, finish, fixture, tool(name, args = {}, callId = `call-${name}`) {
    const { promise, resolve } = Promise.withResolvers();
    const onResponse = (reply) => {
      if (reply.tool_id !== callId) return;
      planner.off('tool_response', onResponse);
      resolve(reply);
    };
    planner.on('tool_response', onResponse);
    planner.emit('record', { type: 'tool', session_id: sessionId, id: callId, call_id: callId, name, args });
    return promise;
  } };
}

function waitForRunEvent(kernel, type) {
  return new Promise((resolve) => {
    const listener = (event) => {
      if (event.type !== type) return;
      kernel.off('event', listener);
      resolve(event);
    };
    kernel.on('event', listener);
  });
}

async function attach(call) {
  assert.equal((await call('attach_window', { ...preset, hwnd: target.hwnd })).status, 200);
}

test('operator RPCs require a local token and a source label cannot impersonate desktop', async (t) => {
  const { data, secret, service, call } = await setup(t);
  for (const operation of ['set_autonomy', 'set_external_access', 'resolve_approval', 'focus_pause', 'resume',
    'planner_config', 'finish_session', 'clear_logs']) {
    const { status, body } = await call(operation, {}, { token: 'invalid-local-token', caller: 'ui' });
    assert.equal(status, 401);
    assert.deepEqual([body.error.code, body.error.input_sent], ['unauthenticated', false]);
  }
  const locked = JSON.parse(await readFile(join(data, 'runtime.json')));
  assert.equal(locked.url, service.info.url);
  assert.notEqual(locked.token, secret);
  assert.equal((await call('state', {}, { token: secret, origin: 'http://127.0.0.1:1420' })).status, 401);
  assert.equal((await call('set_autonomy', { mode: 'advise' }, { caller: 'ui' })).status, 200);
  assertDenied(await call('execute_subgoal', { instruction: 'test', granted: true, caller: 'ui' }, { caller: 'ui' }));
  const audit = (await readFile(join(data, 'control-audit.jsonl'), 'utf8')).trim().split('\n').map(JSON.parse);
  assert.deepEqual(audit.map(({ operation, caller, status }) => ({ operation, caller, status })), [
    { operation: 'set_autonomy', caller: 'cli', status: 'ok' },
    { operation: 'execute_subgoal', caller: 'cli', status: 'input_not_authorized' },
  ]);
});

test('CLI and MCP configure, approve once, pause, re-grant and detach the same session', async (t) => {
  const studio = await setup(t);
  const { call, data, service } = studio;
  const session = await fakeSession(t, studio);
  const pi = fakePlanner(t, service);
  const mcp = { caller: 'mcp' };
  await attach(call);
  const config = { slow: { provider: 'openai', model: 'reasoner', thinking_level: 'high' }, fast: { provider: 'openai', model: 'vision' } };
  const saved = await call('planner_config', config, mcp);
  assert.equal(saved.status, 200);
  assert.deepEqual(saved.body.result.slow, config.slow);
  assert.equal((await call('planner_config')).body.result.fast.thinking_level, 'off');
  assert.equal((await call('planner_config', { thinking_level: 'turbo' })).body.error.code, 'invalid_argument');
  assert.equal((await call('set_external_access', { allow_external: true })).body.result.allow_external, true);
  assert.equal((await call('set_autonomy', { mode: 'approve' }, mcp)).status, 200);
  assert.equal((await call('delegate_goal', { text: 'Advance once' })).status, 200);
  await pi.prompted;
  const pending = pi.tool('ui_tap_key', { key: 'enter' });
  const { approval } = (await call('state')).body.result;
  assert.equal((await call('resolve_approval', { id: 'forged', approved: true })).body.error.code, 'stale_approval');
  assert.equal((await call('resolve_approval', { id: approval.id, approved: true }, mcp)).body.result.approved, true);
  assert.equal((await pending).result.input_sent, true);
  assert.equal((await call('resolve_approval', { id: approval.id, approved: true })).body.error.code, 'stale_approval');
  pi.finish({});
  assert.equal((await call('focus_pause')).body.result.released, true);
  assert.equal((await call('resume', {}, mcp)).body.result.autonomy, 'delegate');
  assert.equal((await call('finish_session', { session_id: 'c'.repeat(32) })).body.error.code, 'stale_session');
  assert.equal((await call('finish_session', { session_id: sessionId })).body.result.finished, true);
  assert.equal((await call('state')).body.result.session_id, null);
  assert.equal(session.requests.filter(({ op, mode }) => op === 'grant' && mode === 'once').length, 1);
  const audit = (await readFile(join(data, 'control-audit.jsonl'), 'utf8')).trim().split('\n').map(JSON.parse);
  for (const [operation, caller] of [['planner_config', 'mcp'], ['set_external_access', 'cli'], ['set_autonomy', 'mcp'],
    ['resolve_approval', 'mcp'], ['focus_pause', 'cli'], ['resume', 'mcp'], ['finish_session', 'cli']]) {
    assert(audit.some((item) => item.operation === operation && item.caller === caller && item.status === 'ok'), operation);
  }
});

test('registered sequences cancel only their native request and retain partial input receipts', async (t) => {
  const studio = await setup(t);
  const { call } = studio;
  const session = await fakeSession(t, studio);
  const { promise: receipt, resolve: finish } = Promise.withResolvers();
  const { promise: admitted, resolve: start } = Promise.withResolvers();
  session.sequence = (args) => { start(args); return receipt; };
  session.cancelSequence = (args) => {
    finish({ input_sent: true, released: true, code: 'cancelled', error: 'cancelled', steps_executed: 1, stop_reason: 'cancelled' });
    return { released: true, sequence_id: args.sequence_id };
  };
  await attach(call);
  const steps = [{ type: 'tap', key: 'enter' }, { type: 'wait', duration_ms: 1000 }];
  assertDenied(await call('ui_sequence', { steps, expected_epoch: 7 }));
  await call('set_autonomy', { mode: 'delegate', allow_external: true });
  assert.equal((await call('ui_sequence', { steps, expected_epoch: 6 })).body.error.code, 'stale_world_epoch');
  assert.equal((await call('ui_sequence', { steps, expected_epoch: 7, max_duration_ms: 200 })).body.error.code, 'invalid_argument');
  const running = (await call('ui_sequence', { steps, expected_epoch: 7, background: true })).body.result;
  const native = await admitted;
  assert.deepEqual(native.steps, steps);
  assert.equal(native.sequence_id, running.task_id);
  assert.equal(running.input_sent, false);
  const cancelled = (await call('cancel_task', { task_id: running.task_id })).body.result;
  assert.deepEqual([cancelled.status, cancelled.result.input_sent, cancelled.result.released, cancelled.result.steps_executed],
    ['cancelled', true, true, 1]);
  const nativeCancel = session.requests.find(({ op }) => op === 'cancel_ui_sequence');
  assert.equal(nativeCancel.sequence_id, running.task_id);
});

test('wait and observe returns on a world transition without waiting for the timer budget', { timeout: 2500 }, async (t) => {
  const studio = await setup(t);
  const { call, secret, service } = studio;
  const session = await fakeSession(t, studio);
  const pi = fakePlanner(t, service);
  await attach(call);
  const { goal_id } = (await call('delegate_goal', { text: 'Wait for the door' }, { token: secret })).body.result;
  await pi.prompted;
  const pending = pi.tool('wait_and_observe', { seconds: 15, stop_on_state_change: false });
  const watchers = await call('list_tasks', { goal_id, active: true });
  assert.equal(watchers.body.result[0].type, 'watcher');
  session.event('ui_mode_entered', { world_epoch: ++session.worldEpoch });
  const { result } = await pending;
  assert.equal(result.wakeup.trigger, 'world_epoch');
  assert.equal(result.frame_id, 3);
  pi.finish({});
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

test('observe_game reports unavailable evidence as HTTP 503 and a successful frame age', async (t) => {
  const studio = await setup(t);
  const { call } = studio;
  const session = await fakeSession(t, studio);
  await attach(call);
  session.observeFailure = Object.assign(
    new Error('当前会话尚未产出可取证帧；采集错误：目标窗口失去可见性；请确认游戏窗口未最小化且仍在渲染'),
    { code: 'observation_unavailable', status: 503 },
  );
  const failed = await call('observe_game', {});
  assert.deepEqual([failed.status, failed.body.error.code, failed.body.error.input_sent],
    [503, 'observation_unavailable', false]);
  assert.match(failed.body.error.message, /未最小化/);
  assert.match(failed.body.error.message, /失去可见性/);
  assert.equal(session.requests.filter(({ op }) => /^(?:ui_|start_motor|update_goal|pause_motor|stop_motor|execute)$/.test(op)).length, 0);

  session.observeFailure = undefined;
  session.observeResult = { file: afterFrame, frame_id: 3, image: afterImage,
    captured_at: Date.now() / 1000, frame_age_ms: 48, title: target.title };
  const observed = await call('observe_game', {});
  assert.equal(observed.status, 200);
  assert.equal(observed.body.result.frame_id, 3);
  assert.equal(observed.body.result.frame_age_ms, 48);
  assert.equal(observed.body.result.url, `/media/${sessionId}/${afterFrame}`);
  assert.equal(observed.body.result.title, target.title);
  const preview = (await call('state')).body.result.preview;
  assert.equal(preview.frame_id, 3);
  assert.equal(preview.captured_at > 0, true);
  assert.equal(Number.isFinite(preview.age_ms), true);
});

test('Pi latest state follows observation loss and recovery without publishing every frame', async (t) => {
  const studio = await setup(t);
  const { call, secret, service } = studio;
  await fakeSession(t, studio);
  const pi = fakePlanner(t, service);
  await attach(call);
  await call('delegate_goal', { text: 'Watch the room' }, { token: secret });
  await pi.prompted;
  const updates = [];
  pi.planner.on('latest_state', ({ context }) => updates.push(context));
  const emit = (fields) => service.kernel.session.emit('obs', {
    session_id: sessionId, state: 'running', status_at: Date.now(), ...fields,
  });
  const next = () => once(pi.planner, 'latest_state');
  const frame = (frame_id, file, offset) => ({
    file, frame_id, elapsed: frame_id / 10, width: 40, height: 30, captured_at: Date.now() / 1000 + offset,
  });

  let waiting = next();
  emit({ capture_backend: 'wgc', fps: 20, preview_fps: 20, frame_hash_changed: true,
    latest: frame(10, firstFrame, 0) });
  await waiting;
  assert.equal(updates.at(-1).preview.frame_id, 10);
  const settled = updates.length;
  emit({ capture_backend: 'wgc', fps: 20, preview_fps: 20, frame_hash_changed: true,
    latest: frame(11, afterFrame, 0.2) });
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(updates.length, settled);

  waiting = next();
  emit({ capture_backend: 'wgc', fps: 0, preview_fps: 0, frame_age_ms: null, latest: null,
    last_error: '目标窗口失去可见性' });
  await waiting;
  assert.equal(updates.at(-1).preview, null);
  assert.match(updates.at(-1).capture.last_error, /失去可见性/);
  assert.equal(updates.at(-1).capture.last_frame.frame_id, 11);

  waiting = next();
  emit({ capture_backend: 'wgc', fps: 20, preview_fps: 20,
    latest: frame(12, afterFrame, 0.4) });
  await waiting;
  assert.equal(updates.at(-1).preview.frame_id, 12);
  assert.equal(updates.length, 3);
  pi.finish({});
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

test('dedicated studio.log persists redacted entries and an authenticated CLI clears it', async (t) => {
  const { call, data } = await setup(t);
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
  assert.equal(cliClear.status, 200);
  assert.equal(cliClear.body.result.cleared, true);
  assert.match(await readFile(join(data, 'control-audit.jsonl'), 'utf8'), /"caller":"cli","operation":"clear_logs","status":"ok"/);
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
    const goal = await call('delegate_goal', { text: 'No attached game' }, { caller: 'mcp' });
    if (mode === 'advise') assertDenied(goal);
    else assert.deepEqual([goal.status, goal.body.error.code], [409, 'no_session']);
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

test('delegate uses the same grant after focus loss and rejects hard takeover, rebind and disabled access', async (t) => {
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
  assert.deepEqual(session.requests.filter((item) => item.op === 'grant').map((item) => item.grant_id), [original]);
  assert.equal(session.requests.find((item) => item.op === 'execute').grant_id, original);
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

test('delegate survives an event subscription closing and a foreground request timing out', async (t) => {
  const studio = await setup(t);
  const { call, service } = studio;
  const session = await fakeSession(t, studio);
  await attach(call);
  session.loseFocus();
  const focus = session.focus;
  session.focus = async () => {};
  const delegate = () => call('set_autonomy', { mode: 'delegate', allow_external: true });
  assert.equal((await delegate()).status, 200);
  const original = session.requests.find((item) => item.op === 'grant');
  assert.equal(original.duration_ms, undefined);
  assert(session.requests.some(({ op }) => op === 'focus'));
  assert.equal((await delegate()).status, 200);

  const socket = new WebSocket(`${service.info.url.replace('http:', 'ws:')}/events?token=${service.info.token}`);
  await once(socket, 'open');
  const closed = once(socket, 'close');
  socket.close();
  await closed;

  let now = performance.now();
  t.mock.method(performance, 'now', () => now);
  session.focus = async () => { now += 31_000; };
  const execute = () => call('execute_subgoal', { instruction: 'Advance' });
  const timeout = await execute();
  assertDenied(timeout);
  assert.match(timeout.body.error.message, /未能将已绑定游戏窗口切到前台/);
  assert(!session.requests.some(({ op }) => op === 'execute'));

  session.focus = focus;
  assert.equal((await call('focus_game', { session_id: sessionId })).body.result.focused, true);
  assert.equal((await execute()).status, 200);
  assert.equal(session.requests.find(({ op }) => op === 'execute').grant_id, original.grant_id);
  assert.equal(session.requests.filter(({ op }) => op === 'grant').length, 1);
});

test('auto focus setting broadcasts, survives restart, and controls focus attempts without changing the grant', async (t) => {
  const studio = await setup(t);
  const { call, data, service } = studio;
  const session = await fakeSession(t, studio);
  await attach(call);
  assert.equal((await call('state')).body.result.auto_focus, true);
  assert.equal((await call('set_auto_focus', { auto_focus: 'false' })).status, 400);
  assert.deepEqual((await call('set_auto_focus', { auto_focus: false }, { caller: 'mcp' })).body.result, { auto_focus: false });
  assert.equal((await call('state')).body.result.auto_focus, false);
  assert.equal(JSON.parse(await readFile(join(data, 'control-settings.json'), 'utf8')).auto_focus, false);

  session.loseFocus();
  assert.equal((await call('set_autonomy', { mode: 'delegate', allow_external: true })).status, 200);
  let now = performance.now();
  t.mock.method(performance, 'now', () => now);
  session.onStatus = () => { now += 31_000; };
  const execute = () => call('execute_subgoal', { instruction: 'Advance' });
  const timeout = await execute();
  assertDenied(timeout);
  assert.match(timeout.body.error.message, /已绑定的游戏窗口未在前台/);
  assert(!session.requests.some(({ op }) => op === 'focus' || op === 'execute'));
  assert.equal((await call('focus_game')).body.result.focused, true);

  assert.deepEqual((await call('set_auto_focus', { auto_focus: true })).body.result, { auto_focus: true });
  session.loseFocus();
  session.onStatus = () => { now += 1100; };
  const focus = session.focus;
  let attempts = 0;
  session.focus = async () => { if (++attempts === 2) await focus(); };
  assert.equal((await execute()).status, 200);
  assert.equal(attempts, 2);
  assert.equal(session.requests.filter(({ op }) => op === 'grant').length, 1);

  await call('set_auto_focus', { auto_focus: false });
  await service.close();
  const restarted = await startControl({ data });
  try { assert.equal(restarted.kernel.snapshot().snapshot.auto_focus, false); }
  finally { await restarted.close(); }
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
  const live = [];
  service.kernel.on('event', (event) => live.push(event));
  const delegated = await call('delegate_goal', { text: 'Reach the next room' }, { caller: 'mcp' });
  assert.equal(delegated.status, 200);
  const { run_id, goal_id } = delegated.body.result;
  await pi.prompted;
  const context = (await pi.tool('get_studio_context')).result;
  assert.deepEqual(context.preset, { label: 'Test game', controls: 'W', scenario: 'Hall' });
  assert.ok(context.timeline.length <= 8);
  assert.deepEqual([context.owner, context.allow_external], ['player', true]);
  const observation = (await pi.tool('wait_and_observe', { seconds: 0.5 })).result;
  assert.equal(observation.image, afterImage);
  assert.equal((await pi.tool('focus_game')).result.focused, true);
  pi.planner.emit('record', { type: 'thinking_delta', run_id, text: 'Find the doorway.' });
  pi.planner.emit('record', { type: 'delta', run_id, text: 'I will go through the doorway.' });
  pi.planner.emit('record', { type: 'assistant_turn', run_id, text: 'I will go through the doorway.',
    thinking: 'Find the doorway.', status: 'toolUse' });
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
  pi.planner.emit('record', { type: 'assistant_turn', run_id, text: 'Reached the room.', thinking: `Use the doorway. api_token=${apiToken}` });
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
  assert.equal(result.status, 'ok');
  assert.ok(Number.isFinite(result.duration_ms));
  assert.deepEqual([result.before_frame, result.before_frame_id, result.before_frame_url], [firstFrame, 1, `/media/${sessionId}/${firstFrame}`]);
  assert.deepEqual([result.after_frame, result.after_frame_id, result.after_frame_url], [afterFrame, 3, `/media/${sessionId}/${afterFrame}`]);
  const dispatch = timeline.find((item) => item.type === 'tool' && item.name === 'execute_subgoal');
  const step = timeline.find((item) => item.type === 'decision' && item.phase === 'step');
  const response = timeline.find((item) => item.type === 'decision' && item.phase === 'response');
  const request_id = execute.result.request_id;
  for (const item of [dispatch, step, response, result]) {
    assert.deepEqual([item.run_id, item.goal_id, item.tool_call_id, item.request_id],
      [run_id, goal_id, 'call-execute_subgoal', request_id]);
  }
  assert.deepEqual([response.steps_executed, response.frame_elapsed], [2, 0]);
  const turns = timeline.filter((item) => item.type === 'assistant_turn');
  assert.equal(turns.length, 2);
  assert.deepEqual(turns.map(({ run_id, goal_id, text }) => [run_id, goal_id, text]),
    [[run_id, goal_id, 'I will go through the doorway.'], [run_id, goal_id, 'Reached the room.']]);
  assert.ok(timeline.indexOf(turns[0]) < timeline.indexOf(dispatch) && timeline.indexOf(result) < timeline.indexOf(turns[1]));
  assert.match(turns[1].thinking_summary, /Use the doorway/);
  assert.deepEqual(live.filter(({ type }) => type === EventType.TEXT_MESSAGE_CONTENT).map(({ delta }) => delta),
    ['I will go through the doorway.', 'Reached the room.']);
  assert.deepEqual(live.filter(({ type }) => type === EventType.REASONING_MESSAGE_CONTENT).map(({ delta }) => delta),
    ['Find the doorway.', 'Use the doorway. api_token=[已脱敏]']);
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

test('Goal saves a plan summary without evidence and requires a current frame for completion', { timeout: 5000 }, async (t) => {
  const studio = await setup(t);
  const { data, service, secret, call } = studio;
  await fakeSession(t, studio);
  const planner = fakePlanner(t, service);
  await attach(call);
  const goal = (await call('delegate_goal', { text: 'Open the door' }, { token: secret })).body.result;
  await planner.prompted;
  const subgoals = [{ id: 'open', text: 'Open door', status: 'pending' }];
  const summary = 'Find the door and open it';
  const saved = await planner.tool('goal_checkpoint', { subgoals, summary });
  assert.deepEqual([saved.result.subgoals, saved.result.summary, saved.result.checkpoint], [subgoals, summary, null]);
  const completed = [{ ...subgoals[0], status: 'completed' }];
  assert.equal((await planner.tool('goal_checkpoint', { subgoals: completed, summary })).code, 'invalid_argument');
  assert.equal((await planner.tool('goal_checkpoint', { summary, finish: 'completed' })).code, 'invalid_argument');
  assert.equal((await planner.tool('goal_checkpoint', { summary, frame_id: -1 })).code, 'invalid_argument');
  assert.equal((await planner.tool('goal_checkpoint', { summary, frame_id: 8 })).code, 'evidence_not_found');
  await mkdir(join(data, 'sessions', sessionId, 'frames', '00000008.jpg'), { recursive: true });
  assert.equal((await planner.tool('goal_checkpoint', { summary, frame_id: 8 })).code, 'evidence_not_found');
  await writeFile(join(data, 'sessions', sessionId, afterFrame), 'jpeg');
  const verified = await planner.tool('goal_checkpoint', { subgoals: completed, summary: 'Door opened', frame_id: 3 });
  assert.deepEqual(verified.result.checkpoint, { summary: 'Door opened', frame_id: 3, session_id: sessionId });
  const updated = await planner.tool('goal_checkpoint', { summary: 'Check the hallway next' });
  assert.equal(updated.result.summary, 'Check the hallway next');
  assert.deepEqual(updated.result.checkpoint, verified.result.checkpoint);
  assert.equal((await planner.tool('goal_checkpoint', { finish: 'completed' })).code, 'invalid_argument');
  assert.equal((await planner.tool('goal_checkpoint', { summary: 'Door opened', frame_id: 3, finish: 'completed' })).result.finishing, 'completed');
  const finished = waitForRunEvent(service.kernel, EventType.RUN_FINISHED);
  planner.finish({});
  await finished;
  const persisted = (await call('goal_status', { goal_id: goal.goal_id })).body.result;
  assert.deepEqual([persisted.status, persisted.summary, persisted.checkpoint.frame_id], ['completed', 'Check the hallway next', 3]);
});

test('a timed-out Pi prompt cancels the outstanding turn before new prompts and goal resume', { timeout: 5000 }, async (t) => {
  const studio = await setup(t);
  const { service, call, secret } = studio;
  const ui = { token: secret, caller: 'ui' };
  const session = await fakeSession(t, studio);
  await attach(call);
  const cancelStarted = Promise.withResolvers();
  const cancelFinished = Promise.withResolvers();
  const planner = service.kernel.planner;
  const prompts = [];
  let active = false;
  t.after(() => cancelFinished.resolve());
  t.mock.method(planner, 'request', async (op, args, timeout) => {
    if (op === 'cancel') {
      assert.equal(timeout, 15_000);
      cancelStarted.resolve();
      await cancelFinished.promise;
      active = false;
      return { cancelled: true };
    }
    if (op === 'prompt') {
      assert.equal(active, false, 'the previous worker prompt must have been cleared');
      prompts.push(args);
      if (prompts.length === 1) {
        assert.equal(timeout, 12 * 60_000);
        active = true;
        throw new DOMException('planner 操作 prompt 超时', 'TimeoutError');
      }
      return { text: 'Ready again' };
    }
    if (op === 'open') assert.equal(active, false);
    return {};
  });
  const failed = waitForRunEvent(service.kernel, EventType.RUN_ERROR);
  const original = (await call('delegate_goal', { text: 'Find the door' }, ui)).body.result;
  await cancelStarted.promise;
  assert.equal((await call('delegate_goal', { text: 'Too early' }, ui)).body.error.code, 'busy');
  cancelFinished.resolve();
  assert.match((await failed).message, /prompt 超时/);
  assert.equal((await call('goal_status', { goal_id: original.goal_id })).body.result.status, 'interrupted');

  const newPrompt = waitForRunEvent(service.kernel, EventType.RUN_FINISHED);
  assert.equal((await call('delegate_goal', { text: 'Read the screen' }, ui)).status, 200);
  await newPrompt;
  const resumedDone = waitForRunEvent(service.kernel, EventType.RUN_FINISHED);
  const resumed = (await call('resume_goal', { goal_id: original.goal_id }, ui)).body.result;
  assert.equal(resumed.goal_id, original.goal_id);
  assert.notEqual(resumed.run_id, original.run_id);
  await resumedDone;
  assert.match(prompts[2].text, /当前会话新观察帧：3/);
  assert.equal(session.requests.filter(({ op }) => op === 'observe').length, 1);
});

test('Goal checkpoints survive Control restart and resume once with newly observed state', async (t) => {
  const studio = await setup(t);
  const { data, service, secret, call } = studio;
  await fakeSession(t, studio);
  const planner = fakePlanner(t, service);
  await attach(call);
  await mkdir(join(data, 'sessions', sessionId, 'frames'), { recursive: true });
  await writeFile(join(data, 'sessions', sessionId, afterFrame), 'jpeg');
  const goal = (await call('delegate_goal', { text: 'Open and verify the door' }, { token: secret })).body.result;
  await planner.prompted;
  await planner.tool('goal_checkpoint', { summary: 'Verify the door from the hallway' });
  const saved = await planner.tool('goal_checkpoint', {
    summary: 'Door is open', frame_id: 3,
    subgoals: [{ id: 'open', text: 'Open door', status: 'completed' }],
  });
  assert.equal(saved.result.checkpoint.frame_id, 3);
  await service.close();

  const restarted = await startControl({ data, uiToken: secret });
  try {
    const session = await fakeSession(t, { data, service: restarted });
    const resumedPlanner = fakePlanner(t, restarted);
    const rpc = (operation, args, caller = 'ui') => restarted.kernel.call(operation, args, caller);
    const interrupted = await rpc('goal_status', { goal_id: goal.goal_id }, 'cli');
    assert.equal(interrupted.status, 'interrupted');
    assert.equal(interrupted.subgoals[0].status, 'completed');
    assert.equal(interrupted.checkpoint.summary, 'Door is open');
    assert.equal(interrupted.summary, 'Verify the door from the hallway');
    await rpc('attach_window', { ...preset, hwnd: target.hwnd });
    await assert.rejects(rpc('resume_goal', { goal_id: goal.goal_id }, 'cli'), { code: 'input_not_authorized' });
    assert(!session.requests.some(({ op }) => op === 'observe'));
    const attempts = await Promise.allSettled(Array.from({ length: 2 }, () => rpc('resume_goal', { goal_id: goal.goal_id })));
    const resumed = attempts.find(({ status }) => status === 'fulfilled').value;
    assert.equal(attempts.find(({ status }) => status === 'rejected').reason.code, 'busy');
    assert.equal(resumed.goal_id, goal.goal_id);
    assert.notEqual(resumed.run_id, goal.run_id);
    assert.equal(session.requests.filter(({ op }) => op === 'observe').length, 1);
    await resumedPlanner.prompted;
    assert.equal((await rpc('pause_goal', { goal_id: resumed.goal_id }, 'cli')).status, 'paused');
  } finally { await restarted.close(); }
});

test('a goal timer returns immediately, wakes a new Pi turn once, and is cleared on abort', async (t) => {
  const studio = await setup(t);
  const { call, secret, service } = studio;
  const session = await fakeSession(t, studio);
  const planner = service.kernel.planner;
  const requests = [];
  const turns = [Promise.withResolvers(), Promise.withResolvers()];
  t.mock.method(planner, 'request', async (operation, args) => {
    if (operation === 'prompt') {
      const turn = turns[requests.push(args) - 1];
      planner.emit('prompt-started', args);
      return turn.promise;
    }
    if (operation === 'cancel') for (const turn of turns) turn.resolve({});
    return {};
  });
  t.mock.method(planner, 'notify', (operation, reply) => planner.emit(operation, reply));
  const tool = async (name, args) => {
    const response = once(planner, 'tool_response');
    planner.emit('record', { type: 'tool', session_id: sessionId, id: name, name, args });
    return (await response)[0].result;
  };
  await attach(call);
  const first = once(planner, 'prompt-started');
  const goal = (await call('delegate_goal', { text: 'Watch until the scene changes' }, { token: secret })).body.result;
  await first;
  const timer = await tool('set_timer', { seconds: 30, condition: 'world_epoch', prompt: 'Check the next scene' });
  assert(timer.task_id);
  const cancelled = await tool('set_timer', { seconds: 30 });
  assert.equal((await tool('cancel_timer', { task_id: cancelled.task_id })).status, 'cancelled');
  turns[0].resolve({});
  const wake = once(planner, 'prompt-started');
  session.event('ui_mode_entered', { world_epoch: ++session.worldEpoch });
  const [next] = await wake;
  assert.match(next.text, /Check the next scene/);
  const pending = await tool('set_timer', { seconds: 30 });
  const stopped = await call('cancel_goal', { goal_id: goal.goal_id });
  assert.equal(stopped.body.result.status, 'aborted');
  assert.equal((await call('task_status', { task_id: pending.task_id })).body.result.status, 'cancelled');
  assert.equal(requests.length, 2);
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
  const staleHold = await call('ui_hold_keys', { keys: ['w'], duration_ms: 1200, expected_epoch: 6 });
  assert.deepEqual([staleHold.status, staleHold.body.error.code, staleHold.body.error.input_sent], [409, 'stale_world_epoch', false]);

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

test('Pi approves a timed chord once and preserves the receipt if focus is lost after key-down', async (t) => {
  const studio = await setup(t);
  const { call, secret, service } = studio;
  const ui = { token: secret };
  const session = await fakeSession(t, studio);
  const pi = fakePlanner(t, service);
  const args = { keys: ['shift', 'w'], duration_ms: 1200, expected_epoch: 7 };
  await attach(call);
  assertDenied(await call('ui_hold_keys', args));
  await call('delegate_goal', { text: 'Jog on the clear path' }, ui);
  await pi.prompted;

  session.semanticResult = { code: 'focus_lost', error: 'Game lost focus', input_sent: true, released: true, duration_ms: 1200 };
  const pending = pi.tool('ui_hold_keys', args);
  const { approval } = (await call('state')).body.result;
  assert.match(approval.instruction, /1200/);
  assert.equal(session.requests.some(({ op }) => op === 'ui_hold_keys'), false);
  assert.equal((await call('resolve_approval', { id: approval.id, approved: true }, ui)).status, 200);
  const { result } = await pending;
  assert.deepEqual([result.code, result.input_sent, result.released, result.duration_ms], ['focus_lost', true, true, 1200]);
  const sent = session.requests.find(({ op }) => op === 'ui_hold_keys');
  const grant = session.requests.find(({ op, mode }) => op === 'grant' && mode === 'once');
  assert.deepEqual([sent.keys, sent.duration_ms, sent.expected_epoch, sent.grant_id], [args.keys, 1200, 7, grant.grant_id]);
  const trace = (await call('state')).body.result.timeline.findLast(({ type, name }) => type === 'tool_result' && name === 'ui_hold_keys');
  assert.deepEqual([trace.code, trace.input_sent, trace.released, trace.duration_ms], ['focus_lost', true, true, 1200]);
  pi.finish({ text: 'Movement stopped.' });
});

test('Pi semantic evidence binds the exact archived post-action frame without substituting newer pixels', async (t) => {
  const studio = await setup(t);
  const { call, data, secret, service } = studio;
  const session = await fakeSession(t, studio);
  const pi = fakePlanner(t, service);
  const ui = { token: secret };
  const exactBytes = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xd9]), Buffer.from('semantic-after-3378')]);
  const exactImage = exactBytes.toString('base64');
  await mkdir(join(data, 'sessions', sessionId, 'frames'), { recursive: true });
  await writeFile(join(data, 'sessions', sessionId, 'frames', '00003378.jpg'), exactBytes);
  await writeFile(join(data, 'sessions', sessionId, 'frames', '00003379.jpg'), Buffer.from('bGF0ZXI=', 'base64'));
  session.semanticResult = { input_sent: true, after_frame_id: 3378,
    verification: { changed: true, changed_fraction: 0.42, scope: 'frame', before_frame_id: 3376, after_frame_id: 3378 } };
  await attach(call);
  await call('set_autonomy', { mode: 'delegate' }, ui);
  await call('delegate_goal', { text: 'Advance the dialogue' }, ui);
  await pi.prompted;

  const tapped = (await pi.tool('ui_tap_key', { key: 'enter' })).result;
  assert.equal(tapped.input_sent, true);
  assert.equal(tapped.after_frame_id, 3378);
  assert.equal(tapped.after_frame, 'frames/00003378.jpg');
  assert.equal(tapped.after_frame_url, `/media/${sessionId}/frames/00003378.jpg`);
  assert.equal(tapped.after_image, exactImage);
  assert.equal(tapped.after_frame_error, undefined);
  assert.deepEqual(tapped.verification, session.semanticResult.verification);

  const timeline = (await call('state')).body.result.timeline;
  const receipt = timeline.find((item) => item.type === 'ui_tap_key');
  assert.deepEqual([receipt.frame, receipt.frame_id, receipt.frame_url, receipt.input_sent],
    ['frames/00003378.jpg', 3378, `/media/${sessionId}/frames/00003378.jpg`, true]);
  assert.deepEqual(receipt.verification, session.semanticResult.verification);
  const traced = timeline.findLast((item) => item.type === 'tool_result' && item.name === 'ui_tap_key');
  assert.deepEqual([traced.frame, traced.frame_id, traced.frame_url, traced.input_sent],
    ['frames/00003378.jpg', 3378, `/media/${sessionId}/frames/00003378.jpg`, true]);
  assert.deepEqual(traced.verification, session.semanticResult.verification);
  const persisted = (await readFile(join(data, 'sessions', sessionId, 'control-events.jsonl'), 'utf8'))
    .trim().split('\n').map(JSON.parse).find((item) => item.type === 'ui_tap_key');
  assert.deepEqual([persisted.frame, persisted.frame_id, persisted.frame_url],
    ['frames/00003378.jpg', 3378, `/media/${sessionId}/frames/00003378.jpg`]);

  session.frame(afterFrame, 3);
  session.semanticResult = { input_sent: true, after_frame_id: 3380,
    verification: { changed: true, changed_fraction: 0.3, scope: 'frame', before_frame_id: 3378, after_frame_id: 3380 } };
  const missing = (await pi.tool('ui_tap_key', { key: 'enter' })).result;
  assert.equal(missing.input_sent, true);
  assert.equal(missing.after_frame_id, 3380);
  assert.equal(missing.after_frame, null);
  assert.equal(missing.after_frame_url, null);
  assert.equal(missing.after_image, null);
  assert.match(missing.after_frame_error, /未归档/);
  const unavailable = (await call('state')).body.result.timeline
    .findLast((item) => item.type === 'tool_result' && item.name === 'ui_tap_key');
  assert.equal(unavailable.frame, undefined);
  assert.equal(unavailable.frame_id, 3380);
  assert.match(unavailable.after_frame_error, /未归档/);
  pi.finish({});
});

test('an unchanged click or tap and repeated delegate selection preserve the running Goal and grant', async (t) => {
  const studio = await setup(t);
  const { call, data, service } = studio;
  const session = await fakeSession(t, studio);
  const pi = fakePlanner(t, service);
  const frame = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xd9]), Buffer.from('unchanged game frame')]);
  const frames = join(data, 'sessions', sessionId, 'frames');
  await mkdir(frames, { recursive: true });
  await writeFile(join(frames, '00000003.jpg'), frame);
  await attach(call);
  const delegate = () => call('set_autonomy', { mode: 'delegate', allow_external: true });
  assert.equal((await delegate()).status, 200);
  const goal = (await call('delegate_goal', { text: 'Open the daily game menu' })).body.result;
  await pi.prompted;
  const grant = session.requests.find(({ op }) => op === 'grant');
  const count = (operation) => session.requests.filter(({ op }) => op === operation).length;
  const stops = count('stop');
  const focuses = count('focus');
  assert.equal((await delegate()).status, 200);
  assert.equal(count('focus'), focuses);

  session.semanticFailure = { code: 'action_unverified', error: '画面未变化', handoff: false, input_sent: true,
    after_frame_id: 3, verification: { changed: false, after_frame_id: 3 } };
  const click = { target: { x: 0.4, y: 0.5 }, expected_epoch: 7 };
  for (const [name, args] of [['ui_click', click], ['ui_tap_key', { key: 'enter', expected_epoch: 7 }]]) {
    const { result } = await pi.tool(name, args);
    assert.deepEqual([result.code, result.handoff, result.input_sent, result.after_image],
      ['action_unverified', false, true, frame.toString('base64')]);
    const state = (await call('state')).body.result;
    const trace = state.timeline.findLast((item) => item.type === 'tool_result' && item.name === name);
    assert.deepEqual([state.agent.status, state.agent.goal_id, state.owner, trace.code, trace.input_sent],
      ['running', goal.goal_id, 'agent', 'action_unverified', true]);
    assert.equal(session.requests.find(({ op }) => op === name).grant_id, grant.grant_id);
  }
  const stale = await pi.tool('ui_click', { ...click, expected_epoch: 6 });
  assert.deepEqual([stale.code, stale.input_sent], ['stale_world_epoch', false]);
  session.semanticFailure = undefined;
  assert.equal((await pi.tool('ui_click', click)).result.input_sent, true);
  assert.equal(count('stop'), stops);
  assert.equal(count('grant'), 1);
  assert.equal((await call('goal_status', { goal_id: goal.goal_id })).body.result.status, 'active');
  pi.finish({ text: 'Continuing with the next daily option.' });
});

test('Pi stops the current motor, sequence and bounded execution while keeping its delegate grant', async (t) => {
  const studio = await setup(t);
  const { call, service } = studio;
  const session = await fakeSession(t, studio);
  const pi = fakePlanner(t, service);
  await attach(call);
  await call('set_autonomy', { mode: 'delegate', allow_external: true });
  const goal = (await call('delegate_goal', { text: 'Cross the hall and inspect the next room' })).body.result;
  await pi.prompted;
  const grant = session.requests.find(({ op }) => op === 'grant');
  const started = (await pi.tool('start_motor', { instruction: 'Walk to the doorway', expected_epoch: 7 })).result;
  assert.equal(started.motor_id, started.request_id);

  const sequenceEntered = Promise.withResolvers();
  const sequenceReceipt = Promise.withResolvers();
  session.sequence = () => { sequenceEntered.resolve(); return sequenceReceipt.promise; };
  const sequence = (await pi.tool('ui_sequence', { expected_epoch: 7, background: true,
    steps: [{ type: 'tap', key: 'enter' }, { type: 'wait', duration_ms: 1000 }] })).result;
  await sequenceEntered.promise;
  session.scopedStop = () => sequenceReceipt.resolve({ input_sent: true, released: true, steps_executed: 1,
    code: 'cancelled', error: 'Cancelled by stop', stop_reason: 'cancelled' });

  const staleStatus = Promise.withResolvers();
  const statusEntered = Promise.withResolvers();
  session.onStatus = () => {
    session.onStatus = undefined;
    statusEntered.resolve();
    return staleStatus.promise;
  };
  const staleClick = pi.tool('ui_click', { target: { x: 0.4, y: 0.5 }, expected_epoch: 7 });
  await statusEntered.promise;
  const stopped = (await pi.tool('stop_execution')).result;
  staleStatus.resolve();
  assert.equal((await staleClick).code, 'input_not_authorized');
  assert.ok(!session.requests.some(({ op }) => op === 'ui_click'));
  assert.deepEqual(stopped, { released: true, granted: true, input_sent: false, motor_id: started.motor_id });
  const task = (await call('task_status', { task_id: sequence.task_id })).body.result;
  assert.deepEqual([task.status, task.result.steps_executed, task.result.input_sent, task.result.released], ['cancelled', 1, true, true]);
  assert.equal((await call('task_status', { task_id: started.motor_id })).body.result.status, 'cancelled');

  const executeEntered = Promise.withResolvers();
  const executeReceipt = Promise.withResolvers();
  session.execute = (args) => { executeEntered.resolve(args); return executeReceipt.promise; };
  const pending = pi.tool('execute_subgoal', { instruction: 'Open the menu in front of you' });
  const execution = await executeEntered.promise;
  session.scopedStop = () => executeReceipt.resolve({ request_id: execution.request_id, released: true,
    input_sent: false, steps_executed: 0, stop_reason: 'cancelled', error: 'Cancelled by stop' });
  assert.equal((await pi.tool('stop_execution', {}, 'stop-bounded')).result.request_id, execution.request_id);
  assert.deepEqual([(await pending).result.input_sent, execution.grant_id], [false, grant.grant_id]);
  session.execute = undefined;
  assert.equal((await pi.tool('ui_tap_key', { key: 'enter', expected_epoch: 7 })).result.input_sent, true);
  assert.equal((await pi.tool('execute_subgoal', { instruction: 'Read the next menu' }, 'execute-after-stop')).result.input_sent, true);
  assert.ok(session.requests.filter(({ op }) => ['stop', 'execute', 'ui_tap_key'].includes(op)).slice(1)
    .every((item) => item.grant_id === grant.grant_id));
  assert.equal(session.requests.filter(({ op }) => op === 'grant').length, 1);
  const { owner, agent, timeline } = (await call('state')).body.result;
  assert.deepEqual([owner, agent.status, agent.goal_id], ['agent', 'running', goal.goal_id]);
  for (const item of timeline.filter(({ type, name }) => type === 'tool_result' && name === 'stop_execution')) {
    assert.deepEqual([item.run_id, item.goal_id, item.status, item.released], [goal.run_id, goal.goal_id, 'ok', true]);
  }
  const failed = timeline.find(({ type, tool_call_id }) => type === 'tool_result' && tool_call_id === 'call-ui_click');
  assert.deepEqual([failed.status, failed.code, failed.input_sent], ['error', 'input_not_authorized', false]);
  assert.equal((await pi.tool('request_handoff', { reason: 'Player takes over' })).result.released, true);
  assert.equal((await call('state')).body.result.owner, 'player');
  assertDenied(await call('ui_tap_key', { key: 'enter', expected_epoch: 7 }));
  pi.finish({});
});

test('inspect_recent_decisions exposes a live motor slice step before any aggregate response', async (t) => {
  const studio = await setup(t);
  const { call, secret, service } = studio;
  await fakeSession(t, studio);
  const pi = fakePlanner(t, service);
  const ui = { token: secret };
  await attach(call);
  await call('set_autonomy', { mode: 'delegate' }, ui);
  await call('delegate_goal', { text: 'Keep exploring' }, ui);
  await pi.prompted;
  const actions = [
    [[1, 0, 0], ['w']], [[1, 0, 0], ['w']], [[0, 1, 0], []],
    [[0, 1, 0], []], [[0, 0, -1], []], [[0, 0, 0], []],
  ];
  const slices = [{ slice: 0, keys: ['w'], held: ['w'], dx: 1, dy: 0, wheel: 0, accepted: true, sent: true, input_sent: true }];
  service.kernel.session.emit('record', { type: 'decision', session_id: sessionId, submission_session_id: sessionId,
    request_id: 'motor-id:3', instruction: 'Advance', step: 3, frame: firstFrame, frame_id: 1, elapsed: 1.25,
    input_sent: true, slices, actions, thoughts: ['Move forward'], motor_id: 'motor-id', source: 'motor_slice',
    world_epoch: 7, goal_epoch: 2, duration: 0.4 });

  const state = (await call('state')).body.result;
  assert.equal(state.timeline.filter((item) => item.type === 'decision' && item.phase === 'response').length, 0);
  const decisions = (await pi.tool('inspect_recent_decisions', { limit: 4 })).result.decisions;
  assert.equal(decisions.length, 1);
  assert.deepEqual([decisions[0].request_id, decisions[0].phase, decisions[0].source, decisions[0].motor_id,
    decisions[0].step, decisions[0].input_sent, decisions[0].frame, decisions[0].frame_id],
  ['motor-id:3', 'step', 'motor_slice', 'motor-id', 3, true, firstFrame, 1]);
  assert.deepEqual(decisions[0].actions, actions);
  assert.deepEqual(decisions[0].slices, slices);
  pi.finish({});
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

test('tactical continuation resumes the same paused motor without semantic writes', async (t) => {
  const { data, call, secret, service } = await setup(t);
  const session = await fakeSession(t, { data, service });
  const pi = fakePlanner(t, service);
  const ui = { token: secret };
  const proposals = [];
  const first = Promise.withResolvers();
  const second = Promise.withResolvers();
  const releaseFirst = Promise.withResolvers();
  pi.fixture.tactical = (payload) => {
    proposals.push(payload);
    if (proposals.length === 1) { first.resolve(); return releaseFirst.promise; }
    second.resolve();
    return { operation: 'continue_motor', args: {}, tool_call_id: 'tactical-latest' };
  };
  await attach(call);
  await call('set_autonomy', { mode: 'delegate' }, ui);
  const { body } = await call('start_motor', { instruction: 'Go' }, ui);
  const motorId = body.result.request_id;
  const stoppedAt = session.requests.length;
  session.event('ui_mode_entered');
  await first.promise;
  // A newer local event supersedes the continuation proposal that is still in flight.
  session.event('cursor_visibility_changed', { reason: 'newer tactical event' });
  releaseFirst.resolve({ operation: 'continue_motor', args: {}, tool_call_id: 'tactical-stale' });
  await second.promise;
  assert.equal(proposals[1].event.reason, 'newer tactical event');
  await new Promise((resolve) => setImmediate(resolve));
  const commands = session.requests.slice(stoppedAt)
    .filter(({ op }) => op === 'pause_motor' || op.startsWith('ui_'));
  assert.deepEqual(commands.map(({ op, paused, tactical, motor_id }) => [op, paused, tactical, motor_id]), [
    ['pause_motor', true, true, motorId],
    ['pause_motor', false, true, motorId],
  ]);
  assert.equal(session.requests.filter(({ op }) => op.startsWith('ui_')).length, 0);
  const audit = (await readFile(join(data, 'control-audit.jsonl'), 'utf8')).trim().split('\n').map(JSON.parse);
  assert.deepEqual(audit.filter(({ operation }) => operation === 'continue_motor')
    .map(({ caller, status, input_sent }) => [caller, status, input_sent]),
    [['tactical_ui', 'ok', false]]);
  const events = (await readFile(join(data, 'sessions', sessionId, 'control-events.jsonl'), 'utf8'))
    .trim().split('\n').map(JSON.parse);
  assert.deepEqual(events.filter(({ name }) => name === 'continue_motor')
    .map(({ type, source, world_epoch, input_sent, motor_id, tool_call_id }) => [type, source, world_epoch, input_sent, motor_id, tool_call_id]),
    [['tool', 'tactical_ui', 7, undefined, motorId, 'tactical-latest'],
      ['tool_result', 'tactical_ui', 7, false, motorId, 'tactical-latest']]);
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
  const actions = [
    [[1, 0, 0], ['w']], [[1, 0, 0], ['w']], [[0, 1, 0], []],
    [[0, 1, 0], []], [[0, 0, -1], []], [[0, 0, 0], []],
  ];
  const receipts = [{ slice: 0, dx: 1, dy: 0, wheel: 0, keys: ['w'], input_sent: true }];
  const base = { frame: firstFrame, frame_id: 1, elapsed: 1.25, input_sent: true };
  const motor = { ...base, request_id: 'motor-id:3', motor_id: 'motor-id', step: 3, phase: 'step',
    source: 'motor_slice', world_epoch: 7, goal_epoch: 2, actions, slices: receipts, diagnostic: false,
    duration: 0.4, request_ms: 200, thought: 'Walk forward', cursor_frame: [5, 7], instruction: 'Walk through the doorway',
    raw: `Bearer fixture-hidden ${'<|action_start|>1 0 0<|action_sep|>w<|action_end|>'.repeat(20)}`,
    image: afterImage, after_image: afterImage };
  const legacy = { ...base, request_id: 'bounded', phase: 'response', prompt: 'Configured Runner prompt' };
  const bounded = [1, 2].map((step) => ({ ...base, request_id: legacy.request_id, phase: 'step', step,
    raw: `bounded step ${step}`, actions, slices: receipts, thought: 'Walk forward', cursor_frame: [4, 6], request_ms: 190 }));
  session.replay = { events: [], decisions: [...bounded, legacy, motor] };
  service.kernel.session.emit('record', { ...motor, type: 'decision', session_id: sessionId });
  for (const step of bounded) service.kernel.session.emit('record', { ...step, type: 'decision', session_id: sessionId });
  const diagnostic = { ...base, request_id: 'diagnostic-step', step: 1, phase: 'step',
    actions, slices: [], diagnostic: true, input_sent: false };
  service.kernel.session.emit('record', { ...diagnostic, type: 'decision', session_id: sessionId });
  const aggregate = { ...base, submission_session_id: sessionId, request_id: 'motor-id:3', phase: 'response',
    steps_executed: 1, actions: [[[9, 9, 9], ['x']]], slices: [{ input_sent: false }], diagnostic: false,
    raw: 'aggregate reply', image: afterImage };
  service.kernel.session.emit('record', { type: 'result', result: aggregate });
  service.kernel.session.emit('record', { type: 'result', result: { ...legacy, submission_session_id: sessionId } });

  const { body } = await call('session_replay', { session_id: sessionId });
  assert.deepEqual(body.result.decisions.map(({ request_id }) => request_id), ['bounded', 'motor-id:3']);
  const events = body.result.events;
  const stepEvent = events.find(({ type, phase, request_id }) => type === 'decision' && phase === 'step' && request_id === 'motor-id:3');
  assert.deepEqual(stepEvent.actions, actions);
  assert.deepEqual(stepEvent.slices, receipts);
  assert.equal(stepEvent.diagnostic, false);
  assert.deepEqual([stepEvent.frame, stepEvent.frame_id, stepEvent.frame_elapsed], [firstFrame, 1, 1.25]);
  assert.equal(stepEvent.raw.length, 800);
  assert.ok(stepEvent.raw.startsWith('[已脱敏] '));
  assert.deepEqual([stepEvent.thought, stepEvent.cursor_frame, stepEvent.instruction, stepEvent.duration, stepEvent.request_ms],
    ['Walk forward', [5, 7], 'Walk through the doorway', 0.4, 200]);
  const liveStep = (await call('state')).body.result.timeline.find(({ id }) => id === stepEvent.id);
  assert.deepEqual(liveStep, stepEvent);
  assert.equal('image' in stepEvent, false);
  assert.equal('after_image' in stepEvent, false);
  const diagnosticEvent = events.find(({ request_id }) => request_id === 'diagnostic-step');
  assert.deepEqual(diagnosticEvent.actions, actions);
  assert.deepEqual(diagnosticEvent.slices, []);
  assert.equal(diagnosticEvent.diagnostic, true);
  const responseEvent = events.find(({ type, phase, request_id }) => type === 'decision' && phase === 'response' && request_id === 'motor-id:3');
  assert.equal(responseEvent.actions, undefined);
  assert.equal(responseEvent.slices, undefined);
  assert.equal(responseEvent.steps_executed, 1);
  assert.deepEqual([responseEvent.frame, responseEvent.frame_id, responseEvent.frame_elapsed], [firstFrame, 1, 1.25]);
  const legacyEvent = events.find(({ type, phase, request_id }) => type === 'decision' && phase === 'response' && request_id === 'bounded');
  assert.equal(legacyEvent.actions, undefined);
  assert.equal(legacyEvent.slices, undefined);
  assert.equal(legacyEvent.diagnostic, undefined);
  assert.equal(body.result.events.find(({ request_id }) => request_id === motor.request_id).world_epoch, 7);
  const evidence = await call('get_decision_evidence', { session_id: sessionId, request_id: motor.request_id });
  assert.deepEqual(evidence.body.result.slices, motor.slices);
  const boundedEvents = events.filter(({ request_id, phase }) => request_id === legacy.request_id && phase === 'step');
  assert.deepEqual(boundedEvents.map(({ step, raw, cursor_frame }) => [step, raw, cursor_frame]),
    [[1, 'bounded step 1', [4, 6]], [2, 'bounded step 2', [4, 6]]]);
  const first = await call('get_decision_evidence', { session_id: sessionId, request_id: legacy.request_id, step: 1 });
  assert.deepEqual([first.body.result.raw, first.body.result.prompt, first.body.result.slices],
    ['bounded step 1', legacy.prompt, receipts]);
  const missing = await call('get_decision_evidence', { session_id: sessionId, request_id: legacy.request_id, step: 3 });
  assert.equal(missing.status, 404);
  assert.ok((await readFile(join(data, 'sessions', sessionId, 'control-events.jsonl'), 'utf8')).includes('motor_slice'));
});

test('diagnostic snapshot includes the same redacted Pi error as AG-UI and the assistant turn', async (t) => {
  const { secret, service, call } = await setup(t);
  const ui = { token: secret, caller: 'ui' };
  await fakeSession(t, { data: service.kernel.data, service });
  await call('set_external_access', { allow_external: true }, ui);
  await attach(call);
  const planner = service.kernel.planner;
  const technical = "400 ChatGPT: Invalid schema for function 'ui_type_text'. (HTTP 400, invalid_function_parameters)";
  const failure = `${technical} Authorization: Bearer provider-test-credential`;
  const expected = `${technical} Authorization: [已脱敏]`;
  t.mock.method(planner, 'request', async (op) => {
    if (op === 'prompt') {
      planner.emit('record', { type: 'assistant_turn', status: 'error', error: failure });
      throw new Error(failure);
    }
    return {};
  });
  service.kernel.session.emit('obs', { session_id: sessionId, capture_backend: 'dxgi', fps: 22,
    unique_frames: 62, frame_hash_changed: true, target_integrity: 0x3000, self_integrity: 0x2000,
    uipi_elevated: true, stream_url: 'http://127.0.0.1:3344/stream?token=read-only' });
  const runError = new Promise((resolve) => service.kernel.on('event', (event) => {
    if (event.type === EventType.RUN_ERROR) resolve(event.message);
  }));
  assert.equal((await call('delegate_goal', { text: 'Read current game state' }, ui)).status, 200);
  assert.equal(await runError, expected);
  const { body, status } = await call('diag_snapshot');
  assert.equal(status, 200);
  const { integrity, obs, planner: diagnostic, world_epoch, logs } = body.result;
  assert.equal(integrity.target_integrity, 0x3000);
  assert.equal(integrity.obs_integrity, 0x2000);
  assert.equal(integrity.uipi_elevated, true);
  assert.deepEqual([obs.fps, obs.capture_backend, obs.frame_changed], [22, 'dxgi', true]);
  assert.equal(obs.stream_url, 'http://127.0.0.1:3344/stream?token=read-only');
  assert.equal(world_epoch, 7);
  assert.equal(diagnostic.error, expected);
  assert.equal(diagnostic.last_error.message, expected);
  assert.ok(logs.some((entry) => entry.source === 'planner' && entry.message === expected));
  const state = (await call('state')).body.result;
  assert.equal(state.timeline.filter((event) => event.type === 'assistant_turn').at(-1).error, expected);
  assert.equal(state.agent.error, expected);
  assert.ok(!JSON.stringify(body).includes('provider-test-credential'));
});

test('perform_action programmatically decomposes semantic actions and last_motor tracks motor execution telemetry', async (t) => {
  const studio = await setup(t);
  const { call, secret, service, data } = studio;
  const session = await fakeSession(t, studio);
  await mkdir(join(data, 'sessions', sessionId, 'frames'), { recursive: true });
  await writeFile(join(data, 'sessions', sessionId, afterFrame), Buffer.from([0xff, 0xd8, 0xff]));
  session.profile = {
    game_context: { semantic_bindings: { dialogue_advance_keys: ['space'], confirm_keys: ['enter'], cancel_keys: ['esc'] } },
    semantic_actions: { open_footprints: { description: '打开足迹', key: 'l', intent: 'open_footprints' } },
  };
  session.sequence = (args) => ({ input_sent: true, steps_executed: args.steps.length, released: true,
    after_frame_id: 3, after_frame: afterFrame, world_epoch: 7 });
  const pi = fakePlanner(t, service);
  const ui = { token: secret };
  await attach(call);
  await call('set_external_access', { allow_external: true }, ui);
  await call('set_autonomy', { mode: 'delegate' }, ui);
  const delegated = await call('delegate_goal', { text: 'Advance dialogue and walk to bench' }, { caller: 'mcp' });
  assert.equal(delegated.status, 200);
  await pi.prompted;

  const dialogue = await pi.tool('perform_action', { action: 'advance_dialogue', repeat: 3, expected_epoch: 7 });
  assert.equal(dialogue.error, undefined);
  assert.equal(dialogue.result.action, 'advance_dialogue');
  assert.equal(dialogue.result.decomposed.strategy, 'dialogue_burst');
  assert.equal(dialogue.result.decomposed.step_count, 5);
  assert.equal(dialogue.result.steps_executed, 5);

  const started = await pi.tool('start_motor', { instruction: 'Walk to workbench', expected_epoch: 7 });
  assert.equal(started.error, undefined);
  const motorId = started.result.motor_id;
  service.kernel.session.emit('record', {
    type: 'decision', phase: 'step', session_id: sessionId, motor_id: motorId, request_id: `${motorId}:11`,
    step: 11, steps_executed: 11, input_steps: 4, thought_count: 1, input_sent: true,
    frame: firstFrame, frame_id: 1, elapsed: 2.5,
  });
  const context = (await pi.tool('get_game_context')).result;
  assert.deepEqual(context.last_motor, {
    motor_id: motorId, instruction: 'Walk to workbench', steps_executed: 11,
    input_steps: 4, thought_count: 1, last_step_input: true, state: 'running', stop_reason: null,
  });
  assert.ok(context.semantic_actions.some(({ action }) => action === 'open_footprints'));
  await pi.tool('stop_motor', { reason: 'done' });
  pi.finish('Completed semantic decomposition check');
});


test('perform_action with stop_on_epoch_change completes when epoch changes after step 1', { timeout: 5000 }, async (t) => {
  const { data, call, secret, service } = await setup(t);
  const session = await fakeSession(t, { data, service });
  const pi = fakePlanner(t, service);
  const ui = { token: secret };
  await mkdir(join(data, 'sessions', sessionId, 'frames'), { recursive: true });
  await writeFile(join(data, 'sessions', sessionId, afterFrame), Buffer.from(afterImage, 'base64'));
  session.profile = {
    game_context: { semantic_bindings: { dialogue_advance_keys: ['space'], confirm_keys: ['enter'], cancel_keys: ['esc'] } },
    semantic_actions: {
      advance_dialogue: { description: '快进对白', kind: 'dialogue', key: 'space', repeat: 4, interval_ms: 100, stop_on_epoch_change: true, intent: 'advance_dialogue' },
    },
  };
  session.sequence = () => {
    session.worldEpoch = 8;
    return {
      input_sent: true, released: true, steps_executed: 1, elapsed_ms: 150,
      stop_reason: 'stale_world_epoch', code: 'stale_world_epoch', error: '游戏状态已变化，请重新观察',
      after_frame_id: 3, after_frame: afterFrame, world_epoch: 8,
    };
  };
  await attach(call);
  await call('set_autonomy', { mode: 'delegate' }, ui);
  await call('delegate_goal', { text: 'Advance NPC dialogue' }, ui);
  await pi.prompted;
  const receipt = await pi.tool('perform_action', { action: 'advance_dialogue', expected_epoch: 7 });
  assert.equal(receipt.result.error, undefined);
  assert.equal(receipt.result.stop_reason, 'world_epoch_changed');
  assert.equal(receipt.result.stopped_early, true);
  assert.equal(receipt.result.action, 'advance_dialogue');
  pi.finish({ text: 'Done' });
});

test('strategic_brain start_motor motor_stalled and ui_mode_entered skip tactical handoff and preserve grant', { timeout: 5000 }, async (t) => {
  const { data, call, secret, service } = await setup(t);
  const session = await fakeSession(t, { data, service });
  const pi = fakePlanner(t, service);
  const ui = { token: secret };
  let tacticalCalls = 0;
  pi.fixture.tactical = () => {
    tacticalCalls += 1;
    return { operation: 'request_handoff', args: { reason: 'should not run' } };
  };
  await attach(call);
  await call('set_autonomy', { mode: 'delegate' }, ui);
  const goal = (await call('delegate_goal', { text: 'Walk to crafting bench' }, ui)).body.result;
  await pi.prompted;
  const motor = await pi.tool('start_motor', { instruction: '走向制作台', expected_epoch: 7 });
  assert.equal(motor.result.motor_id !== undefined, true);
  const watch = await pi.tool('watch_game', { condition: 'task', task_id: motor.result.motor_id, seconds: 5 });
  assert.equal(typeof watch.result.task_id, 'string');
  session.event('motor_stalled', { reason: 'no_input' });
  await new Promise((resolve) => setTimeout(resolve, 40));
  assert.equal(tacticalCalls, 0);
  session.event('ui_mode_entered', { reason: 'interaction_mode_changed' });
  await new Promise((resolve) => setTimeout(resolve, 40));
  assert.equal(tacticalCalls, 0);
  assert.ok(session.requests.some(({ op, motor_id }) => op === 'stop_motor' && motor_id === motor.result.motor_id));
  const status = (await call('goal_status', { goal_id: goal.goal_id }, ui)).body.result;
  assert.equal(status.status, 'active');
  assert.equal((await call('task_status', { task_id: motor.result.motor_id }, ui)).body.result.status, 'completed');
  pi.finish({ text: 'Recovering calmly' });
});

test('an idle HTN motor asks for help without dropping its queued goals', { timeout: 5000 }, async (t) => {
  const { data, call, secret, service } = await setup(t);
  const session = await fakeSession(t, { data, service });
  const ui = { token: secret };
  await attach(call);
  await call('set_autonomy', { mode: 'delegate' }, ui);
  const started = await call('add_goal', { goals: [
    { id: 'open', instruction: 'Open the phone menu' },
    { id: 'inspect', instruction: 'Inspect the tracked task', depends_on: ['open'] },
  ] }, ui);
  assert.equal(started.body.ok, true);
  session.event('motor_stalled', { reason: 'no_input' });
  const { executor } = (await call('get_cerebellum_status', {}, ui)).body.result;
  assert.equal(executor.help_request.kind, 'stalled');
  assert.equal(executor.active_goal.instruction, 'Open the phone menu');
  assert.equal(executor.queued_goals[0].instruction, 'Inspect the tracked task');
  assert.equal(session.requests.some(({ op }) => op === 'stop_motor'), false);
});

test('completed goal waits for a new goal and late feedback cannot pause the new epoch', async (t) => {
  const studio = await setup(t);
  const { call, secret, service } = studio;
  await fakeSession(t, studio);
  const worker = service.kernel.session;
  const request = worker.request.bind(worker);
  const advanced = Promise.withResolvers();
  let goalEpoch = 0;
  t.mock.method(worker, 'request', async (op, ...args) => {
    const receipt = await request(op, ...args);
    if (op === 'start_motor' || op === 'update_goal') {
      const result = { ...receipt, goal_register: { goal_epoch: ++goalEpoch } };
      if (op === 'update_goal') advanced.resolve();
      return result;
    }
    return receipt;
  });
  const ui = { token: secret };
  await attach(call);
  await call('set_autonomy', { mode: 'delegate' }, ui);
  const { motor_id } = (await call('add_goal', { instruction: 'Open the menu' }, ui)).body.result;
  const signal = { type: 'cerebellum_signal', session_id: sessionId, motor_id, goal_epoch: 1, frame_id: 24 };
  worker.emit('record', { ...signal, signal: { kind: 'goal_done', message: 'Menu is visible' } });
  const waiting = (await call('get_cerebellum_status', {}, ui)).body.result.executor;
  assert.equal(waiting.state, 'paused');
  assert.equal(waiting.feedback.frame_id, 24);

  await call('add_goal', { instruction: 'Read the menu' }, ui);
  await advanced.promise;
  await new Promise(setImmediate);
  worker.emit('record', { ...signal, signal: { kind: 'help_request', message: 'Late feedback' } });
  const current = (await call('get_cerebellum_status', {}, ui)).body.result.executor;
  assert.equal(current.state, 'running');
  assert.equal(current.active_goal.instruction, 'Read the menu');
  assert.equal(current.feedback, null);
});

test('watch_game blocks same-turn polling and long turns emit turn_rotation_required for clean handoff', { timeout: 5000 }, async (t) => {
  const { data, call, secret, service } = await setup(t);
  const session = await fakeSession(t, { data, service });
  const pi = fakePlanner(t, service);
  const ui = { token: secret };
  await attach(call);
  await call('set_autonomy', { mode: 'delegate' }, ui);
  await call('delegate_goal', { text: 'Explore beach without infinite turn loops' }, ui);
  await pi.prompted;
  const scheduled = await pi.tool('watch_game', { condition: 'state', seconds: 10 });
  assert.equal(scheduled.result.turn_end_required, true);
  assert.equal((await pi.tool('observe_game', {})).code, 'busy');
  assert.equal((await pi.tool('cancel_task', { task_id: scheduled.result.task_id })).result.status, 'cancelled');
  for (let i = 0; i < 25; i += 1) {
    const obs = await pi.tool('observe_game', {});
    assert.ok(obs.result.frame_id >= 1);
  }
  const rotated = await pi.tool('observe_game', {});
  assert.equal(rotated.code, 'turn_rotation_required');
  const timer = await pi.tool('set_timer', { seconds: 1 });
  assert.equal(timer.result.turn_end_required, true);
  pi.finish({ text: 'Rotating turn cleanly' });
});

test('strategic_brain start_motor ignores motor_started_in_ui cursor residue while focus_game fails fast when OS focus fails', { timeout: 5000 }, async (t) => {
  const { data, call, secret, service } = await setup(t);
  const session = await fakeSession(t, { data, service });
  const pi = fakePlanner(t, service);
  const ui = { token: secret };
  await attach(call);
  await call('set_autonomy', { mode: 'delegate' }, ui);
  await call('delegate_goal', { text: 'Move safely without 0ms UI abort' }, ui);
  await pi.prompted;
  const motor = await pi.tool('start_motor', { instruction: '走向前方空地', expected_epoch: 7 });
  session.event('ui_mode_entered', { reason: 'motor_started_in_ui' });
  await new Promise((resolve) => setTimeout(resolve, 40));
  assert.equal(session.requests.some(({ op, motor_id }) => op === 'stop_motor' && motor_id === motor.result.motor_id), false);
  assert.equal((await call('task_status', { task_id: motor.result.motor_id }, ui)).body.result.status, 'running');

  session.loseFocus();
  let focusCalls = 0;
  let now = performance.now();
  t.mock.method(performance, 'now', () => now);
  session.focus = async () => { focusCalls += 1; return { focused: false, requested: true }; };
  session.onStatus = () => { now += 1050; };
  const failFocus = await pi.tool('focus_game', {});
  assert.equal(failFocus.code, 'input_not_authorized');
  assert.match(failFocus.error, /未能将已绑定游戏窗口切到前台/);
  const fastAbort = await pi.tool('execute_subgoal', { instruction: 'Click after focus loss' });
  assert.equal(fastAbort.code, 'input_not_authorized');
  assert.equal(focusCalls, 4);
  pi.finish({ text: 'Reported focus failure immediately' });
});

test('bypass_permissions blocks claim when off, auto-arms on attach/delegate/claim, and respects Ctrl+F12 kill switch', { timeout: 5000 }, async (t) => {
  const studio = await setup(t);
  const { call, data, secret, service } = studio;
  const session = await fakeSession(t, studio);
  const pi = fakePlanner(t, service);
  const ui = { token: secret };

  assert.equal((await call('state')).body.result.bypass_permissions, false);
  await attach(call);
  assertDenied(await call('claim_delegate', {}));

  // Enable bypass from UI: auto-arms delegate + allow_external + grant on attached window.
  const enabled = await call('set_bypass_permissions', { bypass: true }, ui);
  assert.equal(enabled.status, 200);
  assert.deepEqual([enabled.body.result.bypass_permissions, enabled.body.result.autonomy, enabled.body.result.allow_external, enabled.body.result.owner],
    [true, 'delegate', true, 'agent']);
  assert.equal(JSON.parse(await readFile(join(data, 'control-settings.json'), 'utf8')).bypass_permissions, true);

  // Re-attaching a window while bypass is enabled automatically arms delegate for the new session.
  await attach(call);
  const afterAttach = (await call('state')).body.result;
  assert.deepEqual([afterAttach.bypass_permissions, afterAttach.autonomy, afterAttach.allow_external, afterAttach.owner],
    [true, 'delegate', true, 'agent']);

  // Non-emergency pause / switch to advise is automatically re-armed by delegate_goal / claim_delegate.
  assert.equal((await call('focus_pause', {}, ui)).status, 200);
  assert.equal((await call('state')).body.result.owner, 'player');
  const claimed = await call('claim_delegate', {}, { caller: 'mcp' });
  assert.equal(claimed.status, 200);
  assert.equal(claimed.body.result.granted, true);
  assert.equal((await call('state')).body.result.owner, 'agent');

  assert.equal((await call('set_autonomy', { mode: 'advise' }, ui)).status, 200);
  const delegated = await call('delegate_goal', { text: 'Proceed with bypass' }, { caller: 'cli' });
  assert.equal(delegated.status, 200);
  await pi.prompted;
  assert.equal((await call('state')).body.result.autonomy, 'delegate');
  assert.equal((await pi.tool('claim_delegate')).result.granted, true);

  // Human Ctrl+F12 emergency takeover pauses bypass so external calls cannot override it.
  session.takeOver();
  assertDenied(await call('claim_delegate', {}, { caller: 'mcp' }));
  assertDenied(await call('delegate_goal', { text: 'Cannot bypass hotkey' }, { caller: 'cli' }));
  assertDenied(await call('execute_subgoal', { instruction: 'Blocked after hotkey' }, { caller: 'mcp' }));
  // External set_bypass_permissions(true) cannot override the human kill switch either.
  assert.equal((await call('set_bypass_permissions', { bypass: true }, { caller: 'cli' })).status, 200);
  assertDenied(await call('claim_delegate', {}, { caller: 'mcp' }));

  // Submitting a new UI goal clears the hotkey pause and re-arms delegate.
  const uiGoal = await call('delegate_goal', { text: 'Resume from UI after human check' }, ui);
  assert.equal(uiGoal.status, 200);
  assert.equal((await call('state')).body.result.owner, 'agent');

  // UI explicit stop also pauses bypass until UI re-enables or sends a new prompt.
  assert.equal((await call('stop_execution', {}, ui)).status, 200);
  assertDenied(await call('claim_delegate', {}, { caller: 'mcp' }));
  assert.equal((await call('set_bypass_permissions', { bypass: true }, ui)).body.result.owner, 'agent');
  assert.equal((await call('claim_delegate', {}, { caller: 'mcp' })).status, 200);

  await service.close();
  const restarted = await startControl({ data, uiToken: secret });
  try {
    assert.equal(restarted.kernel.snapshot().snapshot.bypass_permissions, true);
  } finally { await restarted.close(); }
});

test('semantic frame_unavailable with input_sent falls back to observe to attach after_image', { timeout: 5000 }, async (t) => {
  const studio = await setup(t);
  const { call, service } = studio;
  const session = await fakeSession(t, studio);
  const pi = fakePlanner(t, service);
  await attach(call);
  await call('set_bypass_permissions', { bypass: true });
  await call('delegate_goal', { text: 'Click button even if frame read races' }, { caller: 'cli' });
  await pi.prompted;

  session.semanticFailure = { code: 'frame_unavailable', error: '无法取得动作后画面', input_sent: true };
  session.observeResult = { file: afterFrame, frame_id: 3, image: afterImage };
  const reply = await pi.tool('ui_click', { target: { x: 0.5, y: 0.5 }, expected_epoch: 7 });
  assert.equal(reply.result.code, 'frame_unavailable');
  assert.equal(reply.result.input_sent, true);
  assert.equal(reply.result.after_frame_id, 3);
  assert.equal(reply.result.after_frame, afterFrame);
  assert.equal(reply.result.after_frame_url, `/media/${sessionId}/${afterFrame}`);
  assert.equal(reply.result.after_image, afterImage);
  assert.equal(reply.result.after_frame_error, undefined);
  pi.finish({ text: 'Checked attached fallback image' });
});

test('list_rpc and GET /rpc expose every Studio RPC operation with studio context parity', { timeout: 5000 }, async (t) => {
  const studio = await setup(t);
  const { call, service } = studio;
  const { GAME_TOOL_NAMES } = await import('./game-tools.mjs');
  const { RPC_CATALOG } = await import('./rpc-catalog.mjs');

  const catalog = (await call('list_rpc')).body.result;
  const exposed = new Set(catalog.operations.map((entry) => entry.operation));
  assert.equal(catalog.count, RPC_CATALOG.length);
  assert.equal(exposed.size, RPC_CATALOG.length);

  // Verify every #dispatch switch case in kernel.mjs and every game tool is present in list_rpc.
  const kernelSource = await readFile(join(import.meta.dirname, 'kernel.mjs'), 'utf8');
  const dispatchSection = kernelSource.slice(kernelSource.indexOf('async #dispatch('), kernelSource.lastIndexOf('async close()'));
  for (const match of dispatchSection.matchAll(/^\s*case '([a-z_]+)':/gm)) {
    assert.ok(exposed.has(match[1]), `kernel dispatch RPC "${match[1]}" missing from list_rpc`);
  }
  for (const gameTool of GAME_TOOL_NAMES) {
    assert.ok(exposed.has(gameTool), `game tool RPC "${gameTool}" missing from list_rpc`);
  }

  // Filtering via POST /rpc and GET /rpc works cleanly.
  const accessOnly = (await call('list_rpc', { category: 'access', read_only: false })).body.result;
  assert.ok(accessOnly.operations.some((entry) => entry.operation === 'set_bypass_permissions'));
  assert.ok(accessOnly.operations.every((entry) => entry.category === 'access' && entry.read_only === false));

  const httpGet = await fetch(`${service.info.url}/rpc?search=bypass`, { headers: { authorization: `Bearer ${service.info.token}` } });
  assert.equal(httpGet.status, 200);
  const httpBody = await httpGet.json();
  assert.equal(httpBody.ok, true);
  assert.ok(httpBody.result.operations.some((entry) => entry.operation === 'set_bypass_permissions'));

  // get_studio_context and inspect_recent_decisions work directly as Control RPCs.
  const ctx = (await call('get_studio_context')).body.result;
  assert.equal(ctx.bypass_permissions, false);
  assert.equal(ctx.preset, null);
  const decisions = (await call('inspect_recent_decisions', { limit: 4 })).body.result;
  assert.ok(Array.isArray(decisions.decisions));
});

test('HTN Cerebellum agent supports allow_ui, add_goal/reset_goal/clear_goal, two-way wakes, lookahead, and parallel analyze helpers', { timeout: 5000 }, async (t) => {
  const studio = await setup(t);
  const { call, secret, service } = studio;
  const session = await fakeSession(t, studio);
  const pi = fakePlanner(t, service);
  const ui = { token: secret };
  await attach(call);
  await call('set_autonomy', { mode: 'delegate' }, ui);
  await call('delegate_goal', { text: 'HTN parallel mission' }, ui);
  await pi.prompted;

  // 1) add_goal auto-starts persistent executor with allow_ui: true
  const started = await pi.tool('add_goal', { instruction: 'Walk to shop' });
  assert.equal(started.result.queued, false);
  const motorId = started.result.motor_id;

  // ui_mode_entered does NOT kill allow_ui motor
  session.event('ui_mode_entered', { reason: 'interaction_mode_changed' });
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(session.requests.some(({ op, motor_id }) => op === 'stop_motor' && motor_id === motorId), false);

  // 2) Enqueue queued goals while executor keeps running
  const q1 = await pi.tool('add_goal', { instruction: 'Buy seeds', position: 'back' });
  assert.equal(q1.result.queued, true);
  assert.equal(q1.result.queue.length, 1);

  const q2 = await pi.tool('add_goal', { instruction: 'Open menu first', position: 'front' });
  assert.deepEqual(q2.result.queue.map((item) => item.instruction), ['Open menu first', 'Buy seeds']);

  // 3) Cerebellum emits [DONE] signal -> automatically pops front goal and sends update_goal
  service.kernel.session.emit('record', {
    type: 'cerebellum_signal',
    session_id: sessionId,
    motor_id: motorId,
    goal_epoch: 1,
    frame_id: 2,
    signal: { kind: 'goal_done', message: 'Reached shop' },
    thought: '[DONE] Reached shop',
  });
  await new Promise((resolve) => setTimeout(resolve, 40));
  assert.ok(session.requests.some(({ op, instruction }) => op === 'update_goal' && instruction === 'Open menu first'));

  // 4) get_cerebellum_status reflects active goal + remaining queue
  const midStatus = await pi.tool('get_cerebellum_status', {});
  assert.equal(midStatus.result.executor.active_goal.instruction, 'Open menu first');
  assert.deepEqual(midStatus.result.executor.queued_goals.map((g) => g.instruction), ['Buy seeds']);

  // 5) Parallel read-only helper agents run with zero hardware authority
  const analyze = await pi.tool('cerebellum_analyze', {
    queries: [
      { id: 'h1', role: 'scout', question: 'Check left path' },
      { id: 'h2', role: 'ui_locator', question: 'Find buy button grid' },
    ],
  });
  assert.equal(analyze.result.parallel, true);
  assert.equal(analyze.result.count, 2);
  assert.equal(analyze.result.read_only, true);
  assert.equal(analyze.result.has_input_authority, false);
  assert.equal(analyze.result.input_sent, false);

  const afterHelpers = await pi.tool('get_cerebellum_status', {});
  assert.equal(afterHelpers.result.helpers.length, 2);
  assert.ok(afterHelpers.result.helpers.every((h) => h.read_only === true && h.has_input_authority === false));

  // 6) reset_goal replaces current goal and clears pending queue; clear_goal clears all & stops
  const reset = await pi.tool('reset_goal', { instruction: 'Turn right and talk', clear_queue: true });
  assert.equal(reset.result.queue.length, 0);
  const statusAfterReset = await pi.tool('get_cerebellum_status', {});
  assert.equal(statusAfterReset.result.executor.active_goal.instruction, 'Turn right and talk');

  // 7) Two-way [HELP] request updates help_request and wakes Brain without stopping motor
  service.kernel.session.emit('record', {
    type: 'cerebellum_signal',
    session_id: sessionId,
    motor_id: motorId,
    goal_epoch: 2,
    frame_id: 3,
    signal: { kind: 'help_request', message: 'Ambiguous dialog choices' },
    thought: '[HELP] Ambiguous dialog choices',
  });
  await new Promise((resolve) => setTimeout(resolve, 30));
  const statusWithHelp = await pi.tool('get_cerebellum_status', {});
  assert.equal(statusWithHelp.result.executor.help_request.message, 'Ambiguous dialog choices');
  assert.equal(statusWithHelp.result.executor.state, 'paused');
  assert.deepEqual(statusWithHelp.result.executor.feedback, {
    kind: 'help_request', message: 'Ambiguous dialog choices', frame_id: 3,
  });
  await pi.tool('reset_goal', { instruction: 'Read the two choices' });
  const resumed = (await pi.tool('get_cerebellum_status', {})).result.executor;
  assert.equal(resumed.state, 'running');
  assert.equal(resumed.feedback, null);

  const cleared = await pi.tool('clear_goal', { scope: 'all', reason: 'test complete' });
  assert.equal(cleared.result.state, 'stopped');
  assert.ok(session.requests.some(({ op, motor_id }) => op === 'stop_motor' && motor_id === motorId));

  // 8) watch_game lookahead_seconds triggers non-blocking companion lookahead wakeup
  const wakePromise = new Promise((resolve) => {
    const origRequest = service.kernel.planner.request.bind(service.kernel.planner);
    t.mock.method(service.kernel.planner, 'request', async (op, args) => {
      if (op === 'prompt' && String(args?.text ?? '').includes('lookahead')) resolve(args.text);
      return origRequest(op, args);
    });
  });
  const watch = await pi.tool('watch_game', { condition: 'state', seconds: 5, lookahead_seconds: 0.1 });
  assert.equal(watch.result.turn_end_required, true);
  pi.finish({ text: 'Yielding for lookahead' });
  const wakePrompt = await wakePromise;
  assert.match(wakePrompt, /lookahead/);
});

test('a read-only Cerebellum inference timeout preserves the error and sends no input', { timeout: 5000 }, async (t) => {
  const studio = await setup(t);
  await fakeSession(t, studio);
  await attach(studio.call);
  const worker = studio.service.kernel.session;
  const request = worker.request.bind(worker);
  const message = 'The operation was aborted due to timeout';
  t.mock.method(worker, 'request', async (operation, ...args) => {
    if (operation === 'analyze') throw new DOMException(message, 'TimeoutError');
    return request(operation, ...args);
  });

  const response = await studio.call('cerebellum_analyze', { question: 'Read the current screen' });
  assert.equal(response.status, 504);
  assert.deepEqual(response.body.error, { code: 'inference_timeout', message, input_sent: false });
  const { body } = await studio.call('get_cerebellum_status');
  const [helper] = body.result.helpers;
  assert.equal(helper.status, 'failed');
  assert.equal(helper.error, message);
});

test('batch add_goal enforces DAG dependencies, precondition guards, cycle checks, and fail-fast cancellation', { timeout: 5000 }, async (t) => {
  const { validateGameTool } = await import('./game-tools.mjs');
  assert.throws(() => validateGameTool('add_goal', {
    goals: [
      { id: 'a', instruction: 'Step A', depends_on: ['b'] },
      { id: 'b', instruction: 'Step B', depends_on: ['a'] },
    ],
  }), /环|自环/);

  const studio = await setup(t);
  const { call, secret, service } = studio;
  const session = await fakeSession(t, studio);
  const pi = fakePlanner(t, service);
  const ui = { token: secret };
  session.interactionMode = 'ui_cursor_free';
  session.cursorVisible = true;
  await attach(call);
  await call('set_autonomy', { mode: 'delegate' }, ui);
  await call('delegate_goal', { text: 'Batch DAG mission' }, ui);
  await pi.prompted;

  // Launch batch DAG: g1 (ui) -> g2 (expects 3d_camera) -> g3 (depends on g2)
  const batch = await pi.tool('add_goal', {
    goals: [
      { id: 'g1', instruction: 'Close panel', precondition: { mode: 'ui', cursor_visible: true } },
      { id: 'g2', instruction: 'Walk to NPC', depends_on: ['g1'], precondition: { mode: '3d' } },
      { id: 'g3', instruction: 'Interact with NPC', depends_on: ['g2'] },
    ],
  });
  assert.equal(batch.result.added.length, 3);
  assert.equal(batch.result.queue.length, 2);
  const motorId = batch.result.motor_id;

  // Transition to 3D mode -> g1 completes -> g2 precondition passes and advances automatically
  session.interactionMode = '3d_camera';
  service.kernel.session.emit('record', {
    type: 'cerebellum_signal',
    session_id: sessionId,
    motor_id: motorId,
    goal_epoch: 1,
    frame_id: 2,
    signal: { kind: 'goal_done', message: 'Panel closed' },
    thought: '[DONE] Panel closed',
  });
  await new Promise((resolve) => setTimeout(resolve, 40));
  assert.ok(session.requests.some(({ op, instruction }) => op === 'update_goal' && instruction === 'Walk to NPC'));

  // Dynamically append g4 while g2 is executing, then signal [FAIL] on g2 -> whole remaining chain drops & wakes Brain
  await pi.tool('add_goal', { goals: [{ id: 'g4', instruction: 'Celebrate', depends_on: ['g3'] }] });
  const failWake = new Promise((resolve) => {
    const origRequest = service.kernel.planner.request.bind(service.kernel.planner);
    t.mock.method(service.kernel.planner, 'request', async (op, args) => {
      if (op === 'prompt' && String(args?.text ?? '').includes('cerebellum_goal_failed')) resolve(args.text);
      return origRequest(op, args);
    });
  });
  pi.finish({ text: 'Waiting for DAG' });
  service.kernel.session.emit('record', {
    type: 'cerebellum_signal',
    session_id: sessionId,
    motor_id: motorId,
    goal_epoch: 2,
    frame_id: 3,
    signal: { kind: 'goal_failed', message: 'NPC unreachable' },
    thought: '[FAIL] NPC unreachable',
  });
  const wakeText = await failWake;
  assert.match(wakeText, /cerebellum_goal_failed/);
  assert.match(wakeText, /dropped_goals/);
  assert.equal((await call('get_cerebellum_status')).body.result.executor.state, 'failed');
});

test('unified cerebellum runs observe goals in advise mode without delegate grant and upgrades to execute when delegated', { timeout: 5000 }, async (t) => {
  const studio = await setup(t);
  const { call, secret, service } = studio;
  const session = await fakeSession(t, studio);
  const pi = fakePlanner(t, service);
  const ui = { token: secret };
  await attach(call);
  // Start in advise mode (no delegate grant) and submit a Brain goal
  await call('set_autonomy', { mode: 'advise' }, ui);
  await call('delegate_goal', { text: 'Observe room then grab key' }, ui);
  await pi.prompted;

  // 1) Observe goal starts on the persistent cerebellum with zero input authority required
  const obs = await pi.tool('add_goal', {
    goals: [
      { id: 'obs-1', mode: 'observe', instruction: 'Locate brass key on table' },
      { id: 'exec-1', mode: 'execute', instruction: 'Pick up brass key', depends_on: ['obs-1'] },
    ],
  });
  assert.equal(obs.error, undefined);
  assert.equal(obs.result.mode, 'observe');
  assert.equal(obs.result.input_sent, false);
  const status1 = (await call('get_cerebellum_status')).body.result.executor;
  assert.equal(status1.mode, 'observe');
  assert.equal(status1.has_input_authority, false);

  // 2) Observe step reports thought -> synced to cerebellum last_observation -> completes [DONE] -> tries to upgrade to execute -> fails cleanly without delegate
  service.kernel.session.emit('record', {
    type: 'decision', phase: 'step', session_id: sessionId, request_id: 'obs-req-1',
    motor_id: obs.result.motor_id, mode: 'observe', frame_id: 42,
    thought: 'Brass key is at (0.4, 0.6)', input_sent: false,
  });
  assert.equal((await call('get_cerebellum_status')).body.result.executor.last_observation.summary, 'Brass key is at (0.4, 0.6)');

  // Now grant delegate before obs-1 completes, then fire [DONE] -> seamlessly upgrades to execute!
  await call('set_autonomy', { mode: 'delegate' }, ui);
  service.kernel.session.emit('record', {
    type: 'cerebellum_signal', session_id: sessionId, motor_id: obs.result.motor_id,
    goal_epoch: 1, frame_id: 43,
    signal: { kind: 'goal_done', message: 'Key spotted on table' },
    thought: '[DONE] Key spotted on table',
  });
  await new Promise((resolve) => setTimeout(resolve, 60));
  const status2 = (await call('get_cerebellum_status')).body.result.executor;
  assert.equal(status2.mode, 'execute');
  assert.equal(status2.has_input_authority, true);
  assert.equal(status2.active_goal.instruction, 'Pick up brass key');
});
