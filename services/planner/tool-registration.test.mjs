import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { createInterface } from 'node:readline';
import { join } from 'node:path';
import test from 'node:test';
import { GAME_TOOLS, GAME_TOOL_NAMES, SEMANTIC_TOOLS, validateGameTool } from '../control/game-tools.mjs';
import { controlToolFailure, parseTacticalProposal, providerGameTools, tacticalTools, toolErrorStatus, toolReceipt } from './main.mjs';

const session = 'a'.repeat(32);
const afterImage = 'anBlZw==';
const semanticResult = {
  input_sent: true,
  after_frame_id: 3378,
  after_frame: 'frames/00003378.jpg',
  verification: { changed: true, after_frame_id: 3378 },
  action: 'advance_dialogue',
  attempts: [{ action: 'advance_dialogue' }],
};

test('strategic registration removes the Control-bound session id from every game tool', () => {
  const tools = providerGameTools();
  assert.deepEqual(tools.map(({ name }) => name), GAME_TOOLS.map(({ name }) => name));
  for (const tool of tools) {
    assert.equal(tool.parameters.type, 'object');
    assert.equal(tool.parameters.additionalProperties, false);
    assert.equal(Object.hasOwn(tool.parameters.properties, 'session_id'), false);
    assert.equal(tool.parameters.required.includes('session_id'), false);
  }
  // Public CLI/MCP schemas keep the session binding and its validation.
  const publicTap = GAME_TOOLS.find(({ name }) => name === 'ui_tap_key');
  assert.equal(Object.hasOwn(publicTap.properties, 'session_id'), true);
  assert.match(publicTap.properties.session_id.pattern, /a-fA-F0-9/);
  assert.deepEqual(validateGameTool('ui_tap_key', { key: 'enter', session_id: session }),
    { session_id: session, key: 'enter' });
  // Only shape constraints reach the provider.
  assert.equal(JSON.stringify(tools).includes('"pattern"'), false);
  const tap = tools.find(({ name }) => name === 'ui_tap_key');
  assert.equal(Object.hasOwn(tap.parameters.properties, 'expected_epoch'), true);
  const hold = tools.find(({ name }) => name === 'ui_hold_keys');
  assert.deepEqual(hold.parameters.required, ['keys', 'duration_ms', 'expected_epoch']);
  assert.equal(hold.parameters.properties.keys.maxItems, 4);
});

test('tactical registration exposes semantic tools plus tactical continue and handoff without Control-owned fields', () => {
  const names = [...GAME_TOOLS.filter(({ name }) => SEMANTIC_TOOLS.has(name) && name !== 'ui_hold_keys')
    .map(({ name }) => name), 'continue_motor', 'request_handoff'];
  assert.deepEqual(tacticalTools.map(({ name }) => name), names);
  const known = new Set([...GAME_TOOL_NAMES, 'continue_motor', 'request_handoff']);
  for (const tool of tacticalTools) {
    assert.ok(known.has(tool.name), `${tool.name} has no execution path`);
    assert.equal(Object.hasOwn(tool.parameters.properties, 'session_id'), false);
    assert.equal(Object.hasOwn(tool.parameters.properties, 'expected_epoch'), false);
    assert.equal(Object.hasOwn(tool.parameters.properties, 'background'), false);
    assert.equal(tool.parameters.additionalProperties, false);
  }
});

test('continue_motor stays tactical-only, takes no input and rejects unexpected arguments', () => {
  assert.equal(providerGameTools().some(({ name }) => name === 'continue_motor'), false);
  const continueTool = tacticalTools.find(({ name }) => name === 'continue_motor');
  assert.deepEqual(continueTool.parameters, {
    type: 'object', properties: {}, required: [], additionalProperties: false,
  });
  const proposal = (...content) => parseTacticalProposal({ stopReason: 'toolUse', content });
  const call = { type: 'toolCall', name: 'continue_motor', arguments: {} };
  assert.deepEqual(proposal(call), { operation: 'continue_motor', args: {} });
  for (const args of [{ session_id: session }, { expected_epoch: 7 }, { paused: true }, { reason: '继续' }]) {
    assert.deepEqual(proposal({ ...call, arguments: args }),
      { operation: 'request_handoff', args: { reason: '未能确认安全的下一步游戏操作' } });
  }
  // The tactical channel still accepts exactly one proposal and cannot reach
  // strategic operations such as start_motor through this tool.
  assert.equal(proposal(call, call).operation, 'request_handoff');
  assert.equal(proposal({ ...call, name: 'start_motor' }).operation, 'request_handoff');
});

test('tactical sequences use observed epochs and keep holds and background execution out of proposals', () => {
  const sequence = tacticalTools.find(({ name }) => name === 'ui_sequence');
  assert.deepEqual(sequence.parameters.required, ['steps']);
  assert.deepEqual(sequence.parameters.properties.steps.items.oneOf.map((step) => step.properties.type.enum[0]),
    ['click', 'tap', 'wait']);
  const strategic = providerGameTools().find(({ name }) => name === 'ui_sequence');
  assert.ok(strategic.parameters.required.includes('expected_epoch'));
  assert.ok(strategic.parameters.properties.background);
  assert.ok(strategic.parameters.properties.steps.items.oneOf.some((step) => step.properties.type.enum.includes('hold')));

  const propose = (args, epoch) => parseTacticalProposal({ stopReason: 'toolUse',
    content: [{ type: 'toolCall', name: 'ui_sequence', arguments: args }] }, epoch);
  const steps = [{ type: 'click', target: { x: 0.2, y: 0.7 } }, { type: 'tap', key: 'enter' }];
  assert.deepEqual(propose({ steps, session_id: session, expected_epoch: 999, background: true }, 7), {
    operation: 'ui_sequence', args: { steps, stop_on_epoch_change: true, max_duration_ms: 8000 },
  });
  assert.equal(propose({ steps, expected_epoch: 7 }).operation, 'request_handoff');
  assert.equal(propose({ steps: [{ type: 'hold', keys: ['w'], duration_ms: 500 }] }, 7).operation, 'request_handoff');
});

test('a vision model receives the semantic after image with its matching frame id', () => {
  const { content, details } = toolReceipt({ result: { ...semanticResult, after_image: afterImage } },
    { op: 'ui_tap_key', imageMode: 'optional', vision: true });
  assert.equal(details.input_sent, true);
  assert.equal(details.after_frame_id, 3378);
  assert.equal(Object.hasOwn(details, 'after_image'), false);
  assert.equal(Object.hasOwn(details, 'image'), false);
  assert.deepEqual(JSON.parse(content[0].text), details);
  const index = content.findIndex(({ type }) => type === 'image');
  assert.ok(index > 0);
  assert.deepEqual(content[index], { type: 'image', data: afterImage, mimeType: 'image/jpeg' });
  assert.match(content[index - 1].text, /after_frame_id=3378/);
});

test('a text-only model still receives the semantic receipt and never an image', () => {
  const { content, details } = toolReceipt({ result: { ...semanticResult, after_image: afterImage } },
    { op: 'ui_tap_key', imageMode: 'optional', vision: false });
  assert.equal(content.some(({ type }) => type === 'image'), false);
  assert.deepEqual(JSON.parse(content[0].text), semanticResult);
  assert.equal(details.input_sent, true);
});

test('optional feedback never reuses a before image or invents frame evidence', () => {
  const withoutAfter = toolReceipt({ result: { ...semanticResult, image: 'before', after_image: undefined } },
    { op: 'ui_tap_key', imageMode: 'optional', vision: true });
  assert.equal(withoutAfter.content.some(({ type }) => type === 'image'), false);
  assert.equal(withoutAfter.content.length, 1);

  const noFrameId = toolReceipt({ result: { input_sent: true, after_image: afterImage } },
    { op: 'ui_tap_key', imageMode: 'optional', vision: true });
  const image = noFrameId.content.find(({ type }) => type === 'image');
  assert.deepEqual(image, { type: 'image', data: afterImage, mimeType: 'image/jpeg' });
  assert.match(noFrameId.content.at(-2).text, /未提供帧标识/);
});

test('strict visual tools keep after-image precedence and before-image fallback', () => {
  const execute = toolReceipt({ result: { input_sent: true, image: 'before', after_image: 'after' } },
    { op: 'execute', imageMode: 'required', vision: true });
  assert.equal(execute.content.find(({ type }) => type === 'image').data, 'after');
  const observe = toolReceipt({ result: { image: 'observe' } },
    { op: 'observe', imageMode: 'required', vision: true });
  assert.equal(observe.content.find(({ type }) => type === 'image').data, 'observe');
  const noInput = toolReceipt({ result: { input_sent: false } },
    { op: 'execute', imageMode: 'required', vision: true });
  assert.match(noInput.content[1].text, /未发送键鼠/);
});

test('semantic success keeps the receipt non-error while control failures stay typed', () => {
  const success = toolReceipt({ result: semanticResult }, { op: 'ui_tap_key', imageMode: 'optional', vision: true });
  assert.equal(success.details.error, undefined);
  assert.equal(toolErrorStatus(success), undefined);
  const failure = controlToolFailure({ error: '游戏状态已变化', code: 'stale_world_epoch', input_sent: false });
  assert.deepEqual(failure.details, { error: '游戏状态已变化', code: 'stale_world_epoch', input_sent: false });
  assert.deepEqual(JSON.parse(failure.content[0].text), failure.details);
  assert.deepEqual(toolErrorStatus(failure), { isError: true });
});

test('unverified clicks and taps tell Pi to observe again and retain post-action evidence', () => {
  for (const op of ['ui_click', 'ui_tap_key']) {
    const receipt = toolReceipt({ result: { ...semanticResult, code: 'action_unverified', error: '画面未变化',
      input_sent: true, after_image: afterImage } }, { op, imageMode: 'optional', vision: true });
    assert.deepEqual(toolErrorStatus(receipt), { isError: true });
    assert.equal(receipt.details.input_sent, true);
    assert(receipt.content.some((item) => item.type === 'text' && /observe_game.*是否已选中.*淡入/.test(item.text)));
    assert(receipt.content.some((item) => item.type === 'text' && /物理输入已实际发送.*不要对同一坐标连续重复超过 2 次.*不要惊慌调用 request_handoff/.test(item.text)));
    assert(receipt.content.some((item) => item.type === 'image' && item.data === afterImage));
  }
  const unavailable = toolReceipt({ result: { code: 'frame_unavailable', error: '无法取得动作后画面',
    input_sent: true, after_frame_id: 3378, after_image: afterImage } }, { op: 'perform_action', imageMode: 'optional', vision: true });
  assert(unavailable.content.some((item) => item.type === 'text' && /物理输入已实际发送.*input_sent=true/.test(item.text)));
  assert(unavailable.content.some((item) => item.type === 'image' && item.data === afterImage));
});

test('provider registrations and receipts survive the planner JSONL transport', async (t) => {
  const payload = { tools: [...providerGameTools(), ...tacticalTools], frame: semanticResult };
  assert.deepEqual(JSON.parse(JSON.stringify(payload)), payload);

  const child = spawn(process.execPath, [join(import.meta.dirname, 'main.mjs')], { stdio: ['pipe', 'pipe', 'ignore'] });
  t.after(() => child.kill());
  const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
  child.stdin.write(`${JSON.stringify({ op: 'transport_probe', id: 'probe' })}\n`);
  const [line] = await once(lines, 'line');
  assert.deepEqual(JSON.parse(line), { type: 'result', id: 'probe', error: '未知 Pi 请求' });
  child.stdin.end();
  await once(child, 'close');
});

test('Planner routes slow and fast requests, warms offline, and disposes the tactical binding', { timeout: 30_000 }, async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'lumine-planner-'));
  const models = join(directory, 'models.json');
  const requests = [];
  const pendingResponse = Promise.withResolvers();
  const server = createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const payload = JSON.parse(Buffer.concat(chunks).toString());
    requests.push(payload);
    if (JSON.stringify(payload.messages).includes('pending-tactical-frame')) {
      pendingResponse.resolve({ closed: once(response, 'close') });
      return;
    }
    const tactical = payload.model === 'fast-vision';
    const stopping = !tactical && !payload.messages.some(({ role }) => role === 'tool');
    const call = tactical ? { id: 'call_continue', name: 'continue_motor' } : { id: 'call_stop', name: 'stop_execution' };
    const toolDelta = { tool_calls: [{ index: 0, id: call.id, type: 'function',
      function: { name: call.name, arguments: '{}' } }] };
    if (stopping) toolDelta.tool_calls.push({ index: 1, id: 'call_execute', type: 'function',
      function: { name: 'execute_subgoal', arguments: JSON.stringify({ instruction: 'Open the settings panel' }) } });
    const events = tactical ? [[toolDelta, 'tool_calls']]
      : stopping ? [[{ reasoning_content: 'I should release movement.' }, null],
        [{ content: 'Pausing movement.' }, null], [toolDelta, 'tool_calls']]
        : [[{ reasoning_content: 'I can continue after release.' }, null], [{ content: 'Strategic reply' }, 'stop']];
    response.writeHead(200, { 'Content-Type': 'text/event-stream' });
    for (const [delta, finish_reason] of events) {
      const chunk = { id: 'fixture', object: 'chat.completion.chunk', created: 0, model: payload.model,
        choices: [{ index: 0, delta, finish_reason }] };
      response.write(`data: ${JSON.stringify(chunk)}\n\n`);
    }
    response.end('data: [DONE]\n\n');
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const provider = 'planner-fixture';
  const model = (id, input) => ({ id, input, name: id, reasoning: true, contextWindow: 65_536, maxTokens: 4096,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } });
  await writeFile(models, JSON.stringify({ providers: { [provider]: {
    api: 'openai-completions', apiKey: 'fixture-key', baseUrl: `http://127.0.0.1:${server.address().port}/v1`,
    models: [model('slow-vision', ['text', 'image']), model('fast-vision', ['text', 'image']), model('text-only', ['text'])],
  } } }));
  const child = spawn(process.execPath, [join(import.meta.dirname, 'main.mjs')], {
    env: { ...process.env, OMP_AGENT_DIR: directory, PI_CODING_AGENT_DIR: directory, NO_PROXY: '127.0.0.1' },
    stdio: ['pipe', 'pipe', 'ignore'],
  });
  const closed = once(child, 'close');
  t.after(async () => {
    child.kill();
    await closed;
    const serverClosed = once(server, 'close');
    server.close();
    server.closeAllConnections();
    await serverClosed;
    await rm(directory, { recursive: true, force: true });
  });
  const replies = new Map();
  const emitted = [];
  const lines = createInterface({ input: child.stdout });
  lines.on('line', (line) => {
    const reply = JSON.parse(line);
    if (reply.type === 'result') replies.get(reply.id)?.(reply);
    else emitted.push(reply);
    if (reply.type === 'tool') {
      child.stdin.write(`${JSON.stringify({ op: 'tool_response', tool_id: reply.id,
        result: { released: true, granted: true, input_sent: false } })}\n`);
    }
  });
  const send = (op, args = {}) => {
    const id = `${op}-${replies.size}`;
    const { promise, resolve } = Promise.withResolvers();
    replies.set(id, resolve);
    child.stdin.write(`${JSON.stringify({ op, id, ...args })}\n`);
    return promise;
  };
  const fast = { provider, model: 'fast-vision', thinking_level: 'low', system_prompt: 'fast-only guidance' };
  const playbook = { shortcuts: { confirm: 'enter' } };
  const config = { session_id: session, provider, model: 'slow-vision', fast, playbook };
  const context = { session_id: session, runtime: { world_epoch: 7 }, preview: { frame_id: 92, image: 'preview-base64' } };
  const tacticalFrame = { context, observation: { frame_id: 92, image: 'current-base64' } };
  assert.equal((await send('open', { ...config, thinking_level: 'high', pi_prompt: 'profile guidance',
    system_prompt: 'slow-only guidance' })).result?.model, 'slow-vision');
  assert.deepEqual((await send('prepare_tactical', config)).result,
    { ready: true, provider, model: 'fast-vision', thinking_level: 'low' });
  assert.match((await send('open', { ...config, fast: { provider, model: 'text-only' } })).error, /快脑模型必须支持/);
  assert.equal(requests.length, 0);

  const run_id = 'strategic-run';
  assert.equal((await send('prompt', { text: 'Open settings', context, run_id })).result?.text, 'Strategic reply');
  assert.deepEqual(emitted.map(({ type }) => type),
    ['thinking_delta', 'delta', 'assistant_turn', 'tool', 'tool', 'thinking_delta', 'delta', 'assistant_turn']);
  assert.ok(emitted.every((event) => event.run_id === run_id));
  assert.deepEqual(emitted.filter(({ type }) => type === 'thinking_delta').map(({ text }) => text),
    ['I should release movement.', 'I can continue after release.']);
  assert.deepEqual(emitted.filter(({ type }) => type === 'assistant_turn').map(({ status, text, thinking }) => [status, text, thinking]),
    [['toolUse', 'Pausing movement.', 'I should release movement.'], ['stop', 'Strategic reply', 'I can continue after release.']]);
  const stop = emitted.find(({ name }) => name === 'stop_execution');
  assert.deepEqual([stop.name, stop.op, stop.call_id, stop.session_id], ['stop_execution', 'stop', 'call_stop', session]);
  const execute = emitted.find(({ name }) => name === 'execute_subgoal');
  assert.deepEqual([execute.op, execute.args], ['execute', { instruction: 'Open the settings panel', thinking_mode: 'adaptive' }]);
  const [slow] = requests;
  assert.equal(slow.model, 'slow-vision');
  assert.equal(slow.reasoning_effort, 'high');
  const slowPrompt = slow.messages.find(({ role }) => role === 'system' || role === 'developer').content;
  assert.match(slowPrompt, /profile guidance\nslow-only guidance(?:\n|$)/);
  assert.match(slowPrompt, /全局计划留在 goal_checkpoint/);
  assert.match(slowPrompt, /祈使句指定一个动作和对象，并给出可见的停止标志/);
  assert.match(slowPrompt, /start_motor.*watch_game/);
  assert.match(slowPrompt, /perform_action.*自动拆解/);
  assert.match(slowPrompt, /早期 no_input 不构成 stop_motor.*last_motor\.input_steps/);
  assert.match(slowPrompt, /execute_subgoal（默认 adaptive.*打开面板\/点击 UI\/选择对话\/找目标必须使用 adaptive；instant 仅用于/);
  assert.match(slowPrompt, /小脑未命中具体控件时.*ui_click/);
  const executeTool = slow.tools.find(({ function: tool }) => tool.name === 'execute_subgoal').function;
  assert.match(executeTool.description, /默认 adaptive.*打开面板、点击 UI、选择对话选项、寻找目标必须使用 adaptive.*instant 仅用于/);
  assert.ok(!executeTool.parameters.required.includes('thinking_mode'));
  const tools = new Map(slow.tools.map(({ function: tool }) => [tool.name, tool.parameters]));
  assert.ok(tools.has('perform_action'));
  assert.ok(tools.has('claim_delegate'));
  const checkpointFinish = tools.get('goal_checkpoint').properties.finish;
  assert.deepEqual(checkpointFinish.enum ?? checkpointFinish.anyOf?.map(({ const: v }) => v), ['completed', 'failed', 'handoff']);
  assert.ok(tools.has('set_timer') && tools.has('watch_game'));
  assert.equal(tools.get('wait_and_observe').properties.stop_on_epoch_change.type, 'boolean');
  assert.equal(tools.get('wait_and_observe').properties.stop_on_state_change.type, 'boolean');
  assert.deepEqual((await send('tactical', { ...config, ...tacticalFrame })).result,
    { operation: 'continue_motor', args: {}, tool_call_id: 'call_continue' });
  const [, , quick] = requests;
  assert.equal(quick.model, 'fast-vision');
  assert.equal(quick.reasoning_effort, 'low');
  assert.deepEqual(quick.messages.filter(({ role }) => role === 'user').map(({ content }) => content.map(({ type }) => type)),
    [['text', 'image_url']]);
  const fastPrompt = quick.messages.find(({ role }) => role === 'system' || role === 'developer').content;
  assert.match(fastPrompt, /"confirm":"enter"/);
  assert.match(fastPrompt, /fast-only guidance$/);
  assert.doesNotMatch(JSON.stringify(quick.messages), /preview-base64|Open settings|slow-only guidance/);
  assert.deepEqual((await send('prepare_tactical', { ...config, fast: null })).result,
    { ready: true, provider, model: 'slow-vision', thinking_level: 'off' });
  await send('close_binding', { session_id: session });

  assert.equal((await send('prepare_tactical', config)).result?.ready, true);
  assert.equal(requests.length, 3);
  await rm(models);
  assert.equal((await send('tactical', { ...config, ...tacticalFrame })).result?.operation, 'continue_motor');
  const inFlight = send('tactical', { ...config, ...tacticalFrame, event: { kind: 'pending-tactical-frame' } });
  const pending = await Promise.race([pendingResponse.promise,
    inFlight.then(() => assert.fail('Tactical request returned before cancellation'))]);
  const queued = send('tactical', { ...config, ...tacticalFrame });
  assert.deepEqual((await send('close_binding', { session_id: session })).result, { closed: true });
  assert.equal((await inFlight).result?.operation, 'request_handoff');
  assert.equal((await queued).result?.operation, 'request_handoff');
  await pending.closed;
  assert.equal(requests.length, 5);
  assert.match((await send('prepare_tactical', config)).error, /provider 或模型不存在/);
});
