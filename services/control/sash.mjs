import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { ACTION_FPS, NUM_CHUNK, parseActionOutput, parseCerebellumSignal } from './action-protocol.mjs';
import { compileCerebellumAnalyzePrompt, compileLuminePrompt } from './lumine-prompt.mjs';

const DEFAULT_API = { endpoint: 'http://127.0.0.1:8000', api_token: '', protocol: 'lumine_sash', model: '', thinking_mode: 'adaptive' };
const BLOCKED_HOSTS = new Set(['metadata.google.internal', 'fd00:ec2::254']);
const SASH_KEYS = ['engine', 'kv_seq', 'req_pos', 'mtp_seq', 'cached_turns', 'rope_pos', 'total_turns',
  'episode_turns', 'steps_since_thinking', 'force_thinking_steps', 'reasoning', 'reasoning_history_rounds',
  'reasoning_rounds', 'reasoning_prefix_turns', 'reasoning_refresh_every', 'reasoning_new_thoughts',
  'action_frames', 'action_window_frames', 'max_len', 'capacity_left'];
const SUPERSEDED = new Set(['stale_world_epoch', 'stale_goal_epoch', 'lease_changed', 'input_preempted', 'step_superseded']);
const CANCELLED = new Set(['stale_session', 'stale_motor', 'revoked', 'input_not_authorized']);
const OBSERVATION_MS = 2000;
const OBSERVATION_RETRY_MS = 80;
const NATIVE_TIMEOUT_MS = 1500;
const BRIDGE_GRACE_MS = 66;
const PREFETCH_MARGIN_MS = 25;
const PREFETCH_MIN_MS = 80;
const PREFETCH_MAX_MS = 1600;
const DEFAULT_TIMING = { observe_ms: 120, request_ms: 360 };
const WINDOW_HEADROOM_MS = 100;
const BASE_WINDOW_MS = NUM_CHUNK * 1000 / ACTION_FPS;
const MAX_WINDOW_MS = 360;
const COLD_IDLE_STEPS = 12;
const ACTIVE_IDLE_STEPS = 4;
const MOVEMENT_KEYS = new Set(['w', 'a', 's', 'd', 'left', 'up', 'right', 'down']);
const BRIDGE_REJECTION = /bridge|movement|unsupported|unknown|invalid/i;
const IDLE = { keys: [], held: [], dx: 0, dy: 0, wheel: 0, accepted: false, input_sent: false };

class Stopped extends Error {
  constructor(reason, message) {
    super(message ?? reason);
    this.reason = reason;
    this.detail = message;
  }
}

function endpointDetails(input) {
  if (typeof input !== 'string' || !input.trim()) throw new Error('服务地址不能为空');
  const url = new URL(input.trim());
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
    throw new Error('服务地址只支持不含凭据、查询参数或锚点的 http:// / https://');
  }
  const host = url.hostname.replace(/^\[|\]$/g, '');
  if (BLOCKED_HOSTS.has(host) || host.startsWith('169.254.') || /^fe[89ab][\da-f]:/.test(host)
      || /^::ffff:a9fe:/.test(host)) {
    throw new Error('拒绝访问云实例元数据或链路本地地址');
  }
  let kind = url.protocol === 'https:' ? 'remote_https' : 'remote_http';
  if (host === 'localhost' || host === '::1' || host.startsWith('127.')) kind = 'loopback';
  else if (/^(?:10\.|192\.168\.|172\.(?:1[6-9]|2\d|3[01])\.|100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.)\d/.test(host)
      || /^f[cd][\da-f]{2}:/.test(host) || host.endsWith('.local')) kind = 'lan';
  return { endpoint: url.origin + url.pathname.replace(/\/+$/, ''), endpoint_kind: kind };
}

function chatPath(endpoint, op) {
  return (new URL(endpoint).pathname.endsWith('/v1') ? '' : '/v1') + op;
}

async function callApi(api, route, payload, timeout, signal) {
  const headers = { 'Content-Type': 'application/json' };
  if (api.api_token) headers.Authorization = `Bearer ${api.api_token}`;
  const deadline = AbortSignal.timeout(Math.max(1, Math.ceil(timeout)));
  const response = await fetch(api.endpoint + route, {
    method: payload === undefined ? 'GET' : 'POST', headers, redirect: 'error',
    body: payload === undefined ? undefined : JSON.stringify(payload),
    signal: signal ? AbortSignal.any([deadline, signal]) : deadline,
  });
  if (!response.ok) {
    await response.body?.cancel();
    throw Object.assign(new Error(`HTTP Error ${response.status}: ${response.statusText}`.trim()), { status: response.status });
  }
  return response.json();
}

function remaining(deadline) {
  const milliseconds = deadline - performance.now();
  if (milliseconds <= 0) throw new Stopped('max_seconds');
  return milliseconds;
}

function round(seconds) { return Math.round(seconds * 1000) / 1000; }

function millis(milliseconds) { return Math.round(milliseconds * 10) / 10; }

function bounded(value, fallback, minimum, maximum) {
  return Math.min(maximum, Math.max(minimum, Number.isFinite(value) ? value : fallback));
}

function sampleTiming(timing, key, milliseconds) {
  if (!Number.isFinite(milliseconds) || milliseconds < 0 || milliseconds > 10_000) return;
  timing[key] = timing[key] === undefined ? milliseconds : timing[key] * 0.7 + milliseconds * 0.3;
}

function movementKeys(keys) {
  return new Set((Array.isArray(keys) ? keys : [])
    .filter((key) => typeof key === 'string' && MOVEMENT_KEYS.has(key.toLowerCase()))
    .map((key) => key.toLowerCase()));
}

function sameMovement(left, right) {
  if (!left.size || left.size !== right.size) return false;
  for (const key of left) if (!right.has(key)) return false;
  return true;
}

function terminalPrefetchError(error) {
  if (error?.reason === 'parse_error') return true;
  if (error instanceof Stopped) return false;
  return error?.name !== 'AbortError';
}

function pausedByNative(receipt) {
  return receipt.code === 'motor_paused' || receipt.stop_reason === 'motor_paused';
}

function stoppedByNative(receipt, continuous) {
  const { code, error, stop_reason: reason } = receipt;
  if (SUPERSEDED.has(code) || SUPERSEDED.has(reason)) {
    return new Stopped(continuous ? 'step_superseded' : 'input_preempted', error);
  }
  if (code === 'focus_lost' || reason === 'focus_lost') return new Stopped('focus_lost', error);
  if (CANCELLED.has(code) || CANCELLED.has(reason)) return new Stopped('revoked', error);
  return new Stopped(reason ?? 'input_rejected', error ?? '系统没有接受完整动作');
}

function options(fields, api, diagnostic) {
  const instruction = diagnostic ? 'Observe only. Do not send input.' : fields.instruction;
  const maxSteps = diagnostic ? 1 : fields.max_steps ?? 12;
  const maxSeconds = diagnostic ? 75 : fields.max_seconds ?? 8;
  const thinking = diagnostic ? 'instant' : fields.thinking_mode ?? api.thinking_mode;
  if (typeof instruction !== 'string' || !instruction.trim() || [...instruction].length > 2000
      || !Number.isInteger(maxSteps) || maxSteps < 1 || maxSteps > 40 || !Number.isFinite(maxSeconds)
      || maxSeconds < 1 || (!diagnostic && maxSeconds > 25) || !['adaptive', 'instant'].includes(thinking)
      || (fields.reset !== undefined && typeof fields.reset !== 'boolean')) {
    return { code: 'invalid_argument', error: '短时指令、执行时限或思考模式无效', input_sent: false };
  }
  return { instruction, maxSteps, maxSeconds, actionOnly: thinking === 'instant' };
}

function traceIds({ run_id, tool_call_id, goal_id }) {
  return { run_id, tool_call_id, goal_id };
}

function sashCounters(health) {
  if (!health || typeof health !== 'object' || !SASH_KEYS.slice(1).some((key) => Object.hasOwn(health, key))) return null;
  const counters = Object.fromEntries(SASH_KEYS.map((key) => [key,
    ['number', 'string', 'boolean'].includes(typeof health[key]) ? health[key] : null]));
  const { reasoning_rounds: episode, reasoning_history_rounds: episodeMax,
    action_frames: recent, action_window_frames: recentMax } = counters;
  const derived = {};
  if (Number.isFinite(episode) && Number.isFinite(episodeMax)) {
    Object.assign(counters, { episode: `${episode}/${episodeMax}`, episode_index: episode, episode_max: episodeMax });
    derived.episode = counters.episode;
  }
  if (Number.isFinite(recent) && Number.isFinite(recentMax)) {
    const percent = recentMax ? Math.round(1000 * recent / recentMax) / 10 : null;
    Object.assign(counters, { recent: `${recent}/${recentMax}`, recent_index: recent, recent_max: recentMax, percent });
    Object.assign(derived, { recent: counters.recent, percent });
  }
  if (Object.keys(derived).length) counters.derived = { ...derived, basis: 'upstream /health counters' };
  return counters;
}

export class SashRunner {
  #native;
  #observe;
  #emit;
  #persist;
  #safe;
  #binding;
  #api = { ...DEFAULT_API };
  #run;
  #generation = 0;
  #resetFor;
  #resolvedModel;
  #sash = null;
  #sashSignature;
  #healthTimer;
  #healthPending = false;
  #sashLock = Promise.resolve();
  #diagPending = 0;

  constructor(_root, { native, observe, emit, persist, safe = (value) => value }) {
    this.#native = native;
    this.#observe = observe;
    this.#emit = emit;
    this.#persist = persist;
    this.#safe = safe;
    native.on?.('record', (record) => this.#onNative(record));
  }

  bind(sessionId, preset) {
    this.cancel();
    clearInterval(this.#healthTimer);
    this.#binding = sessionId ? { id: sessionId, preset, origin: performance.now() } : undefined;
    this.#sash = null;
    this.#sashSignature = undefined;
    if (this.#binding) {
      this.#healthTimer = setInterval(() => void this.#sampleSash().catch(() => {}), 1500).unref();
    }
  }

  cancel(reason = 'revoked', { abortRequest = false } = {}) {
    this.#generation++;
    this.#resetFor = undefined;
    const run = this.#run;
    if (!run) return;
    this.#cancelRun(run, reason);
    if (abortRequest) run.httpAbort.abort(run.controller.signal.reason);
    return run.settled.promise;
  }

  snapshot() { return this.#sash; }

  request(op, fields = {}, timeout) {
    switch (op) {
      case 'health': return this.#health(fields);
      case 'set_endpoint': return this.#setEndpoint(fields, timeout);
      case 'execute': return this.#execute(fields, false);
      case 'model_test': return this.#execute(fields, true);
      case 'analyze': return this.#analyze(fields);
      case 'start_motor': return this.#startMotor(fields, timeout);
      case 'update_goal':
      case 'pause_motor':
      case 'stop_motor': return this.#motorOperation(op, fields, timeout);
      default: throw new Error(`未知推理操作：${op}`);
    }
  }

  #elapsed(binding) { return round((performance.now() - binding.origin) / 1000); }

  #cancelRun(run, reason) {
    if (run.prefetch) run.prefetch.discarded = true;
    if (run.controller.signal.aborted) return;
    const focusLost = reason === 'focus_lost';
    run.controller.abort(new Stopped(focusLost ? 'focus_lost' : 'revoked',
      focusLost ? '游戏窗口失去前台焦点' : '执行请求已取消，迟到动作未发送'));
  }

  #onNative(record) {
    const run = this.#run;
    if (!run || record.session_id !== run.session_id) return;
    if (record.type === 'grant' && record.grant_id === run.grant_id) {
      if (record.state === 'suspended') this.cancel('focus_lost');
      else if (record.state === 'revoked' || record.state === 'expired') this.cancel();
    }
    if (run.motor_id && record.type === 'motor' && record.motor_id === run.motor_id && record.state === 'stopped') {
      this.#cancelRun(run, record.stop_reason === 'focus_lost' ? 'focus_lost' : 'revoked');
    }
  }

  async #sampleSash() {
    const binding = this.#binding;
    const api = this.#api;
    if (this.#healthPending || !binding || api.protocol !== 'lumine_sash') return;
    this.#healthPending = true;
    try {
      const health = await callApi(api, '/health', undefined, 2000).catch(() => null);
      if (binding !== this.#binding || api !== this.#api) return;
      const counters = sashCounters(health);
      const signature = JSON.stringify(counters);
      if (signature === this.#sashSignature) return;
      this.#sashSignature = signature;
      const elapsed = this.#elapsed(binding);
      this.#sash = counters && { ...counters, elapsed, sampled_at: Date.now() / 1000 };
      this.#emit({ type: 'sash', session_id: binding.id, elapsed, sash: this.#sash });
    } finally {
      this.#healthPending = false;
    }
  }

  async #health(fields) {
    const endpoint = endpointDetails(fields.endpoint ?? this.#api.endpoint);
    const api = { ...this.#api, ...endpoint, protocol: fields.protocol ?? this.#api.protocol,
      api_token: fields.api_token ?? (endpoint.endpoint === this.#api.endpoint ? this.#api.api_token : '') };
    const start = performance.now();
    const path = api.protocol === 'lumine_sash' ? '/health' : chatPath(api.endpoint, '/models');
    const health = await callApi(api, path, undefined, 10_000);
    return { ...(health && typeof health === 'object' && !Array.isArray(health) ? health : { health }),
      ...endpoint, protocol: api.protocol, rtt_ms: Math.round((performance.now() - start) * 10) / 10 };
  }

  async #setEndpoint(fields, timeout) {
    const before = this.#api;
    const endpoint = endpointDetails(fields.endpoint ?? before.endpoint);
    const next = { ...before, ...endpoint, protocol: fields.protocol ?? before.protocol,
      thinking_mode: fields.thinking_mode ?? before.thinking_mode, model: fields.model ?? before.model,
      api_token: fields.api_token ?? (endpoint.endpoint === before.endpoint ? before.api_token : '') };
    if (!['lumine_sash', 'openai_compat'].includes(next.protocol) || !['adaptive', 'instant'].includes(next.thinking_mode)) {
      throw new Error('推理 API 协议或思考模式无效');
    }
    if (['endpoint', 'protocol', 'model', 'api_token'].some((key) => next[key] !== before[key])) {
      this.cancel();
      if (this.#binding) {
        const stopped = await this.#native.request('stop', { session_id: this.#binding.id, reason: '更换模型服务' }, timeout);
        if (stopped?.error || stopped?.released === false) throw new Error(stopped?.error ?? '系统没有释放全部输入');
      }
      this.#sash = null;
      this.#sashSignature = undefined;
      this.#resolvedModel = undefined;
      if (this.#binding) this.#emit({ type: 'sash', session_id: this.#binding.id, sash: null });
    }
    this.#api = next;
    return { ...endpoint, protocol: next.protocol, thinking_mode: next.thinking_mode };
  }

  #admit(fields, diagnostic, motorId) {
    if (this.#run) return { code: 'busy', error: '另一个执行请求仍在处理', input_sent: false };
    const binding = this.#binding;
    if (!binding || fields.session_id !== binding.id) {
      return { code: 'stale_session', error: '当前会话与请求不符', input_sent: false };
    }
    const settings = options(fields, this.#api, diagnostic);
    if (settings.code) return settings;
    const httpAbort = new AbortController();
    const { session_id, grant_id, expected_epoch, reset } = fields;
    const run = { session_id, grant_id, expected_epoch, reset,
      request_id: motorId ?? fields.request_id ?? randomUUID(), motor_id: motorId,
      diagnostic, controller: new AbortController(), binding, api: this.#api, generation: this.#generation,
      httpAbort, requestSignal: fields.signal ? AbortSignal.any([httpAbort.signal, fields.signal]) : httpAbort.signal,
      settled: Promise.withResolvers(), trace: traceIds(fields), motorTraces: motorId ? new Map() : undefined,
      timing: {}, ...settings };
    this.#run = run;
    return run;
  }

  async #execute(fields, diagnostic) {
    const run = this.#admit(fields, diagnostic);
    if (run.code) return run;
    const { signal } = fields;
    const abort = () => this.#cancelRun(run, 'revoked');
    if (signal?.aborted) abort();
    else signal?.addEventListener('abort', abort, { once: true });
    try {
      run.controller.signal.throwIfAborted();
      const admission = await this.#begin(run);
      if (admission.code || admission.error) return admission;
      return await this.#infer(run, admission);
    } finally {
      signal?.removeEventListener('abort', abort);
      if (this.#run === run) this.#run = undefined;
      run.settled.resolve();
    }
  }

  async #startMotor(fields, timeout) {
    const motorId = fields.motor_id ?? fields.request_id ?? randomUUID();
    const run = this.#admit({ ...fields, max_seconds: 25 }, false, motorId);
    if (run.code) return run;
    let launched = false;
    try {
      const result = await this.#native.request('start_motor', { ...fields, motor_id: motorId }, timeout);
      if (result.code || result.error) return result;
      run.motorTraces.set(result.goal_register?.goal_epoch ?? result.goal_epoch, run.trace);
      this.#syncClock(run, result.elapsed);
      launched = true;
      void this.#infer(run).catch((error) => this.#emit({ type: 'error', session_id: run.session_id, error: error.message }))
        .finally(() => {
          if (this.#run === run) this.#run = undefined;
          run.settled.resolve();
        });
      return result;
    } finally {
      if (!launched) {
        if (this.#run === run) this.#run = undefined;
        run.settled.resolve();
      }
    }
  }

  async #motorOperation(op, fields, timeout) {
    const run = this.#run;
    if (run && (op === 'update_goal' || op === 'pause_motor') && run.prefetch) run.prefetch.discarded = true;
    const result = await this.#native.request(op, fields, timeout);
    if (op === 'update_goal' && !result.code && !result.error && run?.motor_id && run.motor_id === fields.motor_id) {
      run.motorTraces.set(result.goal_register?.goal_epoch ?? result.goal_epoch, traceIds(fields));
    }
    if (op === 'stop_motor' && !result.code && !result.error && run?.motor_id && run.motor_id === fields.motor_id) {
      this.#cancelRun(run, 'revoked');
    }
    return result;
  }

  #address(run, requestId = run.request_id) {
    return { session_id: run.session_id, grant_id: run.grant_id, request_id: requestId,
      ...(run.motor_id && { motor_id: run.motor_id }) };
  }

  #begin(run, requestId = run.request_id) {
    return this.#native.request('begin_execution', { ...this.#address(run, requestId),
      diagnostic: run.diagnostic, expected_epoch: run.motor_id ? undefined : run.expected_epoch }, NATIVE_TIMEOUT_MS);
  }

  #syncClock(run, elapsed) {
    if (Number.isFinite(elapsed)) run.binding.origin = performance.now() - elapsed * 1000;
  }

  #bridgeRejected(receipt) {
    return Boolean(receipt.code || receipt.error) && BRIDGE_REJECTION.test(`${receipt.code ?? ''} ${receipt.error ?? ''}`);
  }

  async #release(run, requestId, complete, idle, frameId, bridgeMovement = false) {
    const fields = { ...this.#address(run, requestId), complete, idle, frame_id: frameId };
    let receipt = await this.#native.request('end_execution',
      bridgeMovement ? { ...fields, bridge_movement: true } : fields, NATIVE_TIMEOUT_MS);
    const rejected = bridgeMovement && receipt.movement_bridged !== true && this.#bridgeRejected(receipt);
    if (rejected) {
      // Native builds that do not know the optional grace reject it before changing input state.
      // Release normally instead of treating the speculative bridge as a real release failure.
      receipt = await this.#native.request('end_execution', fields, NATIVE_TIMEOUT_MS);
    }
    const bridged = receipt.movement_bridged === true;
    if (receipt.code || receipt.error || (receipt.released === false && !bridged) || receipt.ok === false) {
      throw stoppedByNative(receipt, Boolean(run.motor_id));
    }
    this.#syncClock(run, receipt.elapsed);
    return { ...receipt, bridge_requested: bridgeMovement, movement_bridged: bridged, bridge_rejected: rejected };
  }

  async #motorBatch(run, requestId) {
    const signal = run.controller.signal;
    for (;;) {
      signal.throwIfAborted();
      const receipt = await this.#begin(run, requestId);
      if (!receipt.code && !receipt.error) {
        this.#syncClock(run, receipt.elapsed);
        return receipt;
      }
      if (!SUPERSEDED.has(receipt.code) && receipt.code !== 'busy' && !pausedByNative(receipt)) {
        throw stoppedByNative(receipt, true);
      }
      await delay(60, undefined, { signal });
    }
  }

  async #frame(run, deadline, previous, afterElapsed, signal, forModel = true) {
    const options = forModel ? { ...(run.api.protocol === 'lumine_sash' && { cursor: true }), grid: true } : undefined;
    while (performance.now() < deadline) {
      signal.throwIfAborted();
      const timeout = AbortSignal.timeout(Math.max(1, Math.ceil(deadline - performance.now())));
      const observationSignal = AbortSignal.any([signal, timeout]);
      let onAbort;
      let frame;
      try {
        frame = await Promise.race([this.#observe(run.session_id, observationSignal, options), new Promise((resolve) => {
          onAbort = () => resolve(undefined);
          if (observationSignal.aborted) onAbort();
          else observationSignal.addEventListener('abort', onAbort, { once: true });
        })]);
      } catch {
        // OBS can publish a new durable frame while a caller is waiting.
      } finally {
        if (onAbort) observationSignal.removeEventListener('abort', onAbort);
      }
      signal.throwIfAborted();
      if (!timeout.aborted && frame?.session_id === run.session_id && Number.isSafeInteger(frame.frame_id)
          && frame.frame_id > previous && Number.isFinite(frame.elapsed) && frame.elapsed >= afterElapsed
          && typeof frame.file === 'string' && frame.file && typeof frame.image === 'string' && frame.image) return frame;
      const left = deadline - performance.now();
      if (left > 0) await delay(Math.min(left, OBSERVATION_RETRY_MS), undefined, { signal });
    }
    throw new Stopped('observation_unavailable', '没有新鲜的目标窗口画面');
  }

  #prompt(run, instruction) {
    const mode = run.actionOnly ? 'instant' : 'adaptive';
    const historyRounds = this.#sash?.reasoning_history_rounds ?? 15;
    const cached = run.binding.compiled;
    if (cached?.mode === mode && cached.instruction === instruction && cached.historyRounds === historyRounds) return cached.prompt;
    const prompt = compileLuminePrompt({ ...run.binding.preset, mode, instruction, historyRounds });
    run.binding.compiled = { mode, instruction, historyRounds, prompt };
    return prompt;
  }

  async #withSashSlot(api, fn) {
    if (api.protocol !== 'lumine_sash') return fn();
    const previous = this.#sashLock;
    const { promise, resolve } = Promise.withResolvers();
    this.#sashLock = previous.catch(() => {}).then(() => promise);
    await previous.catch(() => {});
    try { return await fn(); }
    finally { resolve(); }
  }

  async #resetSash(api, deadline, signal) {
    for (;;) {
      try {
        await callApi(api, '/reset', {}, remaining(deadline), signal);
        break;
      } catch (error) {
        if (error.status !== 409) throw error;
        await delay(Math.min(80, remaining(deadline)), undefined, { signal });
      }
    }
  }

  async #prepareModel(run, deadline) {
    const { api } = run;
    const generation = `${run.generation}:${run.session_id}:${run.grant_id}`;
    if (api.protocol === 'lumine_sash') {
      // SASH validates action-only history before it checks for a new system prompt.
      if (run.diagnostic || run.reset || this.#resetFor?.generation !== generation
          || (run.actionOnly && !this.#resetFor.actionOnly)) {
        this.#resetFor = undefined;
        // A disconnected client can leave one decode holding the SASH request slot.
        await this.#withSashSlot(api, () => this.#resetSash(api, deadline, run.requestSignal));
        run.controller.signal.throwIfAborted();
      }
      if (!run.diagnostic) this.#resetFor = { generation, actionOnly: run.actionOnly };
      return undefined;
    }
    if (api.model || this.#resolvedModel) return api.model || this.#resolvedModel;
    const response = await callApi(api, chatPath(api.endpoint, '/models'), undefined, remaining(deadline), run.requestSignal);
    run.controller.signal.throwIfAborted();
    const model = response.data?.find((entry) => typeof entry?.id === 'string' && entry.id)?.id;
    if (!model) throw new Error('推理 API 未提供可用模型，请在 API 配置中指定 model');
    this.#resolvedModel = model;
    return model;
  }

  async #analyze(fields) {
    const binding = this.#binding;
    if (!binding || (fields.session_id && fields.session_id !== binding.id)) {
      return { code: 'stale_session', error: '当前会话与请求不符', input_sent: false, read_only: true };
    }
    const question = typeof fields.question === 'string' ? fields.question.trim() : '';
    if (!question) return { code: 'invalid_argument', error: '分析问题不能为空', input_sent: false, read_only: true };
    const api = this.#api;
    const started = performance.now();
    const prompt = compileCerebellumAnalyzePrompt({ ...binding.preset, question });
    let frame = fields.frame;
    if (!frame) {
      const obsSignal = AbortSignal.timeout(3000);
      frame = await this.#observe(binding.id, obsSignal, { grid: true });
    }
    if (!frame || typeof frame.image !== 'string' || !frame.image) {
      return { code: 'observation_unavailable', error: '当前没有可用于分析的画面', input_sent: false, read_only: true };
    }
    const content = [{ type: 'image_url', image_url: { url: `data:image/jpeg;base64,${frame.image}` } }];
    const messages = [{ role: 'system', content: prompt }, { role: 'user', content }];
    this.#diagPending++;
    try {
      const deadline = performance.now() + 45_000;
      const response = await this.#withSashSlot(api, async () => {
        if (api.protocol === 'lumine_sash') {
          this.#resetFor = undefined;
          await this.#resetSash(api, deadline, fields.signal);
          const payload = { messages, max_tokens: 512, include_reasoning_context: true };
          const res = await callApi(api, chatPath(api.endpoint, '/chat/completions'), payload, remaining(deadline), fields.signal);
          this.#resetFor = undefined;
          return res;
        }
        const model = api.model || this.#resolvedModel || await (async () => {
          const models = await callApi(api, chatPath(api.endpoint, '/models'), undefined, remaining(deadline), fields.signal);
          const id = models.data?.find((entry) => typeof entry?.id === 'string' && entry.id)?.id;
          if (!id) throw new Error('推理 API 未提供可用模型，请在 API 配置中指定 model');
          this.#resolvedModel = id;
          return id;
        })();
        content.push({ type: 'text', text: `${question}\n[只读分析模式：不持有输入权限，不会发送真实键鼠输入]` });
        return callApi(api, chatPath(api.endpoint, '/chat/completions'), { messages, max_tokens: 512, model }, remaining(deadline), fields.signal);
      });
      const raw = response.choices?.[0]?.message?.content ?? '';
      let thought = '';
      let proposed_actions = [];
      try {
        const parsed = parseActionOutput(raw);
        thought = parsed.thought;
        proposed_actions = parsed.actions;
      } catch {
        thought = String(raw).replace(/<\/?\|?(?:thought_start|thought_end|think)\|?>/g, '').trim();
      }
      return {
        agent_id: fields.agent_id ?? randomUUID(),
        role: fields.role ?? 'analyzer',
        question,
        frame: frame.file,
        frame_id: frame.frame_id,
        elapsed: frame.elapsed,
        cursor_frame: frame.cursor_frame ?? null,
        thought,
        proposed_actions,
        raw: this.#safe(raw).slice(0, 1200),
        duration_ms: millis(performance.now() - started),
        read_only: true,
        has_input_authority: false,
        input_sent: false,
      };
    } finally {
      this.#diagPending = Math.max(0, this.#diagPending - 1);
    }
  }

  async #slices(run, step, admission, deadline, afterFirstSlice) {
    const signal = run.controller.signal;
    const interval = step.action_window_ms / NUM_CHUNK;
    let anchor = performance.now();
    for (const [index, [[dx, dy, wheel], keys]] of step.actions.entries()) {
      const due = anchor + index * interval;
      const now = performance.now();
      if (now < due) await delay(due - now, undefined, { signal });
      // A full missed slot is re-anchored so the following slices do not fire back-to-back.
      else if (now - due > interval) anchor = now - index * interval;
      const started = performance.now();
      remaining(deadline);
      signal.throwIfAborted();
      const receipt = await this.#native.request('apply_slice', { ...this.#address(run, step.request_id),
        world_epoch: admission.world_epoch, goal_epoch: admission.goal_epoch, lease_revision: admission.lease_revision,
        step: step.step, slice: index, keys, dx, dy, wheel }, NATIVE_TIMEOUT_MS);
      const inputSent = Boolean(receipt.sent ?? receipt.input_sent);
      if (run.motor_id && pausedByNative(receipt)) {
        // An intentional pause (manual or tactical) released input natively; discard this batch and
        // let the next #motorBatch wait for resume, then observe a fresh frame.
        throw new Stopped('step_superseded', receipt.error ?? '连续执行已暂停');
      }
      if (receipt.code && !inputSent) throw stoppedByNative(receipt, Boolean(run.motor_id));
      this.#syncClock(run, receipt.elapsed);
      const row = { elapsed: receipt.elapsed ?? this.#elapsed(run.binding), keys, held: receipt.held ?? [],
        dx, dy, wheel, accepted: Boolean(receipt.ok), sent: inputSent, input_sent: inputSent,
        key_accepted: receipt.accepted, key_changes: receipt.changes, failed: receipt.failed };
      step.slices.push(row);
      step.input_sent ||= inputSent;
      if (!signal.aborted) this.#emit({ type: 'telemetry', session_id: run.session_id, state: 'slice', request_id: step.request_id,
        step: step.step, slice: index, frame_id: step.frame_id, sash: this.#sash, ...row });
      if (!receipt.ok) throw stoppedByNative(receipt, Boolean(run.motor_id));
      // The first accepted slice proves this batch's epochs are still current, so one speculative
      // next-step request can start without risking a known-stale turn.
      if (index === 0 && afterFirstSlice) afterFirstSlice(row);
    }
    const tail = Math.min(anchor + step.actions.length * interval - performance.now(), remaining(deadline));
    if (tail > 0) await delay(tail, undefined, { signal });
    remaining(deadline);
  }

  #timing(run) {
    return {
      observe_ms: bounded(run.timing?.observe_ms, DEFAULT_TIMING.observe_ms, 40, 1200),
      request_ms: bounded(run.timing?.request_ms, DEFAULT_TIMING.request_ms, 60, 2400),
    };
  }

  #actionWindow(run) {
    if (!run.motor_id && run.timing.request_ms === undefined) return BASE_WINDOW_MS;
    const { observe_ms, request_ms } = this.#timing(run);
    return Math.round(bounded(observe_ms + request_ms + WINDOW_HEADROOM_MS, BASE_WINDOW_MS, BASE_WINDOW_MS, MAX_WINDOW_MS));
  }

  #payload(run, prompt, model, before, instruction, actionWindow) {
    const content = [{ type: 'image_url', image_url: { url: `data:image/jpeg;base64,${before.image}` } }];
    const messages = [{ role: 'system', content: prompt }, { role: 'user', content }];
    if (run.api.protocol === 'lumine_sash') {
      return { messages, max_tokens: 512, include_reasoning_context: !run.actionOnly,
        ...(run.actionOnly && { action_only: true }) };
    }
    const interval = actionWindow / NUM_CHUNK;
    const turn = `${instruction}\nAction 时间窗口 ${actionWindow}ms，共 ${NUM_CHUNK} 片，每片约 ${millis(interval)}ms（${millis(1000 / interval)} Hz）。${run.actionOnly ? '\nOutput actions only (Instant mode).' : ''}`;
    content.push({ type: 'text', text: turn });
    return { messages, max_tokens: 512, model };
  }

  /**
   * One speculative next-step inference. It starts during the current batch's slices,
   * but never before the current model request has settled, so a shared SASH server
   * still sees strictly serial model turns. The result is advisory until the next
   * native checkpoint (begin for continuous, release for bounded) confirms the same epochs.
   */
  #prefetch(run, { model, before, instruction, admission, deadline, startAfter, floorElapsed }) {
    const controller = new AbortController();
    const onAbort = () => controller.abort(run.controller.signal.reason);
    if (run.controller.signal.aborted) onAbort();
    else run.controller.signal.addEventListener('abort', onAbort, { once: true });
    const prefetch = {
      controller, discarded: false, phase: 'scheduled', startAt: performance.now() + Math.max(0, startAfter),
      requestAt: undefined,
      expected: { generation: run.generation, world_epoch: admission.world_epoch,
        goal_epoch: admission.goal_epoch, lease_revision: admission.lease_revision, instruction },
      floor: { frame_id: before.frame_id, elapsed: Number.isFinite(floorElapsed) ? floorElapsed : before.elapsed },
      attempt: undefined, result: undefined, error: undefined, promise: undefined,
    };
    prefetch.promise = (async () => {
      const signal = controller.signal;
      try {
        if (startAfter > 0) await delay(startAfter, undefined, { signal });
        if (prefetch.discarded) return;
        prefetch.phase = 'observing';
        const observed = performance.now();
        const frame = await this.#frame(run, Math.min(deadline, prefetch.startAt + OBSERVATION_MS),
          before.frame_id, prefetch.floor.elapsed, signal);
        const observation_ms = performance.now() - observed;
        prefetch.attempt = { frame, observation_ms };
        if (prefetch.discarded) return;
        prefetch.phase = 'requesting';
        prefetch.requestAt = performance.now();
        const actionWindow = this.#actionWindow(run);
        const prompt = this.#prompt(run, instruction);
        prefetch.attempt.prompt = prompt;
        const response = await this.#withSashSlot(run.api, () => callApi(run.api, chatPath(run.api.endpoint, '/chat/completions'),
          this.#payload(run, prompt, model, frame, instruction, actionWindow), remaining(deadline), signal));
        const request_ms = performance.now() - prefetch.requestAt;
        const raw = response.choices?.[0]?.message?.content;
        Object.assign(prefetch.attempt, { response, raw, request_ms });
        let parsed;
        try { parsed = parseActionOutput(raw); }
        catch (error) { throw new Stopped('parse_error', error.message); }
        prefetch.result = { frame, response, raw, parsed, prompt, observation_ms, request_ms, actionWindow };
      } catch (error) {
        if (prefetch.requestAt && prefetch.attempt) prefetch.attempt.request_ms ??= performance.now() - prefetch.requestAt;
        prefetch.error = error;
      } finally {
        prefetch.phase = 'done';
        run.controller.signal.removeEventListener('abort', onAbort);
      }
    })();
    run.prefetch = prefetch;
    return prefetch;
  }

  async #takePrefetch(run, prefetch, admission, instruction, lastFrame) {
    if (!prefetch) return undefined;
    if (prefetch.phase === 'scheduled' || prefetch.phase === 'observing') {
      // The speculative model request has not started; its window is gone. A fresh canonical
      // observation is fresher than a frame captured before the last release.
      prefetch.discarded = true;
      prefetch.controller.abort(new Stopped('prefetch_discarded', '预取窗口已过'));
      await prefetch.promise.catch(() => {});
      return undefined;
    }
    // A request already in flight must settle before a fresh one is issued.
    await prefetch.promise.catch(() => {});
    if (prefetch.discarded) return undefined;
    const current = prefetch.expected.generation === run.generation
      && prefetch.expected.world_epoch === admission.world_epoch
      && prefetch.expected.goal_epoch === admission.goal_epoch
      && prefetch.expected.lease_revision === admission.lease_revision
      && prefetch.expected.instruction === instruction;
    if (!current) return undefined;
    if (prefetch.error) {
      // A failed SASH turn for the still-current epochs is a normal terminal inference error.
      // Observation misses and timing aborts are speculatively retried on a fresh frame instead.
      if (!terminalPrefetchError(prefetch.error)) return undefined;
      if (prefetch.attempt) prefetch.error.attempt = prefetch.attempt;
      throw prefetch.error;
    }
    const { result } = prefetch;
    if (!result) return undefined;
    const { frame } = result;
    if (frame?.session_id !== run.session_id || !Number.isSafeInteger(frame.frame_id)
        || frame.frame_id <= prefetch.floor.frame_id || frame.frame_id <= lastFrame
        || !Number.isFinite(frame.elapsed) || frame.elapsed <= prefetch.floor.elapsed
        || typeof frame.file !== 'string' || !frame.file || typeof frame.image !== 'string' || !frame.image) return undefined;
    return result;
  }

  #shouldBridge(run, prefetch, step, deadline) {
    if (!run.motor_id || run.diagnostic || !step) return false;
    const held = movementKeys(step.slices.at(-1)?.held);
    if (!held.size || performance.now() + BRIDGE_GRACE_MS >= deadline) return false;
    if (prefetch?.result && !prefetch.discarded) {
      return sameMovement(held, movementKeys(prefetch.result.parsed.actions[0]?.[1]));
    }
    if (prefetch?.phase !== 'requesting' || prefetch.discarded || prefetch.error || prefetch.result) return false;
    const timing = this.#timing(run);
    const expected = (prefetch.requestAt ?? prefetch.startAt) + timing.request_ms + PREFETCH_MARGIN_MS;
    return expected - performance.now() <= BRIDGE_GRACE_MS;
  }

  async #save(run, row) {
    try {
      await this.#persist(run.session_id, 'decisions.jsonl', row);
    } catch (error) {
      this.#cancelRun(run, 'revoked');
      if (this.#binding === run.binding) {
        await this.#native.request('stop', { session_id: run.session_id, reason: '决策记录写入失败' }, NATIVE_TIMEOUT_MS).catch(() => {});
      }
      throw error;
    }
  }

  async #infer(run, boundedAdmission) {
    const start = performance.now();
    const continuous = Boolean(run.motor_id);
    const signal = run.controller.signal;
    let deadline = start + run.maxSeconds * 1000;
    const result = { ...run.trace, request_id: run.request_id, submission_session_id: run.session_id, instruction: run.instruction,
      submitted: false, input_sent: false, slices: [], diagnostic: run.diagnostic, grant_id: run.grant_id ?? null,
      grant_mode: boundedAdmission?.grant_mode ?? (continuous ? 'delegate' : null), sash: this.#sash,
      steps_executed: 0, input_steps: 0, thought_count: 0, thoughts: [], stop_reason: run.diagnostic ? 'diagnostic' : 'max_steps' };
    let lastFrame = 0;
    this.#syncClock(run, boundedAdmission?.elapsed);
    let afterElapsed = this.#elapsed(run.binding);
    let boundedCheckpoint = boundedAdmission;
    let idleSteps = 0;
    let consecutiveIdle = 0;
    let lastRecoveryAt = 0;
    let lastInstruction = run.instruction;
    let activitySeen = false;
    let prefetch;
    try {
      signal.throwIfAborted();
      const model = await this.#prepareModel(run, deadline);
      for (let number = 1; continuous || number <= run.maxSteps; number++) {
        signal.throwIfAborted();
        const requestId = continuous ? `${run.motor_id}:${number}` : run.request_id;
        const admission = continuous ? await this.#motorBatch(run, requestId) : boundedCheckpoint;
        const instruction = continuous ? admission.instruction : run.instruction;
        if (instruction !== lastInstruction) {
          lastInstruction = instruction;
          consecutiveIdle = 0;
        }
        if (continuous && !run.actionOnly && run.api.protocol === 'lumine_sash'
            && consecutiveIdle >= 5 && performance.now() - lastRecoveryAt >= 4000) {
          lastRecoveryAt = performance.now();
          consecutiveIdle = 0;
          if (prefetch) {
            prefetch.discarded = true;
            prefetch.controller.abort(new Stopped('prefetch_discarded', '冷启动重置，丢弃预取'));
            await prefetch.promise.catch(() => {});
            if (run.prefetch === prefetch) run.prefetch = undefined;
            prefetch = undefined;
          }
          this.#resetFor = undefined;
          await this.#prepareModel(run, deadline);
        }
        const trace = continuous ? run.motorTraces.get(admission.goal_epoch) ?? run.motorTraces.get(undefined) : run.trace;
        if (continuous) {
          for (const epoch of run.motorTraces.keys()) if (epoch < admission.goal_epoch) run.motorTraces.delete(epoch);
        }
        const started = performance.now();
        if (continuous) deadline = started + run.maxSeconds * 1000;
        let step;
        let failure;
        let idle;
        try {
          remaining(deadline);
          const observedAt = performance.now();
          const prefetched = await this.#takePrefetch(run, prefetch, admission, instruction, lastFrame);
          if (prefetch) {
            if (run.prefetch === prefetch) run.prefetch = undefined;
            prefetch = undefined;
          }
          let before;
          let parsed;
          let raw;
          let response;
          let observationMs;
          let requestMs;
          let actionWindow;
          let prompt;
          if (prefetched) {
            ({ frame: before, parsed, raw, response, prompt } = prefetched);
            observationMs = prefetched.observation_ms;
            requestMs = prefetched.request_ms;
            actionWindow = prefetched.actionWindow;
          } else {
            before = await this.#frame(run, Math.min(deadline, started + OBSERVATION_MS), lastFrame, afterElapsed, signal);
            observationMs = performance.now() - observedAt;
            prompt = this.#prompt(run, instruction);
          }
          lastFrame = before.frame_id;
          const frame = { frame: before.file, frame_id: lastFrame, elapsed: before.elapsed, cursor_frame: before.cursor_frame };
          if (!result.frame) Object.assign(result, frame, { prompt, action_only: run.actionOnly });
          step = { ...trace, request_id: requestId, submission_session_id: run.session_id, instruction,
            step: number, ...frame, input_sent: false, slices: [], thoughts: [] };
          step.observation_ms = millis(observationMs);
          if (continuous || prompt !== result.prompt) step.prompt = prompt;
          if (continuous) Object.assign(step, { motor_id: run.motor_id, source: 'motor_slice',
            world_epoch: admission.world_epoch, goal_epoch: admission.goal_epoch });
          if (prefetched) {
            step.prefetched = true;
            step.request_ms = millis(requestMs);
            step.raw = raw;
            Object.assign(result, { raw, submitted: true, finish_reason: response.choices?.[0]?.finish_reason,
              usage: response.usage, server_latency_ms: response._latency_ms });
          } else {
            if (run.api.protocol === 'lumine_sash') await this.#prepareModel(run, deadline);
            actionWindow = this.#actionWindow(run);
            const requestedAt = performance.now();
            response = await this.#withSashSlot(run.api, () => callApi(run.api, chatPath(run.api.endpoint, '/chat/completions'),
              this.#payload(run, prompt, model, before, instruction, actionWindow), remaining(deadline), run.requestSignal));
            requestMs = performance.now() - requestedAt;
            step.request_ms = millis(requestMs);
            const choice = response.choices?.[0];
            raw = choice?.message?.content;
            Object.assign(result, { raw, submitted: true, finish_reason: choice?.finish_reason,
              usage: response.usage, server_latency_ms: response._latency_ms });
            step.raw = raw;
            try { parsed = parseActionOutput(raw); }
            catch (error) { throw new Stopped('parse_error', error.message); }
          }
          step.actions = result.actions = parsed.actions;
          step.thought = parsed.thought;
          if (parsed.thought && !run.actionOnly) step.thoughts.push(parsed.thought);
          step.action_window_ms = actionWindow;
          step.action_slice_ms = millis(actionWindow / NUM_CHUNK);
          sampleTiming(run.timing, 'observe_ms', observationMs);
          sampleTiming(run.timing, 'request_ms', requestMs);
          signal.throwIfAborted();
          remaining(deadline);
          const proposedInput = step.actions.some(([motion, keys]) => keys.length || motion.some(Boolean));
          const cursorMove = !continuous && Boolean(before.cursor_frame)
            && step.actions.some(([motion]) => motion[0] !== 0 || motion[1] !== 0);
          const idleLimit = activitySeen ? ACTIVE_IDLE_STEPS : COLD_IDLE_STEPS;
          const startPrefetch = run.diagnostic || cursorMove || this.#diagPending > 0 || (!continuous && number >= run.maxSteps) ? undefined : (first) => {
            if (performance.now() >= deadline || (!continuous && idleSteps + 1 >= idleLimit
              && !proposedInput && !parsed.thought && !first.input_sent)) return;
            const timing = this.#timing(run);
            const lead = Math.min(PREFETCH_MAX_MS, Math.max(PREFETCH_MIN_MS,
              timing.observe_ms + timing.request_ms + PREFETCH_MARGIN_MS));
            prefetch = this.#prefetch(run, { model, before, instruction, admission, deadline,
              floorElapsed: first.elapsed,
              startAfter: Math.max(0, actionWindow - lead) });
          };
          if (!run.diagnostic) await this.#slices(run, step, admission, deadline, startPrefetch);
          idle = !step.input_sent && !proposedInput;
          consecutiveIdle = idle ? consecutiveIdle + 1 : 0;
          if (!continuous) {
            if (!idle || parsed.thought) {
              activitySeen = true;
              idleSteps = 0;
            } else idleSteps++;
          }
        } catch (error) {
          if (!step && error.attempt) {
            const { frame } = error.attempt;
            step = { ...trace, request_id: requestId, submission_session_id: run.session_id, instruction,
              step: number, frame: frame.file, frame_id: frame.frame_id, elapsed: frame.elapsed,
              cursor_frame: frame.cursor_frame, prompt: error.attempt.prompt,
              input_sent: false, slices: [], thoughts: [], prefetched: true,
              observation_ms: millis(error.attempt.observation_ms ?? 0) };
            if (continuous) Object.assign(step, { motor_id: run.motor_id, source: 'motor_slice',
              world_epoch: admission.world_epoch, goal_epoch: admission.goal_epoch });
            if (error.attempt.request_ms !== undefined) step.request_ms = millis(error.attempt.request_ms);
            if (error.attempt.raw !== undefined) step.raw = error.attempt.raw;
            if (error.attempt.response) Object.assign(result, { raw: error.attempt.raw, submitted: true,
              finish_reason: error.attempt.response.choices?.[0]?.finish_reason,
              usage: error.attempt.response.usage, server_latency_ms: error.attempt.response._latency_ms });
          }
          failure = error.reason === 'observation_unavailable' && performance.now() >= deadline
            ? new Stopped('max_seconds') : error;
        }
        if (failure && prefetch) prefetch.discarded = true;
        const bridge = !failure && this.#shouldBridge(run, prefetch, step, deadline);
        if (!run.diagnostic) {
          const releasedAt = performance.now();
          try {
            const release = await this.#release(run, requestId, false, continuous && !failure ? idle : undefined,
              step?.frame_id, bridge);
            if (step) {
              step.release_ms = millis(performance.now() - releasedAt);
              if (continuous) {
                step.movement_bridged = release.movement_bridged;
                if (bridge) step.bridge_requested = true;
                if (release.bridge_rejected) step.bridge_rejected = true;
              }
            }
            result.released = release.movement_bridged !== true;
            if (!continuous) boundedCheckpoint = release;
            afterElapsed = release.elapsed ?? this.#elapsed(run.binding);
          } catch (error) {
            result.released = false;
            failure ??= error;
          }
        }
        const superseded = continuous && failure?.reason === 'step_superseded';
        if (step) {
          if (superseded) step.stop_reason = failure.reason;
          else if (failure) step.error = failure.message;
          result.input_sent ||= step.input_sent;
          if (!continuous) {
            result.slices.push(...step.slices);
            result.thoughts.push(...step.thoughts);
          }
          if (!failure || step.slices.length) result.steps_executed++;
          if (step.input_sent) result.input_steps++;
          if (step.thought) result.thought_count++;
          step.steps_executed = result.steps_executed;
          step.input_steps = result.input_steps;
          step.thought_count = result.thought_count;
          step.duration = round((performance.now() - started) / 1000);
          step.cerebellum_signal = parseCerebellumSignal(step.thought) ?? undefined;
          await this.#save(run, { ...step, phase: 'step' });
          const { raw, prompt, submission_session_id, ...publicStep } = step;
          this.#emit({ ...publicStep, type: 'decision', phase: 'step', session_id: run.session_id,
            ...(typeof raw === 'string' && { raw: this.#safe(raw).slice(0, 800) }),
            ...(run.diagnostic && { diagnostic: true }) });
          if (continuous && step.cerebellum_signal && !signal.aborted) {
            this.#emit({ type: 'cerebellum_signal', session_id: run.session_id, motor_id: run.motor_id,
              goal_epoch: admission.goal_epoch, frame_id: step.frame_id, signal: step.cerebellum_signal,
              thought: step.thought, steps_executed: result.steps_executed, input_steps: result.input_steps });
          }
        }
        if (failure && !superseded) throw failure;
        if (!continuous && idleSteps >= (activitySeen ? ACTIVE_IDLE_STEPS : COLD_IDLE_STEPS)) {
          result.stop_reason = 'no_input';
          break;
        }
      }
    } catch (error) {
      const stopped = error instanceof Stopped ? error : signal.aborted ? signal.reason : undefined;
      if (stopped) {
        result.stop_reason = stopped.reason;
        if (stopped.detail) result.error = stopped.detail;
      } else {
        result.stop_reason = error.name === 'TimeoutError' && !run.diagnostic ? 'max_seconds' : 'inference_error';
        result.error = error.message;
      }
    } finally {
      if (prefetch) {
        prefetch.discarded = true;
        prefetch.controller.abort(new Stopped('prefetch_discarded', '执行结束，丢弃预取'));
        await prefetch.promise.catch(() => {});
        if (run.prefetch === prefetch) run.prefetch = undefined;
        prefetch = undefined;
      }
      try {
        if (continuous) {
          if (!signal.aborted) {
            const receipt = await this.#native.request('stop_motor', { ...this.#address(run), reason: result.stop_reason }, NATIVE_TIMEOUT_MS);
            if (receipt.code || receipt.error || receipt.released === false) throw stoppedByNative(receipt, true);
            result.released = true;
          }
        } else {
          await this.#release(run, run.request_id, true);
          result.released = true;
        }
      } catch (error) {
        result.released = false;
        if (!signal.aborted) {
          result.error ??= error.message;
          if (this.#binding === run.binding) await this.#native.request('stop', {
            session_id: run.session_id, reason: '系统没有释放全部输入',
          }, NATIVE_TIMEOUT_MS).catch(() => {});
        }
      }
      if (!continuous && lastFrame && this.#binding === run.binding && !run.httpAbort.signal.aborted) {
        const afterSignal = AbortSignal.timeout(400);
        const after = await this.#frame(run, performance.now() + 400, lastFrame, this.#elapsed(run.binding), afterSignal, false).catch(() => null);
        if (after && this.#binding === run.binding) Object.assign(result, { after_frame: after.file,
          after_frame_id: after.frame_id, after_elapsed: after.elapsed, after_image: after.image });
      }
      result.duration = round((performance.now() - start) / 1000);
      result.sash = this.#binding === run.binding ? this.#sash : null;
      if (continuous) result.motor_id = run.motor_id;
      const { after_image, ...evidence } = result;
      try { await this.#save(run, { ...evidence, phase: 'response' }); }
      catch (error) { result.error = error.message; }
      if (!continuous) {
        this.#emit({ type: 'result', result });
        if (!run.diagnostic && result.released && this.#binding === run.binding) this.#emit({ type: 'telemetry', state: 'idle',
          session_id: run.session_id, request_id: run.request_id, elapsed: this.#elapsed(run.binding), sash: this.#sash, ...IDLE });
      }
    }
    return result;
  }
}
