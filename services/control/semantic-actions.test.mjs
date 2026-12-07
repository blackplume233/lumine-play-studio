import assert from 'node:assert/strict';
import test from 'node:test';
import { readFile } from 'node:fs/promises';
import { normalizeIntent, normalizeKey } from './profiles.mjs';
import { decomposeSemanticAction, resolveSemanticActions, semanticActionCatalog, validateSemanticActions } from './semantic-actions.mjs';

test('auto-derives universal semantic actions from generic semantic_bindings', () => {
  const profile = {
    game_context: {
      semantic_bindings: {
        dialogue_advance_keys: ['space'],
        choice_keys: ['1', '2'],
        confirm_keys: ['enter'],
        cancel_keys: ['esc'],
      },
    },
  };
  const catalog = resolveSemanticActions(profile);
  assert.deepEqual(Object.keys(catalog).sort(), ['advance_dialogue', 'cancel', 'confirm', 'select_choice']);
  const dialogue = decomposeSemanticAction(profile, { action: 'advance_dialogue', repeat: 3, expected_epoch: 12 });
  assert.equal(dialogue.operation, 'ui_sequence');
  assert.equal(dialogue.args.stop_on_epoch_change, true);
  assert.deepEqual(dialogue.args.steps, [
    { type: 'tap', key: 'space', intent: 'advance_dialogue' },
    { type: 'wait', duration_ms: 140 },
    { type: 'tap', key: 'space', intent: 'advance_dialogue' },
    { type: 'wait', duration_ms: 140 },
    { type: 'tap', key: 'space', intent: 'advance_dialogue' },
  ]);
  assert.equal(dialogue.decomposed.strategy, 'dialogue_burst');
  assert.equal(dialogue.decomposed.step_count, 5);
});

test('validates custom semantic_actions and decomposes tap, choice, and sequence actions', () => {
  const actions = validateSemanticActions({
    open_footprints: { description: '打开足迹', key: 'L', intent: 'Open Footprints' },
    sprint_jump: {
      description: '冲刺起跳',
      kind: 'sequence',
      steps: [{ type: 'hold', keys: ['shift', 'w'], duration_ms: 300 }, { type: 'tap', key: 'space' }],
    },
  }, normalizeKey, normalizeIntent);
  const profile = {
    game_context: { semantic_bindings: { choice_keys: ['1', '2'], confirm_keys: ['f'], cancel_keys: ['esc'] } },
    semantic_actions: actions,
  };
  const footprints = decomposeSemanticAction(profile, { action: 'open_footprints', expected_epoch: 5 });
  assert.equal(footprints.operation, 'ui_tap_key');
  assert.deepEqual(footprints.args, { key: 'l', intent: 'open_footprints', expected_epoch: 5 });
  const combo = decomposeSemanticAction(profile, { action: 'sprint_jump', expected_epoch: 5 });
  assert.equal(combo.operation, 'ui_sequence');
  assert.equal(combo.args.steps.length, 2);
  const pick = decomposeSemanticAction(profile, { action: 'select_choice', choice: 2, expected_epoch: 5 });
  assert.equal(pick.operation, 'ui_tap_key');
  assert.deepEqual(pick.args, { choice: 2, intent: 'select_choice', expected_epoch: 5 });
});

test('bundled petit-planet preset exposes valid semantic_actions and catalog', async () => {
  const manifest = JSON.parse(await readFile(new URL('../../extensions/petit-planet.json', import.meta.url), 'utf8'));
  const profile = manifest.profiles[0];
  const catalog = semanticActionCatalog(profile);
  const names = new Set(catalog.map(({ action }) => action));
  for (const required of ['open_footprints', 'open_bag', 'interact', 'advance_dialogue', 'cancel', 'confirm', 'select_choice']) {
    assert.ok(names.has(required), `missing semantic action ${required}`);
  }
  const openBag = decomposeSemanticAction(profile, { action: 'open_bag', expected_epoch: 9 });
  assert.equal(openBag.operation, 'ui_tap_key');
  assert.equal(openBag.args.key, 'e');
  const batched = decomposeSemanticAction(profile, { actions: [{ action: 'cancel' }, { action: 'open_footprints' }], interval_ms: 90, expected_epoch: 9 });
  assert.equal(batched.operation, 'ui_sequence');
  assert.equal(batched.args.expected_epoch, 9);
  assert.equal(batched.args.stop_on_epoch_change, false);
  assert.deepEqual(batched.args.steps, [
    { type: 'tap', key: 'esc', intent: 'close_panel' },
    { type: 'wait', duration_ms: 90 },
    { type: 'tap', key: 'l', intent: 'open_footprints' },
  ]);
  assert.throws(() => decomposeSemanticAction(profile, { action: 'unknown_action', expected_epoch: 9 }), /未知语义动作/);
});
