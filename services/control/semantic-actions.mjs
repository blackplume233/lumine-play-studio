const MAX_ACTIONS = 32;
const MAX_SEQUENCE_STEPS = 12;
const IDENTIFIER = /^[a-z][a-z0-9_]{0,63}$/;
const DEFAULT_DIALOGUE_REPEAT = 6;
const DEFAULT_DIALOGUE_INTERVAL_MS = 140;

function trimText(value, field, max = 240) {
  if (typeof value !== 'string' || !value.trim()) throw new Error(`${field} 必须是非空文本`);
  const text = value.trim();
  if (text.length > max) throw new Error(`${field} 最多支持 ${max} 个字符`);
  return text;
}

function normalizeActionId(value, field = 'action') {
  if (typeof value !== 'string' || !value.trim()) throw new Error(`${field} 必须是非空文本`);
  const id = value.trim().toLowerCase().replace(/[\s-]+/g, '_');
  if (!IDENTIFIER.test(id)) throw new Error(`${field} 格式无效`);
  return id;
}

function validateStep(step, normalizeKey, normalizeIntent) {
  if (!step || typeof step !== 'object' || Array.isArray(step)) throw new Error('semantic_actions.steps 元素必须是对象');
  if (step.type === 'tap') {
    return { type: 'tap', key: normalizeKey(step.key), ...(step.intent !== undefined && { intent: normalizeIntent(step.intent) }) };
  }
  if (step.type === 'wait') {
    if (!Number.isInteger(step.duration_ms) || step.duration_ms < 20 || step.duration_ms > 3000) {
      throw new Error('semantic_actions.steps.duration_ms 必须是 20–3000 的整数');
    }
    return { type: 'wait', duration_ms: step.duration_ms };
  }
  if (step.type === 'hold') {
    if (!Array.isArray(step.keys) || step.keys.length < 1 || step.keys.length > 4) {
      throw new Error('semantic_actions.steps.keys 需要 1–4 个按键');
    }
    if (!Number.isInteger(step.duration_ms) || step.duration_ms < 20 || step.duration_ms > 3000) {
      throw new Error('semantic_actions.steps.duration_ms 必须是 20–3000 的整数');
    }
    return {
      type: 'hold',
      keys: step.keys.map(normalizeKey),
      duration_ms: step.duration_ms,
      ...(step.intent !== undefined && { intent: normalizeIntent(step.intent) }),
    };
  }
  throw new Error('semantic_actions.steps 只支持 tap、wait 或 hold');
}

export function validateSemanticActions(raw, normalizeKey, normalizeIntent) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('semantic_actions 必须是对象');
  const entries = Object.entries(raw);
  if (entries.length > MAX_ACTIONS) throw new Error(`semantic_actions 最多支持 ${MAX_ACTIONS} 个动作`);
  const result = {};
  for (const [rawId, spec] of entries) {
    const id = normalizeActionId(rawId, 'semantic_actions 键');
    if (!spec || typeof spec !== 'object' || Array.isArray(spec)) throw new Error(`semantic_actions.${id} 必须是对象`);
    const allowed = ['description', 'kind', 'key', 'binding', 'steps', 'repeat', 'interval_ms', 'stop_on_epoch_change', 'intent'];
    const unknown = Object.keys(spec).filter((key) => !allowed.includes(key));
    if (unknown.length) throw new Error(`semantic_actions.${id} 包含未知字段：${unknown.join(', ')}`);
    const kind = spec.kind ?? (Array.isArray(spec.steps) ? 'sequence' : 'tap');
    if (!['tap', 'dialogue', 'choice', 'confirm', 'cancel', 'sequence'].includes(kind)) {
      throw new Error(`semantic_actions.${id}.kind 无效`);
    }
    const parsed = { description: trimText(spec.description, `semantic_actions.${id}.description`), kind };
    if (spec.intent !== undefined) parsed.intent = normalizeIntent(spec.intent);
    if (spec.binding !== undefined) parsed.binding = trimText(spec.binding, `semantic_actions.${id}.binding`, 64);
    if (kind === 'tap') {
      if (spec.key === undefined && !parsed.binding) throw new Error(`semantic_actions.${id} 需要 key 或 binding`);
      if (spec.key !== undefined) parsed.key = normalizeKey(spec.key);
    } else if (kind === 'dialogue') {
      if (spec.repeat !== undefined && (!Number.isInteger(spec.repeat) || spec.repeat < 1 || spec.repeat > 12)) {
        throw new Error(`semantic_actions.${id}.repeat 必须是 1–12 的整数`);
      }
      if (spec.interval_ms !== undefined && (!Number.isInteger(spec.interval_ms) || spec.interval_ms < 20 || spec.interval_ms > 1000)) {
        throw new Error(`semantic_actions.${id}.interval_ms 必须是 20–1000 的整数`);
      }
      if (spec.stop_on_epoch_change !== undefined && typeof spec.stop_on_epoch_change !== 'boolean') {
        throw new Error(`semantic_actions.${id}.stop_on_epoch_change 必须是布尔值`);
      }
      if (spec.key !== undefined) parsed.key = normalizeKey(spec.key);
      if (spec.repeat !== undefined) parsed.repeat = spec.repeat;
      if (spec.interval_ms !== undefined) parsed.interval_ms = spec.interval_ms;
      if (spec.stop_on_epoch_change !== undefined) parsed.stop_on_epoch_change = spec.stop_on_epoch_change;
    } else if (kind === 'sequence') {
      if (!Array.isArray(spec.steps) || spec.steps.length < 1 || spec.steps.length > 12) {
        throw new Error(`semantic_actions.${id}.steps 需要 1–12 步`);
      }
      parsed.steps = spec.steps.map((step) => validateStep(step, normalizeKey, normalizeIntent));
      if (spec.stop_on_epoch_change !== undefined) {
        if (typeof spec.stop_on_epoch_change !== 'boolean') {
          throw new Error(`semantic_actions.${id}.stop_on_epoch_change 必须是布尔值`);
        }
        parsed.stop_on_epoch_change = spec.stop_on_epoch_change;
      }
    }
    result[id] = parsed;
  }
  return result;
}

export function resolveSemanticActions(profile) {
  const bindings = profile?.game_context?.semantic_bindings ?? {};
  const catalog = {};
  if (bindings.dialogue_advance_keys?.length) {
    catalog.advance_dialogue = {
      description: '快进普通无分支对白（程序自动拆解为连续按键+短等待，画面变化时早停）',
      kind: 'dialogue', key: bindings.dialogue_advance_keys[0],
      repeat: DEFAULT_DIALOGUE_REPEAT, interval_ms: DEFAULT_DIALOGUE_INTERVAL_MS,
      stop_on_epoch_change: true, intent: 'advance_dialogue',
    };
  }
  if (bindings.confirm_keys?.length) {
    catalog.confirm = { description: '按确认键确认当前焦点项', kind: 'confirm', key: bindings.confirm_keys[0], intent: 'confirm' };
  }
  if (bindings.cancel_keys?.length) {
    catalog.cancel = { description: '关闭当前面板或返回上一级', kind: 'cancel', key: bindings.cancel_keys[0], intent: 'cancel' };
  }
  if (bindings.choice_keys?.length) {
    catalog.select_choice = { description: '选择第 1..N 项编号对话或列表选项', kind: 'choice', intent: 'select_choice' };
  }
  for (const [id, spec] of Object.entries(profile?.semantic_actions ?? {})) {
    const fallbackBinding = spec.binding ? bindings[spec.binding]?.[0] : undefined;
    const key = spec.key ?? fallbackBinding ?? (
      spec.kind === 'confirm' ? bindings.confirm_keys?.[0]
        : spec.kind === 'cancel' ? bindings.cancel_keys?.[0]
          : spec.kind === 'dialogue' ? bindings.dialogue_advance_keys?.[0]
            : undefined
    );
    catalog[id] = { ...spec, ...(key !== undefined && { key }) };
  }
  return catalog;
}

export function semanticActionCatalog(profile) {
  return Object.entries(resolveSemanticActions(profile)).map(([action, spec]) => ({
    action,
    description: spec.description,
    kind: spec.kind,
  }));
}

export function decomposeSemanticAction(profile, request) {
  if (Array.isArray(request?.actions)) {
    const expectedEpoch = request.expected_epoch;
    if (expectedEpoch === undefined) throw new TypeError('批量 perform_action 需要提供 expected_epoch');
    if (!request.actions.length || request.actions.length > 5) {
      throw new TypeError('perform_action.actions 必须包含 1–5 个语义动作');
    }
    const interval = request.interval_ms ?? DEFAULT_DIALOGUE_INTERVAL_MS;
    const steps = [];
    const names = [];
    let totalDuration = 0;
    for (const [index, item] of request.actions.entries()) {
      const itemFields = typeof item === 'string' ? { action: item } : (item && typeof item === 'object' ? item : {});
      const sub = decomposeSingleSemanticAction(profile, {
        ...itemFields,
        ...(request.session_id && { session_id: request.session_id }),
        expected_epoch: expectedEpoch,
      });
      names.push(sub.decomposed.action);
      if (index > 0) {
        steps.push({ type: 'wait', duration_ms: interval });
        totalDuration += interval;
      }
      if (sub.operation === 'ui_tap_key') {
        const key = sub.args.key ?? profile?.game_context?.semantic_bindings?.choice_keys?.[sub.args.choice - 1];
        if (!key) throw new TypeError(`语义动作 ${sub.decomposed.action} 缺少可映射按键，无法批量串联`);
        steps.push({ type: 'tap', key, intent: sub.decomposed.intent });
      } else if (sub.operation === 'ui_sequence') {
        for (const step of sub.args.steps) {
          steps.push(step);
          totalDuration += step.duration_ms ?? 0;
        }
      }
    }
    if (steps.length > MAX_SEQUENCE_STEPS) throw new TypeError(`批量语义动作展开后超过 ${MAX_SEQUENCE_STEPS} 步上限`);
    return {
      operation: 'ui_sequence',
      args: {
        ...(request.session_id && { session_id: request.session_id }),
        steps,
        expected_epoch: expectedEpoch,
        stop_on_epoch_change: false,
        max_duration_ms: Math.min(10_000, Math.max(1500, totalDuration + 1000)),
        background: false,
      },
      decomposed: {
        action: names.join('+'),
        actions: names,
        strategy: 'batch',
        interval_ms: interval,
        stop_on_epoch_change: false,
        step_count: steps.length,
        intent: 'batch_action',
      },
    };
  }
  return decomposeSingleSemanticAction(profile, request);
}

function decomposeSingleSemanticAction(profile, request) {
  const catalog = resolveSemanticActions(profile);
  const action = normalizeActionId(request?.action);
  const spec = catalog[action];
  if (!spec) {
    const available = Object.keys(catalog).join(', ');
    throw new TypeError(available
      ? `未知语义动作 ${action}，当前预设支持：${available}`
      : `当前预设未配置语义动作 ${action}`);
  }
  const intent = spec.intent ?? action;
  const session = request.session_id ? { session_id: request.session_id } : {};
  const expectedEpoch = request.expected_epoch;
  if (spec.kind === 'choice') {
    if (!Number.isSafeInteger(request.choice) || request.choice < 1) {
      throw new TypeError(`语义动作 ${action} 需要提供从 1 开始的 choice 编号`);
    }
    return {
      operation: 'ui_tap_key',
      args: { ...session, choice: request.choice, intent, ...(expectedEpoch !== undefined && { expected_epoch: expectedEpoch }) },
      decomposed: { action, strategy: 'choice', choice: request.choice, intent, step_count: 1 },
    };
  }
  if (spec.kind === 'dialogue') {
    if (expectedEpoch === undefined) throw new TypeError(`语义动作 ${action} 需要提供 expected_epoch`);
    const key = spec.key ?? profile?.game_context?.semantic_bindings?.dialogue_advance_keys?.[0];
    if (!key) throw new TypeError(`当前游戏预设未配置对话推进键，无法执行 ${action}`);
    const repeat = Math.min(6, Math.max(1, request.repeat ?? spec.repeat ?? DEFAULT_DIALOGUE_REPEAT));
    const interval = spec.interval_ms ?? DEFAULT_DIALOGUE_INTERVAL_MS;
    const stopOnEpoch = spec.stop_on_epoch_change ?? true;
    const steps = [];
    for (let index = 0; index < repeat; index++) {
      if (index > 0) steps.push({ type: 'wait', duration_ms: interval });
      steps.push({ type: 'tap', key, intent });
    }
    return {
      operation: 'ui_sequence',
      args: {
        ...session, steps, expected_epoch: expectedEpoch,
        stop_on_epoch_change: stopOnEpoch,
        max_duration_ms: Math.min(10_000, Math.max(1500, repeat * (interval + 80) + 1000)),
        background: false,
      },
      decomposed: {
        action, strategy: 'dialogue_burst', key, repeat, interval_ms: interval,
        stop_on_epoch_change: stopOnEpoch, step_count: steps.length, intent,
      },
    };
  }
  if (spec.kind === 'sequence') {
    if (expectedEpoch === undefined) throw new TypeError(`语义动作 ${action} 需要提供 expected_epoch`);
    const stopOnEpoch = spec.stop_on_epoch_change ?? true;
    return {
      operation: 'ui_sequence',
      args: { ...session, steps: spec.steps, expected_epoch: expectedEpoch, stop_on_epoch_change: stopOnEpoch, max_duration_ms: 8000, background: false },
      decomposed: { action, strategy: 'sequence', step_count: spec.steps.length, stop_on_epoch_change: stopOnEpoch, intent },
    };
  }
  if (!spec.key) throw new TypeError(`语义动作 ${action} 缺少对应的游戏键位配置`);
  return {
    operation: 'ui_tap_key',
    args: {
      ...session, key: spec.key, intent,
      ...(request.target && { target: request.target }),
      ...(expectedEpoch !== undefined && { expected_epoch: expectedEpoch }),
    },
    decomposed: { action, strategy: spec.kind, key: spec.key, intent, step_count: 1 },
  };
}
