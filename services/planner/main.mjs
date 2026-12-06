/**
 * Planner service bridging Pi SDK (`@earendil-works/pi-coding-agent`, MIT)
 * with Lumine Play Studio control RPC. See ../../THIRD_PARTY_NOTICES.md.
 */
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { createInterface } from 'node:readline';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { AuthStorage, createAgentSession, DefaultResourceLoader, getAgentDir, ModelRegistry, SessionManager } from '@earendil-works/pi-coding-agent';
import { Type } from 'typebox';
import YAML from 'yaml';

const output = (value) => process.stdout.write(`${JSON.stringify(value)}\n`);
const pending = new Map();
let session;
let unsubscribe;
let binding;
let opening = false;
let active;

const EFFORT_SUFFIX = /:(?:minimal|low|medium|high|max|auto|xhigh)$/i;

function getOmpAgentDir() {
  const custom = process.env.OMP_AGENT_DIR?.trim();
  return custom || join(homedir(), '.omp', 'agent');
}

function readStructuredFile(filePath) {
  if (!existsSync(filePath)) return null;
  try {
    const raw = readFileSync(filePath, 'utf8');
    if (filePath.endsWith('.json')) return JSON.parse(raw);
    return YAML.parse(raw);
  } catch {
    return null;
  }
}

function parseModelRole(value) {
  if (typeof value !== 'string') return null;
  const cleaned = value.trim().replace(EFFORT_SUFFIX, '');
  const slash = cleaned.indexOf('/');
  if (slash <= 0 || slash >= cleaned.length - 1) return null;
  return { provider: cleaned.slice(0, slash), id: cleaned.slice(slash + 1) };
}

function buildRegistry() {
  const agentDir = getAgentDir();
  const authStorage = AuthStorage.create(join(agentDir, 'auth.json'));
  const modelRegistry = ModelRegistry.create(authStorage, join(agentDir, 'models.json'));
  const ompDir = getOmpAgentDir();
  const ompProviders = new Set();
  const sources = [];

  if (existsSync(join(agentDir, 'auth.json')) || existsSync(join(agentDir, 'models.json'))) {
    sources.push('pi');
  }

  for (const filename of ['models.yml', 'models.yaml', 'models.json']) {
    const parsed = readStructuredFile(join(ompDir, filename));
    const providers = parsed && typeof parsed === 'object' ? parsed.providers : null;
    if (!providers || typeof providers !== 'object') continue;
    for (const [providerName, providerConfig] of Object.entries(providers)) {
      if (!providerName || !providerConfig || typeof providerConfig !== 'object') continue;
      try {
        modelRegistry.registerProvider(providerName, providerConfig);
        ompProviders.add(providerName);
      } catch { /* ignore malformed custom provider entry */ }
    }
    if (ompProviders.size > 0) {
      sources.push('omp');
      break;
    }
  }

  let ompDefault = null;
  for (const filename of ['config.yml', 'config.yaml', 'config.json']) {
    const parsed = readStructuredFile(join(ompDir, filename));
    const roleDefault = parsed?.modelRoles?.default ?? parsed?.defaultModel ?? null;
    const candidate = parseModelRole(roleDefault);
    if (candidate) {
      ompDefault = candidate;
      break;
    }
  }

  return { agentDir, authStorage, modelRegistry, ompProviders, ompDefault, sources };
}

function pickDefaultVisionModel(modelRegistry, ompDefault) {
  const available = typeof modelRegistry.getAvailable === 'function' ? modelRegistry.getAvailable() : [];
  const isVision = (item) => Array.isArray(item?.input) && item.input.includes('image');
  if (ompDefault) {
    const preferred = available.find((item) => item.provider === ompDefault.provider && item.id === ompDefault.id);
    if (preferred && isVision(preferred)) return preferred;
  }
  return available.find(isVision) ?? undefined;
}

function dispatch(op, args, signal, name, toolCallId, rawArgs) {
  if (signal?.aborted) throw new Error('规划已取消');
  const id = randomUUID();
  const sessionId = binding?.session_id;
  if (!sessionId) throw new Error('请先附加游戏窗口');
  const { promise, resolve, reject } = Promise.withResolvers();
  const abort = () => { pending.delete(id); reject(new Error('规划已取消')); };
  signal?.addEventListener('abort', abort, { once: true });
  pending.set(id, (error, result) => {
    signal?.removeEventListener('abort', abort);
    if (error) reject(new Error(error)); else resolve(result);
  });
  output({ type: 'tool', id, name, op, session_id: sessionId,
    call_id: toolCallId ?? id, tool_call_id: toolCallId ?? null, args: rawArgs ?? args, ...args });
  return promise;
}


function tool(name, description, parameters, op, transform, includeImage = false) {
  return {
    name, label: name, description, parameters,
    async execute(callId, args, signal) {
      if (includeImage && !session?.model?.input.includes('image')) {
        throw new Error('当前 Pi 模型不接收图像，请在设置中连接支持视觉和工具调用的模型');
      }
      const transformed = transform(args);
      const response = await dispatch(op, transformed, signal, name, callId, args);
      const { image, ...details } = response;
      if (details.error) throw new Error(details.error);
      if (op === 'execute' && !details.input_sent) {
        return { content: [{ type: 'text', text: 'Lumine 返回空动作，执行端未发送键鼠。游戏目标未获验证。' }], details };
      }
      const content = [{ type: 'text', text: JSON.stringify(details) }];
      if (image && includeImage) content.push({ type: 'image', data: image, mimeType: 'image/jpeg' });
      return { content, details };
    },
  };
}

async function open(message) {
  if (opening || active) throw new Error('请先取消旧对话');
  opening = true;
  try {
    unsubscribe?.();
    session?.dispose();
    session = undefined;
    const { agentDir, authStorage, modelRegistry, ompProviders, ompDefault } = buildRegistry();
    const explicit = Boolean(message.provider || message.model);
    const model = message.provider && message.model
      ? modelRegistry.find(message.provider, message.model)
      : explicit
        ? undefined
        : pickDefaultVisionModel(modelRegistry, ompDefault);
    if (explicit && !model) throw new Error('Pi / omp provider 或模型不存在');
    const loader = new DefaultResourceLoader({
      cwd: process.cwd(), agentDir,
      noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true,
      agentsFilesOverride: () => [],
      systemPromptOverride: () => `你是 Lumine Play Studio 的中文共玩助手。观察当前游戏再建议或执行。仅在用户要求执行时调用 execute_subgoal。每批后必须重新调用 observe_game，并根据新画面确认进展。执行端接受了输入也不能证明游戏目标完成。空动作表示没有发送键鼠，不得报告已操作。目标完成、画面不确定或需要玩家接管时停止。你不能自行授予输入权限。${message.pi_prompt ?? ''}`,
    });
    await loader.reload();
    const tools = [
      tool('observe_game', '取得当前游戏画面', Type.Object({}), 'observe', () => ({}), true),
      tool('execute_subgoal', '在已有授权下执行一批短时动作。每批后重新观察。', Type.Object({ instruction: Type.String({ minLength: 1, maxLength: 2000 }) }), 'execute', ({ instruction }) => ({ instruction })),
      tool('stop_execution', '停止执行并释放当前输入', Type.Object({}), 'stop', () => ({ reason: 'Pi 停止执行' })),
      tool('request_handoff', '停止执行并请玩家接管', Type.Object({ reason: Type.String({ minLength: 1, maxLength: 500 }) }), 'stop', ({ reason }) => ({ reason })),
    ];
    ({ session } = await createAgentSession({ agentDir, authStorage, modelRegistry, model, resourceLoader: loader, sessionManager: SessionManager.inMemory(), customTools: tools, tools: tools.map(({ name }) => name) }));
    binding = { session_id: message.session_id };
    unsubscribe = session.subscribe((event) => {
      if (event.type !== 'message_update') return;
      const update = event.assistantMessageEvent;
      if (update.type === 'text_delta') output({ type: 'delta', text: update.delta });
      else if (update.type === 'thinking_delta') output({ type: 'thinking', text: update.delta });
    });
    return {
      provider: session.model?.provider,
      model: session.model?.id,
      image: session.model?.input.includes('image') ?? false,
      thinking: session.model?.reasoning ?? false,
      source: session.model?.provider && ompProviders.has(session.model.provider) ? 'omp' : 'pi',
    };
  } finally { opening = false; }
}

function listModels() {
  const { modelRegistry, ompProviders, ompDefault, sources } = buildRegistry();
  const available = typeof modelRegistry.getAvailable === 'function' ? modelRegistry.getAvailable() : [];
  const recommended = pickDefaultVisionModel(modelRegistry, ompDefault);
  const models = available
    .map((item) => ({
      provider: String(item.provider ?? ''),
      id: String(item.id ?? ''),
      name: String(item.name ?? item.id ?? ''),
      image: Array.isArray(item.input) && item.input.includes('image'),
      thinking: Boolean(item.reasoning),
      available: true,
      source: ompProviders.has(String(item.provider ?? '')) ? 'omp' : 'pi',
    }))
    .filter((item) => item.provider && item.id)
    .sort((left, right) => {
      const leftRec = recommended && left.provider === recommended.provider && left.id === recommended.id;
      const rightRec = recommended && right.provider === recommended.provider && right.id === recommended.id;
      if (leftRec !== rightRec) return leftRec ? -1 : 1;
      if (left.image !== right.image) return left.image ? -1 : 1;
      if (left.source !== right.source) return left.source === 'omp' ? -1 : 1;
      const byProvider = left.provider.localeCompare(right.provider);
      return byProvider !== 0 ? byProvider : left.id.localeCompare(right.id);
    });
  return {
    models,
    available_count: models.length,
    vision_count: models.filter((item) => item.image).length,
    sources,
    recommended: recommended
      ? {
          provider: recommended.provider,
          model: recommended.id,
          name: recommended.name ?? recommended.id,
          image: Array.isArray(recommended.input) && recommended.input.includes('image'),
          source: ompProviders.has(recommended.provider) ? 'omp' : 'pi',
        }
      : null,
    active: session?.model
      ? {
          provider: session.model.provider,
          model: session.model.id,
          image: session.model.input?.includes('image') ?? false,
          thinking: Boolean(session.model.reasoning),
          source: ompProviders.has(session.model.provider) ? 'omp' : 'pi',
        }
      : null,
  };
}

async function handle(message) {
  if (message.op === 'tool_response') {
    const reply = pending.get(message.tool_id);
    pending.delete(message.tool_id);
    reply?.(message.error, message.result);
    return;
  }
  try {
    let result;
    if (message.op === 'open') result = await open(message);
    else if (message.op === 'list_models') result = listModels();
    else if (message.op === 'cancel') {
      await session?.abort();
      await active;
      result = { cancelled: true };
    } else if (message.op === 'prompt') {
      if (!session || opening || active) throw new Error('请先连接模型或等待当前回复');
      active = session.prompt(message.text);
      try {
        await active;
        const final = session.messages.findLast((item) => item.role === 'assistant');
        if (final?.stopReason === 'error') throw new Error(final.errorMessage ?? 'Pi 请求失败');
        result = { text: session.getLastAssistantText() };
      } finally { active = undefined; }
    } else throw new Error('未知 Pi 请求');
    output({ type: 'result', id: message.id, result });
  } catch (error) { output({ type: 'result', id: message.id, error: String(error.message ?? error) }); }
}

const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
lines.on('line', (line) => {
  try { void handle(JSON.parse(line)); }
  catch { output({ type: 'error', error: '无效 Pi 请求' }); }
});
lines.once('close', async () => {
  try {
    await session?.abort();
    unsubscribe?.();
    session?.dispose();
  } finally {
    // Provider connections can retain Node handles after the session is disposed.
    process.exit();
  }
});
