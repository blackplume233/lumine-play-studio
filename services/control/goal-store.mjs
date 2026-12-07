import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import { join } from 'node:path';

const ID = /^[a-f0-9]{32}$/;
const TRANSITIONS = {
  active: ['paused', 'handoff', 'completed', 'failed', 'aborted', 'interrupted'],
  paused: ['active', 'aborted'],
  handoff: ['active', 'aborted'],
  interrupted: ['active', 'aborted'],
  completed: [], failed: [], aborted: [],
};

function fault(code, message, status = 400, cause) {
  return Object.assign(new Error(message, { cause }), { code, status });
}

function plain(value, field) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw fault('invalid_argument', `${field} 必须是对象`);
  return value;
}

function text(value, field, limit) {
  if (typeof value !== 'string' || !value.trim() || value.length > limit) throw fault('invalid_argument', `${field} 无效`);
  return value;
}

function session(value) {
  if (typeof value !== 'string' || !ID.test(value)) throw fault('invalid_argument', 'session_id 无效');
  return value;
}

function subgoals(value) {
  if (!Array.isArray(value) || value.length > 32) throw fault('invalid_argument', 'subgoals 最多包含 32 个子目标');
  const seen = new Set();
  return value.map((entry) => {
    const { id, text: description, status } = plain(entry, 'subgoal');
    text(id, 'subgoal.id', 64);
    if (seen.has(id) || !['pending', 'active', 'completed', 'failed'].includes(status)) throw fault('invalid_argument', '子目标标识重复或状态无效');
    seen.add(id);
    return { id, text: text(description, 'subgoal.text', 1000), status };
  });
}

function checkpoint(value) {
  const { summary, frame_id, session_id } = plain(value, 'checkpoint');
  if (!Number.isSafeInteger(frame_id) || frame_id < 0 || frame_id > 99_999_999) throw fault('invalid_argument', 'checkpoint.frame_id 无效');
  return { summary: text(summary, 'checkpoint.summary', 2000), frame_id, session_id: session(session_id) };
}

export class GoalStore {
  #directory;
  #redact;
  #records = new Map();

  constructor(data, redact = (value) => value) {
    this.#directory = join(data, 'goals');
    this.#redact = redact;
    fs.mkdirSync(this.#directory, { recursive: true, mode: 0o700 });
    for (const filename of fs.readdirSync(this.#directory)) {
      const id = filename.slice(0, -5);
      if (!filename.endsWith('.json') || !ID.test(id)) continue;
      const record = JSON.parse(fs.readFileSync(join(this.#directory, filename), 'utf8'));
      if (record.schema_version !== 1 || record.goal_id !== id || !Object.hasOwn(TRANSITIONS, record.status)) {
        throw fault('goal_storage_invalid', `无法读取目标记录 ${id}`, 500);
      }
      this.#records.set(id, record);
      if (record.status === 'active') this.update(id, { status: 'interrupted', reason: '控制进程结束时目标仍在执行' });
    }
  }

  #save(record) {
    const safe = this.#redact(record);
    const path = join(this.#directory, `${record.goal_id}.json`);
    const temp = `${path}.${randomUUID()}.new`;
    try {
      const fd = fs.openSync(temp, 'wx', 0o600);
      try {
        fs.writeFileSync(fd, `${JSON.stringify(safe)}\n`, 'utf8');
        fs.fsyncSync(fd);
      } finally { fs.closeSync(fd); }
      fs.renameSync(temp, path);
    } catch (error) {
      try { fs.unlinkSync(temp); } catch { /* Preserve the original write error. */ }
      throw fault('goal_storage_failed', '无法持久保存目标检查点', 500, error);
    }
    this.#records.set(record.goal_id, safe);
    return structuredClone(safe);
  }

  create({ text: target, preset, session_id, run_id }) {
    const { extension_id, profile_id } = plain(preset, 'preset');
    const now = Date.now();
    return this.#save({ schema_version: 1, goal_id: randomUUID().replaceAll('-', ''), status: 'active',
      text: text(target, 'text', 16_000), preset: { extension_id: text(extension_id, 'extension_id', 64), profile_id: text(profile_id, 'profile_id', 64) },
      session_id: session(session_id), run_id: text(run_id, 'run_id', 150), created_at: now, updated_at: now,
      subgoals: [], checkpoint: null, history: [{ status: 'active', at: now }] });
  }

  get(id) { return structuredClone(this.#records.get(id)); }

  list() {
    return structuredClone([...this.#records.values()].sort((left, right) => right.updated_at - left.updated_at));
  }

  update(id, patch) {
    const previous = this.#records.get(id);
    if (!previous) throw fault('goal_not_found', '找不到目标', 404);
    const status = patch.status ?? previous.status;
    if (status !== previous.status && !TRANSITIONS[previous.status].includes(status)) throw fault('invalid_goal_state', '当前目标不允许此状态变更', 409);
    const now = Date.now();
    const next = { ...previous, updated_at: now, status };
    if (patch.subgoals !== undefined) next.subgoals = subgoals(patch.subgoals);
    if (patch.summary !== undefined) next.summary = text(patch.summary, 'summary', 2000);
    if (patch.checkpoint !== undefined) next.checkpoint = checkpoint(patch.checkpoint);
    if (patch.result !== undefined) next.result = text(patch.result, 'result', 16_000);
    if (patch.reason !== undefined) next.reason = text(patch.reason, 'reason', 16_000);
    if (status !== previous.status) {
      if (patch.reason === undefined) delete next.reason;
      next.history = [...previous.history, { status, at: now, ...(next.reason && { reason: next.reason }) }];
    }
    if (status === 'active' && status !== previous.status) {
      next.session_id = session(patch.session_id);
      next.run_id = text(patch.run_id, 'run_id', 150);
      delete next.result;
    }
    return this.#save(next);
  }
}
