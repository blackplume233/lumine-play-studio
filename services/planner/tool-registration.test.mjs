import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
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

test('Brain routes structured goals, observes without images by default, and scopes inspect_frame to a single turn', { timeout: 30_000 }, async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'lumine-planner-'));
  const models = join(directory, 'models.json');
  const requests = [];
  const server = createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const payload = JSON.parse(Buffer.concat(chunks).toString());
    requests.push(payload);

    const toolCallsCount = payload.messages.filter(({ role }) => role === 'tool').length;
    let events;
    if (toolCallsCount === 0) {
      events = [
        [{ reasoning_content: 'Check current scene via observe goal first.' }, null],
        [{ content: 'Delegating observe goal and inspecting frame.' }, null],
        [{
          tool_calls: [
            {
              index: 0,
              id: 'call_obs_goal',
              type: 'function',
              function: { name: 'add_goal', arguments: JSON.stringify({ instruction: 'Scan room objects', mode: 'observe' }) },
            },
            {
              index: 1,
              id: 'call_inspect',
              type: 'function',
              function: { name: 'inspect_frame', arguments: JSON.stringify({ reason: 'Verify clock hands' }) },
            },
          ],
        }, 'tool_calls'],
      ];
    } else if (toolCallsCount === 2 && JSON.stringify(payload.messages).includes('Follow up without images')) {
      events = [[{ content: 'Follow-up completed without old screenshot' }, 'stop']];
    } else {
      events = [
        [{ reasoning_content: 'Observed clock at 3:15.' }, null],
        [{ content: 'Strategic reply' }, 'stop'],
      ];
    }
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
    env: { ...process.env, OMP_AGENT_DIR: directory, PI_CODING_AGENT_DIR: directory,
      LUMINE_STUDIO_DATA: directory, NO_PROXY: '127.0.0.1' },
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
      const result = reply.op === 'observe'
        ? { frame_id: 92, file: 'frames/00000092.jpg', image: afterImage, input_sent: false }
        : { released: true, granted: true, input_sent: false };
      child.stdin.write(`${JSON.stringify({ op: 'tool_response', tool_id: reply.id, result })}\n`);
    }
  });
  const send = (op, args = {}) => {
    const id = `${op}-${replies.size}`;
    const { promise, resolve } = Promise.withResolvers();
    replies.set(id, resolve);
    child.stdin.write(`${JSON.stringify({ op, id, ...args })}\n`);
    return promise;
  };
  const playbook = { shortcuts: { confirm: 'enter' } };
  const config = { session_id: session, provider, model: 'slow-vision', playbook };
  const context = { session_id: session, runtime: { world_epoch: 7 }, preview: { frame_id: 92, image: 'preview-base64' } };
  assert.equal((await send('open', { ...config, thinking_level: 'high', pi_prompt: 'profile guidance',
    system_prompt: 'slow-only guidance' })).result?.model, 'slow-vision');
  assert.match((await send('open', { ...config, fast: { provider, model: 'text-only' } })).error, /快脑模型必须支持/);
  assert.equal(requests.length, 0);

  const run_id = 'strategic-run';
  assert.equal((await send('prompt', { text: 'Open settings', context, run_id })).result?.text, 'Strategic reply');
  assert.deepEqual(emitted.map(({ type }) => type),
    ['thinking_delta', 'delta', 'assistant_turn', 'tool', 'tool', 'thinking_delta', 'delta', 'assistant_turn']);
  assert.ok(emitted.every((event) => event.run_id === run_id));

  const obsGoal = emitted.find(({ name }) => name === 'add_goal');
  assert.deepEqual(obsGoal.args, { instruction: 'Scan room objects', mode: 'observe', position: 'back' });
  const inspectCall = emitted.find(({ name }) => name === 'inspect_frame');
  assert.equal(inspectCall.op, 'observe');

  const [firstReq, secondReq] = requests;
  assert.equal(firstReq.model, 'slow-vision');
  assert.equal(firstReq.reasoning_effort, 'high');
  // First turn receives NO live preview image by default
  assert.equal(JSON.stringify(firstReq.messages).includes('image_url'), false);
  // Second turn (right after inspect_frame) receives the on-demand frame image
  assert.equal(JSON.stringify(secondReq.messages).includes('image_url'), true);

  const slowPrompt = firstReq.messages.find(({ role }) => role === 'system' || role === 'developer').content;
  assert.match(slowPrompt, /profile guidance\nslow-only guidance(?:\n|$)/);
  assert.match(slowPrompt, /单一常驻并行小脑协作/);
  assert.match(slowPrompt, /inspect_frame/);

  const tools = new Map(firstReq.tools.map(({ function: tool }) => [tool.name, tool.parameters]));
  assert.ok(tools.has('add_goal') && tools.has('reset_goal') && tools.has('clear_goal'));
  assert.ok(tools.has('read_blackboard') && tools.has('update_blackboard'));
  assert.ok(tools.has('inspect_frame'));
  assert.ok(tools.has('perform_action') && tools.has('claim_delegate'));
  assert.equal(tools.has('execute_subgoal'), false);
  assert.equal(tools.has('cerebellum_analyze'), false);

  // Subsequent prompt automatically strips the previous inspect_frame image from history
  assert.equal((await send('prompt', { text: 'Follow up without images', context, run_id: 'run-2' })).result?.text,
    'Follow-up completed without old screenshot');
  assert.equal(JSON.stringify(requests[2].messages).includes('image_url'), false);

  // Tactical channel is no longer hosted as a separate temporary Brain session
  assert.match((await send('tactical', config)).error, /未知 Pi 请求/);
  await send('close_binding', { session_id: session });
  const sessionDir = join(directory, 'sessions', session, 'brain-session');
  const files = (await readdir(sessionDir)).filter((name) => name.endsWith('.jsonl'));
  assert.equal(files.length, 1);
  const history = await readFile(join(sessionDir, files[0]), 'utf8');
  assert.match(history, /Follow up without images/);
  assert.equal(history.includes(afterImage), false);
});
