import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { redact } from '../../control/ag-ui.mjs';

const MAX_BLACKBOARD_BYTES = 16 * 1024;
const MAX_RECENT_ACTIONS = 16;
const MAX_ARRAY_ITEMS = 40;
const SESSION_HEX = /^[a-fA-F0-9]{32}$/;

function createEmptyBlackboard(sessionId, { extension_id = null, profile_id = null } = {}) {
  return {
    schema_version: 1,
    session_id: sessionId,
    extension_id,
    profile_id,
    version: 0,
    updated_at: new Date().toISOString(),
    facts: {
      world_epoch: null,
      interaction_mode: 'unknown',
      latest_frame_id: null,
      motor_state: 'idle',
      active_goal: null,
      goal_queue: [],
      executor_digest: null,
      latest_observation: null,
      recent_actions: [],
    },
    world_state: {
      location: null,
      phase: null,
      inventory: [],
      discovered_clues: [],
      unlocked: [],
      blockers: [],
      failed_attempts: [],
      notes: {},
    },
  };
}

function cleanString(value, limit = 600) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed ? trimmed.slice(0, limit) : null;
}

function cleanStringList(values, limit = MAX_ARRAY_ITEMS, itemLimit = 400) {
  if (!Array.isArray(values)) return [];
  const seen = new Set();
  const result = [];
  for (const item of values) {
    const cleaned = cleanString(String(item ?? ''), itemLimit);
    if (!cleaned || seen.has(cleaned)) continue;
    seen.add(cleaned);
    result.push(cleaned);
    if (result.length >= limit) break;
  }
  return result;
}

function applyListPatch(current, patch) {
  const items = [...current];
  if (Array.isArray(patch?.replace)) return cleanStringList(patch.replace);
  if (Array.isArray(patch?.remove)) {
    const toRemove = new Set(patch.remove.map((v) => String(v ?? '').trim()).filter(Boolean));
    for (let i = items.length - 1; i >= 0; i--) {
      if (toRemove.has(items[i])) items.splice(i, 1);
    }
  }
  if (Array.isArray(patch?.add)) {
    for (const raw of patch.add) {
      const cleaned = cleanString(String(raw ?? ''), 400);
      if (cleaned && !items.includes(cleaned)) items.push(cleaned);
    }
  }
  return items.slice(-MAX_ARRAY_ITEMS);
}

function sanitizeNotes(notes) {
  if (!notes || typeof notes !== 'object' || Array.isArray(notes)) return {};
  const entries = Object.entries(notes).slice(0, 32);
  const out = {};
  for (const [k, v] of entries) {
    const key = cleanString(String(k), 64);
    if (!key || v === null || v === undefined) continue;
    out[key] = typeof v === 'string' ? v.slice(0, 600) : v;
  }
  return out;
}

function enforceBudget(board) {
  let serialized = JSON.stringify(board);
  while (Buffer.byteLength(serialized, 'utf8') > MAX_BLACKBOARD_BYTES && board.facts.recent_actions.length > 0) {
    board.facts.recent_actions.shift();
    serialized = JSON.stringify(board);
  }
  while (Buffer.byteLength(serialized, 'utf8') > MAX_BLACKBOARD_BYTES && board.world_state.failed_attempts.length > 0) {
    board.world_state.failed_attempts.shift();
    serialized = JSON.stringify(board);
  }
  while (Buffer.byteLength(serialized, 'utf8') > MAX_BLACKBOARD_BYTES && board.world_state.discovered_clues.length > 0) {
    board.world_state.discovered_clues.shift();
    serialized = JSON.stringify(board);
  }
  if (Buffer.byteLength(serialized, 'utf8') > MAX_BLACKBOARD_BYTES) {
    throw new Error('黑板状态超出 16 KiB 容量上限，请精简字段后重试');
  }
  return serialized;
}

export function blackboardFilePath(sessionId, dataDir = process.env.LUMINE_STUDIO_DATA) {
  if (!dataDir || typeof sessionId !== 'string' || !SESSION_HEX.test(sessionId)) return null;
  return join(dataDir, 'sessions', sessionId.toLowerCase(), 'blackboard.json');
}

/**
 * Durable per-session working memory separating objective Control facts
 * from Brain-maintained semantic world state.
 */
export class BlackboardStore {
  #filePath;
  #board;

  constructor({ sessionId, dataDir = process.env.LUMINE_STUDIO_DATA, extension_id = null, profile_id = null } = {}) {
    this.#filePath = blackboardFilePath(sessionId, dataDir);
    this.#board = this.#loadOrInit(sessionId, { extension_id, profile_id });
  }

  #loadOrInit(sessionId, meta) {
    if (this.#filePath && existsSync(this.#filePath)) {
      try {
        const parsed = JSON.parse(readFileSync(this.#filePath, 'utf8'));
        if (parsed && typeof parsed === 'object' && parsed.session_id === sessionId) {
          return {
            ...createEmptyBlackboard(sessionId, meta),
            ...parsed,
            extension_id: parsed.extension_id ?? meta.extension_id ?? null,
            profile_id: parsed.profile_id ?? meta.profile_id ?? null,
            facts: { ...createEmptyBlackboard(sessionId).facts, ...(parsed.facts ?? {}) },
            world_state: { ...createEmptyBlackboard(sessionId).world_state, ...(parsed.world_state ?? {}) },
          };
        }
      } catch {
        // Ignore corrupted file only if unreadable, fall through to fresh board without overwriting until valid write.
      }
    }
    return createEmptyBlackboard(sessionId, meta);
  }

  #persist(next) {
    const safe = redact(next);
    const serialized = enforceBudget(safe);
    if (this.#filePath) {
      mkdirSync(dirname(this.#filePath), { recursive: true });
      const temp = `${this.#filePath}.new`;
      writeFileSync(temp, `${serialized}\n`, { mode: 0o600 });
      renameSync(temp, this.#filePath);
    }
    this.#board = safe;
    return this.snapshot();
  }

  get filePath() {
    return this.#filePath;
  }

  snapshot() {
    return structuredClone(this.#board);
  }

  setMeta({ extension_id, profile_id } = {}) {
    const next = this.snapshot();
    let changed = false;
    if (extension_id !== undefined && extension_id !== next.extension_id) {
      next.extension_id = extension_id;
      changed = true;
    }
    if (profile_id !== undefined && profile_id !== next.profile_id) {
      next.profile_id = profile_id;
      changed = true;
    }
    if (!changed) return this.snapshot();
    next.version += 1;
    next.updated_at = new Date().toISOString();
    return this.#persist(next);
  }

  /**
   * Synchronize objective runtime/executor facts from Control context snapshots.
   */
  syncFromContext(context) {
    if (!context || typeof context !== 'object') return this.snapshot();
    const next = this.snapshot();
    const facts = next.facts;
    const prevJson = JSON.stringify(facts);

    if (Number.isSafeInteger(context.runtime?.world_epoch)) facts.world_epoch = context.runtime.world_epoch;
    if (typeof context.runtime?.interaction_mode === 'string') facts.interaction_mode = context.runtime.interaction_mode;
    if (Number.isSafeInteger(context.preview?.frame_id)) facts.latest_frame_id = context.preview.frame_id;
    const cerebellum = context.cerebellum && typeof context.cerebellum === 'object' ? context.cerebellum : null;
    if (typeof cerebellum?.state === 'string') facts.motor_state = cerebellum.state;
    else if (typeof context.motor?.state === 'string') facts.motor_state = context.motor.state;

    if (typeof cerebellum?.active_goal?.instruction === 'string') {
      facts.active_goal = cerebellum.active_goal.instruction.slice(0, 600);
    } else if (typeof context.motor?.instruction === 'string') {
      facts.active_goal = context.motor.instruction.slice(0, 600);
    } else if (facts.motor_state === 'idle' || facts.motor_state === 'stopped') {
      facts.active_goal = null;
    }

    const queue = Array.isArray(cerebellum?.queue) ? cerebellum.queue : context.motor?.queue;
    if (Array.isArray(queue)) {
      facts.goal_queue = queue.slice(0, 12).map((item) => ({
        goal_id: item?.goal_id ?? null,
        mode: item?.mode ?? 'execute',
        instruction: typeof item?.instruction === 'string' ? item.instruction.slice(0, 240) : '',
        status: item?.status ?? 'pending',
      }));
    }

    if (typeof context.executor_digest === 'string' && context.executor_digest.trim()) {
      facts.executor_digest = context.executor_digest.trim().slice(0, 1000);
    } else if (Array.isArray(cerebellum?.recent_thoughts) && cerebellum.recent_thoughts.length > 0) {
      facts.executor_digest = cerebellum.recent_thoughts
        .slice(-3)
        .map((item) => (typeof item === 'string' ? item : item?.thought ?? ''))
        .filter(Boolean)
        .join(' | ')
        .slice(0, 1000) || facts.executor_digest;
    } else if (Array.isArray(context.motor?.recent_thoughts) && context.motor.recent_thoughts.length > 0) {
      facts.executor_digest = context.motor.recent_thoughts.slice(-3).join(' | ').slice(0, 1000);
    }
    if (typeof context.latest_observation === 'string' && context.latest_observation.trim()) {
      facts.latest_observation = context.latest_observation.trim().slice(0, 1000);
    } else if (cerebellum?.last_observation?.summary) {
      facts.latest_observation = String(cerebellum.last_observation.summary).trim().slice(0, 1000);
    }

    if (Array.isArray(context.summary) && context.summary.length > 0) {
      const merged = [...facts.recent_actions];
      for (const item of context.summary) {
        if (!item || typeof item !== 'object') continue;
        const summary = cleanString(String(item.title ?? item.type ?? ''), 200);
        if (!summary) continue;
        const entry = {
          type: item.type ?? 'event',
          source: item.source ?? null,
          title: summary,
          world_epoch: Number.isSafeInteger(item.world_epoch) ? item.world_epoch : null,
          input_sent: typeof item.input_sent === 'boolean' ? item.input_sent : null,
        };
        const last = merged.at(-1);
        if (!last || last.title !== entry.title || last.world_epoch !== entry.world_epoch || last.type !== entry.type) {
          merged.push(entry);
        }
      }
      facts.recent_actions = merged.slice(-MAX_RECENT_ACTIONS);
    }

    if (JSON.stringify(facts) === prevJson) return this.snapshot();
    next.version += 1;
    next.updated_at = new Date().toISOString();
    return this.#persist(next);
  }

  /**
   * Update Brain-owned semantic world_state fields.
   */
  updateWorldState(patch = {}) {
    if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
      throw new TypeError('blackboard patch 必须是对象');
    }
    const next = this.snapshot();
    const ws = next.world_state;

    if (Object.hasOwn(patch, 'location')) {
      ws.location = patch.location === null ? null : cleanString(String(patch.location), 300);
    }
    if (Object.hasOwn(patch, 'phase')) {
      ws.phase = patch.phase === null ? null : cleanString(String(patch.phase), 300);
    }
    for (const listField of ['inventory', 'discovered_clues', 'unlocked', 'blockers', 'failed_attempts']) {
      if (!Object.hasOwn(patch, listField)) continue;
      const val = patch[listField];
      if (Array.isArray(val)) ws[listField] = cleanStringList(val);
      else if (val && typeof val === 'object') ws[listField] = applyListPatch(ws[listField], val);
    }
    if (Object.hasOwn(patch, 'notes')) {
      if (patch.notes === null) ws.notes = {};
      else if (patch.notes && typeof patch.notes === 'object' && !Array.isArray(patch.notes)) {
        const merged = { ...ws.notes };
        for (const [k, v] of Object.entries(patch.notes)) {
          const key = cleanString(String(k), 64);
          if (!key) continue;
          if (v === null) delete merged[key];
          else merged[key] = typeof v === 'string' ? v.slice(0, 600) : v;
        }
        ws.notes = sanitizeNotes(merged);
      }
    }

    next.version += 1;
    next.updated_at = new Date().toISOString();
    return this.#persist(next);
  }

  formatPromptSummary() {
    const { version, extension_id, facts, world_state } = this.#board;
    return [
      `[世界状态黑板 v${version}${extension_id ? ` · ${extension_id}` : ''}]`,
      `客观事实: ${JSON.stringify(facts)}`,
      `语义世界状态: ${JSON.stringify(world_state)}`,
    ].join('\n');
  }
}
