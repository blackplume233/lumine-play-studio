const START = '<|action_start|>';
const SEPARATOR = '<|action_sep|>';
const END = '<|action_end|>';
export const ACTION_FPS = 30;
export const NUM_CHUNK = 6;

const KEY_NAMES = new Map(Object.entries({
  lb: 'LMB', rb: 'RMB', mb: 'MMB',
  zero: '0', one: '1', two: '2', three: '3', four: '4', five: '5',
  six: '6', seven: '7', eight: '8', nine: '9',
  caps: 'capslock', escape: 'esc', lalt: 'alt', lctrl: 'ctrl', lshift: 'shift',
  ralt: 'altright', rctrl: 'ctrlright', rshift: 'shiftright',
}));
for (const key of [...KEY_NAMES.values(), ...'abcdefghijklmnopqrstuvwxyz;=,-./`[\\]\'',
  ...Array.from({ length: 12 }, (_, i) => `f${i + 1}`),
  'space', 'tab', 'backspace', 'enter', 'printscreen', 'insert', 'delete',
  'pageup', 'pagedown', 'end', 'home', 'left', 'up', 'right', 'down']) {
  KEY_NAMES.set(key.toLowerCase(), key);
}

function splitEvenly(total, count) {
  const base = Math.floor(Math.abs(total) / count);
  const remainder = Math.abs(total) % count;
  return Array.from({ length: count }, (_, i) => (base + Number(i < remainder)) * (total < 0 ? -1 : 1) || 0);
}

function mouseComponents(text) {
  const tokens = text.trim().split(/\s+/);
  if (tokens.length !== 3 || tokens.some((token) => !/^[+-]?[0-9]+$/.test(token))) {
    throw new Error('Mouse action must contain exactly three integers: dx dy wheel');
  }
  const values = tokens.map(Number);
  for (const [i, [name, limit]] of [['dx', 10_000], ['dy', 10_000], ['wheel', 120]].entries()) {
    if (Math.abs(values[i]) > limit) throw new Error(`Mouse ${name} must be between ${-limit} and ${limit}`);
  }
  return values;
}

export function parseActionOutput(raw) {
  if (typeof raw !== 'string') throw new Error('Model output must be a string');
  const start = raw.indexOf(START);
  const end = raw.indexOf(END);
  if (start < 0 || end < 0 || start !== raw.lastIndexOf(START) || end !== raw.lastIndexOf(END)) {
    throw new Error('Model output must contain exactly one complete action block');
  }
  if (end < start || raw.slice(end + END.length).trim()) {
    throw new Error(`Action block must end with ${END} and no trailing text`);
  }
  const [mouse, ...keyboards] = raw.slice(start + START.length, end).split(SEPARATOR);
  if (keyboards.length < 1 || keyboards.length > NUM_CHUNK) {
    throw new Error(`Action block must contain between 1 and ${NUM_CHUNK} keyboard slices`);
  }
  const [dx, dy, wheel] = mouseComponents(mouse);
  if (dx === 9999 && dy >= 5001 && dy <= 5999) {
    throw new Error('Legacy semantic UI instructions are not part of the motor protocol');
  }
  const horizontal = splitEvenly(dx, NUM_CHUNK);
  const vertical = splitEvenly(dy, NUM_CHUNK);
  const scroll = splitEvenly(wheel, keyboards.length);
  const actions = horizontal.map((x, i) => {
    const keys = (keyboards[i]?.trim().match(/\S+/g) ?? []).map((name) => {
      const canonical = KEY_NAMES.get(name.toLowerCase());
      if (canonical === undefined) throw new Error(`Unsupported action key: ${JSON.stringify(name)}`);
      return canonical;
    });
    return [[x, vertical[i], scroll[i] ?? 0], keys];
  });
  let thought = raw.slice(0, start).replace(/<think>.*?<\/think>/gs, '');
  const unfinished = thought.lastIndexOf('<think>');
  if (unfinished >= 0) thought = thought.slice(0, unfinished);
  thought = thought.replace(/<\/think>|<\|im_start\|>|<\|thought_start\|>|<\|thought_end\|>/g, '').trim();
  return { thought, actions };
}

export function parseCerebellumSignal(thought) {
  if (typeof thought !== 'string') return null;
  const text = thought.trim();
  if (!text) return null;
  const fail = text.match(/^(?:\[\s*(?:FAIL|失败)\s*\]|(?:FAIL|失败)\s*[:：])\s*(.*)$/is);
  if (fail) return { kind: 'goal_failed', message: (fail[1] || text).trim().slice(0, 500) };
  const help = text.match(/^(?:\[\s*(?:HELP|求助)\s*\]|(?:HELP|求助)\s*[:：])\s*(.*)$/is);
  if (help) return { kind: 'help_request', message: (help[1] || text).trim().slice(0, 500) };
  const done = text.match(/^(?:\[\s*(?:DONE|已完成)\s*\]|(?:DONE|已完成)\s*[:：])\s*(.*)$/is);
  if (done) return { kind: 'goal_done', message: (done[1] || text).trim().slice(0, 500) };
  return null;
}
