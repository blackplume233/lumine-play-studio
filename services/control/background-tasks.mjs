import { EventEmitter } from 'node:events';
import { randomUUID } from 'node:crypto';

const MAX_ACTIVE = 64;
const MAX_TERMINAL = 256;

function error(code, message, status) {
  return Object.assign(new Error(message), { code, status });
}

export class BackgroundTasks extends EventEmitter {
  #entries = new Map();
  #active = new Set();
  #terminal = new Set();

  start({ task_id = randomUUID(), type, session_id, goal_id, cancel }) {
    if (this.#active.size >= MAX_ACTIVE || this.#entries.has(task_id)) throw error('busy', '后台任务数量已达上限或标识重复', 409);
    const task = { task_id, type, session_id, goal_id, status: 'running', started_at: Date.now() };
    this.#entries.set(task_id, { task, cancel });
    this.#active.add(task_id);
    return structuredClone(task);
  }

  get(id) { return structuredClone(this.#entries.get(id)?.task); }

  list({ goal_id, session_id, active } = {}) {
    const items = [];
    const ids = active === true ? this.#active : active === false ? this.#terminal : this.#entries.keys();
    for (const id of ids) {
      const { task } = this.#entries.get(id);
      if (goal_id !== undefined && task.goal_id !== goal_id) continue;
      if (session_id !== undefined && task.session_id !== session_id) continue;
      items.push(task);
    }
    return structuredClone(items);
  }

  settle(id, status = 'completed', result) {
    const entry = this.#entries.get(id);
    if (!entry || entry.cancelling || !this.#active.has(id)) return this.get(id);
    return this.#finish(entry, status, result);
  }

  #finish(entry, status, result) {
    const { task, timed } = entry;
    clearTimeout(timed?.timeout);
    task.status = status;
    task.ended_at = Date.now();
    task.result = result;
    this.#active.delete(task.task_id);
    this.#terminal.add(task.task_id);
    if (this.#terminal.size > MAX_TERMINAL) {
      const oldest = this.#terminal.values().next().value;
      this.#terminal.delete(oldest);
      this.#entries.delete(oldest);
    }
    const { task_id, type, session_id, goal_id } = task;
    const event = { type: 'task_settled', task_id, task_type: type, status, session_id, goal_id, result };
    if (!timed?.silent && !entry.quiet) this.emit('wake', structuredClone(event));
    if (!entry.quiet) this.signal(event);
    for (const wake of entry.waiters ?? []) wake();
    entry.waiters = undefined;
    entry.cancel = undefined;
    entry.timed = undefined;
    return structuredClone(task);
  }

  cancel(id, reason = '已取消') {
    const entry = this.#entries.get(id);
    if (!entry) return Promise.reject(error('task_not_found', '找不到后台任务', 404));
    if (entry.cancelling) return entry.cancelling;
    if (!this.#active.has(id)) return Promise.resolve(this.get(id));
    const { promise, resolve, reject } = Promise.withResolvers();
    entry.cancelling = promise;
    clearTimeout(entry.timed?.timeout);
    const finish = (receipt) => resolve(this.#finish(entry, 'cancelled', { reason, ...receipt }));
    const fail = (failure) => {
      this.#finish(entry, 'failed', { reason: '后台任务取消失败' });
      reject(failure);
    };
    try { Promise.resolve(entry.cancel?.(reason)).then(finish, fail); }
    catch (failure) { fail(failure); }
    return promise;
  }

  async cancelWhere(predicate, reason) {
    const ids = [...this.#active].filter((id) => predicate(this.#entries.get(id).task));
    for (const id of ids) this.#entries.get(id).quiet = true;
    const results = await Promise.allSettled(ids.map((id) => this.cancel(id, reason)));
    const failure = results.find(({ status }) => status === 'rejected');
    if (failure) throw failure.reason;
    return results.map(({ value }) => value);
  }

  wait(id, signal) {
    const entry = this.#entries.get(id);
    if (!entry) return Promise.reject(error('task_not_found', '找不到后台任务', 404));
    signal?.throwIfAborted();
    if (!this.#active.has(id)) return Promise.resolve(this.get(id));
    return new Promise((resolve, reject) => {
      const clean = () => { entry.waiters?.delete(wake); signal?.removeEventListener('abort', abort); };
      const wake = () => { clean(); resolve(structuredClone(entry.task)); };
      const abort = () => { clean(); reject(signal.reason); };
      (entry.waiters ??= new Set()).add(wake);
      signal?.addEventListener('abort', abort, { once: true });
    });
  }

  timer(options) { return this.#timed('timer', options); }
  watcher(options) { return this.#timed('watcher', options); }

  #timed(type, { seconds, condition, task_id: dependency, world_epoch, prompt, silent, lookahead_seconds, ...identity }) {
    const task = this.start({ ...identity, type });
    const entry = this.#entries.get(task.task_id);
    const complete = (trigger, event) => this.settle(task.task_id, 'completed', { trigger, prompt, ...(event && { event }) });
    const lookahead = Number.isFinite(lookahead_seconds) && lookahead_seconds > 0 && lookahead_seconds < seconds;
    const timeoutSeconds = lookahead ? lookahead_seconds : seconds;
    entry.timed = { condition, dependency, world_epoch, silent, complete,
      timeout: setTimeout(() => complete(lookahead ? 'lookahead' : 'timeout'), timeoutSeconds * 1000).unref() };
    const previous = dependency && this.#entries.get(dependency)?.task;
    if (condition === 'task' && previous && !this.#active.has(dependency)) {
      complete('task', { task_id: dependency, status: previous.status });
      return this.get(task.task_id);
    }
    return task;
  }

  signal(event) {
    for (const id of this.#active) {
      const { task, timed, cancelling } = this.#entries.get(id);
      if (!timed || cancelling || !timed.condition || task.session_id !== event.session_id || id === event.task_id) continue;
      const { condition, dependency, world_epoch, complete } = timed;
      const taskEvent = event.type === 'task_settled' && event.goal_id === task.goal_id;
      const matches = condition === 'task' ? taskEvent && dependency === event.task_id
        : condition === 'any_task' ? taskEvent
        : condition === 'world_epoch' ? event.type === 'world_epoch' && event.world_epoch !== world_epoch
        : condition === 'change' ? event.type === 'state' || event.type === 'world_epoch'
        : condition === event.type;
      if (matches) complete(condition, { type: event.type, task_id: event.task_id, status: event.status,
        world_epoch: event.world_epoch, frame_id: event.frame_id, event: event.event });
    }
  }
}
