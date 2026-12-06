import assert from 'node:assert/strict';
import fs from 'node:fs';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { redact } from './ag-ui.mjs';
import { GoalStore } from './goal-store.mjs';
import { BackgroundTasks } from './background-tasks.mjs';

const session_id = 'a'.repeat(32);
const goal_id = 'b'.repeat(32);

test('interrupted restart and failed rename preserve the last confirmed redacted checkpoint', async (t) => {
  const data = await mkdtemp(join(tmpdir(), 'lumine-goal-'));
  t.after(() => rm(data, { recursive: true, force: true }));
  const store = new GoalStore(data, redact);
  const goal = store.create({ text: 'Fill the first shelf', session_id, run_id: 'run',
    preset: { extension_id: 'game', profile_id: 'default' } });
  store.update(goal.goal_id, { checkpoint: { summary: 'First shelf verified. password=verysecret', frame_id: 7, session_id }, grant_id: 'old-grant', world_epoch: 34 });
  const path = join(data, 'goals', `${goal.goal_id}.json`);
  const previous = await readFile(path, 'utf8');
  assert.doesNotMatch(previous, /verysecret|old-grant|world_epoch/);
  const failure = t.mock.method(fs, 'renameSync', () => { throw new Error('rename failed'); });
  assert.throws(() => store.update(goal.goal_id, { checkpoint: { summary: 'Uncommitted', frame_id: 8, session_id } }), { code: 'goal_storage_failed' });
  assert.equal(store.get(goal.goal_id).checkpoint.frame_id, 7);
  assert.equal(await readFile(path, 'utf8'), previous);
  failure.mock.restore();
  const loaded = new GoalStore(data, redact).get(goal.goal_id);
  assert.equal(loaded.status, 'interrupted');
  assert.equal(loaded.checkpoint.frame_id, 7);
  assert.deepEqual(loaded.history.map(({ status }) => status), ['active', 'interrupted']);
});

test('task and timer events preserve ownership, cancel once, and clear silent watchers', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const tasks = new BackgroundTasks();
  const wake = [];
  tasks.on('wake', (event) => wake.push(event));
  let cancelled = 0;
  const motor = tasks.start({ type: 'motor', session_id, goal_id, cancel: () => { cancelled++; } });
  const timer = tasks.timer({ seconds: 2, session_id, goal_id, condition: 'task', task_id: motor.task_id, prompt: 'Read the result' });
  const timeout = tasks.timer({ seconds: 1, session_id, goal_id });
  const silent = tasks.watcher({ seconds: 2, session_id, goal_id, condition: 'world_epoch', world_epoch: 7, silent: true });
  tasks.signal({ type: 'world_epoch', session_id: goal_id, world_epoch: 8 });
  assert.equal(tasks.get(silent.task_id).status, 'running');
  const wait = tasks.wait(silent.task_id);
  tasks.signal({ type: 'world_epoch', session_id, world_epoch: 8 });
  assert.equal((await wait).result.trigger, 'world_epoch');
  assert.deepEqual(wake, []);
  t.mock.timers.tick(1000);
  assert.equal(tasks.get(timeout.task_id).result.trigger, 'timeout');
  assert.deepEqual(tasks.list({ goal_id, active: true }).map(({ type }) => type), ['motor', 'timer']);
  await Promise.all([tasks.cancel(motor.task_id), tasks.cancel(motor.task_id)]);
  assert.equal(cancelled, 1);
  assert.equal(tasks.get(timer.task_id).result.prompt, 'Read the result');
});
