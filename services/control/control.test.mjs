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

test('external callers cannot forge a player grant, even using the UI source label', async (t) => {
  const { data, secret, service, call } = await setup(t);
  for (const [operation, args] of [
    ['set_autonomy', { mode: 'delegate', allow_external: true }],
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
    Array(3).fill({ caller: 'cli', status: 'input_not_authorized' }));
});

test('runtime sends live AG-UI state and applies advise even to the trusted endpoint', { skip: process.platform !== 'win32' }, async (t) => {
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
