import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { MemoryStore } from './memory-store.mjs';

test('game memory merges repeated observations and survives reopening within its game', async (t) => {
  const dataDir = await mkdtemp(join(tmpdir(), 'lumine-memory-'));
  t.after(() => rm(dataDir, { recursive: true, force: true }));
  const options = { extensionId: 'test-game', dataDir };
  const first = new MemoryStore(options);
  first.save({ topic: 'Brass key', kind: 'playbook', content: 'Check the table.', tags: ['table'] });
  first.save({ topic: 'Brass key', kind: 'playbook', content: 'Check under the book.', tags: ['book'] });

  const reopened = new MemoryStore(options);
  const [entry] = reopened.recall({ query: 'under', kind: 'playbook' });
  assert.equal(entry.content.trim(), 'Check under the book.');
  assert.equal(entry.verified_count, 2);
  assert.deepEqual(entry.tags, ['table', 'book']);
  assert.deepEqual(reopened.recall({ query: 'under', kind: 'lesson' }), []);
  assert.deepEqual(new MemoryStore({ ...options, extensionId: 'different-game' }).recall(), []);
  assert.match(reopened.formatPromptHighlights(), /Brass key: Check under the book/);
  assert.equal(reopened.formatPromptHighlights({ maxChars: 20 }), '');
});

test('goal guidance selects the most specific matching verified playbook tag', () => {
  const store = new MemoryStore({ extensionId: 'test-game', dataDir: null });
  store.save({ topic: '手机', kind: 'playbook', content: '户外按 Esc。', tags: ['phone'] });
  store.save({ topic: '星订单', kind: 'playbook', content: '选第三行第二格。', tags: ['星订单'] });
  store.save({ topic: '外卖订单', kind: 'mechanic', content: '先看报酬。', tags: ['外卖订单'] });
  assert.equal(store.guidanceFor('打开星订单页面并读取报酬'), '选第三行第二格。');
  assert.equal(store.guidanceFor('Open the phone.'), '户外按 Esc。');
  assert.equal(store.guidanceFor('Look at the telephone.'), undefined);
  assert.equal(store.guidanceFor('查看外卖订单报酬'), undefined);
});
