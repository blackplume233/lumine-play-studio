import assert from 'node:assert/strict';
import test from 'node:test';
import { evidenceWriterActive, frameAgeMs, waitForEvidence } from './obs-bridge.mjs';

const sessionId = '34'.repeat(16);

function unavailable(message = 'OBS 快照不可用 (HTTP 503)') {
  const error = new Error(message);
  error.code = 'observation_unavailable';
  error.status = 503;
  return error;
}

test('frame age uses the same wall clock as captured_at and never goes negative', () => {
  assert.equal(frameAgeMs(100, 100_250), 250);
  assert.equal(frameAgeMs(101, 100_000), 0);
  assert.equal(frameAgeMs(undefined, 100_000), null);
});

test('waits only while the evidence writer is still producing fresh frames', () => {
  const running = { session_id: sessionId, state: 'running', capture_backend: 'wgc', preview_fps: 20, frame_age_ms: 25 };
  assert.equal(evidenceWriterActive(running, sessionId), true);
  assert.equal(evidenceWriterActive({ ...running, frame_age_ms: 2500 }, sessionId), true);
  assert.equal(evidenceWriterActive({ ...running, session_id: '00'.repeat(16) }, sessionId), false);
  assert.equal(evidenceWriterActive({ ...running, state: 'unreachable' }, sessionId), false);
  assert.equal(evidenceWriterActive({ ...running, capture_backend: null, preview_fps: 0, frame_age_ms: null }, sessionId), false);
  assert.equal(evidenceWriterActive({ ...running, last_error: '目标窗口失去可见性', preview_fps: 0, frame_age_ms: 2500 }, sessionId), false);
  assert.equal(evidenceWriterActive({ ...running, last_error: '归档失败', preview_fps: 4 }, sessionId), true);
});

test('a delayed evidence write is awaited within the observation budget', async () => {
  let clock = 0;
  let reads = 0;
  const inspect = async () => ({
    session_id: sessionId, state: 'running', capture_backend: 'wgc', preview_fps: 20, frame_age_ms: 25,
  });
  const frame = await waitForEvidence({
    sessionId,
    read: async () => {
      reads += 1;
      if (reads < 3) {
        clock += 120;
        throw unavailable();
      }
      return { frame_id: 93, captured_at: 100.12, frame_age_ms: 20 };
    },
    inspect,
    waitMs: 1000,
    now: () => clock,
    pause: async (ms) => { clock += ms; },
  });
  assert.deepEqual([frame.frame_id, frame.frame_age_ms, reads], [93, 20, 3]);
});

test('a stopped capture fails immediately with an actionable reason and zero extra reads', async () => {
  let reads = 0;
  let inspections = 0;
  await assert.rejects(waitForEvidence({
    sessionId,
    read: async () => { reads += 1; throw unavailable(); },
    inspect: async () => {
      inspections += 1;
      return { session_id: sessionId, state: 'running', capture_backend: null,
        preview_fps: 0, frame_age_ms: null, last_error: '目标窗口失去可见性' };
    },
    waitMs: 1000,
    now: () => 0,
    pause: async () => {},
  }), (error) => {
    assert.equal(error.code, 'observation_unavailable');
    assert.match(error.message, /目标窗口失去可见性/);
    assert.match(error.message, /未最小化|管理员/);
    return true;
  });
  assert.deepEqual([reads, inspections], [1, 1]);
});

test('a disconnected display reports the selected display rather than window recovery', async () => {
  await assert.rejects(waitForEvidence({
    sessionId,
    read: async () => { throw unavailable(); },
    inspect: async () => ({
      session_id: sessionId, state: 'running', target: { kind: 'display', index: 1 },
      capture_backend: 'dxgi', preview_fps: 0, frame_age_ms: null, last_error: 'No DXGI output',
    }),
    waitMs: 1000,
  }), { code: 'observation_unavailable', message: /No DXGI output.*所选显示器/ });
});

test('a continuously running writer that never persists evidence expires with the stable code', async () => {
  let clock = 0;
  let reads = 0;
  let inspections = 0;
  await assert.rejects(waitForEvidence({
    sessionId,
    read: async () => { reads += 1; throw unavailable(); },
    inspect: async () => {
      inspections += 1;
      return { session_id: sessionId, state: 'running', capture_backend: 'wgc', preview_fps: 20, frame_age_ms: 20 };
    },
    waitMs: 250,
    now: () => clock,
    pause: async (ms) => { clock += ms; },
  }), (error) => {
    assert.equal(error.code, 'observation_unavailable');
    assert.equal(error.status, 503);
    assert.match(error.message, /暂未产出可取证帧/);
    return true;
  });
  assert.ok(reads >= 2);
  assert.ok(inspections >= 1);
});

test('caller cancellation stops before the first read and unused budgets do not inspect', async () => {
  const controller = new AbortController();
  controller.abort();
  let reads = 0;
  let inspections = 0;
  await assert.rejects(waitForEvidence({
    sessionId,
    read: async () => { reads += 1; return {}; },
    inspect: async () => { inspections += 1; return null; },
    signal: controller.signal,
    waitMs: 1000,
    now: () => 0,
    pause: async () => {},
  }), { name: 'AbortError' });
  await assert.rejects(waitForEvidence({
    sessionId,
    read: async () => { reads += 1; throw unavailable(); },
    inspect: async () => { inspections += 1; return null; },
    waitMs: 0,
    now: () => 0,
    pause: async () => {},
  }), { code: 'observation_unavailable' });
  assert.deepEqual([reads, inspections], [1, 0]);
});
