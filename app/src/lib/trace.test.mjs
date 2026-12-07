import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createServer } from 'vite';

const vite = await createServer({
  configFile: false,
  appType: 'custom',
  esbuild: { jsx: 'automatic' },
  optimizeDeps: { noDiscovery: true },
  server: { middlewareMode: true, ws: false, watch: null },
});
after(() => vite.close());
const [{ coerceState, normalizeTimeline }, { buildExternalTurns, stepsForTool }, { ExternalTurns }, { ControlProvider }, { ControlClient }] = await Promise.all([
  vite.ssrLoadModule('/src/lib/normalize.ts'),
  vite.ssrLoadModule('/src/lib/trace.ts'),
  vite.ssrLoadModule('/src/components/ExternalTurns.tsx'),
  vite.ssrLoadModule('/src/lib/use-control.tsx'),
  vite.ssrLoadModule('/src/lib/control.ts'),
]);

const session = 'a'.repeat(32);
const otherSession = 'b'.repeat(32);
const active = { run_id: 'cli-run', status: 'running', caller: 'cli', goal: 'Open the map' };
const goal = { id: 'goal', type: 'goal', caller: 'cli', run_id: active.run_id, elapsed: 1, text: active.goal };
const call = { id: 'execute', type: 'tool', name: 'execute_subgoal', run_id: active.run_id, tool_call_id: 'call-1', request_id: 'bounded', elapsed: 3, args: { instruction: 'Open the map' } };
const step = {
  id: 'step', type: 'decision', phase: 'step', step: 1, run_id: active.run_id, tool_call_id: 'call-1', request_id: 'bounded', elapsed: 4,
  instruction: 'Open the map', thought: 'The map needs M', actions: [[[4, -2, 0], ['m']]], slices: [{ sent: true }], request_ms: 145,
};

function timeline(...events) {
  return normalizeTimeline(events.map((event) => ({ session_id: session, ...event })));
}

function renderTurns(turns) {
  return renderToStaticMarkup(createElement(ControlProvider, null, createElement(ExternalTurns, {
    turns, sessionId: session, onEvidence() {},
  })));
}

function toolById(turn, id) {
  return turn.records.find((record) => record.kind === 'tool' && record.item.id === id);
}

test('external turns show chronological thinking, paired tools, run events, and final text', () => {
  const result = {
    id: 'execute-result', type: 'tool_result', name: 'execute_subgoal', run_id: active.run_id, tool_call_id: 'call-1',
    elapsed: 5, status: 'error', error: 'Map is blocked', duration_ms: 697, before_frame_id: 2, after_frame_id: 3,
  };
  const items = timeline(
    { id: 'final', type: 'assistant_turn', run_id: active.run_id, elapsed: 8, text: 'The map is unavailable.' },
    result,
    { id: 'operation', type: 'ui_tap_key', run_id: active.run_id, elapsed: 6 },
    call,
    step,
    { id: 'planning', type: 'assistant_turn', run_id: active.run_id, elapsed: 2, status: 'toolUse', thinking_summary: 'Find the map key', text: 'I will check the map.' },
    goal,
  );
  const [turn] = buildExternalTurns(items, { ...active, status: 'completed' }, session);
  assert.deepEqual(turn.records.map(({ item }) => item.id), ['planning', 'execute', 'operation', 'final']);
  assert.equal(toolById(turn, 'execute').result.id, 'execute-result');
  assert.deepEqual(toolById(turn, 'execute').steps.map(({ id }) => id), ['step']);
  const html = renderTurns([turn]);
  assert.match(html, /<details class="thinking-box">.*Find the map key.*I will check the map\.<\/p>/s);
  assert.match(html, /<details class="trace-tool-args">.*调用参数.*instruction/s);
  assert.match(html, /697 ms.*Map is blocked/s);
  assert.match(html, /frames\/00000002\.jpg/);
  assert.match(html, /frames\/00000003\.jpg/);
  assert.match(html, /data-testid="external-turn-reply">The map is unavailable\./);
  assert.ok(html.indexOf('Find the map key') < html.indexOf('data-tool-name="execute_subgoal"'));
  assert.ok(html.indexOf('Map is blocked') < html.indexOf('The map is unavailable.'));
});

test('an active bounded card shows steps before the tool result, using the tool call identity', () => {
  const live = { ...step, request_id: 'inflight' };
  const pendingCall = { ...call, request_id: undefined };
  const items = timeline(goal, pendingCall, live,
    { ...live, id: 'other-call', tool_call_id: 'competing-call' },
    { ...live, id: 'other-session', session_id: otherSession },
    { ...live, id: 'other-run', run_id: 'some-other-run' });
  const [turn] = buildExternalTurns(items, active, session);
  const tool = toolById(turn, 'execute');
  assert.equal(tool.result, undefined);
  assert.deepEqual(tool.steps.map(({ id }) => id), ['step']);
  assert.deepEqual(stepsForTool(items, session, { name: 'execute_subgoal', runId: active.run_id, toolCallId: 'call-1' }).map(({ id }) => id), ['step']);
  const html = renderTurns([turn]);
  assert.match(html, /data-tool-name="execute_subgoal".*运行中.*data-testid="sash-step-feed"/s);
  assert.match(html, /第 1 步.*145 ms · 已发送 1\/1.*The map needs M.*\+4, -2 · m/s);
});

test('external grouping isolates sessions and runs, and retains older current-session turns', () => {
  const items = timeline(
    { ...goal, id: 'wrong-session-goal', session_id: otherSession, text: 'Wrong session' },
    { ...goal, id: 'local-goal', run_id: 'local-run', caller: 'ui' },
    goal,
    { ...goal, id: 'mcp-goal', run_id: 'mcp-run', caller: 'mcp', elapsed: 2, text: 'Read the room' },
    { id: 'cli-text', type: 'assistant_turn', run_id: active.run_id, elapsed: 3, text: 'CLI result' },
    { id: 'mcp-text', type: 'assistant_turn', run_id: 'mcp-run', elapsed: 3, text: 'MCP result' },
    { id: 'wrong-session-text', type: 'assistant_turn', session_id: otherSession, run_id: active.run_id, elapsed: 4, text: 'Wrong session reply' },
    { id: 'local-text', type: 'assistant_turn', run_id: 'local-run', elapsed: 5, text: 'Local reply' },
    ...Array.from({ length: 9 }, (_, index) => ({ ...goal, id: `later-${index}`, run_id: `later-${index}`, elapsed: 7 + index })),
  );
  const turns = buildExternalTurns(items, active, session);
  assert.equal(turns.length, 11);
  assert.deepEqual(turns.slice(0, 2).map(({ runId, prompt, records }) => [runId, prompt, records.map(({ item }) => item.id)]), [
    [active.run_id, 'Open the map', ['cli-text']], ['mcp-run', 'Read the room', ['mcp-text']],
  ]);
  assert.deepEqual(buildExternalTurns(items, active, 'unbound-session'), []);
  assert.deepEqual(buildExternalTurns(items, active, null), []);
  const [recovered] = buildExternalTurns(timeline(call), active, session);
  assert.equal(recovered.prompt, active.goal);
  assert.equal(recovered.active, true);
});

test('bounded requests stay isolated and continuous steps follow their motor through target updates', () => {
  const motorCall = { ...call, id: 'motor-call', name: 'start_motor', tool_call_id: 'motor-start', request_id: undefined, motor_id: 'motor' };
  const updated = { ...step, id: 'motor-step', motor_id: 'motor', request_id: 'motor:2', tool_call_id: 'motor-update', elapsed: 7 };
  const items = timeline(
    goal, call, motorCall, step,
    { ...step, id: 'legacy-step', tool_call_id: undefined, run_id: undefined, elapsed: 4.5 },
    { ...step, id: 'wrong-request', request_id: 'another-bounded', elapsed: 5 },
    { ...step, id: 'wrong-tool', tool_call_id: 'another-tool', elapsed: 5.5 },
    { ...motorCall, id: 'motor-result', type: 'tool_result', status: 'ok', elapsed: 6 },
    updated,
    { ...updated, id: 'unrelated-motor', motor_id: 'another-motor', elapsed: 7.5 },
    { ...updated, id: 'unrelated-run', run_id: 'other-run', elapsed: 8 },
  );
  const [turn] = buildExternalTurns(items, active, session);
  assert.deepEqual(toolById(turn, 'execute').steps.map(({ id }) => id), ['step', 'legacy-step']);
  assert.deepEqual(toolById(turn, 'motor-call').steps.map(({ id }) => id), ['motor-step']);
  assert.deepEqual(stepsForTool(items, session, { name: 'start_motor', runId: active.run_id, toolCallId: 'motor-start', motorId: 'motor' }).map(({ id }) => id), ['motor-step']);
  assert.equal(toolById(turn, 'motor-call').motorRunning, true);
  const stopped = timeline({ id: 'stopped', type: 'motor', state: 'stopped', motor_id: 'motor', elapsed: 9 });
  const [ended] = buildExternalTurns([...items, ...stopped], active, session);
  assert.equal(toolById(ended, 'motor-call').motorRunning, false);
});

test('replay matches archives by session, phase, and step while keeping the live row order', () => {
  const items = normalizeTimeline([
    { ...step, id: 'step-2', step: 2, elapsed: 6, session_id: session },
    { ...step, session_id: session },
    { ...step, id: 'response', phase: 'response', elapsed: 8, session_id: session },
    { request_id: 'bounded', phase: 'step', step: 1, submission_session_id: session, elapsed: 2, prompt: 'Exact first prompt' },
    { request_id: 'bounded', phase: 'step', step: 1, submission_session_id: otherSession, elapsed: 3, prompt: 'Other session prompt' },
    { request_id: 'bounded', phase: 'step', step: 2, submission_session_id: session, elapsed: 4, prompt: 'Exact second prompt' },
    { request_id: 'bounded', phase: 'response', submission_session_id: session, elapsed: 5, raw: 'Aggregate' },
  ]);
  assert.equal(items.length, 4);
  assert.deepEqual(items.filter(({ raw }) => raw.session_id === session).map(({ id, elapsed, raw }) => [id, elapsed, raw.prompt ?? raw.raw]), [
    ['step', 4, 'Exact first prompt'], ['step-2', 6, 'Exact second prompt'], ['response', 8, 'Aggregate'],
  ]);
  assert.equal(items.find(({ id }) => id === 'step').latency_ms, 145);
});

test('the client retains run records as the Control window rolls and clears them when the session changes', () => {
  const client = new ControlClient();
  client.setState({ session_id: session, timeline: [{ ...goal, session_id: session }, { ...call, session_id: session }] });
  client.setState({ timeline: [{ ...call, session_id: session }, { ...step, session_id: session }] });
  assert.deepEqual(client.getSnapshot().runTrace.map(({ id }) => id), ['goal', 'execute', 'step']);
  client.setState({ session_id: otherSession, timeline: [{ ...step, session_id: session }] });
  assert.deepEqual(client.getSnapshot().runTrace, []);
  client.dispose();
});

test('sent semantic tools with action_unverified or after_frame_error render an amber verification badge instead of red failure', () => {
  const clickCall = { id: 'click-call', type: 'tool', name: 'ui_click', run_id: active.run_id, tool_call_id: 'call-click', elapsed: 2, args: { target: { x: 0.5, y: 0.5 } } };
  const unverified = {
    id: 'click-result', type: 'tool_result', name: 'ui_click', run_id: active.run_id, tool_call_id: 'call-click',
    elapsed: 3, status: 'error', code: 'action_unverified', error: '画面未变化', input_sent: true,
  };
  const frameErrCall = { id: 'tap-call', type: 'tool', name: 'ui_tap_key', run_id: active.run_id, tool_call_id: 'call-tap', elapsed: 4, args: { key: 'space' } };
  const frameErrResult = {
    id: 'tap-result', type: 'tool_result', name: 'ui_tap_key', run_id: active.run_id, tool_call_id: 'call-tap',
    elapsed: 5, status: 'ok', input_sent: true, after_frame_error: '动作后取证帧尚未归档',
  };
  const [turn] = buildExternalTurns(timeline(goal, clickCall, unverified, frameErrCall, frameErrResult), active, session);
  const html = renderTurns([turn]);
  assert.match(html, /data-tool-name="ui_click".*pill-tag amber">已发送 · 待核对/s);
  assert.match(html, /data-tool-name="ui_tap_key".*pill-tag amber">已发送 · 待核对/s);
  assert.doesNotMatch(html, /pill-tag red">失败/);
  assert.equal(coerceState({ bypass_permissions: true }).bypass_permissions, true);
});
