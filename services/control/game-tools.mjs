const sessionId = {
  type: 'string', pattern: '^[a-fA-F0-9]{32}$',
  description: '会话标识，省略时使用当前附加会话',
};
const instruction = { type: 'string', minLength: 1, maxLength: 2000, description: '可通过游戏画面验证的连续操作目标' };
const expectedEpoch = {
  type: 'integer', minimum: 0, maximum: Number.MAX_SAFE_INTEGER,
  description: '制定动作时观察到的 runtime.world_epoch',
};
const fraction = { type: 'number', minimum: 0, maximum: 1 };
const target = {
  type: 'object', properties: { x: fraction, y: fraction }, required: ['x', 'y'],
  description: '游戏客户区内的归一化坐标，从画面左上角起算',
};
const intent = { type: 'string', minLength: 1, maxLength: 120, description: '动作的游戏语义，例如 advance_dialogue 或 select_choice' };

const holdKeys = [...'abcdefghijklmnopqrstuvwxyz0123456789', 'up', 'down', 'left', 'right',
  'space', 'shift', 'shiftright', 'ctrl', 'ctrlright', 'alt', 'altright', 'tab', 'esc', 'enter',
  'backspace', 'insert', 'delete', 'home', 'end', 'pageup', 'pagedown',
  ...Array.from({ length: 11 }, (_, index) => `f${index + 1}`)];

function gameTool(name, description, properties = {}, required = [], readOnly = false) {
  return { name, description, properties: { session_id: sessionId, ...properties }, required, readOnly };
}

const sequenceKeys = { type: 'array', items: { type: 'string', enum: holdKeys }, minItems: 1, maxItems: 4 };
const duration = { type: 'integer', minimum: 1, maximum: 3000 };
const button = { type: 'string', enum: ['left', 'right', 'middle'] };

function step(type, properties, required) {
  return { type: 'object', properties: { type: { type: 'string', enum: [type] }, ...properties },
    required: ['type', ...required], additionalProperties: false };
}

const semanticTools = [
  gameTool('perform_action', '按当前游戏预设的语义动作契约执行单个动作或串联多步语义动作（如开面板、关闭再开另一面板、交互、确认、取消、选编号或快进对白），由程序自动拆解为键鼠或单次序列。', {
    action: { type: 'string', minLength: 1, maxLength: 64, description: '单个语义动作标识，如 open_footprints、open_bag、interact、advance_dialogue、confirm、cancel、select_choice' },
    actions: {
      type: 'array', minItems: 1, maxItems: 5,
      description: '按顺序串联 1–5 个语义动作，一次调用完成（如 [{"action":"cancel"},{"action":"open_footprints"}]），避免多次往返等待',
      items: {
        type: 'object',
        properties: {
          action: { type: 'string', minLength: 1, maxLength: 64 },
          choice: { type: 'integer', minimum: 1, maximum: Number.MAX_SAFE_INTEGER },
          repeat: { type: 'integer', minimum: 1, maximum: 6 },
        },
        required: ['action'],
        additionalProperties: false,
      },
    },
    interval_ms: { type: 'integer', minimum: 50, maximum: 1000, description: '串联多步动作之间的等待毫秒数（默认 140）' },
    repeat: { type: 'integer', minimum: 1, maximum: 6, description: '对白快进时的连续推进次数（可选，默认 6）' },
    choice: { type: 'integer', minimum: 1, maximum: Number.MAX_SAFE_INTEGER, description: 'select_choice 时从 1 开始的可见选项编号' },
    target,
    expected_epoch: expectedEpoch,
  }, ['expected_epoch']),
  gameTool('ui_click', '点击画面中可见的游戏控件。受玩家授权和当前游戏状态约束。', {
    target,
    button,
    click_type: { type: 'string', enum: ['single', 'double'] },
    intent,
    expected_epoch: expectedEpoch,
  }, ['target']),
  gameTool('ui_type_text', '聚焦可见的游戏输入框并输入文字。只有用户明确给出文字时才使用。', {
    target,
    text: {
      type: 'string', minLength: 1, maxLength: 4096,
      description: '原样输入的单行文字',
    },
    clear_first: { type: 'boolean', description: '先清除输入框内容' },
    submit: { type: 'boolean', description: '输入完成后提交' },
    intent,
    expected_epoch: expectedEpoch,
  }, ['target', 'text']),
  gameTool('ui_tap_key', '按一次游戏键位或使用预设的对话、选项、确认与取消键位。', {
    key: { type: 'string', minLength: 1, maxLength: 40, description: '单个游戏键位，省略时使用语义绑定' },
    choice: { type: 'integer', minimum: 1, maximum: Number.MAX_SAFE_INTEGER, description: '从 1 开始的可见选项编号' },
    target,
    intent,
    expected_epoch: expectedEpoch,
  }),
  gameTool('ui_hold_keys', '按当前画面一次性持续按住游戏键或组合键，到时自动松开。例如沿开阔方向按住 W 1200 毫秒。完成后观察实际变化。', {
    keys: { ...sequenceKeys, description: '同时按住的游戏键，小写，修饰键放在前面，不可重复' },
    duration_ms: { ...duration, description: '组合键持续按下的毫秒数' },
    expected_epoch: expectedEpoch,
    intent,
  }, ['keys', 'duration_ms', 'expected_epoch']),
  gameTool('ui_sequence', '从当前观察一次执行最多 12 步确定的点击、轻按、按住与等待。界面或世界变化时优先停止并重新观察。可托管到后台并查询 task_id。', {
    steps: { type: 'array', minItems: 1, maxItems: 12, items: { oneOf: [
      step('click', { target, button, intent }, ['target']),
      step('tap', { key: { type: 'string', enum: holdKeys }, intent }, ['key']),
      step('hold', { keys: sequenceKeys, duration_ms: duration, intent }, ['keys', 'duration_ms']),
      step('wait', { duration_ms: duration }, ['duration_ms']),
    ] } },
    expected_epoch: expectedEpoch,
    stop_on_epoch_change: { type: 'boolean', default: true },
    max_duration_ms: { type: 'integer', minimum: 1, maximum: 10000, default: 8000 },
    background: { type: 'boolean', default: false },
  }, ['steps', 'expected_epoch']),
  gameTool('ui_scroll', '滚动可见游戏界面中的面板。', {
    target,
    delta: {
      type: 'integer',
      minimum: -2147483648,
      maximum: 2147483647,
      description: '非零滚轮增量，正数向上滚动，负数向下滚动',
    },
    intent,
    expected_epoch: expectedEpoch,
  }, ['delta']),
];

export const GAME_TOOLS = [
  gameTool('get_game_context', '读取当前游戏操作契约、交互模式、世界版本与连续执行状态。', {}, [], true),
  gameTool('start_motor', '委托托管时由 Lumine 2 小脑持续操作的主力工具，适合寻路、转视角、接近目标和需要连续反馈的玩法。立即返回，随后用 watch_game 等待阶段变化、用 update_goal 热更新目标。', {
    instruction,
    expected_epoch: expectedEpoch,
    thinking_mode: { type: 'string', enum: ['adaptive', 'instant'] },
  }, ['instruction']),
  gameTool('update_goal', '用观察时的世界版本更新正在运行的连续执行目标。版本过期时须重新观察并规划。', {
    instruction,
    expected_epoch: expectedEpoch,
  }, ['instruction', 'expected_epoch']),
  gameTool('pause_motor', '暂停或恢复当前常驻连续执行。', {
    paused: { type: 'boolean', default: true, description: 'true 暂停，false 恢复' },
  }),
  gameTool('stop_motor', '停止当前常驻连续执行并释放其输入。', {
    reason: { type: 'string', minLength: 1, maxLength: 500, description: '写入会话记录的停止原因' },
  }),
  ...semanticTools,
];

const definitions = new Map(GAME_TOOLS.map((definition) => [definition.name, definition]));
export const GAME_TOOL_NAMES = new Set(definitions.keys());
export const SEMANTIC_TOOLS = new Set(semanticTools.map(({ name }) => name));

function validateObject(schema, value, path) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new TypeError(`${path} 必须是对象`);
  if (schema.additionalProperties === false && Object.keys(value).some((field) => !Object.hasOwn(schema.properties, field))) {
    throw new TypeError(`${path} 包含不支持的字段`);
  }
  const result = {};
  for (const [name, property] of Object.entries(schema.properties)) {
    const field = Object.hasOwn(value, name) ? value[name] : undefined;
    const fieldPath = `${path}.${name}`;
    if (field !== undefined) result[name] = validateValue(property, field, fieldPath);
    else if (schema.required.includes(name)) throw new TypeError(`${fieldPath} 为必填参数`);
    else if (property.default !== undefined) result[name] = property.default;
  }
  return result;
}

function withinBounds(schema, value) {
  return value >= (schema.minimum ?? -Infinity) && value <= (schema.maximum ?? Infinity);
}

function validateValue(schema, value, path) {
  if (schema.oneOf) {
    const variant = schema.oneOf.find((option) => option.properties.type.enum.includes(value?.type));
    if (!variant) throw new TypeError(`${path}.type 的值无效`);
    return validateObject(variant, value, path);
  }
  switch (schema.type) {
    case 'object':
      return validateObject(schema, value, path);
    case 'array':
      if (Array.isArray(value) && value.length >= schema.minItems && value.length <= schema.maxItems) {
        return Array.from(value, (item, index) => validateValue(schema.items, item, `${path}[${index}]`));
      }
      break;
    case 'string':
      if (typeof value === 'string' && value.length >= (schema.minLength ?? 0)
        && value.length <= (schema.maxLength ?? Infinity) && (!schema.enum || schema.enum.includes(value))
        && (!schema.pattern || new RegExp(schema.pattern).test(value))) return value;
      break;
    case 'number':
    case 'integer':
      if (Number.isFinite(value) && (schema.type === 'number' || Number.isSafeInteger(value))
        && (schema.anyOf ? schema.anyOf.some((range) => withinBounds(range, value)) : withinBounds(schema, value))) return value;
      break;
    case 'boolean':
      if (typeof value === 'boolean') return value;
      break;
  }
  throw new TypeError(`${path} 的值无效`);
}

export function validateGameTool(name, args) {
  const definition = definitions.get(name);
  if (!definition) throw new TypeError('未知游戏工具');
  const validated = validateObject(definition, args, name);
  if (validated.session_id) validated.session_id = validated.session_id.toLowerCase();
  if (name === 'ui_type_text' && (!validated.text.isWellFormed() || /[\u0000-\u001f\u007f-\u009f]/u.test(validated.text))) {
    throw new TypeError(`${name}.text 包含控制字符或孤立代理项`);
  }
  for (const field of ['instruction', 'reason', 'key', 'intent', 'action']) {
    if (validated[field] === undefined) continue;
    validated[field] = validated[field].trim();
    if (!validated[field]) throw new TypeError(`${name}.${field} 不能为空`);
  }
  if (validated.action) {
    validated.action = validated.action.toLowerCase().replace(/[\s-]+/g, '_');
    if (!/^[a-z][a-z0-9_]{0,63}$/.test(validated.action)) throw new TypeError('perform_action.action 格式无效');
  }
  if (name === 'perform_action') {
    if (Boolean(validated.action) === Boolean(validated.actions)) {
      throw new TypeError('perform_action 需要且只能提供 action 或 actions 之一');
    }
    if (validated.actions) {
      for (const item of validated.actions) {
        item.action = item.action.trim().toLowerCase().replace(/[\s-]+/g, '_');
        if (!/^[a-z][a-z0-9_]{0,63}$/.test(item.action)) throw new TypeError('perform_action.actions.action 格式无效');
      }
    }
  }
  if (validated.key) validated.key = validated.key.toLowerCase();
  if (validated.intent) validated.intent = validated.intent.toLowerCase().replace(/[\s-]+/g, '_');
  if (validated.intent && !/^[a-z][a-z0-9_]{0,63}$/.test(validated.intent)) {
    throw new TypeError(`${name}.intent 需要有效的语义标识`);
  }
  if (name === 'ui_tap_key' && ((!validated.key && !validated.choice && !validated.intent)
    || (validated.key && validated.choice))) {
    throw new TypeError('ui_tap_key 需要 key、choice 或 intent，且 key 与 choice 不能同时使用');
  }
  if (name === 'ui_scroll' && validated.delta === 0) {
    throw new TypeError('ui_scroll.delta 不能为 0');
  }
  if (name === 'ui_hold_keys') validateChord(validated.keys);
  if (name === 'ui_sequence') {
    let duration = 0;
    for (const step of validated.steps) {
      duration += step.duration_ms ?? 0;
      if (step.type === 'hold') validateChord(step.keys);
      if (step.intent !== undefined) {
        step.intent = step.intent.trim().toLowerCase().replace(/[\s-]+/g, '_');
        if (!/^[a-z][a-z0-9_]{0,63}$/.test(step.intent)) throw new TypeError('ui_sequence.steps.intent 需要有效的语义标识');
      }
    }
    if (duration > validated.max_duration_ms) throw new TypeError('ui_sequence 步骤时长超过总时长预算');
  }
  return validated;
}

function validateChord(chord) {
  const keys = new Set(chord);
  const alt = keys.has('alt') || keys.has('altright');
  const ctrl = keys.has('ctrl') || keys.has('ctrlright');
  if (keys.size !== chord.length || (alt && (keys.has('tab') || keys.has('f4') || keys.has('esc')
    || keys.has('space') || (ctrl && keys.has('delete')))) || (ctrl && keys.has('esc'))) {
    throw new TypeError('组合键不允许重复按键或系统快捷键');
  }
}
