import assert from 'node:assert/strict';
import test from 'node:test';
import { latestContext, pruneScreenshots } from './main.mjs';

const session = '12'.repeat(16);

function frame(frame_id, captured_at, extra = {}) {
  return { frame_id, captured_at, file: `frames/${String(frame_id).padStart(8, '0')}.jpg`, age_ms: 20, ...extra };
}

function context({ preview = frame(92, 100), sampled_at = 1000, epoch = 7, capture, ...rest } = {}) {
  return {
    session_id: session,
    runtime: { world_epoch: epoch },
    preview,
    sampled_at,
    capture: capture ?? { fps: preview ? 20 : 0, last_error: null },
    ...rest,
  };
}

test('a same-epoch loss supersedes the last frame and exposes the capture error', () => {
  const current = context();
  const lost = context({
    preview: null,
    sampled_at: 2000,
    capture: { fps: 0, frame_age_ms: null, last_error: '目标窗口失去可见性', last_frame: { frame_id: 92, captured_at: 100 } },
  });
  const result = latestContext(current, lost);
  assert.equal(result, lost);
  assert.equal(result.preview, null);
  assert.match(result.capture.last_error, /失去可见性/);
  assert.deepEqual(result.capture.last_frame, { frame_id: 92, captured_at: 100 });
});

test('a same-epoch frame after a loss recovers the session', () => {
  const lost = context({
    preview: null,
    sampled_at: 2000,
    capture: { fps: 0, last_error: '目标窗口失去可见性', last_frame: { frame_id: 92, captured_at: 100 } },
  });
  const recovered = context({ preview: frame(93, 130), sampled_at: 3000 });
  assert.equal(latestContext(lost, recovered), recovered);
  assert.equal(latestContext(lost, recovered).preview.frame_id, 93);
});

test('a lower frame id after a legitimate capture restart is accepted when captured_at advances', () => {
  const lost = context({
    preview: null,
    sampled_at: 2000,
    capture: { fps: 0, last_error: '采集源已切换', last_frame: { frame_id: 92, captured_at: 100 } },
  });
  const restarted = context({ preview: frame(5, 130), sampled_at: 3000, capture: { fps: 18 } });
  const result = latestContext(lost, restarted);
  assert.equal(result, restarted);
  assert.equal(result.preview.frame_id, 5);
});

test('older samples and older frame identities never replace a current frame', () => {
  const current = context();
  const olderSample = context({ preview: frame(93, 130), sampled_at: 900 });
  assert.equal(latestContext(current, olderSample), current);
  const olderCapture = context({ preview: frame(95, 99), sampled_at: 2000 });
  assert.equal(latestContext(current, olderCapture), current);
  const sameCapture = context({ preview: frame(91, 100), sampled_at: 2000 });
  assert.equal(latestContext(current, sameCapture), current);
  assert.equal(latestContext(current, context({ preview: null, sampled_at: 900 })), current);
});

test('an old frame cannot reappear after a loss, but legacy contexts without timestamps still recover', () => {
  const lost = context({
    preview: null,
    sampled_at: 2000,
    capture: { fps: 0, last_error: '采集中断', last_frame: { frame_id: 92, captured_at: 100 } },
  });
  const stale = context({ preview: frame(92, 100), sampled_at: 1900, capture: { fps: 20 } });
  assert.equal(latestContext(lost, stale), lost);
  const staleWithoutSample = { session_id: session, runtime: { world_epoch: 7 }, preview: frame(92, 100) };
  assert.equal(latestContext(lost, staleWithoutSample), lost);
  const legacyRecovery = { runtime: { world_epoch: 7 }, preview: frame(93) };
  assert.equal(latestContext(lost, legacyRecovery), legacyRecovery);
});

test('sessions and epochs remain isolated', () => {
  const current = context();
  const otherSession = { ...context({ preview: frame(99, 130), sampled_at: 3000 }), session_id: 'ab'.repeat(16) };
  assert.equal(latestContext(current, otherSession), current);
  const newerEpoch = context({ preview: null, epoch: 8, sampled_at: 2000, capture: { fps: 0, last_error: '新世界' } });
  assert.equal(latestContext(current, newerEpoch), newerEpoch);
  const olderEpoch = context({ preview: frame(99, 130), epoch: 6, sampled_at: 3000 });
  assert.equal(latestContext(current, olderEpoch), current);
  assert.equal(latestContext(current, undefined), current);
  assert.equal(latestContext(current, null), current);
});

test('a partial context without a preview field does not erase an existing frame', () => {
  const current = context();
  const partial = { session_id: session, runtime: { world_epoch: 7 }, sampled_at: 2000, capture: { fps: 20 } };
  assert.equal(latestContext(current, partial), current);
  const empty = context({ preview: null, sampled_at: 2000 });
  assert.equal(latestContext(current, empty).preview, null);
});

test('outbound image budget covers the entire history and latest preview', () => {
  const image = (data) => Object.freeze({ type: 'image', data, mimeType: 'image/jpeg' });
  const text = (value) => Object.freeze({ type: 'text', text: value });
  const user = (content) => Object.freeze({ role: 'user', content: Object.freeze(content) });
  const coordinates = text('{"target":{"x":0.35,"y":0.8},"frame_id":92}');
  const receipt = Object.freeze({ role: 'toolResult', toolCallId: 'click',
    content: Object.freeze([image('before-click'), coordinates, image('after-click')]) });
  const assistant = Object.freeze({ role: 'assistant', content: [text('Inspect the result')] });
  const history = Object.freeze([user([text('Open settings'), image('initial')]), receipt, assistant,
    user([text('Latest game status'), image('preview')])]);

  const outbound = pruneScreenshots(history);
  assert.deepEqual(outbound[0].content, [history[0].content[0]]);
  assert.deepEqual(outbound[1], { ...receipt, content: [coordinates, receipt.content[2]] });
  assert.equal(outbound[2], assistant);
  assert.equal(outbound[3], history[3]);
  assert.deepEqual(receipt.content.map(({ type }) => type), ['image', 'text', 'image']);

  const historical = pruneScreenshots(history.slice(0, -1));
  assert.equal(historical[1], receipt);
  const textOnly = pruneScreenshots(history, 0);
  assert.deepEqual(textOnly[1].content, [coordinates]);
  assert.deepEqual(textOnly[3].content, [history[3].content[0]]);
  assert.equal(textOnly.flatMap(({ content }) => content).some(({ type }) => type === 'image'), false);
});
