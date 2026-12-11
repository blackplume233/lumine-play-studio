const sessionId = {
  type: 'string', pattern: '^[a-fA-F0-9]{32}$',
  description: '会话标识，省略时使用当前附加会话',
};
const goalMode = {
  type: 'string',
  enum: ['execute', 'observe'],
  description: 'goal 模式：execute（默认，可发送键鼠执行）或 observe（只读观察，零键鼠，利用小脑连贯视野输出观察与变化摘要到黑板）',
};
const instruction = { type: 'string', minLength: 1, maxLength: 2000, description: '可通过游戏画面验证的连续操作或观察目标' };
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
const sceneButtons = ['lmb', 'rmb', 'mmb'];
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
  gameTool('ui_hold_keys', '按当前画面持续按住游戏键或组合键，到时自动松开。相机模式且光标隐藏时，也可单独按住 lmb、rmb 或 mmb，例如抛竿和收线。完成后观察实际变化。', {
    keys: { ...sequenceKeys, items: { ...sequenceKeys.items, enum: [...holdKeys, ...sceneButtons] },
      description: '同时按住的游戏键，或一个大世界鼠标键。名称小写，修饰键放在前面，不可重复。' },
    duration_ms: { ...duration, description: '持续按下的毫秒数' },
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
  gameTool('get_cerebellum_status', '查询小脑执行 Agent 与并行辅助 Agent 的完整实时状态（活跃目标、HTN 队列、最近思考、求助请求、历史完成与只读分析实例）。', {}, [], true),
  gameTool('start_motor', '启动或委托常驻小脑执行 Agent 持续执行或观察目标（支持 mode: execute | observe、寻路、转视角、接近交互与传 allow_ui:true 自主操作 UI）。立即返回，随后配合 add_goal/reset_goal/clear_goal 与 watch_game 伴随前瞻控制。', {
    instruction,
    mode: goalMode,
    expected_epoch: expectedEpoch,
    thinking_mode: { type: 'string', enum: ['adaptive', 'instant'] },
    allow_ui: { type: 'boolean', description: '是否允许小脑在界面模式（ui_cursor_free）下继续自主移动并点击界面（默认 false）。' },
  }, ['instruction']),
  gameTool('add_goal', '向常驻单一并行小脑 Agent 批量下发连续 HTN 目标或单个子目标（支持 mode: execute | observe、goals DAG 依赖图与 precondition 前置预设判断）。同一小脑共享连贯画面上下文，可先下发 observe goal 看清局势再接 execute goal，任一失败或前置不满足时熔断并唤醒大脑。', {
    instruction,
    mode: goalMode,
    goals: {
      type: 'array', minItems: 1, maxItems: 16,
      description: '批量连续子目标 DAG 列表（默认按数组顺序依赖前一节点，也可显式指定 id、mode、depends_on 与 precondition 提前预设判断）',
      items: {
        type: 'object',
        properties: {
          id: { type: 'string', minLength: 1, maxLength: 64, description: '可选：节点标识，供后续节点 depends_on 引用' },
          mode: goalMode,
          instruction: { type: 'string', minLength: 1, maxLength: 2000, description: '该阶段小脑执行或观察指令' },
          depends_on: {
            type: 'array', minItems: 0, maxItems: 8,
            items: { type: 'string', minLength: 1, maxLength: 64 },
            description: '依赖的前置 go id；省略时在批量列表中默认依赖上一项',
          },
          precondition: {
            type: 'object',
            description: '进入该 go 前的程序前置预设判断，不满足则触发整链失败并唤醒大脑',
            properties: {
              mode: { type: 'string', enum: ['ui', '3d', 'any'], description: '要求游戏处于界面模式 ui、大世界 3D 模式 3d 或任意 any' },
              cursor_visible: { type: 'boolean', description: '要求当前鼠标光标是否可见' },
            },
            required: [],
            additionalProperties: false,
          },
        },
        required: ['instruction'],
        additionalProperties: false,
      },
    },
    position: { type: 'string', enum: ['back', 'front', 'replace'], default: 'back', description: 'back 追加到队尾（默认），front 插到队首（下一阶段执行），replace 立即替换当前目标' },
    expected_epoch: expectedEpoch,
    thinking_mode: { type: 'string', enum: ['adaptive', 'instant'] },
    allow_ui: { type: 'boolean', description: '是否允许小脑自主处理 UI（仅自动启动小脑时生效，默认 true）' },
  }),
  gameTool('reset_goal', '立即重设常驻小脑当前目标（默认同时清空旧待办队列），支持切换 mode: execute | observe；用于纠正偏航、切换观察/执行或响应小脑求助，小脑未启动时自动启动。expected_epoch 可选。', {
    instruction,
    mode: goalMode,
    clear_queue: { type: 'boolean', default: true, description: '重设当前目标时是否清空待执行队列（默认 true）' },
    expected_epoch: expectedEpoch,
    thinking_mode: { type: 'string', enum: ['adaptive', 'instant'] },
    allow_ui: { type: 'boolean', description: '是否允许小脑自主处理 UI（自动启动或更新开关时生效）' },
  }, ['instruction']),
  gameTool('clear_goal', '清理小脑执行 Agent 的待执行子目标队列、清除指定队列项，或清除全部目标并暂停/停止执行。', {
    goal_id: { type: 'string', minLength: 1, maxLength: 64, description: '可选：只从队列移除指定 goal_id' },
    scope: { type: 'string', enum: ['pending', 'current', 'all'], default: 'pending', description: 'pending 仅清空未开始队列（默认）；current 结束当前目标并立刻推进下一排队目标（队列空时停止）；all 清空全部并停止执行' },
    reason: { type: 'string', minLength: 1, maxLength: 500, description: '清理原因' },
  }),
  gameTool('update_goal', '用观察时的世界版本热更新正在运行的连续执行目标（允许 3D 帧微变，硬边界变化须重观察）。可选 clear_queue 与 mode。', {
    instruction,
    mode: goalMode,
    expected_epoch: expectedEpoch,
    clear_queue: { type: 'boolean', description: '更新当前目标时是否同步清空队列（默认 false）' },
  }, ['instruction', 'expected_epoch']),
  gameTool('pause_motor', '暂停或恢复当前常驻连续执行。', {
    paused: { type: 'boolean', default: true, description: 'true 手动暂停，false 撤销手动暂停。反馈后等待目标时通过 reset_goal 或 update_goal 提交下一阶段。' },
  }),
  gameTool('stop_motor', '停止当前常驻连续执行并释放其输入。', {
    reason: { type: 'string', minLength: 1, maxLength: 500, description: '写入会话记录的停止原因' },
  }),
  gameTool('cerebellum_analyze', '以只读辅助小脑 Agent 做视觉/语义分析（不占用硬件操作权限、不发送真实输入）。传 question 问单个问题，或传 queries 数组同时并发多路辅助小脑分析（如场景检查、UI 网格定位、风险识别）。', {
    question: { type: 'string', minLength: 1, maxLength: 2000, description: '单个只读语义/视觉分析问题' },
    queries: {
      type: 'array', minItems: 1, maxItems: 6,
      description: '并行多路辅助小脑查询列表（同时并发多个只读小脑辅助 Agent）',
      items: {
        type: 'object',
        properties: {
          id: { type: 'string', minLength: 1, maxLength: 64 },
          role: { type: 'string', minLength: 1, maxLength: 64, description: '辅助 Agent 角色定位，如 scout / ui_locator / risk_check' },
          question: { type: 'string', minLength: 1, maxLength: 2000 },
          frame_id: { type: 'integer', minimum: 0, maximum: 99_999_999 },
        },
        required: ['question'],
        additionalProperties: false,
      },
    },
    frame_id: { type: 'integer', minimum: 0, maximum: 99_999_999, description: '可选：分析指定归档帧编号（省略时截取最新实时画面）' },
  }, [], true),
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
    else if (schema.required?.includes(name)) throw new TypeError(`${fieldPath} 为必填参数`);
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
  for (const field of ['instruction', 'reason', 'key', 'intent', 'action', 'question', 'goal_id']) {
    if (validated[field] === undefined) continue;
    validated[field] = validated[field].trim();
    if (!validated[field]) throw new TypeError(`${name}.${field} 不能为空`);
  }
  if (name === 'add_goal') {
    if (!validated.instruction && !validated.goals?.length) {
      throw new TypeError('add_goal 需要至少提供 instruction 或 goals 之一');
    }
    if (validated.goals) {
      const seen = new Set();
      const edges = new Map();
      for (const item of validated.goals) {
        item.instruction = item.instruction.trim();
        if (!item.instruction) throw new TypeError('add_goal.goals.instruction 不能为空');
        if (item.id !== undefined) {
          item.id = item.id.trim();
          if (!item.id) throw new TypeError('add_goal.goals.id 不能为空');
          if (seen.has(item.id)) throw new TypeError(`add_goal.goals.id 重复：${item.id}`);
          seen.add(item.id);
          edges.set(item.id, (item.depends_on ?? []).map((dep) => dep.trim()).filter(Boolean));
        }
        if (item.depends_on) {
          item.depends_on = item.depends_on.map((dep) => dep.trim());
          if (item.depends_on.some((dep) => !dep)) throw new TypeError('add_goal.goals.depends_on 不能包含空字符串');
        }
      }
      const visit = new Map();
      const hasCycle = (node) => {
        const state = visit.get(node);
        if (state === 1) return true;
        if (state === 2 || !edges.has(node)) return false;
        visit.set(node, 1);
        for (const dep of edges.get(node)) {
          if (hasCycle(dep)) return true;
        }
        visit.set(node, 2);
        return false;
      };
      for (const id of edges.keys()) {
        if (hasCycle(id)) throw new TypeError('add_goal.goals 依赖图包含环或自环');
      }
    }
  }
  if (name === 'cerebellum_analyze') {
    if (!validated.question && !validated.queries?.length) {
      throw new TypeError('cerebellum_analyze 需要至少提供 question 或 queries 之一');
    }
    if (validated.queries) {
      for (const item of validated.queries) {
        item.question = item.question.trim();
        if (!item.question) throw new TypeError('cerebellum_analyze.queries.question 不能为空');
        if (item.role !== undefined) {
          item.role = item.role.trim();
          if (!item.role) throw new TypeError('cerebellum_analyze.queries.role 不能为空');
        }
      }
    }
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
  if (name === 'ui_hold_keys') {
    validateChord(validated.keys);
    if (validated.keys.length > 1 && validated.keys.some((key) => sceneButtons.includes(key))) {
      throw new TypeError('大世界鼠标键必须单独使用');
    }
  }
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
