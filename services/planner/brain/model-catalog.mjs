import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

const EFFORT_SUFFIX = /:(?:minimal|low|medium|high|max|auto|xhigh)$/i;
export const THINKING_LEVELS = new Set(['off', 'minimal', 'low', 'medium', 'high', 'xhigh']);

function getOmpAgentDir() {
  const custom = process.env.OMP_AGENT_DIR?.trim();
  return custom || join(homedir(), '.omp', 'agent');
}

function readStructuredFile(filePath, YAML) {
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

export function supportsVision(model) {
  return Array.isArray(model?.input) && model.input.includes('image');
}

export function thinkingLevel(value) {
  if (value !== undefined && !THINKING_LEVELS.has(value)) throw new Error('无效的 Pi thinking_level');
  return value;
}

/**
 * Load Pi + omp auth, model registry, and SDK factories.
 */
export async function buildRegistry() {
  const { AuthStorage, createAgentSession, DefaultResourceLoader, getAgentDir, ModelRegistry, SessionManager, SettingsManager } =
    await import('@earendil-works/pi-coding-agent');
  const { default: YAML } = await import('yaml');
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
    const parsed = readStructuredFile(join(ompDir, filename), YAML);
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
    const parsed = readStructuredFile(join(ompDir, filename), YAML);
    const roleDefault = parsed?.modelRoles?.default ?? parsed?.defaultModel ?? null;
    const candidate = parseModelRole(roleDefault);
    if (candidate) {
      ompDefault = candidate;
      break;
    }
  }

  return {
    agentDir, authStorage, modelRegistry, ompProviders, ompDefault, sources,
    createAgentSession, DefaultResourceLoader, SessionManager, SettingsManager,
  };
}

/**
 * Pick default Brain model: prefer ompDefault, else vision-capable, else first available.
 * Brain defaults to structured blackboard/summaries so pure-text models work too.
 */
export function pickDefaultModel(modelRegistry, ompDefault) {
  const available = typeof modelRegistry.getAvailable === 'function' ? modelRegistry.getAvailable() : [];
  if (ompDefault) {
    const preferred = available.find((item) => item.provider === ompDefault.provider && item.id === ompDefault.id);
    if (preferred) return preferred;
  }
  return available.find(supportsVision) ?? available[0] ?? undefined;
}

export function resolveModel(message, { modelRegistry, ompDefault }) {
  if (!message.provider && !message.model) return pickDefaultModel(modelRegistry, ompDefault);
  const model = message.provider && message.model && modelRegistry.find(message.provider, message.model);
  if (!model) throw new Error('Pi / omp provider 或模型不存在');
  return model;
}

export function resolveFastModel(fast, registry) {
  if (typeof fast?.provider !== 'string' || !fast.provider || typeof fast.model !== 'string' || !fast.model) {
    throw new Error('快脑需要指定 provider 和 model');
  }
  const model = resolveModel(fast, registry);
  if (!supportsVision(model)) throw new Error('快脑模型必须支持观察游戏画面');
  return model;
}

export async function listAvailableModels(activeSession) {
  const { modelRegistry, ompProviders, ompDefault, sources } = await buildRegistry();
  const available = typeof modelRegistry.getAvailable === 'function' ? modelRegistry.getAvailable() : [];
  const recommended = pickDefaultModel(modelRegistry, ompDefault);
  const models = available
    .map((item) => ({
      provider: String(item.provider ?? ''),
      id: String(item.id ?? ''),
      name: String(item.name ?? item.id ?? ''),
      image: supportsVision(item),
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
          image: supportsVision(recommended),
          source: ompProviders.has(recommended.provider) ? 'omp' : 'pi',
        }
      : null,
    active: activeSession?.model
      ? {
          provider: activeSession.model.provider,
          model: activeSession.model.id,
          image: supportsVision(activeSession.model),
          thinking: Boolean(activeSession.model.reasoning),
          source: ompProviders.has(activeSession.model.provider) ? 'omp' : 'pi',
        }
      : null,
  };
}
