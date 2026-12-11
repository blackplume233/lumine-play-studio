import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { BlackboardStore, BrainService, compactGameSession } from './index.mjs';

const SESSION_ID = 'b'.repeat(32);

test('BlackboardStore persists atomically, redacts secrets, and separates facts from world_state', async (t) => {
  const dataDir = await mkdtemp(join(tmpdir(), 'lumine-bb-'));
  t.after(() => rm(dataDir, { recursive: true, force: true }));

  const fixtureKey = 'sk-' + 'placeholder'.repeat(2);
  const store = new BlackboardStore({ sessionId: SESSION_ID, dataDir, extension_id: 'samsara-room', profile_id: 'steam-pc' });
  store.syncFromContext({
    runtime: { world_epoch: 5, interaction_mode: 'ui_cursor_free' },
    preview: { frame_id: 120 },
    motor: { state: 'running', instruction: 'Inspect desk', recent_thoughts: ['Saw clock at 3:15'] },
    summary: [{ type: 'ui_click', source: 'semantic_ui', title: `Click clock ${fixtureKey}`, world_epoch: 5, input_sent: true }],
  });

  const updated = store.updateWorldState({
    location: 'Living Room',
    phase: 'Clock Puzzle',
    inventory: { add: ['Candle', 'Brass Key'] },
    discovered_clues: { add: ['Clock time 03:15', 'Drawer locked'] },
    failed_attempts: ['Pull pendulum directly'],
    notes: { secret_leak: 'Bearer abcdefghijklmnop', hint: 'Try mirror' },
  });

  assert.equal(updated.facts.world_epoch, 5);
  assert.equal(updated.facts.executor_digest, 'Saw clock at 3:15');
  assert.match(updated.facts.recent_actions[0].title, /\[已脱敏\]/);
  assert.ok(!JSON.stringify(updated).includes(fixtureKey));
  assert.doesNotMatch(JSON.stringify(updated), /Bearer abcdefghijklmnop/);
  assert.equal(updated.world_state.location, 'Living Room');
  assert.deepEqual(updated.world_state.inventory, ['Candle', 'Brass Key']);

  // Incremental add/remove preserves untouched items and facts
  const patched = store.updateWorldState({
    inventory: { remove: ['Candle'], add: ['Feather'] },
    unlocked: { add: ['Left Drawer'] },
    notes: { secret_leak: null },
  });
  assert.deepEqual(patched.world_state.inventory, ['Brass Key', 'Feather']);
  assert.deepEqual(patched.world_state.unlocked, ['Left Drawer']);
  assert.equal(patched.facts.world_epoch, 5);

  // Reloading from disk recovers identical state
  const reloaded = new BlackboardStore({ sessionId: SESSION_ID, dataDir });
  assert.deepEqual(reloaded.snapshot().world_state, patched.world_state);
  assert.equal(reloaded.snapshot().facts.executor_digest, 'Saw clock at 3:15');

  // Corrupted disk write does not overwrite prior readable state if validation rejects
  assert.throws(() => reloaded.updateWorldState('not-an-object'), /blackboard patch/);
  const disk = JSON.parse(readFileSync(store.filePath, 'utf8'));
  assert.deepEqual(disk.world_state, patched.world_state);
});

test('compactGameSession generates game-focused summary and falls back to Blackboard on LLM failure', async () => {
  const board = new BlackboardStore({ sessionId: 'local-only', dataDir: null, extension_id: 'samsara-room' });
  board.syncFromContext({ runtime: { world_epoch: 9, interaction_mode: 'ui_cursor_free' }, motor: { state: 'idle' } });
  board.updateWorldState({ location: 'Mirror Room', inventory: ['Fish'], discovered_clues: ['Portal needs 4 items'] });

  let capturedSystemPrompt = '';
  let capturedUserPrompt = '';
  const result = await compactGameSession({
    preparation: {
      messagesToSummarize: [{ role: 'user', content: [{ type: 'text', text: 'Open the mirror' }], timestamp: Date.now() }],
      turnPrefixMessages: [],
      firstKeptEntryId: 'entry-42',
      tokensBefore: 12000,
      settings: { reserveTokens: 8000 },
    },
    model: { id: 'test-model', provider: 'test', reasoning: false },
    apiKey: 'test-key',
    blackboard: board,
    completeFn: async (_model, ctx) => {
      capturedSystemPrompt = ctx.systemPrompt;
      capturedUserPrompt = ctx.messages[0].content[0].text;
      return {
        stopReason: 'stop',
        content: [{ type: 'text', text: '## 玩家目标 (Goal)\n- 打开镜子传送门' }],
      };
    },
  });

  assert.match(capturedSystemPrompt, /游戏大脑的上下文压缩助手/);
  assert.match(capturedUserPrompt, /Mirror Room/);
  assert.match(capturedUserPrompt, /Portal needs 4 items/);
  assert.equal(result.firstKeptEntryId, 'entry-42');
  assert.equal(result.details.kind, 'game_compaction');
  assert.match(result.summary, /打开镜子传送门/);

  const fallback = await compactGameSession({
    preparation: { messagesToSummarize: [], turnPrefixMessages: [], firstKeptEntryId: 'entry-43', tokensBefore: 5000 },
    model: { id: 'test-model', provider: 'test', reasoning: false },
    apiKey: 'test-key',
    blackboard: board,
    completeFn: async () => { throw new Error('network error'); },
  });
  assert.match(fallback.summary, /Mirror Room/);
  assert.match(fallback.summary, /Fish/);
  assert.match(fallback.summary, /Portal needs 4 items/);
});

test('BrainService persists sessions across reopen, switches models without wiping history, updates Blackboard, and compacts with game summary', { timeout: 30_000 }, async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'lumine-brain-host-'));
  const agentDir = join(dir, 'agent');
  const dataDir = join(dir, 'data');
  mkdirSync(agentDir, { recursive: true });
  mkdirSync(dataDir, { recursive: true });

  const prevOmp = process.env.OMP_AGENT_DIR;
  const prevPi = process.env.PI_CODING_AGENT_DIR;
  const prevData = process.env.LUMINE_STUDIO_DATA;
  process.env.OMP_AGENT_DIR = agentDir;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  process.env.LUMINE_STUDIO_DATA = dataDir;
  t.after(async () => {
    if (prevOmp === undefined) delete process.env.OMP_AGENT_DIR; else process.env.OMP_AGENT_DIR = prevOmp;
    if (prevPi === undefined) delete process.env.PI_CODING_AGENT_DIR; else process.env.PI_CODING_AGENT_DIR = prevPi;
    if (prevData === undefined) delete process.env.LUMINE_STUDIO_DATA; else process.env.LUMINE_STUDIO_DATA = prevData;
  });

  const requests = [];
  const server = createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const payload = JSON.parse(Buffer.concat(chunks).toString());
    requests.push(payload);

    const isCompactionCall = payload.messages?.some((m) => typeof m.content === 'string'
      ? m.content.includes('请严格按以下结构输出中文压缩摘要')
      : Array.isArray(m.content) && m.content.some((c) => c.text?.includes('请严格按以下结构输出中文压缩摘要')));

    let events;
    if (isCompactionCall) {
      events = [[{ content: '## 玩家目标 (Goal)\n- 解开时钟谜题\n## 当前游戏状态 (World State)\n- 位置/场景：客厅\n- 道具/资源：怀表' }, 'stop']];
    } else {
      const hasToolResult = payload.messages?.some(({ role }) => role === 'tool');
      const hasWatchPrompt = JSON.stringify(payload.messages ?? []).includes('Record pocket watch');
      if (!hasToolResult && hasWatchPrompt) {
        events = [[{
          tool_calls: [{
            index: 0,
            id: 'call_bb_1',
            type: 'function',
            function: {
              name: 'update_blackboard',
              arguments: JSON.stringify({ location: '客厅', inventory: { add: ['怀表'] }, discovered_clues: { add: ['指针停在 3:15'] } }),
            },
          }],
        }, 'tool_calls']];
      } else {
        events = [[{ content: `Ack from ${payload.model}` }, 'stop']];
      }
    }

    response.writeHead(200, { 'Content-Type': 'text/event-stream' });
    for (const [delta, finish_reason] of events) {
      response.write(`data: ${JSON.stringify({
        id: 'fixture',
        object: 'chat.completion.chunk',
        created: 0,
        model: payload.model,
        choices: [{ index: 0, delta, finish_reason }],
        ...(finish_reason === 'stop' ? { usage: { prompt_tokens: 120, completion_tokens: 30, total_tokens: 150 } } : {}),
      })}\n\n`);
    }
    response.end('data: [DONE]\n\n');
  });

  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    const closed = once(server, 'close');
    server.close();
    server.closeAllConnections();
    await closed;
    await rm(dir, { recursive: true, force: true });
  });

  const modelDef = (id, input) => ({
    id, input, name: id, reasoning: false, contextWindow: 65_536, maxTokens: 4096,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  });
  writeFileSync(join(agentDir, 'models.json'), JSON.stringify({
    providers: {
      'brain-fixture': {
        api: 'openai-completions',
        apiKey: 'fixture-key',
        baseUrl: `http://127.0.0.1:${server.address().port}/v1`,
        models: [modelDef('text-brain-a', ['text']), modelDef('text-brain-b', ['text'])],
      },
    },
  }));

  const brain = new BrainService();
  t.after(() => brain.shutdown());

  // 1) Pure-text Brain opens without requiring vision
  const opened = await brain.open({ session_id: SESSION_ID, provider: 'brain-fixture', model: 'text-brain-a', extension_id: 'samsara-room' });
  assert.equal(opened.model, 'text-brain-a');
  assert.equal(opened.image, false);

  const context = { session_id: SESSION_ID, runtime: { world_epoch: 3, interaction_mode: 'ui_cursor_free' }, preview: { frame_id: 10, image: 'base64img' } };
  const r1 = await brain.prompt({ text: 'Record pocket watch', context, run_id: 'run-1' });
  assert.equal(r1.text, 'Ack from text-brain-a');

  // Verify text-brain-a never receives raw image blocks, and receives the updated blackboard
  assert.equal(requests.some((req) => JSON.stringify(req.messages).includes('image_url')), false);
  const secondReqText = JSON.stringify(requests[1].messages);
  assert.match(secondReqText, /怀表/);
  assert.match(secondReqText, /指针停在 3:15/);

  // 2) Switching model on the same session_id preserves conversation history in-place
  const switched = await brain.open({ session_id: SESSION_ID, provider: 'brain-fixture', model: 'text-brain-b', extension_id: 'samsara-room' });
  assert.equal(switched.model, 'text-brain-b');
  assert.equal(switched.resumed, true);
  assert.ok(brain.activeSession.messages.length >= 2);

  const r2 = await brain.prompt({ text: 'Continue puzzle', context, run_id: 'run-2' });
  assert.equal(r2.text, 'Ack from text-brain-b');
  const reqAfterSwitch = requests.at(-1);
  assert.equal(reqAfterSwitch.model, 'text-brain-b');
  assert.match(JSON.stringify(reqAfterSwitch.messages), /Record pocket watch/);
  assert.match(JSON.stringify(reqAfterSwitch.messages), /怀表/);

  // 3) Game-aware compaction via session_before_compact hook preserves game summary
  const compactResult = await brain.activeSession.compact();
  assert.match(compactResult.summary, /解开时钟谜题/);
  assert.equal(compactResult.details.kind, 'game_compaction');

  // 4) Closing and reopening restores session tree + blackboard from disk
  await brain.closeBinding(SESSION_ID);
  assert.equal(existsSync(join(dataDir, 'sessions', SESSION_ID, 'blackboard.json')), true);
  const reopened = await brain.open({ session_id: SESSION_ID, provider: 'brain-fixture', model: 'text-brain-b', extension_id: 'samsara-room' });
  assert.equal(reopened.resumed, true);
  assert.ok(brain.activeSession.messages.length >= 1);
  assert.match(JSON.stringify(brain.activeSession.messages), /解开时钟谜题/);
});
