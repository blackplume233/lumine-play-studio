import { strict as assert } from 'node:assert';
import { EventEmitter, once } from 'node:events';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { parseActionOutput, parseCerebellumSignal } from './action-protocol.mjs';
import { SashRunner } from './sash.mjs';

const SESSION = '0123456789abcdef0123456789abcdef';
const GRANT = 'abcdef0123456789abcdef0123456789';
const TEST_BEARER = 'local-test-token';
const EMPTY = '<|action_start|>0 0 0<|action_sep|><|action_end|>';
const MOVE = '<|thought_start|>Keep moving<|thought_end|><|action_start|>0 0 0<|action_sep|>W<|action_end|>';
const DRIVE = '<|action_start|>0 0 0<|action_sep|>W<|action_sep|>W<|action_sep|>W<|action_sep|>W<|action_sep|>W<|action_sep|>W<|action_end|>';

class Native extends EventEmitter {
  calls = [];
  held = [];
  keyChanges = [];
  focused = true;
  paused = false;
  pauseAt = null;
  pausedBegins = 0;
  pausedSlices = 0;
  elapsed = () => (performance.now() - this.origin) / 1000;
  origin = performance.now();
  goalEpoch = 1;
  worldEpoch = 1;
  leaseRevision = 1;
  grant = true;
  instruction = '';
  bridgeMode = 'accept';
  bridgeCalls = [];
  bridgeDeadline = null;
  bridged = false;
  stopped = false;
  gate = null;
  gateAt = null;

  movement(key) { return ['w', 'a', 's', 'd', 'left', 'right', 'up', 'down'].includes(key); }

  release() {
    for (const key of this.held) this.keyChanges.push([key, false]);
    this.held = [];
    this.bridged = false;
  }

  async request(op, fields) {
    assert.equal(fields.session_id, SESSION);
    this.calls.push({ op, ...fields, at: performance.now() });
    const checkpoint = { elapsed: this.elapsed(), world_epoch: this.worldEpoch, goal_epoch: this.goalEpoch,
      lease_revision: this.leaseRevision };
    switch (op) {
      case 'start_motor':
        this.instruction = fields.instruction;
        this.stopped = false;
        this.bridged = false;
        this.bridgeDeadline = null;
        return { ...checkpoint, state: 'running', request_id: fields.motor_id, goal_register: { goal_epoch: this.goalEpoch } };
      case 'update_goal':
        this.instruction = fields.instruction;
        this.release();
        return { state: 'running', goal_epoch: ++this.goalEpoch };
      case 'begin_execution':
        if (this.bridged && performance.now() > this.bridgeDeadline) this.release();
        if (!fields.diagnostic && (!this.grant || fields.grant_id !== GRANT)) {
          return { code: 'input_not_authorized', error: '当前未授权', input_sent: false };
        }
        if (this.stopped) return { code: 'stale_motor', error: '连续执行已停止', input_sent: false };
        if (this.paused) {
          this.pausedBegins++;
          this.emit('paused-begin', this.pausedBegins);
          return { code: 'motor_paused', error: '连续执行已暂停', input_sent: false };
        }
        return { ...checkpoint, request_id: fields.request_id, instruction: this.instruction, grant_mode: 'delegate' };
      case 'apply_slice': {
        if (this.gate && fields.step === this.gateAt?.step && fields.slice === this.gateAt?.slice) await this.gate;
        if (!this.focused) return { code: 'focus_lost', error: '游戏失焦', ok: false, sent: false };
        if (this.stopped) return { code: 'revoked', error: '执行请求已取消', ok: false, sent: false };
        if (this.pauseAt && fields.step === this.pauseAt.step && fields.slice === this.pauseAt.slice) {
          this.pauseAt = null;
          this.paused = true;
          this.leaseRevision++;
          this.release();
          this.emit('paused', this.elapsed());
          return { code: 'motor_paused', error: '连续执行已暂停', stop_reason: 'motor_paused',
            ok: false, sent: false, input_sent: false, held: [], accepted: 0, changes: 0, failed: [] };
        }
        if (this.paused) {
          this.pausedSlices++;
          return { code: 'motor_paused', error: '连续执行已暂停', stop_reason: 'motor_paused',
            ok: false, sent: false, input_sent: false, held: [], accepted: 0, changes: 0, failed: [] };
        }
        if (fields.goal_epoch !== this.goalEpoch) return { code: 'stale_goal_epoch', ok: false, sent: false };
        if (fields.lease_revision !== this.leaseRevision) return { code: 'lease_changed', ok: false, sent: false };
        assert.equal(fields.grant_id, GRANT);
        assert.equal(fields.world_epoch, this.worldEpoch);
        if (this.bridged) {
          if (performance.now() <= this.bridgeDeadline) this.bridged = false;
          else this.release();
        }
        const changes = [...this.held.filter((key) => !fields.keys.includes(key)).map((key) => [key, false]),
          ...fields.keys.filter((key) => !this.held.includes(key)).map((key) => [key, true])];
        this.held = fields.keys;
        this.keyChanges.push(...changes);
        if (this.held.length) this.emit('writing', this.held);
        return { ...checkpoint, ok: true, sent: Boolean(changes.length), held: this.held,
          accepted: changes.length, changes, failed: [] };
      }
      case 'end_execution':
        if (fields.bridge_movement) {
          this.bridgeCalls.push({ at: performance.now(), elapsed: this.elapsed(), held: [...this.held] });
          if (this.bridgeMode === 'reject') {
            return { code: 'invalid_argument', error: '未知字段 bridge_movement',
              released: false, movement_bridged: false, ok: false };
          }
          if (this.bridgeMode === 'accept' && this.held.some((key) => this.movement(key))) {
            this.bridged = true;
            this.bridgeDeadline = performance.now() + 66;
            return { ...checkpoint, released: false, movement_bridged: true };
          }
        }
        this.release();
        return { ...checkpoint, released: true };
      case 'stop_motor':
        this.stopped = true;
        this.release();
        this.emit('record', { type: 'motor', session_id: SESSION, motor_id: fields.motor_id, state: 'stopped' });
        return { state: 'stopped' };
      case 'stop':
        this.stopped = true;
        this.release();
        return { released: true };
      default: throw new Error(`Unexpected native operation ${op}`);
    }
  }
}

async function fixture(t, reply, { protocol = 'lumine_sash', observe } = {}) {
  const native = new Native();
  const requests = [];
  const decisions = [];
  const records = [];
  const chats = [];
  const state = { active: 0, maxActive: 0 };
  const motorDone = Promise.withResolvers();
  const server = createServer(async (request, response) => {
    let body = '';
    try {
      for await (const chunk of request) body += chunk;
      const entry = { path: request.url, body: body && JSON.parse(body), auth: request.headers.authorization,
        at: performance.now() };
      requests.push(entry);
      response.setHeader('Content-Type', 'application/json');
      if (request.url.endsWith('/chat/completions')) {
        chats.push(entry);
        state.active++;
        state.maxActive = Math.max(state.maxActive, state.active);
        try {
          const output = await reply(entry);
          if (typeof output === 'object' && output?.status) {
            response.writeHead(output.status).end(JSON.stringify({ detail: output.detail }));
          } else {
            response.end(JSON.stringify({ choices: [{ message: { content: output }, finish_reason: 'stop' }] }));
          }
        } finally {
          entry.doneAt = performance.now();
          state.active--;
        }
      } else if (request.url.endsWith('/models')) {
        response.end(JSON.stringify({ data: [{ id: 'vision' }] }));
      } else {
        response.end(JSON.stringify({ episode_turns: 1 }));
      }
    } catch (error) {
      response.writeHead(500).end(JSON.stringify({ error: error.message }));
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  let frame = 0;
  const observations = [];
  const runner = new SashRunner(undefined, { native,
    observe: observe ?? (async (_id, _signal, options) => {
      const frame_id = ++frame;
      const observation = { session_id: SESSION, frame_id, elapsed: native.elapsed(),
        file: `frames/${frame_id}.jpg`, image: 'anBlZw==', width: 40, height: 30 };
      if (options?.cursor) observation.cursor_frame = [20, 15];
      if (options?.grid) observation.grid = true;
      observations.push(observation);
      return observation;
    }),
    persist: async (id, file, row) => {
      assert.equal(id, SESSION);
      assert.equal(file, 'decisions.jsonl');
      assert.equal('after_image' in row, false);
      decisions.push(row);
      native.emit('decision', row);
      if (row.phase === 'response' && row.motor_id) motorDone.resolve(row);
    }, emit: (record) => records.push(record) });
  t.after(() => {
    runner.bind(null);
    server.closeAllConnections();
    return new Promise((resolve) => server.close(resolve));
  });
  await runner.request('set_endpoint', {
    endpoint: `http://127.0.0.1:${server.address().port}${protocol === 'openai_compat' ? '/v1' : ''}`,
    protocol, api_token: TEST_BEARER,
  });
  runner.bind(SESSION, { profile: { label: 'Fixture game', lumine_prompt: 'Use the game bindings.' } });
  const execute = (fields) => runner.request('execute', { session_id: SESSION, grant_id: GRANT, instruction: 'Move', ...fields });
  return { native, runner, execute, requests, chats, state, decisions, records, observations, motorDone: motorDone.promise };
}

function collectSteps(native, count) {
  const rows = [];
  const done = Promise.withResolvers();
  const listener = (row) => {
    if (row.phase !== 'step') return;
    rows.push(row);
    if (rows.length === count) {
      native.off('decision', listener);
      done.resolve(rows);
    }
  };
  native.on('decision', listener);
  return done.promise;
}

test('action protocol distributes movement and wheel, pads short blocks, and rejects invalid writes', () => {
  const { thought, actions } = parseActionOutput('<think>discard</think><|thought_start|>look<|thought_end|>'
    + '<|action_start|>-7 5 -3<|action_sep|>LB RCtrl One<|action_sep|>W<|action_end|>');
  assert.equal(thought, 'look');
  assert.deepEqual(actions, [[[-2, 1, -2], ['LMB', 'ctrlright', '1']], [[-1, 1, -1], ['w']],
    [[-1, 1, 0], []], [[-1, 1, 0], []], [[-1, 1, 0], []], [[-1, 0, 0], []]]);
  assert.throws(() => parseActionOutput(`${EMPTY}${EMPTY}`), /exactly one/);
  assert.throws(() => parseActionOutput(MOVE.replace('>W<', '>menu-key<')), /Unsupported action key/);
  assert.throws(() => parseActionOutput(EMPTY.replace('0 0 0', '9999 5001 105')), /Legacy semantic UI/);
  assert.throws(() => parseActionOutput(EMPTY.replace('0 0 0', '0 0 121')), /Mouse wheel/);
});

test('SASH keeps the system prefix across objectives and records slices', { timeout: 7000 }, async (t) => {
  const replies = [MOVE, MOVE];
  const { execute, native, requests, decisions, records, observations } = await fixture(t, () => replies.shift() ?? EMPTY);
  const denied = await execute({ grant_id: 'wrong' });
  assert.equal(denied.code, 'input_not_authorized');
  assert.equal(requests.length, 0);
  const first = await execute({ max_steps: 2 });
  assert.equal(first.stop_reason, 'max_steps');
  assert.equal(first.steps_executed, 2);
  assert.equal(first.slices.length, 12);
  assert.equal(first.input_sent, true);
  assert.equal(first.after_image, 'anBlZw==');
  assert.ok(first.after_frame_id > decisions[1].frame_id);
  assert.deepEqual(first.thoughts, ['Keep moving', 'Keep moving']);
  assert.deepEqual(native.keyChanges, [['w', true], ['w', false], ['w', true], ['w', false]]);
  native.worldEpoch++;
  const second = await execute({ instruction: 'Stay here' });
  assert.equal(second.stop_reason, 'max_steps');
  assert.equal(second.steps_executed, 12);
  assert.equal(second.input_sent, false);
  assert.ok(!requests.some(({ path }) => path === '/reset'));
  const turns = requests.filter(({ path }) => path.endsWith('/chat/completions'));
  assert.equal(turns.length, 14, 'the last empty batch does not enqueue another model request');
  assert.deepEqual(turns[0].body.messages[0], turns[1].body.messages[0]);
  assert.deepEqual(turns.at(-1).body.messages[0], turns[0].body.messages[0]);
  for (const [index, { body }] of turns.entries()) {
    assert.deepEqual(body.messages[1], { role: 'user', content: [{ type: 'image_url',
      image_url: { url: 'data:image/jpeg;base64,anBlZw==' } }, { type: 'text', text: index < 2 ? 'Move' : 'Stay here' }] });
    assert.equal(body.include_reasoning_context, true);
    assert.equal('action_only' in body, false);
  }
  assert.deepEqual(observations[0].cursor_frame, [20, 15]);
  assert.equal(observations[0].grid, true, 'the model frame requests the planning coordinate grid');
  assert.equal(observations.at(-1).cursor_frame, undefined, 'the after frame is clean');
  assert.equal(observations.at(-1).grid, undefined, 'the after frame omits grid overlay');
  assert.equal(turns.at(-1).auth, `Bearer ${TEST_BEARER}`);
  assert.equal(decisions.filter(({ phase }) => phase === 'response').length, 2);
  assert.equal(records.filter(({ type, state }) => type === 'telemetry' && state === 'slice').length, 84);
  const stepEvents = records.filter(({ type }) => type === 'decision');
  assert.equal(stepEvents.length, 14);
  assert.equal(stepEvents[0].request_id, first.request_id);
  assert.deepEqual(stepEvents[0].actions, parseActionOutput(MOVE).actions);
  assert.equal(stepEvents[0].slices.length, 6);
  assert.deepEqual(stepEvents[0].slices.map(({ dx, dy, wheel, keys }) => [[dx, dy, wheel], keys]), stepEvents[0].actions);
  assert.deepEqual(stepEvents[0].slices.map(({ sent }) => sent), [true, true, false, false, false, false]);
  assert.ok(stepEvents[0].slices.every(({ accepted }) => accepted));
  assert.equal(stepEvents[0].input_sent, true);
  assert.equal('diagnostic' in stepEvents[0], false);
  assert.equal(stepEvents[0].raw, MOVE);
  assert.equal(stepEvents[0].phase, 'step');
  assert.equal(stepEvents[0].thought, 'Keep moving');
  assert.equal(stepEvents[0].instruction, 'Move');
  assert.deepEqual(stepEvents[0].cursor_frame, [20, 15]);
  assert.equal('image' in stepEvents[0], false);
  assert.equal(stepEvents[2].request_id, second.request_id);
  assert.equal(stepEvents[2].input_sent, false);
  assert.equal(stepEvents[2].slices.length, 6);
  assert.ok(stepEvents[2].slices.every(({ sent, input_sent }) => !sent && !input_sent));
});

test('bounded SASH can act after empty frames and continues until its step budget', { timeout: 9000 }, async (t) => {
  const thought = 'Look at the current menu. '.repeat(40).trim();
  const raw = `<|thought_start|>${thought}<|thought_end|>${EMPTY}`;
  const replies = [...Array(11).fill(EMPTY), raw, ...Array(3).fill(EMPTY), MOVE, ...Array(4).fill(EMPTY)];
  const { execute, decisions, records, chats } = await fixture(t, () => replies.shift());
  const result = await execute({ max_steps: 20, max_seconds: 8, run_id: 'run', tool_call_id: 'tool' });
  assert.equal(result.stop_reason, 'max_steps');
  assert.equal(result.steps_executed, 20);
  assert.equal(chats.length, 20);
  assert.equal(result.input_sent, true);
  assert.deepEqual(result.thoughts, [thought, 'Keep moving']);
  const thinking = records.find(({ type, step }) => type === 'decision' && step === 12);
  assert.equal(thinking.thought, thought);
  assert.equal(thinking.raw, raw.slice(0, 800));
  assert.equal(thinking.input_sent, false);
  assert.equal(thinking.run_id, 'run');
  assert.equal(thinking.tool_call_id, 'tool');
  assert.equal(decisions[11].raw, raw);
});

test('switching into SASH Instant sends the action-only request with the same system prefix', { timeout: 5000 }, async (t) => {
  const { execute, requests, chats } = await fixture(t, (entry) => entry.body.action_only ? EMPTY : MOVE);
  await execute({ max_steps: 1 });
  await execute({ instruction: 'Keep running straight', thinking_mode: 'instant', max_steps: 1 });
  await execute({ instruction: 'Keep running straight', thinking_mode: 'instant', max_steps: 1 });
  assert.ok(!requests.some(({ path }) => path === '/reset'));
  const firstInstant = chats[1].body;
  assert.equal(firstInstant.action_only, true);
  assert.equal(firstInstant.include_reasoning_context, false);
  assert.equal(firstInstant.messages[1].content[1].text, 'Keep running straight');
  assert.deepEqual(firstInstant.messages[0], chats[0].body.messages[0]);
  assert.deepEqual(chats[2].body.messages[0], firstInstant.messages[0]);
});

test('scoped cancellation releases input and the next run retries until the model slot clears', { timeout: 5000 }, async (t) => {
  const arrived = Promise.withResolvers();
  const respond = Promise.withResolvers();
  let count = 0;
  const { runner, execute, native, state, requests } = await fixture(t, () => {
    if (++count > 1) {
      return state.active > 1 ? { status: 409, detail: 'Model inference slot is busy' } : MOVE;
    }
    arrived.resolve();
    return respond.promise;
  });
  t.after(() => respond.resolve(EMPTY));
  const previous = execute();
  await arrived.promise;
  await runner.cancel('revoked', { abortRequest: true });
  const stopped = await previous;
  assert.equal(stopped.stop_reason, 'revoked');
  assert.equal(stopped.input_sent, false);
  const failed = collectSteps(native, 1);
  const next = execute({ max_steps: 2 });
  const [busy] = await failed;
  assert.equal(busy.http_status, 409);
  assert.equal(busy.input_sent, false);
  respond.resolve(EMPTY);
  assert.equal((await next).input_sent, true);
  assert.ok(!requests.some(({ path }) => path === '/reset'));
});

test('OpenAI-compatible diagnostics discover the model and send zero input', { timeout: 5000 }, async (t) => {
  const { native, runner, requests, decisions, records } = await fixture(t, () => MOVE, { protocol: 'openai_compat' });
  native.grant = false;
  const result = await runner.request('model_test', { session_id: SESSION });
  assert.equal(result.stop_reason, 'diagnostic');
  assert.equal(result.steps_executed, 1);
  assert.equal(result.input_sent, false);
  assert.deepEqual(result.slices, []);
  assert.deepEqual(result.thoughts, []);
  assert.deepEqual(requests.map(({ path }) => path), ['/v1/models', '/v1/chat/completions']);
  assert.equal(requests[1].body.model, 'vision');
  assert.equal('action_only' in requests[1].body, false);
  assert.match(requests[1].body.messages[1].content[1].text, /^Observe only\. Do not send input\.\nAction 时间窗口 200ms.*\nOutput actions only \(Instant mode\)\.$/);
  assert.ok(!native.calls.some(({ op }) => op === 'apply_slice'));
  assert.equal(decisions[0].raw, MOVE);
  const [diagnostic] = records.filter(({ type }) => type === 'decision');
  assert.deepEqual(diagnostic.actions, parseActionOutput(MOVE).actions);
  assert.equal(diagnostic.actions.length, 6);
  assert.deepEqual(diagnostic.slices, []);
  assert.equal(diagnostic.input_sent, false);
  assert.equal(diagnostic.diagnostic, true);
  assert.equal(diagnostic.request_id, result.request_id);
  assert.ok(Number.isSafeInteger(diagnostic.frame_id));
  assert.equal(diagnostic.raw, MOVE);
  assert.equal(diagnostic.cursor_frame, undefined);
  assert.equal('image' in diagnostic, false);
});

test('focus revocation keeps the late model decision and prevents physical input', { timeout: 5000 }, async (t) => {
  const arrived = Promise.withResolvers();
  const respond = Promise.withResolvers();
  const { execute, native, decisions, records } = await fixture(t, () => {
    arrived.resolve();
    return respond.promise;
  });
  const execution = execute();
  await arrived.promise;
  native.emit('record', { type: 'grant', session_id: SESSION, grant_id: GRANT, state: 'suspended' });
  respond.resolve(MOVE);
  const result = await execution;
  assert.equal(result.stop_reason, 'focus_lost');
  assert.equal(result.input_sent, false);
  assert.equal(result.steps_executed, 0);
  assert.equal(decisions[0].raw, MOVE);
  assert.ok(!native.calls.some(({ op }) => op === 'apply_slice'));
  const [proposal] = records.filter(({ type }) => type === 'decision');
  assert.deepEqual(proposal.actions, parseActionOutput(MOVE).actions);
  assert.deepEqual(proposal.slices, []);
  assert.equal(proposal.input_sent, false);
  assert.equal(proposal.error, '游戏窗口失去前台焦点');
  assert.equal('diagnostic' in proposal, false);
  assert.equal(proposal.raw, MOVE);
});

test('continuous motor drops an obsolete batch and sends the new objective with the same system prefix', { timeout: 7000 }, async (t) => {
  const arrived = Promise.withResolvers();
  const respond = Promise.withResolvers();
  let first = true;
  const { runner, native, requests, decisions, motorDone } = await fixture(t, () => {
    if (!first) return MOVE.replace('>W<', '>A<');
    first = false;
    arrived.resolve();
    return respond.promise;
  });
  const address = { session_id: SESSION, grant_id: GRANT, motor_id: 'motor-id' };
  assert.equal((await runner.request('start_motor', { ...address, instruction: 'North', run_id: 'run', tool_call_id: 'start' })).state, 'running');
  await arrived.promise;
  await runner.request('update_goal', { ...address, instruction: 'West', expected_epoch: 1, run_id: 'run', tool_call_id: 'update' });
  const sent = once(native, 'writing');
  respond.resolve(MOVE);
  await sent;
  assert.equal((await runner.request('stop_motor', address)).state, 'stopped');
  assert.equal((await motorDone).motor_id, address.motor_id);
  assert.deepEqual(native.keyChanges, [['a', true], ['a', false]]);
  assert.equal(decisions[0].stop_reason, 'step_superseded');
  assert.equal(decisions[0].input_sent, false);
  assert.notEqual(decisions[0].request_id, decisions[1].request_id);
  const turns = requests.filter(({ path }) => path.endsWith('/chat/completions'));
  assert.equal(turns[0].body.messages[1].content[1].text, 'North');
  assert.equal(turns[1].body.messages[1].content[1].text, 'West');
  assert.deepEqual(turns[0].body.messages[0], turns[1].body.messages[0]);
  assert.equal(decisions[0].tool_call_id, 'start');
  assert.equal(decisions[1].tool_call_id, 'update');
  assert.ok(!requests.some(({ path }) => path === '/reset'));
});

test('native pause supersedes the in-flight motor step and resumes on a fresh frame', { timeout: 7000 }, async (t) => {
  const { runner, native, requests, decisions, observations, motorDone } = await fixture(t, () => MOVE);
  native.bridgeMode = 'ignore';
  const address = { session_id: SESSION, grant_id: GRANT, motor_id: 'pause-motor' };
  let pausedBegins = 0;
  const waited = Promise.withResolvers();
  native.on('paused-begin', () => { if (++pausedBegins === 2) waited.resolve(); });
  const paused = once(native, 'paused');
  assert.equal((await runner.request('start_motor', { ...address, instruction: 'North' })).state, 'running');
  native.pauseAt = { step: 2, slice: 1 };
  await paused;
  assert.deepEqual(native.held, []);
  await waited.promise;
  assert.ok(pausedBegins >= 2);
  assert.equal(native.pausedSlices, 0);

  const third = new Promise((resolve) => native.on('decision', (row) => {
    if (row.phase === 'step' && row.step === 3) resolve(row);
  }));
  native.paused = false;
  native.leaseRevision++;
  const resumedAt = native.elapsed();
  const step = await third;

  assert.equal((await runner.request('stop_motor', address)).state, 'stopped');
  await motorDone;

  const steps = decisions.filter((row) => row.phase === 'step');
  const pausedStep = steps.find((row) => row.step === 2);
  assert.equal(pausedStep.stop_reason, 'step_superseded');
  assert.equal(pausedStep.input_sent, true);
  assert.deepEqual(pausedStep.slices.map(({ keys }) => keys), [['w']]);
  assert.equal(step.frame_id > pausedStep.frame_id, true);
  assert.equal(step.input_sent, true);
  const observed = observations.find(({ frame_id }) => frame_id === step.frame_id);
  assert.ok(observed && observed.elapsed >= resumedAt);
  assert.deepEqual(native.calls.filter(({ op, step: number }) => op === 'apply_slice' && number === 2)
    .map(({ slice }) => slice), [0, 1]);
  assert.equal(native.pausedSlices, 0);
  assert.ok(!requests.some(({ path }) => path === '/reset'));
});

test('foreign, stale and malformed observations never reach the model', { timeout: 5000 }, async (t) => {
  let reads = 0;
  const { execute, native, requests } = await fixture(t, () => MOVE, { observe: async () => {
    reads++;
    return { session_id: reads === 1 ? 'different' : SESSION, frame_id: reads,
      elapsed: reads === 2 ? -1 : 0, file: 'frames/old.jpg', image: reads < 3 ? 'anBlZw==' : '' };
  } });
  const result = await execute({ max_seconds: 1 });
  assert.ok(reads >= 3);
  assert.equal(result.stop_reason, 'max_seconds');
  assert.equal(result.input_sent, false);
  assert.deepEqual(requests, []);
  assert.ok(!native.calls.some(({ op }) => op === 'apply_slice'));
});

test('continuous prefetch overlaps slices, keeps one SASH turn, and bridges held movement', { timeout: 8000 }, async (t) => {
  const { runner, native, chats, state, decisions, motorDone } = await fixture(t, () => DRIVE);
  native.bridgeMode = 'accept';
  const address = { session_id: SESSION, grant_id: GRANT, motor_id: 'prefetch-motor' };
  const stepsPromise = collectSteps(native, 3);
  assert.equal((await runner.request('start_motor', { ...address, instruction: 'North' })).state, 'running');
  const steps = await stepsPromise;
  assert.equal((await runner.request('stop_motor', address)).state, 'stopped');
  await motorDone;

  assert.equal(state.maxActive, 1, 'shared SASH never receives concurrent model requests');
  assert.ok(chats.length >= 3 && chats.length <= 4);
  const prefetched = steps.filter(({ prefetched: flag }) => flag);
  assert.ok(prefetched.length >= 2);
  for (const step of prefetched) {
    const entry = chats[step.step - 1];
    assert.ok(entry, `chat entry for prefetched step ${step.step}`);
    const previousSlices = native.calls.filter(({ op, step: number }) => op === 'apply_slice' && number === step.step - 1);
    assert.ok(previousSlices.length > 0);
    assert.ok(entry.at < previousSlices.at(-1).at, 'prefetch starts before the previous batch finishes its slices');
    assert.ok(entry.at > previousSlices[0].at, 'prefetch starts after the first accepted slice');
    const previous = steps.find(({ step: number }) => number === step.step - 1);
    assert.ok(step.elapsed > previous.slices[0].elapsed, 'prefetch frame is captured after the first accepted slice');
  }
  const startDelay = (stepNumber) => {
    const entry = chats[stepNumber - 1];
    const first = native.calls.find(({ op, step }) => op === 'apply_slice' && step === stepNumber - 1);
    return entry.at - first.at;
  };
  assert.ok(startDelay(2) > 20 && startDelay(2) < steps[0].action_window_ms,
    'measured fast observation/request schedules the prefetch later instead of capturing a needlessly stale frame');
  assert.ok(steps.every((step) => Number.isFinite(step.observation_ms)
    && Number.isFinite(step.request_ms) && Number.isFinite(step.release_ms)));
  assert.ok(steps.every((step) => typeof step.movement_bridged === 'boolean'));
  assert.ok(prefetched.some((step) => step.movement_bridged === true));
  assert.ok(native.bridgeCalls.length > 0);
  assert.deepEqual(native.keyChanges, [['w', true], ['w', false]]);
  assert.ok(decisions.some(({ phase, movement_bridged: bridged }) => phase === 'step' && bridged === true));
});

test('slow Runner caps action cadence while retaining actual slice timing', { timeout: 7000 }, async (t) => {
  let frame = 0;
  const { native, runner, chats, motorDone } = await fixture(t, async () => {
    await delay(340);
    return DRIVE;
  }, { observe: async () => {
    await delay(105);
    return { session_id: SESSION, frame_id: ++frame, elapsed: native.elapsed(),
      file: `frames/${frame}.jpg`, image: 'anBlZw==', fps: 60 };
  } });
  const address = { session_id: SESSION, grant_id: GRANT, motor_id: 'slow-runner' };
  const collected = collectSteps(native, 3);
  await runner.request('start_motor', { ...address, instruction: 'Walk north' });
  const steps = await collected;
  await runner.request('stop_motor', address);
  await motorDone;
  for (const [index, step] of steps.entries()) {
    assert.equal(step.action_window_ms, 200);
    assert.deepEqual(chats[index].body.messages[1].content.map(({ type }) => type), ['image_url', 'text']);
    const first = step.slices[0].elapsed;
    const last = step.slices.at(-1).elapsed;
    assert.ok(Math.abs((last - first) * 1000 - 5 * step.action_slice_ms) < 50);
  }
  assert.deepEqual(chats[0].body.messages[0], chats[1].body.messages[0]);
});

test('a goal update discards a stale prefetched turn without replaying input', { timeout: 8000 }, async (t) => {
  let calls = 0;
  const staleArrived = Promise.withResolvers();
  const staleReply = Promise.withResolvers();
  const freshArrived = Promise.withResolvers();
  const { runner, native, chats, state, decisions, motorDone } = await fixture(t, (entry) => {
    calls++;
    if (calls === 1) return MOVE;
    if (calls === 2) {
      staleArrived.resolve(entry);
      return staleReply.promise;
    }
    freshArrived.resolve(entry);
    return MOVE.replace('>W<', '>A<');
  });
  native.bridgeMode = 'ignore';
  const gate = Promise.withResolvers();
  native.gate = gate.promise;
  native.gateAt = { step: 1, slice: 1 };
  const address = { session_id: SESSION, grant_id: GRANT, motor_id: 'stale-goal-motor' };
  const aWritten = new Promise((resolve) => {
    const listener = (keys) => {
      if (!keys.includes('a')) return;
      native.off('writing', listener);
      resolve();
    };
    native.on('writing', listener);
  });
  const stepsPromise = collectSteps(native, 2);
  assert.equal((await runner.request('start_motor', { ...address, instruction: 'North' })).state, 'running');
  const stale = await staleArrived.promise;
  assert.equal(stale.body.messages[1].content[1].text, 'North');
  assert.equal(native.held.includes('w'), true);
  await runner.request('update_goal', { ...address, instruction: 'East', expected_epoch: 1 });
  staleReply.resolve(MOVE);
  gate.resolve();
  const fresh = await freshArrived.promise;
  assert.equal(fresh.body.messages[1].content[1].text, 'East');
  assert.ok(fresh.at > stale.doneAt, 'the stale turn settled before the fresh turn started');
  await aWritten;
  assert.equal((await runner.request('stop_motor', address)).state, 'stopped');
  await motorDone;
  const steps = await stepsPromise;

  assert.equal(state.maxActive, 1);
  assert.ok(chats.length >= 3 && chats.length <= 4, 'one normal turn, one discarded prefetch, one fresh turn');
  assert.deepEqual(chats.slice(0, 3).map(({ body }) => body.messages[1].content[1].text),
    ['North', 'North', 'East']);
  assert.equal(steps[0].stop_reason, 'step_superseded');
  assert.equal(steps[0].input_sent, true);
  assert.deepEqual(steps[0].slices.map(({ keys }) => keys), [['w']]);
  assert.notEqual(steps[1].prefetched, true);
  assert.ok(steps[1].slices.length >= 1);
  assert.ok(steps[1].slices.every(({ keys }) => keys.length === 1 && keys[0] === 'a'));
  assert.deepEqual(native.keyChanges, [['w', true], ['w', false], ['a', true], ['a', false]]);
  assert.ok(!native.calls.some(({ op, step, keys }) => op === 'apply_slice' && step === 2 && keys.includes('w')));
});

test('hard stop aborts an in-flight prefetch and sends no later input', { timeout: 8000 }, async (t) => {
  let calls = 0;
  const arrived = Promise.withResolvers();
  const { runner, native, chats, state, decisions, motorDone } = await fixture(t, () => {
    calls++;
    if (calls === 1) return DRIVE;
    arrived.resolve();
    return new Promise(() => {});
  });
  native.bridgeMode = 'accept';
  const address = { session_id: SESSION, grant_id: GRANT, motor_id: 'hard-stop-motor' };
  const stepPromise = collectSteps(native, 1);
  assert.equal((await runner.request('start_motor', { ...address, instruction: 'North' })).state, 'running');
  await arrived.promise;
  assert.equal(native.held.includes('w'), true, 'the prefetch overlaps held movement');
  assert.equal((await runner.request('stop_motor', address)).state, 'stopped');
  await motorDone;
  await stepPromise;
  await delay(120);

  assert.equal(state.maxActive, 1);
  assert.equal(chats.length, 2, 'no request is issued after the stop');
  assert.deepEqual(native.held, []);
  assert.deepEqual(native.keyChanges, [['w', true], ['w', false]]);
  assert.ok(!native.calls.some(({ op, step }) => op === 'apply_slice' && step > 1));
  assert.equal(decisions.filter(({ phase }) => phase === 'step').length, 1);
});

test('a native that rejects the optional bridge grace still releases normally', { timeout: 8000 }, async (t) => {
  const { runner, native, decisions, motorDone } = await fixture(t, () => DRIVE);
  native.bridgeMode = 'reject';
  const address = { session_id: SESSION, grant_id: GRANT, motor_id: 'bridge-reject-motor' };
  const stepsPromise = collectSteps(native, 2);
  assert.equal((await runner.request('start_motor', { ...address, instruction: 'North' })).state, 'running');
  const steps = await stepsPromise;
  assert.equal((await runner.request('stop_motor', address)).state, 'stopped');
  await motorDone;

  const attempted = steps.filter(({ bridge_requested: requested }) => requested);
  assert.ok(attempted.length >= 1, JSON.stringify(steps.map(({ step, prefetched, bridge_requested, movement_bridged }) =>
    ({ step, prefetched, bridge_requested, movement_bridged }))));
  assert.ok(attempted.every(({ movement_bridged: bridged, bridge_rejected: rejected }) =>
    bridged === false && rejected === true));
  assert.ok(native.bridgeCalls.length >= 1);
  assert.ok(native.calls.some(({ op, bridge_movement: bridge }) => op === 'end_execution' && bridge === true));
  assert.ok(native.calls.some(({ op, bridge_movement: bridge }) => op === 'end_execution' && bridge === undefined));
  assert.deepEqual(native.held, []);
  assert.ok(decisions.some(({ phase, bridge_rejected: rejected }) => phase === 'step' && rejected === true));
});

test('bounded execution prefetches adaptive turns during slices and never bridges or prefetches past max_steps', { timeout: 7000 }, async (t) => {
  const { execute, native, chats, state, decisions } = await fixture(t, (entry) => {
    assert.equal(entry.body.include_reasoning_context, true);
    assert.equal('action_only' in entry.body, false);
    return entry === chats[0] ? MOVE : DRIVE;
  });
  const result = await execute({ max_steps: 2 });
  assert.equal(result.stop_reason, 'max_steps');
  assert.equal(result.released, true);
  assert.equal(result.slices.length, 12);
  assert.equal(state.maxActive, 1);
  assert.equal(chats.length, 2);
  const ends = native.calls.filter(({ op, complete }) => op === 'end_execution' && complete === false);
  assert.equal(ends.length, 2);
  assert.ok(ends.every(({ bridge_movement: bridge }) => bridge === undefined));
  const firstSlice = native.calls.find(({ op, step }) => op === 'apply_slice' && step === 1);
  assert.ok(chats[1].at > firstSlice.at && chats[1].at < ends[0].at);
  const steps = decisions.filter(({ phase }) => phase === 'step');
  assert.deepEqual(steps.map(({ prefetched }) => prefetched), [undefined, true]);
  assert.ok(steps[1].elapsed > steps[0].slices[0].elapsed);
  assert.ok(steps.every(({ movement_bridged }) => movement_bridged === undefined));
  assert.ok(steps.every(({ observation_ms, request_ms, release_ms }) => Number.isFinite(observation_ms)
    && Number.isFinite(request_ms) && Number.isFinite(release_ms)));
});

test('bounded execution discards a speculative turn when release returns a newer world epoch', { timeout: 5000 }, async (t) => {
  const stale = MOVE.replace('>W<', '>A<');
  const fresh = MOVE.replace('>W<', '>D<');
  const replies = [MOVE, stale, fresh];
  const { execute, native, chats, decisions, state } = await fixture(t, () => replies.shift());
  const request = native.request.bind(native);
  t.mock.method(native, 'request', (op, fields) => {
    if (op === 'end_execution' && fields.complete === false) native.worldEpoch++;
    return request(op, fields);
  });
  const result = await execute({ max_steps: 2 });
  assert.equal(result.stop_reason, 'max_steps');
  assert.equal(chats.length, 3);
  assert.equal(state.maxActive, 1);
  assert.ok(chats[2].at >= chats[1].doneAt);
  const second = decisions.find(({ step }) => step === 2);
  assert.equal(second.raw, fresh);
  assert.equal(second.prefetched, undefined);
  assert.deepEqual(native.keyChanges, [['w', true], ['w', false], ['d', true], ['d', false]]);
});

test('bounded prefetch reaching its time limit releases the last batch with no further input', { timeout: 5000 }, async (t) => {
  const stale = Promise.withResolvers();
  const { execute, native, chats, runner } = await fixture(t, () => chats.length === 2 ? stale.promise : MOVE);
  t.after(() => stale.resolve(DRIVE));
  const result = await execute({ max_steps: 3, max_seconds: 1 });
  assert.equal(result.stop_reason, 'max_seconds');
  assert.equal(result.steps_executed, 1);
  assert.equal(result.released, true);
  assert.equal(chats.length, 2);
  assert.deepEqual(native.keyChanges, [['w', true], ['w', false]]);
  assert.ok(!native.calls.some(({ op, step }) => op === 'apply_slice' && step > 1));
  stale.resolve(DRIVE);
  assert.equal((await runner.request('model_test', { session_id: SESSION })).stop_reason, 'diagnostic');
});

test('a transient prefetch SASH failure releases input and retries on a new frame', { timeout: 8000 }, async (t) => {
  const { runner, native, chats, decisions, motorDone } = await fixture(t, () => {
    if (chats.length === 1) return DRIVE;
    if (chats.length === 2) return { status: 500, detail: 'model unavailable' };
    return '<|thought_start|>[DONE] Reached the door<|thought_end|>' + DRIVE;
  });
  const address = { session_id: SESSION, grant_id: GRANT, motor_id: 'prefetch-error-motor' };
  const steps = collectSteps(native, 3);
  await runner.request('start_motor', { ...address, instruction: 'North' });
  const [first, failed, retried] = await steps;
  assert.equal(first.input_sent, true);
  assert.equal(failed.prefetched, true);
  assert.equal(failed.http_status, 500);
  assert.equal(failed.input_sent, false);
  assert.deepEqual(failed.slices, []);
  assert.ok(retried.frame_id > failed.frame_id);
  assert.equal(retried.cerebellum_signal.kind, 'goal_done');
  assert.deepEqual(native.held, []);
  assert.deepEqual(native.keyChanges, [['w', true], ['w', false]]);
  await runner.request('stop_motor', address);
  await motorDone;
  assert.equal(decisions.filter(({ phase }) => phase === 'step').length, 3);
});

test('SASH retries a busy 409 and stops on a conflicting 409 without resetting context', { timeout: 5000 }, async (t) => {
  const { execute, chats, requests, decisions, native } = await fixture(t, () => ({ status: 409,
    detail: chats.length === 1 ? 'Model inference slot is busy' : 'action_only requires clean history' }));
  const result = await execute({ max_steps: 6, max_seconds: 4 });
  assert.equal(result.stop_reason, 'inference_error');
  assert.equal(result.http_status, 409);
  assert.equal(result.model_slot_busy, false);
  assert.equal(result.input_sent, false);
  assert.equal(chats.length, 2);
  const [busy, conflict] = decisions.filter(({ phase }) => phase === 'step');
  assert.equal(busy.model_slot_busy, true);
  assert.equal(busy.retry_delay_ms, 250);
  assert.ok(conflict.frame_id > busy.frame_id);
  assert.ok(!requests.some(({ path }) => path === '/reset'));
  assert.ok(!native.calls.some(({ op }) => op === 'apply_slice'));
});

test('five invalid SASH actions back off and retry on fresh frames without resetting context', { timeout: 12000 }, async (t) => {
  const invalid = '<|thought_start|>bad output<|thought_end|>not an action block';
  const { execute, chats, requests, decisions, native } = await fixture(t, () =>
    chats.length === 1 || chats.length === 7 ? MOVE : invalid);
  const result = await execute({ max_steps: 7, max_seconds: 10 });
  assert.equal(result.stop_reason, 'max_steps');
  assert.equal(result.steps_executed, 2);
  assert.equal(chats.length, 7);
  assert.ok(!requests.some(({ path }) => path === '/reset'));
  const rows = decisions.filter(({ phase }) => phase === 'step');
  assert.deepEqual(rows.slice(1, 6).map(({ retry_delay_ms }) => retry_delay_ms), [250, 500, 1000, 2000, 2000]);
  assert.ok(rows.slice(1, 6).every(({ raw, input_sent, slices }) => raw === invalid && !input_sent && !slices.length));
  assert.ok(rows[6].frame_id > rows[5].frame_id);
  assert.deepEqual([...new Set(native.calls.filter(({ op }) => op === 'apply_slice').map(({ step }) => step))], [1, 7]);
});

test('a replacement motor goal interrupts recovery backoff and gets a fresh frame', { timeout: 5000 }, async (t) => {
  const { runner, native, chats, requests, motorDone } = await fixture(t, () => chats.length === 1
    ? { status: 429, detail: 'rate limited' } : '<|thought_start|>[HELP] Waiting for instructions<|thought_end|>' + MOVE);
  const address = { session_id: SESSION, grant_id: GRANT, motor_id: 'recover-new-goal' };
  const failed = collectSteps(native, 1);
  await runner.request('start_motor', { ...address, instruction: 'Old goal' });
  const [old] = await failed;
  assert.equal(old.retry_delay_ms, 250);
  const retried = collectSteps(native, 1);
  await runner.request('update_goal', { ...address, instruction: 'New goal' });
  const [next] = await retried;
  assert.equal(next.instruction, 'New goal');
  assert.ok(next.frame_id > old.frame_id);
  assert.ok(!requests.some(({ path }) => path === '/reset'));
  assert.ok(!native.calls.some(({ op }) => op === 'apply_slice'));
  await runner.request('stop_motor', address);
  await motorDone;
});

test('an observation miss retries the prefetched turn on a fresh frame', { timeout: 8000 }, async (t) => {
  let frame = 0;
  let native;
  let missedPrefetch = false;
  const fixtureResult = await fixture(t, async () => {
    // Leave enough measured inference time for prefetch to begin at the first slice.
    if (!missedPrefetch) await delay(150);
    return MOVE;
  }, {
    observe: async (session, signal) => {
      const prefetch = native.calls.some(({ op, step }) => op === 'apply_slice' && step === 1)
        && !native.calls.some(({ op }) => op === 'end_execution');
      if (prefetch && !missedPrefetch) {
        missedPrefetch = true;
        await new Promise((resolve) => {
          if (signal?.aborted) return resolve();
          signal?.addEventListener('abort', resolve, { once: true });
        });
        signal?.throwIfAborted();
      }
      const frame_id = ++frame;
      return { session_id: SESSION, frame_id, elapsed: native.elapsed(),
        file: `frames/${frame_id}.jpg`, image: 'anBlZw==', width: 40, height: 30 };
    },
  });
  native = fixtureResult.native;
  const { runner, chats, state, motorDone } = fixtureResult;
  const address = { session_id: SESSION, grant_id: GRANT, motor_id: 'observation-miss-motor' };
  const stepsPromise = collectSteps(native, 2);
  assert.equal((await runner.request('start_motor', { ...address, instruction: 'North' })).state, 'running');
  const steps = await stepsPromise;
  assert.equal((await runner.request('stop_motor', address)).state, 'stopped');
  await motorDone;

  assert.equal(missedPrefetch, true);
  assert.equal(state.maxActive, 1);
  assert.ok(chats.length >= 2 && chats.length <= 3, 'the failed observation issue is replaced by one fresh turn');
  assert.notEqual(steps[1].prefetched, true);
  assert.equal(steps[1].slices.length, 6);
  assert.ok(Number.isFinite(steps[1].observation_ms));
});

test('cerebellum signals and parallel read-only helper analyze queries run without physical input', { timeout: 5000 }, async (t) => {
  assert.deepEqual(parseCerebellumSignal('[DONE] Arrived at waypoint'), { kind: 'goal_done', message: 'Arrived at waypoint' });
  assert.deepEqual(parseCerebellumSignal('[HELP] Two buttons look identical'), { kind: 'help_request', message: 'Two buttons look identical' });
  assert.equal(parseCerebellumSignal('Moving forward'), null);

  let stepIndex = 0;
  const sashFixture = await fixture(t, async () => {
    stepIndex += 1;
    await delay(10);
    if (stepIndex === 1) return `<|thought_start|>[HELP] Need confirmation<|thought_end|>${DRIVE}`;
    return MOVE;
  });
  const address = { session_id: SESSION, grant_id: GRANT, motor_id: 'signal-motor' };
  const steps = collectSteps(sashFixture.native, 1);
  assert.equal((await sashFixture.runner.request('start_motor', { ...address, instruction: 'Scout' })).state, 'running');
  const [first] = await steps;
  assert.equal(first.input_sent, false);
  assert.deepEqual(first.slices, []);
  await delay(100);
  assert.equal(sashFixture.chats.length, 1);
  const sashAnalyzed = await Promise.all([
    sashFixture.runner.request('analyze', { session_id: SESSION, role: 'scout', question: 'Check ahead',
      frame: { session_id: SESSION, frame_id: 99, elapsed: 9.0, file: 'frames/99.jpg', image: 'anBlZw==' } }),
    sashFixture.runner.request('analyze', { session_id: SESSION, role: 'ui_locator', question: 'Check UI',
      frame: { session_id: SESSION, frame_id: 99, elapsed: 9.0, file: 'frames/99.jpg', image: 'anBlZw==' } }),
  ]);
  assert.equal(sashAnalyzed.length, 2);
  assert.ok(sashAnalyzed.every((r) => r.read_only === true && r.input_sent === false));
  assert.equal((await sashFixture.runner.request('stop_motor', address)).state, 'stopped');
  await sashFixture.motorDone;
  const signals = sashFixture.records.filter((row) => row.type === 'cerebellum_signal');
  assert.equal(signals.length, 1);
  assert.equal(signals[0].signal.kind, 'help_request');
  assert.equal(signals[0].signal.message, 'Need confirmation');

  const compat = await fixture(t, async () => {
    await delay(30);
    return MOVE;
  }, { protocol: 'openai_compat' });
  compat.native.grant = false;
  const beforeBegin = compat.native.calls.filter(({ op }) => op === 'begin_execution').length;
  const parallel = await Promise.all([
    compat.runner.request('analyze', { session_id: SESSION, role: 'scout', question: 'Where is the door?',
      frame: { session_id: SESSION, frame_id: 9, elapsed: 1.0, file: 'frames/9.jpg', image: 'anBlZw==' } }),
    compat.runner.request('analyze', { session_id: SESSION, role: 'ui_locator', question: 'Where is confirm?',
      frame: { session_id: SESSION, frame_id: 9, elapsed: 1.0, file: 'frames/9.jpg', image: 'anBlZw==' } }),
  ]);
  assert.equal(parallel.length, 2);
  assert.equal(compat.state.maxActive, 2);
  assert.ok(parallel.every((r) => r.read_only === true && r.has_input_authority === false && r.input_sent === false));
  assert.equal(compat.native.calls.filter(({ op }) => op === 'begin_execution').length, beforeBegin);
});

test('a continuous SASH observation accepts a response beyond the bounded execution deadline', { timeout: 35000 }, async (t) => {
  const { runner, native, chats, motorDone } = await fixture(t, async () => {
    await delay(25_100);
    return '<|thought_start|>[DONE] Door is visible<|thought_end|>' + EMPTY;
  });
  const address = { session_id: SESSION, motor_id: 'slow-observe' };
  const steps = collectSteps(native, 1);
  await runner.request('start_motor', { ...address, mode: 'observe', instruction: 'Locate the door' });
  const [decision] = await steps;
  assert.ok(decision.request_ms >= 25_000);
  assert.equal(decision.cerebellum_signal.kind, 'goal_done');
  assert.equal(decision.input_sent, false);
  assert.equal(chats.length, 1);
  await runner.request('stop_motor', address);
  await motorDone;
});

test('stopping a read-only motor cancels an outstanding inference locally', { timeout: 5000 }, async (t) => {
  const arrived = Promise.withResolvers();
  const response = Promise.withResolvers();
  const { runner, native, chats, motorDone } = await fixture(t, () => {
    arrived.resolve();
    return response.promise;
  });
  t.after(() => response.resolve(MOVE));
  const address = { session_id: SESSION, motor_id: 'stop-observe' };
  await runner.request('start_motor', { ...address, mode: 'observe', instruction: 'Locate the door' });
  await arrived.promise;
  assert.equal((await runner.request('stop_motor', address)).released, true);
  assert.equal((await motorDone).stop_reason, 'revoked');
  assert.equal(chats.length, 1);
  assert.deepEqual(native.calls, []);
});

test('continuous execution proceeds past 24 batches until the model reports completion', { timeout: 15000 }, async (t) => {
  const { runner, native, decisions, chats, records, motorDone } = await fixture(t, () => {
    if (chats.length === 1) return `<|thought_start|>[DONE] Door is open<|thought_end|>${DRIVE}`;
    if (chats.length >= 27 && chats.at(-1).body.messages[1].content[1].text === 'Walk to the sign') {
      return `<|thought_start|>[DONE] At the sign<|thought_end|>${DRIVE}`;
    }
    return DRIVE;
  });
  const address = { session_id: SESSION, grant_id: GRANT, motor_id: 'bounded-goal-motor' };
  const first = collectSteps(native, 1);
  await runner.request('start_motor', { ...address, instruction: 'Open the door' });
  const [done] = await first;
  assert.equal(done.input_sent, false);
  assert.deepEqual(done.slices, []);
  assert.deepEqual(native.keyChanges, []);
  await delay(100);
  assert.equal(chats.length, 1);

  const batches = collectSteps(native, 26);
  await runner.request('update_goal', { ...address, instruction: 'Walk to the sign' });
  const steps = await batches;
  assert.ok(steps[23].slices.length && steps[24].slices.length);
  const finished = steps.at(-1);
  assert.equal(finished.goal_epoch, 2);
  assert.equal(finished.input_sent, false);
  assert.deepEqual(finished.slices, []);
  assert.deepEqual(native.held, []);
  assert.equal(finished.cerebellum_signal.kind, 'goal_done');
  const totalChats = chats.length;
  await delay(100);
  assert.equal(chats.length, totalChats);
  const signals = records.filter(({ type }) => type === 'cerebellum_signal');
  assert.deepEqual(signals.map(({ signal }) => signal.message), ['Door is open', 'At the sign']);

  const resumed = collectSteps(native, 1);
  await runner.request('update_goal', { ...address, instruction: 'Walk one step' });
  assert.equal((await resumed)[0].input_sent, true);
  await runner.request('stop_motor', address);
  await motorDone;
  assert.equal(decisions.filter(({ phase, goal_epoch }) => phase === 'step' && goal_epoch === 2).length, 26);
});

test('unified persistent cerebellum supports read-only observe mode with zero hardware input and preserves SASH KV across upgrade', { timeout: 5000 }, async (t) => {
  let step = 0;
  const { runner, native, requests, records, motorDone } = await fixture(t, async () => {
    step += 1;
    if (step === 1) return `<|thought_start|>[DONE] Brass key located on desk.<|thought_end|>${MOVE}`;
    return MOVE;
  });
  native.grant = false;
  const obsAddress = { session_id: SESSION, motor_id: 'obs-motor', mode: 'observe', instruction: 'Scan room for items' };
  const started = await runner.request('start_motor', obsAddress);
  assert.equal(started.mode, 'observe');
  assert.equal(started.read_only, true);
  assert.equal(started.input_sent, false);

  await new Promise((resolve) => {
    const check = () => {
      if (records.some((r) => r.type === 'cerebellum_signal' && r.signal?.kind === 'goal_done')) return resolve();
      setTimeout(check, 15);
    };
    check();
  });
  assert.equal(native.calls.filter(({ op }) => op === 'begin_execution' || op === 'apply_slice').length, 0);
  assert.equal(native.keyChanges.length, 0);

  const stopped = await runner.request('stop_motor', { session_id: SESSION, motor_id: 'obs-motor' });
  assert.equal(stopped.released, true);
  await motorDone;

  // Execution reuses the same SASH binding and system prefix after observation.
  native.grant = true;
  const execAddress = { session_id: SESSION, grant_id: GRANT, motor_id: 'exec-motor', mode: 'execute', instruction: 'Walk to desk' };
  const steps = collectSteps(native, 1);
  assert.equal((await runner.request('start_motor', execAddress)).state, 'running');
  await steps;
  assert.equal((await runner.request('stop_motor', execAddress)).state, 'stopped');
  assert.ok(!requests.some(({ path }) => path === '/reset'));
});
