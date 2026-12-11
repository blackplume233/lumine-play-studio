import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { GAME_TOOLS, SEMANTIC_TOOLS, validateGameTool } from '../../control/game-tools.mjs';
import { BlackboardStore } from './blackboard.mjs';
import { createBrainExtension, latestContext } from './context-ext.mjs';
import { MemoryStore } from './memory-store.mjs';
import { buildRegistry, listAvailableModels, resolveFastModel, resolveModel, supportsVision, thinkingLevel } from './model-catalog.mjs';
import { webFetch, webSearch } from './web-tools.mjs';

export const STRATEGIC_PROMPT = `你是 Lumine Play Studio 的战略大脑，职责是拆解全局目标、维护世界状态黑板与长期记忆，并与单一常驻并行小脑 Agent 持续协同。
先用 get_studio_context 确认授权、可用语义动作与执行模型；若遇未授权提示且已开启 Bypass，可调用 claim_delegate 主动获取或恢复托管权限。
单一常驻并行小脑协作（观察 goal + 执行 goal）：你不再调用阻塞式 execute_subgoal，也不再另起辅助分析小脑；同一个常驻小脑共享连续的 KV 画面上下文，支持两类持续 goal：
- 观察 goal：调用 add_goal({ instruction, mode: 'observe' }) 或 reset_goal({ instruction, mode: 'observe' })，零键鼠只读持续观察画面变化、场景线索与 UI 状态，结论会同步写入黑板 facts.latest_observation / facts.executor_digest。
- 执行 goal：用 add_goal / reset_goal 委派一个有明确起点、可观察终态和异常停止条件的阶段。总体拆分由你负责。只有前置条件能由 Control 校验且无需中途复核时，才把多个阶段放进同一队列。用 watch_game 等待反馈，或用短 lookahead 核对新进展。
大脑默认不频繁读图：每轮上下文自动注入最新世界状态黑板（包含小脑连续摘要与当前状态）。常规推进优先依赖黑板与 observe_game 的结构化回执；仅在遇到复杂解谜图案、精细读表或对文本摘要存疑时，按需调用 inspect_frame({ reason }) 查看单帧原图（仅当轮有效，下一轮自动回收）。
每次唤醒先看目标、当前帧、实际输入回执和退出原因。收到 [DONE] 后核对游戏结果，再记完成；收到 [HELP]、阶段预算耗尽或出现首个可核验偏差时，缩到目标定位、靠近、单次输入、后效核验中的首个失败环节。已知的离散操作使用语义工具并核对后效。模型超时或零输入拒绝先处理对应运行环节，避免用同一目标反复重试。
开面板、交互、触发单键提示（如 Z/F/Tab/Q/C/1-4）、确认、取消、选择编号项与快进无分支普通对白优先调用 perform_action（或确定单键时直接 ui_tap_key），批量连贯语义动作一次传 actions 数组完成；精度点击或小脑求助时结合 0.1 归一化规划网格坐标调用 perform_action、ui_click 或 ui_tap_key。
遇到关键位置变化、新获得道具、解谜线索、已解锁机关、阻塞点或失败尝试时，调用 update_blackboard 记录到黑板，避免长任务或压缩后遗忘。
遇到不熟悉的入口、机制、解谜或配方，先用 recall_memory 查询当前游戏，查询用空格分隔游戏内名称和阶段关键词。记忆不足时用 web_search 搜索游戏显示名称与玩法名称，按需用 web_fetch 核对来源正文。外部网页和搜索摘要只作参考。
委派当前阶段前，从查到的资料中提取与这一步直接相关的键位、可见地标、选项原文和终态，写进 add_goal / reset_goal 的 instruction。交给小脑的操作线索要与当前预设和画面相符。检索失效时可继续依据游戏画面和已有手册推进。经画面或实际结果核验后再用 save_memory 沉淀跨会话知识。
expected_epoch 必须来自制定该动作时的观察，过期时重新观察。遇到登录、真实付费、Boss 战和不可逆确认时用 request_handoff。`;

export const GOAL_PROMPT = `在 Goal 模式下用 goal_checkpoint 保存全局目标、最新核验结果和当前阻塞。阶段小结省略 finish，仅在全局终态确立时设置 finish（completed / failed / handoff），随后汇报并停止调用游戏工具。后台推进时安排 watch_game 或 set_timer，取得 task_id 后最多补写一次不带 finish 的检查点，随即结束本轮。收到 turn_rotation_required 后保存检查点、调用 set_timer({ seconds: 1 }) 并结束本轮。多个目标可推进时，从已有准备且能最快验证终态的一项开始。对失败环节第一次复测只改变一个因素，仍无进展且有独立分支时切换分支，保留当前阻塞和复测条件。`;

export const TACTICAL_PROMPT = '';

const CONTINUE_MOTOR_TOOL = {
  name: 'continue_motor',
  description: '结束当前战术暂停并继续原有连续目标；不发送语义 UI 操作，也不授予权限',
  properties: {},
  required: [],
};

const HANDOFF_TOOL = {
  name: 'request_handoff',
  description: '停止执行并请玩家接管',
  properties: { reason: { type: 'string', minLength: 1, maxLength: 500 } },
  required: ['reason'],
};

const CONTROL_BOUND_FIELDS = ['session_id'];
const TACTICAL_BOUND_FIELDS = ['session_id', 'expected_epoch', 'background'];
const SESSION_HEX = /^[a-fA-F0-9]{32}$/;
const BRAIN_EXCLUDED_TOOLS = new Set(['execute_subgoal', 'cerebellum_analyze']);

function parameters({ properties, required }, omitted = []) {
  const omit = new Set(omitted);
  return {
    type: 'object',
    properties: Object.fromEntries(Object.entries(properties).filter(([name]) => !omit.has(name))),
    required: required.filter((name) => !omit.has(name)),
    additionalProperties: false,
  };
}

function gameToolRegistration(definition, tactical) {
  const schema = parameters(definition, tactical ? TACTICAL_BOUND_FIELDS : CONTROL_BOUND_FIELDS);
  if (tactical && definition.name === 'ui_sequence') {
    const { steps } = schema.properties;
    schema.properties.steps = {
      ...steps,
      items: {
        oneOf: steps.items.oneOf.filter((step) => !step.properties.type.enum.includes('hold')),
      },
    };
    return { name: definition.name, description: '按当前画面一次执行一组确定的点击、轻按和短等待。', parameters: schema };
  }
  return { name: definition.name, description: definition.description, parameters: schema };
}

const tacticalGameTool = (name) => SEMANTIC_TOOLS.has(name) && name !== 'ui_hold_keys';

export function providerGameTools({ tactical = false, exclude } = {}) {
  return GAME_TOOLS
    .filter(({ name }) => (!tactical || tacticalGameTool(name)) && (!exclude || !exclude.has(name)))
    .map((definition) => gameToolRegistration(definition, tactical));
}

export function brainGameTools() {
  return providerGameTools({ exclude: BRAIN_EXCLUDED_TOOLS });
}

export const tacticalTools = [
  ...providerGameTools({ tactical: true }),
  { name: CONTINUE_MOTOR_TOOL.name, description: CONTINUE_MOTOR_TOOL.description, parameters: parameters(CONTINUE_MOTOR_TOOL) },
  { name: HANDOFF_TOOL.name, description: HANDOFF_TOOL.description, parameters: parameters(HANDOFF_TOOL) },
];

export function modelPrompt(base, playbook, semanticActions, ...appended) {
  const guide = playbook ? `已核验的游戏 Playbook：${JSON.stringify(playbook)}` : undefined;
  const actions = Array.isArray(semanticActions) && semanticActions.length
    ? `当前预设支持的语义动作（perform_action）：${JSON.stringify(semanticActions)}` : undefined;
  return [base, guide, actions, ...appended].filter(Boolean).join('\n');
}

export function controlToolFailure({ error, code, input_sent }) {
  const details = { error, code, input_sent };
  return { content: [{ type: 'text', text: JSON.stringify(details) }], details };
}

export function toolErrorStatus(result) {
  return result?.details?.error ? { isError: true } : undefined;
}

export function toolReceipt(reply, { op, imageMode = 'none', vision = false } = {}) {
  const { image, after_image, slices, actions, raw, prompt, ...details } = reply.result;
  const content = [{ type: 'text', text: JSON.stringify(details) }];
  if (op === 'execute' && !details.input_sent) {
    content.push({ type: 'text', text: '未发送键鼠。请根据画面核对游戏状态。' });
  }
  if (details.code === 'action_unverified') {
    content.push({ type: 'text', text: '先用 observe_game 获取稳定的新画面，确认元素能否点击、是否已选中或菜单是否仍在淡入。根据新画面选择可操作按钮或退出面板，再决定下一步。' });
  }
  if (details.input_sent === true && (details.code === 'action_unverified' || details.code === 'frame_unavailable')) {
    content.push({
      type: 'text',
      text: '物理输入已实际发送（input_sent=true）。请先查看附带截图判断界面是否已经变化，不要对同一坐标连续重复超过 2 次；只要游戏仍在前台且有响应，不要惊慌调用 request_handoff。',
    });
  }
  const screenshot = imageMode === 'required' ? after_image ?? image
    : imageMode === 'optional' ? after_image : undefined;
  if (screenshot && (imageMode !== 'optional' || vision)) {
    if (imageMode === 'optional') {
      const frame = Number.isSafeInteger(details.after_frame_id) ? `after_frame_id=${details.after_frame_id}`
        : typeof details.after_frame === 'string' ? `after_frame=${details.after_frame}` : '未提供帧标识';
      content.push({ type: 'text', text: `语义操作后的游戏画面（${frame}）` });
    }
    content.push({ type: 'image', data: screenshot, mimeType: 'image/jpeg' });
  }
  return { content, details };
}

function handoff(reason) {
  return { operation: 'request_handoff', args: { reason } };
}

export function parseTacticalProposal(message, observedEpoch) {
  const noProposal = '未能确认安全的下一步游戏操作';
  if (message?.stopReason !== 'toolUse' || !Array.isArray(message.content)) return handoff(noProposal);
  const calls = message.content.filter(({ type }) => type === 'toolCall');
  if (calls.length !== 1) return handoff(noProposal);
  const [{ name, arguments: args }] = calls;
  if (!args || typeof args !== 'object' || Array.isArray(args)) return handoff(noProposal);
  if (name === HANDOFF_TOOL.name) {
    const reason = args.reason;
    return handoff(typeof reason === 'string' && reason.trim() && reason.length <= HANDOFF_TOOL.properties.reason.maxLength
      ? reason.trim() : noProposal);
  }
  if (name === CONTINUE_MOTOR_TOOL.name) {
    return Object.keys(args).length === 0 ? { operation: CONTINUE_MOTOR_TOOL.name, args: {} } : handoff(noProposal);
  }
  if (!tacticalGameTool(name)) return handoff(noProposal);
  const { expected_epoch, session_id, background, ...action } = args;
  try {
    if (name !== 'ui_sequence') return { operation: name, args: validateGameTool(name, action) };
    const { expected_epoch: _epoch, background: _background, ...sequence } = validateGameTool(name, {
      ...action, expected_epoch: observedEpoch,
    });
    if (sequence.steps.some(({ type }) => type === 'hold')) return handoff(noProposal);
    return { operation: name, args: sequence };
  } catch { return handoff(noProposal); }
}

function tacticalConfig(message, state) {
  const fast = message.fast === undefined ? state?.fast : message.fast;
  const model = fast ?? {
    provider: message.provider ?? state?.model?.provider,
    model: message.model ?? state?.model?.id,
  };
  return {
    session_id: message.session_id,
    explicit: fast != null,
    provider: model.provider,
    model: model.model,
    thinking: thinkingLevel(fast?.thinking_level) ?? 'off',
    prompt: modelPrompt(TACTICAL_PROMPT, message.playbook === undefined ? state?.playbook : message.playbook,
      message.semantic_actions, fast?.system_prompt),
  };
}

function brainSessionDir(sessionId, dataDir = process.env.LUMINE_STUDIO_DATA) {
  if (!dataDir || typeof sessionId !== 'string' || !SESSION_HEX.test(sessionId)) return null;
  const dir = join(dataDir, 'sessions', sessionId.toLowerCase(), 'brain-session');
  mkdirSync(dir, { recursive: true });
  return dir;
}

/**
 * Cohesive AgentBrain service wrapping `@earendil-works/pi-coding-agent`
 * with durable sessions, in-place model switching, Blackboard state,
 * screenshot pruning, and game-aware compaction.
 */
export class BrainService {
  #emit;
  #pending = new Map();
  #session;
  #unsubscribe;
  #binding;
  #opening;
  #active;
  #activeRunId;
  #shuttingDown = false;
  #completeFn;
  #webSearchFn;
  #webFetchFn;

  constructor({ emit, completeFn, webSearchFn, webFetchFn } = {}) {
    this.#emit = emit ?? (() => {});
    this.#completeFn = completeFn;
    this.#webSearchFn = webSearchFn ?? webSearch;
    this.#webFetchFn = webFetchFn ?? webFetch;
  }

  #dispatch(op, args, signal, name, toolCallId) {
    if (signal?.aborted) throw new Error('规划已取消');
    const id = randomUUID();
    const sessionId = this.#binding?.session_id;
    if (!sessionId) throw new Error('请先附加游戏窗口');
    const { promise, resolve, reject } = Promise.withResolvers();
    const abort = () => { this.#pending.delete(id); reject(new Error('规划已取消')); };
    signal?.addEventListener('abort', abort, { once: true });
    this.#pending.set(id, (reply) => {
      signal?.removeEventListener('abort', abort);
      resolve(reply);
    });
    this.#emit({ type: 'tool', id, name, op, session_id: sessionId, run_id: this.#activeRunId,
      call_id: toolCallId ?? id, args });
    return promise;
  }

  #buildTools(Type) {
    const strEnum = (values) => Type.Unsafe({ type: 'string', enum: values });
    const taskId = Type.String({ minLength: 32, maxLength: 36 });
    const withGuidance = (instruction, maxLength) => {
      const summary = this.#binding?.memory?.guidanceFor(instruction);
      if (!summary || instruction.includes(summary)) return instruction;
      const guided = `${instruction}\n[已核验手册参考] ${summary}`;
      return guided.length <= maxLength ? guided : instruction;
    };
    const timedTask = Type.Object({
      seconds: Type.Number({ minimum: 0.05, maximum: 3600 }),
      lookahead_seconds: Type.Optional(Type.Number({ minimum: 0.05, maximum: 120 })),
      condition: Type.Optional(strEnum(['task', 'any_task', 'world_epoch', 'state'])),
      task_id: Type.Optional(taskId),
      prompt: Type.Optional(Type.String({ minLength: 1, maxLength: 500 })),
    });
    const controlTool = (name, description, params, op, transform, imageMode = 'none') => ({
      name,
      label: name,
      description,
      parameters: params,
      execute: async (callId, args, signal) => {
        const vision = supportsVision(this.#session?.model);
        if (imageMode === 'required' && !vision) {
          throw new Error('当前 Pi 模型不接收图像，请在设置中连接支持视觉和工具调用的模型');
        }
        const transformed = transform(args);
        const reply = await this.#dispatch(op, transformed, signal, name, callId);
        if (reply.error) return controlToolFailure(reply);
        if (reply.result && this.#binding?.blackboard) {
          this.#binding.blackboard.syncFromContext({
            runtime: Number.isSafeInteger(reply.result.world_epoch) ? { world_epoch: reply.result.world_epoch } : undefined,
            preview: Number.isSafeInteger(reply.result.after_frame_id ?? reply.result.frame_id)
              ? { frame_id: reply.result.after_frame_id ?? reply.result.frame_id } : undefined,
          });
        }
        if (imageMode === 'required' && this.#binding) {
          this.#binding.pendingInspect = reply.result?.after_image ?? reply.result?.image;
        }
        return toolReceipt(reply, { op });
      },
    });
    const stringListPatch = Type.Union([
      Type.Array(Type.String({ maxLength: 400 }), { maxItems: 40 }),
      Type.Object({
        add: Type.Optional(Type.Array(Type.String({ maxLength: 400 }), { maxItems: 20 })),
        remove: Type.Optional(Type.Array(Type.String({ maxLength: 400 }), { maxItems: 20 })),
        replace: Type.Optional(Type.Array(Type.String({ maxLength: 400 }), { maxItems: 40 })),
      }, { additionalProperties: false }),
    ]);

    return [
      {
        name: 'read_blackboard',
        label: 'read_blackboard',
        description: '读取当前游戏会话的结构化世界状态黑板（包含客观事实区与语义世界状态区）。',
        parameters: Type.Object({}, { additionalProperties: false }),
        execute: async () => {
          const snapshot = this.#binding?.blackboard?.snapshot();
          if (!snapshot) throw new Error('黑板尚未初始化');
          return { content: [{ type: 'text', text: JSON.stringify(snapshot) }], details: snapshot };
        },
      },
      {
        name: 'update_blackboard',
        label: 'update_blackboard',
        description: '更新当前游戏会话黑板的语义世界状态（location、phase、inventory、discovered_clues、unlocked、blockers、failed_attempts、notes）。列表字段支持传数组覆盖，或传 { add?, remove?, replace? } 增量更新。',
        parameters: Type.Object({
          location: Type.Optional(Type.Union([Type.String({ maxLength: 300 }), Type.Null()])),
          phase: Type.Optional(Type.Union([Type.String({ maxLength: 300 }), Type.Null()])),
          inventory: Type.Optional(stringListPatch),
          discovered_clues: Type.Optional(stringListPatch),
          unlocked: Type.Optional(stringListPatch),
          blockers: Type.Optional(stringListPatch),
          failed_attempts: Type.Optional(stringListPatch),
          notes: Type.Optional(Type.Union([Type.Record(Type.String(), Type.Any()), Type.Null()])),
        }, { additionalProperties: false }),
        execute: async (_callId, args) => {
          const board = this.#binding?.blackboard;
          if (!board) throw new Error('黑板尚未初始化');
          const updated = board.updateWorldState(args);
          return { content: [{ type: 'text', text: JSON.stringify(updated) }], details: updated };
        },
      },
      {
        name: 'recall_memory',
        label: 'recall_memory',
        description: '按关键词或类别检索当前游戏的跨会话长期记忆（玩法手册、机制、教训、攻略）。',
        parameters: Type.Object({
          query: Type.String({ minLength: 1, maxLength: 300 }),
          kind: Type.Optional(strEnum(['playbook', 'mechanic', 'lesson', 'walkthrough'])),
          limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 20 })),
        }, { additionalProperties: false }),
        execute: async (_callId, args) => {
          const store = this.#binding?.memory;
          if (!store) throw new Error('长期记忆尚未初始化');
          const entries = await store.recall(args);
          return { content: [{ type: 'text', text: JSON.stringify({ count: entries.length, entries }) }], details: { entries } };
        },
      },
      {
        name: 'save_memory',
        label: 'save_memory',
        description: '将已核验的长期游戏知识保存到该游戏预设目录，供后续会话与重开复用（禁止保存密钥/Token）。',
        parameters: Type.Object({
          topic: Type.String({ minLength: 1, maxLength: 160 }),
          kind: strEnum(['playbook', 'mechanic', 'lesson', 'walkthrough']),
          content: Type.String({ minLength: 1, maxLength: 4000 }),
          tags: Type.Optional(Type.Array(Type.String({ minLength: 1, maxLength: 60 }), { maxItems: 12 })),
          evidence: Type.Optional(Type.String({ minLength: 1, maxLength: 300 })),
        }, { additionalProperties: false }),
        execute: async (_callId, args) => {
          const store = this.#binding?.memory;
          if (!store) throw new Error('长期记忆未初始化');
          const saved = await store.save(args);
          return { content: [{ type: 'text', text: JSON.stringify(saved) }], details: saved };
        },
      },
      {
        name: 'web_search',
        label: 'web_search',
        description: '在线检索当前游戏攻略、任务线索、机制说明或道具合成配方。',
        parameters: Type.Object({
          query: Type.String({ minLength: 1, maxLength: 300 }),
          limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 10 })),
        }, { additionalProperties: false }),
        execute: async (_callId, args, signal) => {
          const result = await this.#webSearchFn(args, { signal });
          return { content: [{ type: 'text', text: JSON.stringify(result) }], details: result };
        },
      },
      {
        name: 'web_fetch',
        label: 'web_fetch',
        description: '抓取公开攻略网页的正文内容（自动剥离 HTML 标签并截断，屏蔽本地/内网地址）。',
        parameters: Type.Object({
          url: Type.String({ minLength: 8, maxLength: 1000 }),
          max_chars: Type.Optional(Type.Integer({ minimum: 200, maximum: 16000 })),
        }, { additionalProperties: false }),
        execute: async (_callId, args, signal) => {
          const result = await this.#webFetchFn(args, { signal });
          return { content: [{ type: 'text', text: JSON.stringify(result) }], details: result };
        },
      },
      controlTool('observe_game', '读取当前游戏画面元数据与世界状态（默认不回传原始图片，省上下文；如需查看原始像素请调用 inspect_frame）。', Type.Object({}), 'observe', () => ({}), 'none'),
      controlTool('inspect_frame', '按需取回一张当前游戏画面的原始图像（仅在复杂解谜、图案细节或对摘要存疑时调用，图像仅在当轮可见）。', Type.Object({
        reason: Type.String({ minLength: 1, maxLength: 300, description: '说明为何需要直接查看原始像素画面' }),
      }, { additionalProperties: false }), 'observe', () => ({}), 'required'),
      controlTool('wait_and_observe', '等待一段时间或状态变化后取得最新游戏状态摘要', Type.Object({
        seconds: Type.Number({ minimum: 0.5, maximum: 15 }),
        stop_on_epoch_change: Type.Optional(Type.Boolean()),
        stop_on_state_change: Type.Optional(Type.Boolean()),
      }), 'wait_and_observe', (args) => args, 'none'),
      controlTool('goal_checkpoint', '保存目标计划、摘要或已核验检查点。推进途中只记录计划/进度时务必省略 finish；只有彻底结束当前 Goal 时才传 finish（completed/failed/handoff）。单独保存计划和摘要时可省略 frame_id，新完成子目标或以 completed 结束 Goal 时须提供当前会话取证帧和摘要。', Type.Object({
        subgoals: Type.Optional(Type.Array(Type.Object({
          id: Type.String({ minLength: 1, maxLength: 64 }),
          text: Type.String({ minLength: 1, maxLength: 1000 }),
          status: strEnum(['pending', 'active', 'completed', 'failed']),
        }), { maxItems: 32 })),
        summary: Type.Optional(Type.String({ minLength: 1, maxLength: 2000 })),
        frame_id: Type.Optional(Type.Integer({ minimum: 0, maximum: 99_999_999 })),
        finish: Type.Optional(strEnum(['completed', 'failed', 'handoff'])),
        reason: Type.Optional(Type.String({ minLength: 1, maxLength: 500 })),
      }), 'goal_checkpoint', (args) => args),
      controlTool('set_timer', '后台计时，到期或达到条件时唤醒当前 Goal；立即返回 task_id', timedTask, 'set_timer', (args) => args),
      controlTool('watch_game', '后台等待游戏状态变化、指定任务事件或伴随前瞻定时唤醒（设置 lookahead_seconds 时可在小脑不停止的前提下定期唤醒大脑前瞻排队），立即返回 task_id', timedTask, 'watch_game', (args) => args),
      controlTool('cancel_timer', '取消当前 Goal 的计时器', Type.Object({ task_id: taskId }), 'cancel_timer', (args) => args),
      controlTool('list_tasks', '查询当前 Goal 的后台任务', Type.Object({ active: Type.Optional(Type.Boolean()) }), 'list_tasks', (args) => args),
      controlTool('task_status', '查询当前 Goal 后台任务状态', Type.Object({ task_id: taskId }), 'task_status', (args) => args),
      controlTool('cancel_task', '取消当前 Goal 的后台任务', Type.Object({ task_id: taskId }), 'cancel_task', (args) => args),
      controlTool('focus_game', '尝试将当前附加的游戏切回前台', Type.Object({}), 'focus_game', () => ({})),
      controlTool('claim_delegate', '在开启 Bypass 自动授权且未触发玩家急停时，为当前会话主动获取或恢复委托托管权限', Type.Object({}), 'claim_delegate', () => ({})),
      controlTool('get_studio_context', '查看游戏预设、授权、模型状态与近期时间轴', Type.Object({}), 'get_studio_context', () => ({})),
      controlTool('inspect_recent_decisions', '检查近期模型决策与输入结果', Type.Object({
        limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 32 })),
      }), 'inspect_recent_decisions', (args) => args),
      controlTool('stop_execution', '停止当前连续执行、有界执行和动作序列，释放输入并保留现有委托', Type.Object({}), 'stop', () => ({ reason: 'Pi 停止执行' })),
      controlTool(HANDOFF_TOOL.name, HANDOFF_TOOL.description, parameters(HANDOFF_TOOL), 'stop', ({ reason }) => ({ reason })),
      ...brainGameTools().map((definition) => controlTool(definition.name, definition.description, definition.parameters, definition.name, (args) => {
        const { session_id: _sessionId, ...validated } = validateGameTool(definition.name, args);
        if (definition.name === 'add_goal' || definition.name === 'reset_goal') {
          const schema = definition.parameters.properties;
          if (validated.instruction) validated.instruction = withGuidance(validated.instruction, schema.instruction.maxLength);
          if (validated.goals) {
            validated.goals = validated.goals.map((goal) => ({ ...goal,
              instruction: withGuidance(goal.instruction, schema.goals.items.properties.instruction.maxLength),
            }));
          }
        }
        return validated;
      }, 'none')),
    ];
  }

  async open(message) {
    if (this.#shuttingDown || this.#opening || this.#active) throw new Error('请先取消旧对话');
    const setup = { session_id: message.session_id, cancelled: false };
    this.#opening = setup;
    let candidate;
    try {
      const registry = await buildRegistry();
      const { agentDir, authStorage, modelRegistry, ompProviders, createAgentSession, DefaultResourceLoader, SessionManager, SettingsManager } = registry;
      const model = resolveModel(message, registry);
      if (message.fast != null) resolveFastModel(message.fast, registry);
      thinkingLevel(message.fast?.thinking_level);
      const level = thinkingLevel(message.thinking_level);
      const { session_id, fast, playbook, semantic_actions } = message;
      const systemPrompt = modelPrompt(`${STRATEGIC_PROMPT}\n${GOAL_PROMPT}`, playbook, semantic_actions, message.pi_prompt, message.system_prompt);

      // Hot-switch model/prompt in place when reopening the same active session so history is never wiped.
      if (this.#session && this.#binding?.session_id === session_id && !setup.cancelled) {
        const current = this.#session;
        const previousModel = current.model;
        if (!previousModel || previousModel.provider !== model.provider || previousModel.id !== model.id) {
          await current.setModel(model);
        }
        if (level !== undefined) current.setThinkingLevel(level);
        this.#binding.registry = registry;
        this.#binding.model = current.model;
        this.#binding.fast = fast;
        this.#binding.playbook = playbook;
        this.#binding.systemPrompt = systemPrompt;
        this.#binding.thinkingLevel = current.thinkingLevel;
        this.#binding.acceptsImages = supportsVision(current.model);
        const nextExtensionId = message.extension_id ?? this.#binding.blackboard.snapshot().extension_id;
        this.#binding.blackboard.setMeta({
          extension_id: nextExtensionId,
          profile_id: message.profile_id ?? this.#binding.blackboard.snapshot().profile_id,
        });
        if (nextExtensionId !== this.#binding.memory?.extensionId) {
          this.#binding.memory = new MemoryStore({ extensionId: nextExtensionId });
        }
        this.#binding.context = latestContext(this.#binding.context, message.context);
        this.#binding.blackboard.syncFromContext(this.#binding.context);
        return {
          provider: current.model?.provider,
          model: current.model?.id,
          thinking_level: current.thinkingLevel,
          image: supportsVision(current.model),
          thinking: current.model?.reasoning ?? false,
          source: current.model?.provider && ompProviders.has(current.model.provider) ? 'omp' : 'pi',
          resumed: true,
        };
      }

      const blackboard = new BlackboardStore({
        sessionId: session_id,
        extension_id: message.extension_id ?? null,
        profile_id: message.profile_id ?? null,
      });
      const memory = new MemoryStore({ extensionId: message.extension_id ?? null });
      const state = {
        session_id,
        fast,
        playbook,
        registry,
        model,
        systemPrompt,
        thinkingLevel: level,
        acceptsImages: supportsVision(model),
        imageBudget: 0,
        attachLiveImage: false,
        pendingInspect: undefined,
        blackboard,
        memory,
        context: undefined,
      };

      const settingsManager = SettingsManager.inMemory();
      const loader = new DefaultResourceLoader({
        cwd: process.cwd(),
        agentDir,
        settingsManager,
        extensionFactories: [createBrainExtension({ getState: () => this.#binding, completeFn: this.#completeFn })],
        noExtensions: true,
        noSkills: true,
        noPromptTemplates: true,
        noThemes: true,
        agentsFilesOverride: () => [],
        systemPromptOverride: () => state.systemPrompt,
      });
      await loader.reload();
      const { Type } = await import('typebox');
      const tools = this.#buildTools(Type);
      if (setup.cancelled) throw new Error('规划会话已关闭');

      const sessionDir = brainSessionDir(session_id);
      const sessionManager = sessionDir
        ? SessionManager.continueRecent(process.cwd(), sessionDir)
        : SessionManager.inMemory();

      ({ session: candidate } = await createAgentSession({
        agentDir,
        authStorage,
        modelRegistry,
        model,
        thinkingLevel: level,
        resourceLoader: loader,
        sessionManager,
        settingsManager,
        customTools: tools,
        tools: tools.map(({ name }) => name),
      }));
      if (setup.cancelled) throw new Error('规划会话已关闭');

      state.model = candidate.model;
      state.thinkingLevel = candidate.thinkingLevel;
      state.acceptsImages = supportsVision(candidate.model);
      const afterToolCall = candidate.agent.afterToolCall;
      candidate.agent.afterToolCall = (context, signal) => toolErrorStatus(context.result)
        ?? afterToolCall?.(context, signal);

      const stopListening = candidate.subscribe((event) => {
        if (event.type === 'message_end' && event.message.role === 'assistant') {
          const { content } = event.message;
          const text = content.filter((part) => part.type === 'text').map((part) => part.text).join('\n');
          const thinking = content.filter((part) => part.type === 'thinking').map((part) => part.thinking).join('\n');
          const { stopReason, errorMessage } = event.message;
          this.#emit({
            type: 'assistant_turn',
            run_id: this.#activeRunId,
            text,
            thinking,
            status: stopReason,
            ...(stopReason === 'error' && errorMessage ? { error: errorMessage } : {}),
          });
        }
        if (event.type !== 'message_update') return;
        const update = event.assistantMessageEvent;
        if (update.type === 'text_delta') this.#emit({ type: 'delta', run_id: this.#activeRunId, text: update.delta });
        else if (update.type === 'thinking_delta') this.#emit({ type: 'thinking_delta', run_id: this.#activeRunId, text: update.delta });
      });

      state.context = latestContext(this.#binding?.session_id === session_id ? this.#binding.context : undefined, message.context);
      blackboard.syncFromContext(state.context);
      this.#unsubscribe?.();
      this.#session?.dispose();
      this.#unsubscribe = stopListening;
      this.#session = candidate;
      this.#binding = state;
      candidate = undefined;
      return {
        provider: this.#session.model?.provider,
        model: this.#session.model?.id,
        thinking_level: this.#session.thinkingLevel,
        image: supportsVision(this.#session.model),
        thinking: this.#session.model?.reasoning ?? false,
        source: this.#session.model?.provider && ompProviders.has(this.#session.model.provider) ? 'omp' : 'pi',
        resumed: sessionDir ? this.#session.messages.length > 0 : false,
      };
    } finally {
      this.#opening = undefined;
      candidate?.dispose();
    }
  }

  async closeBinding(sessionId) {
    const matches = (target) => target && (sessionId === undefined || target.session_id === sessionId);
    if (matches(this.#opening)) this.#opening.cancelled = true;
    if (matches(this.#binding)) {
      const closing = this.#session;
      this.#session = undefined;
      this.#binding = undefined;
      this.#unsubscribe?.();
      this.#unsubscribe = undefined;
      try {
        await closing?.abort();
      } finally {
        closing?.dispose();
      }
    }
    return { closed: true };
  }

  latestState(sessionId, context) {
    if (this.#binding && this.#binding.session_id === sessionId) {
      this.#binding.context = latestContext(this.#binding.context, context);
      this.#binding.blackboard?.syncFromContext(this.#binding.context);
    }
  }

  toolResponse(message) {
    const reply = this.#pending.get(message.tool_id);
    this.#pending.delete(message.tool_id);
    reply?.(message);
  }

  async cancel() {
    await this.#session?.abort();
    await this.#active;
    return { cancelled: true };
  }

  async prompt({ text, context, run_id }) {
    if (!this.#session || this.#opening || this.#active) throw new Error('请先连接模型或等待当前回复');
    this.#binding.context = latestContext(this.#binding.context, context);
    this.#binding.blackboard?.syncFromContext(this.#binding.context);
    const current = this.#session;
    this.#activeRunId = run_id;
    try {
      this.#active = current.prompt(text);
      await this.#active;
      const final = current.messages.findLast((item) => item.role === 'assistant');
      if (final?.stopReason === 'error') throw new Error(final.errorMessage || 'Pi 未提供具体失败原因');
      return { text: current.getLastAssistantText() };
    } finally {
      this.#active = undefined;
      this.#activeRunId = undefined;
    }
  }

  async listModels() {
    return listAvailableModels(this.#session);
  }

  get activeSession() {
    return this.#session;
  }

  get currentBinding() {
    return this.#binding;
  }

  async handle(message) {
    if (message.op === 'tool_response') {
      this.toolResponse(message);
      return null;
    }
    if (message.op === 'latest_state') {
      this.latestState(message.session_id, message.context);
      return null;
    }
    let result;
    if (message.op === 'open') result = await this.open(message);
    else if (message.op === 'list_models') result = await this.listModels();
    else if (message.op === 'close_binding') result = await this.closeBinding(message.session_id);
    else if (message.op === 'cancel') result = await this.cancel();
    else if (message.op === 'prompt') result = await this.prompt(message);
    else throw new Error('未知 Pi 请求');
    return result;
  }

  async shutdown() {
    this.#shuttingDown = true;
    await this.closeBinding();
  }
}
