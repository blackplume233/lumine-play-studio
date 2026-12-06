import assert from 'node:assert/strict';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { compileLuminePrompt } from './lumine-prompt.mjs';
import { Library } from './profiles.mjs';

test('compiles the installed Petit Planet profile and active objective into the reasoning system prompt', async () => {
  const library = new Library(fileURLToPath(new URL('../../extensions/', import.meta.url)));
  const preset = await library.resolve({ extension_id: 'petit-planet', profile_id: 'pc-cn' });
  const prompt = compileLuminePrompt({ ...preset, instruction: '打开「络米足迹」，面板出现即停。', historyRounds: 9 });
  assert.equal(preset.extension.version, '1.6.0');
  assert.match(prompt, /\*\*当前进行的游戏\*\*\n星布谷地（Petit Planet）/);
  assert.match(prompt, /打开地图: m/);
  assert.match(prompt, /按住 alt 显示鼠标。/);
  assert.match(prompt, /黄色十字和黑环/);
  assert.match(prompt, /\*\*运行模式\*\*\nAdaptive Thinking\n\n\*\*总体目标\*\*\n打开「络米足迹」，面板出现即停。\n\n\*\*历史思考\*\*\n下面依次提供最多 9 轮/);
  assert.doesNotMatch(prompt, /<instruction>|<history_rounds>|9999|用户消息给出/);
});

test('compiles English Instant and adaptive modes for an unrelated game', () => {
  const profile = {
    label: 'Keyboard preset', controls: 'Arrow keys to switch lanes', lumine_prompt: 'Stay in your lane.',
    lumine_profile: { language: 'en', control_groups: [{ label: 'Driving', controls: ['Up to accelerate'] }],
      gameplay_tips: ['Read the track signs.'], safety_rules: ['Avoid other cars.'] },
  };
  const fields = { profile, extension: { label: 'Track Day' }, instruction: 'Drive to the finish sign $&' };
  const instant = compileLuminePrompt({ ...fields, mode: 'instant' });
  assert.match(instant, /\*\*Current game\*\*\nTrack Day\nProfile: Keyboard preset/);
  assert.match(instant, /\*\*Game controls\*\*\nArrow keys to switch lanes\nDriving\n- Up to accelerate/);
  assert.match(instant, /Stay in your lane\.\n- Read the track signs\./);
  assert.match(instant, /\*\*Safety rules\*\*\n- Avoid other cars\./);
  assert.ok(instant.endsWith('Instant\n\n**Current objective**\nDrive to the finish sign $&'));
  assert.doesNotMatch(instant, /\*\*Reasoning history\*\*/);
  assert.match(compileLuminePrompt({ ...fields, historyRounds: 0 }), /Reasoning history\*\*\nUp to 0 previous/);
});

test('retains the game name and legacy prompt for an extension without lumine_profile', async () => {
  const library = new Library(fileURLToPath(new URL('../../extensions/', import.meta.url)));
  const { extensions, errors } = await library.scan();
  assert.deepEqual(errors, []);
  for (const id of ['samsara-room', 'azur-promilia']) {
    const extension = extensions.find(({ extension_id }) => extension_id === id);
    const [profile] = extension.profiles;
    assert.equal(profile.lumine_profile, undefined);
    const prompt = compileLuminePrompt({ extension, profile, instruction: 'Check the scene' });
    assert.ok(prompt.includes(extension.label));
    assert.ok(prompt.includes(profile.lumine_prompt));
    assert.match(prompt, /\*\*总体目标\*\*\nCheck the scene/);
  }
});
