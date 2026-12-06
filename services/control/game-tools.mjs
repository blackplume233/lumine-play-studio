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

function gameTool(name, description, properties = {}, required = [], readOnly = false) {
  return { name, description, properties: { session_id: sessionId, ...properties }, required, readOnly };
}

const semanticTools = [
  gameTool('ui_click', '点击画面中可见的游戏控件。受玩家授权和当前游戏状态约束。', {
    target,
    button: { type: 'string', enum: ['left', 'right', 'middle'] },
    click_type: { type: 'string', enum: ['single', 'double'] },
    intent,
    expected_epoch: expectedEpoch,
  }, ['target']),
  gameTool('ui_type_text', '聚焦可见的游戏输入框并输入文字。只有用户明确给出文字时才使用。', {
    target,
    text: {
      type: 'string', minLength: 1, maxLength: 4096,
      pattern: '^(?:[^\\u0000-\\u001f\\u007f-\\u009f\\ud800-\\udfff]|[\\ud800-\\udbff][\\udc00-\\udfff])+$',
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
  gameTool('ui_scroll', '滚动可见游戏界面中的面板。', {
    target,
    delta: {
      type: 'integer',
      anyOf: [
        { type: 'integer', minimum: -2147483648, maximum: -1 },
        { type: 'integer', minimum: 1, maximum: 2147483647 },
      ],
      description: '非零滚轮增量，正数向上滚动，负数向下滚动',
    },
    intent,
    expected_epoch: expectedEpoch,
  }, ['delta']),
];

export const GAME_TOOLS = [
  gameTool('get_game_context', '读取当前游戏操作契约、交互模式、世界版本与连续执行状态。', {}, [], true),
  gameTool('start_motor', '在已授权的游戏会话中启动常驻连续执行。调用立即返回，随后可继续观察并更新目标。', {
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
  switch (schema.type) {
    case 'object':
      return validateObject(schema, value, path);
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
  for (const field of ['instruction', 'reason', 'key', 'intent']) {
    if (validated[field] === undefined) continue;
    validated[field] = validated[field].trim();
    if (!validated[field]) throw new TypeError(`${name}.${field} 不能为空`);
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
  return validated;
}
