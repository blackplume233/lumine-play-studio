import { createHash, randomUUID } from 'node:crypto';
import { mkdir, open, readdir, rename, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { validateSemanticActions } from './semantic-actions.mjs';

const MAX_MANIFEST_SIZE = 256 * 1024;
const IDENTIFIER = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const VERSION = /^[0-9]+\.[0-9]+\.[0-9]+$/;
const EXECUTABLE = /^[^/\\:\x00-\x1f]+\.exe$/i;
const STEAM_ID = /^[1-9][0-9]{0,9}$/;
const PLAYNITE_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const CONTEXT_FIELDS = ['cursor_unlock', 'text_input', 'semantic_bindings', 'safety_fences',
  'timing_hints', 'input_backend', 'background_policy'];
const TIMING_FIELDS = new Set(['settle_ms', 'pre_hover_ms', 'click_hold_ms', 'post_action_settle_ms']);
const NAMED_KEYS = new Set([
  'esc', 'backspace', 'tab', 'enter', 'ctrl', 'shift', 'shiftright', 'multiply', 'alt', 'space',
  'capslock', 'numlock', 'scrolllock', 'subtract', 'add', 'decimal', 'pause', 'numpadenter',
  'ctrlright', 'divide', 'printscreen', 'altright', 'home', 'up', 'pageup', 'left', 'right', 'end',
  'down', 'pagedown', 'insert', 'delete', 'win', 'winright', 'apps',
  'escape', 'return', 'del', 'ctrlleft', 'lctrl', 'rctrl', 'shiftleft', 'lshift', 'rshift',
  'altleft', 'lalt', 'ralt', 'winleft', 'prntscrn', 'prtsc', 'prtscr',
]);

function strip(value) {
  return value.replace(/^[\p{White_Space}\x1c-\x1f]+|[\p{White_Space}\x1c-\x1f]+$/gu, '');
}

export function normalizeKey(value) {
  const key = typeof value === 'string' ? strip(value).toLowerCase() : '';
  if (NAMED_KEYS.has(key) || /^(?:[a-z0-9;='`\\,./\[\]-]|f(?:[1-9]|1[0-2])|numpad[0-9])$/.test(key)) return key;
  throw new Error('按键不受支持');
}

export function normalizeIntent(value) {
  if (typeof value !== 'string') throw new Error('intent 必须是非空文本');
  const name = strip(value).toLowerCase().replace(/[\p{White_Space}\x1c-\x1f-]+/gu, '_');
  if (!/^[a-z][a-z0-9_]{0,63}$/.test(name)) throw new Error('intent 格式无效');
  return name;
}

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function checkObject(value, fields, name) {
  if (!isObject(value)) throw new Error(`${name} 必须是对象`);
  const unknown = Object.keys(value).filter((key) => !fields.includes(key)).sort();
  if (unknown.length) throw new Error(`${name} 包含未知字段：${unknown.join(', ')}`);
  return value;
}

function section(raw, name, defaults) {
  if (!Object.hasOwn(raw, name)) return defaults;
  return { ...defaults, ...checkObject(raw[name], Object.keys(defaults), `game_context.${name}`) };
}

function option(value, choices, name) {
  if (!choices.includes(value)) throw new Error(`game_context.${name} 的值无效`);
  return value;
}

function timing(value, name, fractional) {
  if (fractional || !Number.isInteger(value) || value < 0 || value > 1000) {
    throw new Error(`game_context.${name} 必须是 0–1000 的整数`);
  }
}

function list(value, normalize, name) {
  if (!Array.isArray(value)) throw new Error(`game_context.${name} 必须是数组`);
  try { return value.map(normalize); }
  catch (error) { throw new Error(`game_context.${name}：${error.message}`); }
}

function gameContext(value, hasFractionalToken) {
  const raw = checkObject(value, CONTEXT_FIELDS, 'game_context');
  const cursor = section(raw, 'cursor_unlock', { mode: 'none', key: null, settle_ms: 70 });
  if (option(cursor.mode, ['none', 'hold', 'toggle'], 'cursor_unlock.mode') === 'none') {
    if (cursor.key !== null) throw new Error('cursor_unlock.mode 为 none 时 key 必须为空');
  } else {
    cursor.key = normalizeKey(cursor.key);
  }
  timing(cursor.settle_ms, 'cursor_unlock.settle_ms', hasFractionalToken(raw.cursor_unlock, 'settle_ms'));

  const text = section(raw, 'text_input', { mode: 'auto', clear_chord: ['ctrl', 'a'] });
  option(text.mode, ['auto', 'unicode', 'clipboard_paste'], 'text_input.mode');
  text.clear_chord = list(text.clear_chord, normalizeKey, 'text_input.clear_chord');
  if (text.clear_chord.length > 4 || new Set(text.clear_chord).size !== text.clear_chord.length) {
    throw new Error('text_input.clear_chord 最多允许四个不同的按键');
  }

  const bindings = section(raw, 'semantic_bindings', {
    dialogue_advance_keys: ['space'], choice_keys: [], confirm_keys: ['enter'], cancel_keys: ['esc'],
  });
  for (const [name, keys] of Object.entries(bindings)) {
    bindings[name] = list(keys, normalizeKey, `semantic_bindings.${name}`);
  }
  const fences = section(raw, 'safety_fences', {
    forbidden_intents: ['login', 'payment', 'purchase', 'delete_account', 'reset_settings'],
  });
  fences.forbidden_intents = list(fences.forbidden_intents, normalizeIntent, 'safety_fences.forbidden_intents');

  const timings = section(raw, 'timing_hints', { pre_hover_ms: 60, click_hold_ms: 60, post_action_settle_ms: 180 });
  for (const [name, value] of Object.entries(timings)) {
    timing(value, `timing_hints.${name}`, hasFractionalToken(raw.timing_hints, name));
  }
  const backend = option(Object.hasOwn(raw, 'input_backend') ? raw.input_backend : 'sendinput',
    ['sendinput', 'post_message', 'vigembus', 'child_session', 'gpu_p_proxy'], 'input_backend');
  const policy = option(Object.hasOwn(raw, 'background_policy') ? raw.background_policy : 'foreground',
    ['foreground', 'action_ladder', 'isolated_session'], 'background_policy');
  return { cursor_unlock: cursor, text_input: text, semantic_bindings: bindings, safety_fences: fences,
    timing_hints: timings, input_backend: backend, background_policy: policy };
}

function text(value, field) {
  if (typeof value !== 'string' || !strip(value)) throw new Error(`${field} 必须是非空文本`);
  return value;
}

function normalizeLumineProfile(value) {
  const name = 'lumine_profile';
  const raw = checkObject(value, ['language', 'game_name', 'control_groups', 'gameplay_tips', 'safety_rules'], name);
  const result = {};
  const entries = (items, field, parse) => {
    if (!Array.isArray(items)) throw new Error(`${field} 必须是数组`);
    return items.map(parse);
  };
  const lines = (items, field) => entries(items, field, (entry) => text(entry, field).trim());
  if (Object.hasOwn(raw, 'language')) {
    if (!['zh', 'en'].includes(raw.language)) throw new Error(`${name}.language 必须是 zh 或 en`);
    result.language = raw.language;
  }
  if (Object.hasOwn(raw, 'game_name')) result.game_name = text(raw.game_name, `${name}.game_name`).trim();
  if (Object.hasOwn(raw, 'control_groups')) {
    const field = `${name}.control_groups`;
    result.control_groups = entries(raw.control_groups, field, (item) => {
      const { label, controls } = checkObject(item, ['label', 'controls'], field);
      const keys = lines(controls, `${field}.controls`);
      if (!keys.length) throw new Error(`${field}.controls 不能为空`);
      return { label: text(label, `${field}.label`).trim(), controls: keys };
    });
  }
  for (const field of ['gameplay_tips', 'safety_rules']) {
    if (Object.hasOwn(raw, field)) result[field] = lines(raw[field], `${name}.${field}`);
  }
  return result;
}

function normalizePlaybook(value) {
  const raw = checkObject(value, ['shortcuts', 'flows'], 'playbook');
  const entries = (items, name, parse) => {
    if (!Array.isArray(items) || items.length > 16) throw new Error(`playbook.${name} 最多支持 16 项`);
    return items.map(parse);
  };
  const short = (value, name) => {
    const result = text(value, name).trim();
    if (result.length > 240) throw new Error(`${name} 最多支持 240 个字符`);
    return result;
  };
  return {
    shortcuts: entries(raw.shortcuts, 'shortcuts', (item) => {
      const { action, keys } = checkObject(item, ['action', 'keys'], 'playbook.shortcut');
      if (!Array.isArray(keys) || keys.length < 1 || keys.length > 4) throw new Error('playbook.shortcut.keys 需要 1–4 个值');
      return { action: short(action, 'action'), keys: keys.map(normalizeKey) };
    }),
    flows: entries(raw.flows, 'flows', (item) => {
      const { goal, steps, verify } = checkObject(item, ['goal', 'steps', 'verify'], 'playbook.flow');
      if (!Array.isArray(steps) || steps.length < 1 || steps.length > 8) throw new Error('playbook.flow.steps 需要 1–8 步');
      return { goal: short(goal, 'goal'), steps: steps.map((step) => short(step, 'step')), verify: short(verify, 'verify') };
    }),
  };
}

function matching(value, pattern, field) {
  if (!pattern.test(text(value, field))) throw new Error(`${field} 格式无效`);
  return value;
}

function decodeManifest(bytes) {
  const first = bytes[0];
  const second = bytes[1];
  if (bytes.length >= 4) {
    const littleEndian = (first === 0xff && second === 0xfe && bytes[2] === 0 && bytes[3] === 0)
      || (first !== 0 && second === 0 && bytes[2] === 0 && bytes[3] === 0);
    const bigEndian = first === 0 && second === 0;
    if (littleEndian || bigEndian) {
      const bom = first === 0xff || (bigEndian && bytes[2] === 0xfe && bytes[3] === 0xff);
      let decoded = '';
      for (let offset = bom ? 4 : 0; offset < bytes.length; offset += 4) {
        decoded += String.fromCodePoint(littleEndian ? bytes.readUInt32LE(offset) : bytes.readUInt32BE(offset));
      }
      return decoded;
    }
  }
  let encoding = 'utf-8';
  if ((first === 0xff && second === 0xfe) || second === 0) encoding = 'utf-16le';
  else if ((first === 0xfe && second === 0xff) || first === 0) encoding = 'utf-16be';
  return new TextDecoder(encoding, { fatal: true }).decode(bytes);
}

function digest(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

async function readManifest(path) {
  const file = await open(path, 'r');
  try {
    const bytes = Buffer.alloc(MAX_MANIFEST_SIZE + 1);
    let size = 0;
    while (size < bytes.length) {
      const { bytesRead } = await file.read(bytes, size, bytes.length - size, null);
      if (bytesRead === 0) break;
      size += bytesRead;
    }
    return bytes.subarray(0, size);
  } finally {
    await file.close();
  }
}

async function loadExtension(path) {
  const raw = await readManifest(path);
  if (raw.length > MAX_MANIFEST_SIZE) throw new Error('扩展清单超过 256 KiB');
  const fractionalFields = new WeakMap();
  const data = JSON.parse(decodeManifest(raw), function (key, value, context) {
    if ((key === 'schema_version' || TIMING_FIELDS.has(key)) && Number.isInteger(value)
      && !/^-?\d+$/.test(context.source)) {
      if (!fractionalFields.has(this)) fractionalFields.set(this, new Set());
      fractionalFields.get(this).add(key);
    }
    return value;
  });
  const hasFractionalToken = (object, key) => fractionalFields.get(object)?.has(key) ?? false;
  if (!isObject(data) || data.schema_version !== 1 || hasFractionalToken(data, 'schema_version')) {
    throw new Error('不支持的扩展格式');
  }
  for (const field of ['extension_id', 'target_id']) matching(data[field], IDENTIFIER, field);
  matching(data.version, VERSION, 'version');
  text(data.label, 'label');
  if (!Array.isArray(data.profiles) || !data.profiles.length) throw new Error('至少需要一个游戏预设');
  const seen = new Set();
  for (const profile of data.profiles) {
    if (!isObject(profile)) throw new Error('预设必须是对象');
    const id = matching(profile.profile_id, IDENTIFIER, 'profile_id');
    if (seen.has(id)) throw new Error(`预设标识重复：${id}`);
    seen.add(id);
    for (const field of ['label', 'pi_prompt', 'lumine_prompt', 'controls', 'scenario']) text(profile[field], field);
    matching(profile.executable, EXECUTABLE, 'executable');
    if (Object.hasOwn(profile, 'steam_app_id')) matching(profile.steam_app_id, STEAM_ID, 'steam_app_id');
    if (Object.hasOwn(profile, 'playnite_id')) matching(profile.playnite_id, PLAYNITE_ID, 'playnite_id');
    if (Object.hasOwn(profile, 'window_title')) text(profile.window_title, 'window_title');
    profile.game_context = gameContext(Object.hasOwn(profile, 'game_context') ? profile.game_context : {}, hasFractionalToken);
    if (Object.hasOwn(profile, 'lumine_profile')) profile.lumine_profile = normalizeLumineProfile(profile.lumine_profile);
    if (Object.hasOwn(profile, 'playbook')) profile.playbook = normalizePlaybook(profile.playbook);
    if (Object.hasOwn(profile, 'semantic_actions')) {
      profile.semantic_actions = validateSemanticActions(profile.semantic_actions, normalizeKey, normalizeIntent);
    }
  }
  data.sha256 = digest(raw);
  return data;
}

export class Library {
  #imports = Promise.resolve();

  constructor(bundledPath, importedPath) {
    this.bundledPath = bundledPath;
    this.importedPath = importedPath;
  }

  async scan() {
    const enabled = new Map();
    const errors = [];
    const seen = new Set();
    for (const directory of [this.bundledPath, this.importedPath]) {
      const files = await readdir(directory).catch(() => []);
      for (const file of files.sort()) {
        const suffix = process.platform === 'win32' ? file.toLowerCase() : file;
        if (!suffix.endsWith('.json')) continue;
        try {
          const extension = await loadExtension(join(directory, file));
          const { extension_id: id, version, target_id: target } = extension;
          const fingerprint = `${id}:${version}`;
          if (seen.has(fingerprint) || file !== `${id}.json`) {
            throw new Error('扩展版本冲突或文件名与标识不匹配');
          }
          if (enabled.has(id) && enabled.get(id).target_id !== target) {
            throw new Error('同一扩展不能更改目标标识');
          }
          seen.add(fingerprint);
          enabled.set(id, extension);
        } catch (error) {
          errors.push({ file, error: error.message });
        }
      }
    }
    return { extensions: [...enabled.values()], errors };
  }

  importFile(source) {
    const pending = this.#imports.then(() => this.#import(source));
    this.#imports = pending.catch(() => {});
    return pending;
  }

  async #import(source) {
    const extension = await loadExtension(source);
    const { extensions } = await this.scan();
    const current = extensions.find((item) => item.extension_id === extension.extension_id);
    if (current) {
      if (current.target_id !== extension.target_id) throw new Error('同一扩展不能更改目标标识');
      if (current.version === extension.version) {
        if (current.sha256 === extension.sha256) return current;
        throw new Error('该版本已存在，修改内容后需提升版本');
      }
    }
    const payload = await readManifest(source);
    if (digest(payload) !== extension.sha256) throw new Error('清单在导入期间变化，请重新选择文件');
    await mkdir(this.importedPath, { recursive: true });
    const temporary = join(this.importedPath, `${randomUUID()}.tmp`);
    const handle = await open(temporary, 'wx');
    try {
      try { await handle.writeFile(payload); }
      finally { await handle.close(); }
      await rename(temporary, join(this.importedPath, `${extension.extension_id}.json`));
    } finally {
      await unlink(temporary).catch((error) => { if (error.code !== 'ENOENT') throw error; });
    }
    return extension;
  }

  async resolve({ extension_id, profile_id }) {
    const { extensions } = await this.scan();
    const extension = extensions.find((item) => item.extension_id === extension_id);
    const profile = extension?.profiles.find((item) => item.profile_id === profile_id);
    if (!profile) throw new Error('找不到游戏预设');
    return { extension, profile };
  }
}
