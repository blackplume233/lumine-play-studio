import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { Library } from './profiles.mjs';

const preset = { extension_id: 'constructor', profile_id: 'default' };

function manifest() {
  return {
    schema_version: 1, extension_id: preset.extension_id, target_id: 'demo', version: '1.0.0', label: 'Demo',
    profiles: [{ profile_id: preset.profile_id, label: 'Default', executable: 'Game.EXE',
      pi_prompt: 'Plan', lumine_prompt: 'Play', controls: 'WASD', scenario: 'Explore' }],
  };
}

async function setup(t) {
  const root = await mkdtemp(join(tmpdir(), 'lumine-profiles-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const bundled = join(root, 'bundled');
  const imported = join(root, 'imported');
  await mkdir(bundled);
  return { root, bundled, imported, library: new Library(bundled, imported) };
}

const checksum = (data) => createHash('sha256').update(data).digest('hex');

test('resolves the imported manifest and preserves its original bytes and digest', async (t) => {
  const { root, bundled, imported, library } = await setup(t);
  const base = manifest();
  await writeFile(join(bundled, 'constructor.json'), JSON.stringify(base));
  base.version = '1.1.0';
  base.profiles[0].game_context = {
    cursor_unlock: { mode: 'hold', key: ' LAlt ' },
    safety_fences: { forbidden_intents: ['Reset Settings', 'Make-Purchase'] },
  };
  const source = join(root, 'picked.json');
  const raw = Buffer.from(`\ufeff${JSON.stringify(base)}\r\n`, 'utf16le');
  await writeFile(source, raw);
  const installed = await library.importFile(source);
  assert.equal(installed.sha256, checksum(raw));
  assert.deepEqual(await library.importFile(source), installed);
  assert.deepEqual(await readFile(join(imported, 'constructor.json')), raw);
  const { extension, profile } = await library.resolve(preset);
  assert.equal(extension.version, '1.1.0');
  assert.deepEqual(profile.game_context.cursor_unlock, { mode: 'hold', key: 'lalt', settle_ms: 70 });
  assert.deepEqual(profile.game_context.safety_fences.forbidden_intents, ['reset_settings', 'make_purchase']);
  assert.equal(profile.game_context.input_backend, 'sendinput');
});

test('preserves the winning import when a concurrent import conflicts', async (t) => {
  const { root, library } = await setup(t);
  const first = join(root, 'first.json');
  const second = join(root, 'second.json');
  await writeFile(first, JSON.stringify(manifest()));
  await writeFile(second, JSON.stringify({ ...manifest(), label: 'Conflicting' }));
  const [winner, conflict] = await Promise.allSettled([library.importFile(first), library.importFile(second)]);
  assert.equal(winner.status, 'fulfilled');
  assert.equal(conflict.status, 'rejected');
  assert.match(conflict.reason.message, /该版本已存在/);
  assert.equal((await library.resolve(preset)).extension.label, 'Demo');
});

test('reports invalid manifest names, non-integer schema tokens, and invalid keys', async (t) => {
  const { bundled, library } = await setup(t);
  const base = JSON.stringify(manifest());
  await writeFile(join(bundled, 'mismatch.json'), base);
  await writeFile(join(bundled, 'constructor.json'), base.replace('"schema_version":1', '"schema_version":1.0'));
  const badContext = manifest();
  badContext.extension_id = 'gamepad';
  badContext.profiles[0].game_context = { semantic_bindings: { confirm_keys: ['gamepad_a'] } };
  await writeFile(join(bundled, 'gamepad.json'), JSON.stringify(badContext));
  const report = await library.scan();
  assert.deepEqual(report.extensions, []);
  assert.deepEqual(report.errors.map(({ file }) => file), ['constructor.json', 'gamepad.json', 'mismatch.json']);
  assert.match(report.errors[0].error, /不支持的扩展格式/);
  assert.match(report.errors[1].error, /按键不受支持/);
  assert.match(report.errors[2].error, /文件名与标识不匹配/);
});

test('loads optional Lumine profiles and rejects invalid prompt fields before replacing a preset', async (t) => {
  const { root, bundled, library } = await setup(t);
  const base = manifest();
  await writeFile(join(bundled, 'constructor.json'), JSON.stringify(base));
  assert.equal((await library.resolve(preset)).profile.lumine_profile, undefined);
  const source = join(root, 'candidate.json');
  base.version = '1.1.0';
  const profile = { language: 'en', game_name: ' Track Day ',
    control_groups: [{ label: ' Steering ', controls: [' Use arrows '] }],
    gameplay_tips: [' Read signs '], safety_rules: [' Never reset '],
  };
  for (const [invalid, error] of [
    [null, /lumine_profile 必须是对象/],
    [{ ...profile, language: 'ja' }, /lumine_profile.language/],
    [{ ...profile, extra: true }, /未知字段/],
    [{ ...profile, control_groups: [{ label: 'Driving', controls: [] }] }, /control_groups.controls/],
    [{ ...profile, gameplay_tips: ['   '] }, /gameplay_tips/],
    [{ ...profile, safety_rules: 'Never reset' }, /safety_rules/],
  ]) {
    base.profiles[0].lumine_profile = invalid;
    await writeFile(source, JSON.stringify(base));
    await assert.rejects(library.importFile(source), error);
    assert.equal((await library.resolve(preset)).extension.version, '1.0.0');
  }
  base.profiles[0].lumine_profile = profile;
  await writeFile(source, JSON.stringify(base));
  await library.importFile(source);
  assert.deepEqual((await library.resolve(preset)).profile.lumine_profile, {
    language: 'en', game_name: 'Track Day', control_groups: [{ label: 'Steering', controls: ['Use arrows'] }],
    gameplay_tips: ['Read signs'], safety_rules: ['Never reset'],
  });
});
