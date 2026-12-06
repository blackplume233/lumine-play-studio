import type {
  AguiEvent,
  ControlConfig,
  RpcEnvelope,
  StudioState,
  TimelineItem,
  ToastMessage,
} from './types';
import { applyStateDelta, coerceState, emptyState, isRecordValue, normalizeReplay, normalizeTimeline } from './normalize';
import { isSashStep, sessionMatches } from './trace';

export class ControlError extends Error {
  readonly code: string;
  readonly inputSent: false;
  constructor(code: string, message: string) {
    super(message);
    this.name = 'ControlError';
    this.code = code;
    this.inputSent = false;
  }
}

type Connection = 'booting' | 'connecting' | 'online' | 'offline' | 'unconfigured';
export type RunListener = (event: AguiEvent) => void;

export interface ActivityEntry {
  id: string;
  at: number;
  kind: 'external' | 'approval' | 'notice';
  caller?: string;
  text: string;
  elapsed: number;
  raw: Record<string, unknown>;
}

export interface ControlSnapshot {
  readonly state: StudioState;
  readonly runTrace: readonly TimelineItem[];
  readonly connection: Connection;
  readonly error: string | null;
  readonly config: ControlConfig | null;
  readonly activity: readonly ActivityEntry[];
  readonly toasts: readonly ToastMessage[];
}

interface RpcOptions {
  timeoutMs?: number;
  silent?: boolean;
}

const TERMINAL = new Set(['RUN_FINISHED', 'RUN_ERROR']);

function isTauriRuntime(): boolean {
  return typeof window !== 'undefined' && Boolean(window.__TAURI_INTERNALS__);
}

function stripSlash(value: string): string {
  return value.replace(/\/+$/, '');
}

function parseBrowserConfig(): { baseUrl: string; token: string } | null {
  if (typeof window === 'undefined') return null;
  const searches = [window.location.hash.replace(/^#/, ''), window.location.search.replace(/^\?/, '')];
  for (const source of searches) {
    if (!source) continue;
    const params = new URLSearchParams(source);
    const control = params.get('control');
    const token = params.get('token');
    if (control && token) return { baseUrl: stripSlash(control), token };
  }
  const env = import.meta.env as Record<string, string | undefined>;
  if (env.VITE_LUMINE_CONTROL_URL && env.VITE_LUMINE_CONTROL_TOKEN) {
    return { baseUrl: stripSlash(env.VITE_LUMINE_CONTROL_URL), token: env.VITE_LUMINE_CONTROL_TOKEN };
  }
  return null;
}

function readRunId(event: AguiEvent): string | undefined {
  if (typeof event.runId === 'string' && event.runId) return event.runId;
  const metadata = event.metadata;
  if (metadata && typeof metadata.runId === 'string' && metadata.runId) return metadata.runId;
  return undefined;
}

export class ControlClient {
  #state: StudioState = emptyState();
  #runTrace: TimelineItem[] = [];
  #traceIds = new Set<string>();
  #connection: Connection = 'booting';
  #error: string | null = null;
  #config: ControlConfig | null = null;
  #activity: ActivityEntry[] = [];
  #toasts: ToastMessage[] = [];
  #toastSerial = 0;
  #listeners = new Set<() => void>();
  #snapshot: ControlSnapshot | null = null;
  #runListeners = new Map<string, Set<RunListener>>();
  #ws: WebSocket | null = null;
  #retry: number | null = null;
  #attempt = 0;
  #startPromise: Promise<void> | null = null;
  #onlineWaiters = new Set<() => void>();
  #offlineWaiters = new Set<(error: Error) => void>();
  #disposed = false;

  subscribe = (listener: () => void): (() => void) => {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  };

  getSnapshot = (): ControlSnapshot => {
    if (!this.#snapshot) {
      this.#snapshot = {
        state: this.#state,
        runTrace: this.#runTrace,
        connection: this.#connection,
        error: this.#error,
        config: this.#config,
        activity: this.#activity,
        toasts: this.#toasts,
      };
    }
    return this.#snapshot;
  };

  #emit(): void {
    this.#snapshot = null;
    for (const listener of this.#listeners) listener();
  }

  #mergeRunTrace(timeline: readonly TimelineItem[], sessionId: string): boolean {
    const added: TimelineItem[] = [];
    for (const item of timeline) {
      if (!item.raw.run_id && !isSashStep(item) && item.kind !== 'motor') continue;
      if (!sessionMatches(item, sessionId) || this.#traceIds.has(item.id)) continue;
      this.#traceIds.add(item.id);
      added.push(item);
    }
    if (!added.length) return false;
    const previousEnd = this.#runTrace.at(-1)?.elapsed ?? 0;
    this.#runTrace = [...this.#runTrace, ...added];
    if (added[0]!.elapsed < previousEnd) this.#runTrace.sort((a, b) => a.elapsed - b.elapsed);
    return true;
  }

  #updateState(next: StudioState): void {
    const previous = this.#state;
    const sessionId = next.session_id;
    const sameSession = previous.session_id === sessionId;
    this.#state = next;
    if (!sameSession) {
      this.#runTrace = [];
      this.#traceIds.clear();
    }
    if (!sessionId || previous.timeline === next.timeline) return;
    this.#mergeRunTrace(next.timeline, sessionId);
    // Control publishes a rolling window. Recover archived rows when opening a full window or reconnecting across a gap.
    const previousEnd = sameSession ? previous.timeline.at(-1)?.elapsed : undefined;
    if (next.timeline.length >= 256 && (previousEnd === undefined || next.timeline[0]!.elapsed > previousEnd)) {
      void this.rpc('session_replay', { session_id: sessionId }, { silent: true }).then((raw) => {
        if (this.#disposed || this.#state.session_id !== sessionId) return;
        const replay = normalizeReplay(raw);
        if (this.#mergeRunTrace(normalizeTimeline([...replay.events, ...replay.decisions]), sessionId)) this.#emit();
      }).catch(() => { /* The latest Control window remains available if the archive cannot be read. */ });
    }
  }

  setState(raw: unknown): void {
    this.#updateState(coerceState(raw, this.#state));
    this.#emit();
  }

  get state(): StudioState {
    return this.#state;
  }

  get config(): ControlConfig | null {
    return this.#config;
  }

  start(): Promise<void> {
    if (this.#disposed) return Promise.reject(new Error('控制连接已关闭'));
    if (this.#startPromise) return this.#startPromise;
    this.#startPromise = this.#bootstrap();
    return this.#startPromise;
  }

  async #bootstrap(): Promise<void> {
    try {
      let config: ControlConfig | null = null;
      if (isTauriRuntime()) {
        const { invoke } = await import('@tauri-apps/api/core');
        const boot = await invoke<{ url: string; token: string }>('control_bootstrap');
        if (!boot?.url || !boot?.token) throw new Error('可信启动未返回控制地址或令牌');
        config = { baseUrl: stripSlash(boot.url), token: boot.token, source: 'tauri' };
      } else {
        const parsed = parseBrowserConfig();
        if (parsed) config = { ...parsed, source: 'browser' };
      }
      if (!config) {
        this.#connection = 'unconfigured';
        this.#error = '浏览器预览未连接控制内核。请在地址栏使用 #control=http://127.0.0.1:<端口>&token=<外部令牌>。';
        this.#emit();
        return;
      }
      this.#config = config;
      this.#connection = 'connecting';
      this.#error = null;
      this.#emit();
      try {
        const state = await this.rpc<unknown>('state', {}, { timeoutMs: 6000, silent: true });
        this.#updateState(coerceState(state, this.#state));
      } catch (error) {
        this.#error = error instanceof Error ? error.message : String(error);
      }
      this.#connect();
    } catch (error) {
      this.#connection = 'offline';
      this.#error = error instanceof Error ? error.message : String(error);
      this.#emit();
      this.#scheduleReconnect();
    }
  }

  #connect(): void {
    if (this.#disposed || !this.#config) return;
    if (this.#ws && (this.#ws.readyState === WebSocket.OPEN || this.#ws.readyState === WebSocket.CONNECTING)) return;
    const http = this.#config.baseUrl;
    const target = http.replace(/^http/i, 'ws').replace(/\/+$/, '');
    const url = `${target}/events?token=${encodeURIComponent(this.#config.token)}`;
    let socket: WebSocket;
    try {
      socket = new WebSocket(url);
    } catch (error) {
      this.#connection = 'offline';
      this.#error = error instanceof Error ? error.message : '无法建立事件连接';
      this.#emit();
      this.#scheduleReconnect();
      return;
    }
    this.#ws = socket;
    socket.onopen = () => {
      if (this.#ws !== socket) return;
      this.#attempt = 0;
      this.#connection = 'online';
      this.#error = null;
      this.#emit();
      for (const waiter of this.#onlineWaiters) waiter();
      this.#onlineWaiters.clear();
      this.#offlineWaiters.clear();
    };
    socket.onmessage = (message) => {
      if (this.#ws !== socket) return;
      let event: AguiEvent;
      try {
        const parsed: unknown = JSON.parse(String(message.data));
        if (!isRecordValue(parsed) || typeof parsed.type !== 'string') return;
        event = parsed as AguiEvent;
      } catch {
        return;
      }
      this.#onEvent(event);
    };
    socket.onerror = () => {
      if (this.#ws !== socket) return;
      if (this.#connection !== 'online') this.#error = '控制事件流连接失败';
      this.#emit();
    };
    socket.onclose = () => {
      if (this.#ws !== socket) return;
      this.#ws = null;
      if (this.#disposed) return;
      this.#connection = 'offline';
      this.#error = this.#error ?? '控制事件流已断开，正在重连';
      this.#emit();
      for (const reject of this.#offlineWaiters) reject(new Error(this.#error ?? '控制事件流已断开'));
      this.#offlineWaiters.clear();
      this.#scheduleReconnect();
    };
  }

  #scheduleReconnect(): void {
    if (this.#disposed || this.#retry !== null) return;
    const delay = Math.min(10_000, 800 * 2 ** Math.min(this.#attempt, 4));
    this.#attempt += 1;
    this.#retry = window.setTimeout(() => {
      this.#retry = null;
      if (this.#disposed) return;
      if (this.#config) this.#connect();
    }, delay);
  }

  #onEvent(event: AguiEvent): void {
    const type = event.type;
    if (type === 'STATE_SNAPSHOT') {
      this.#updateState(coerceState(event.snapshot ?? event.state ?? event, this.#state));
      this.#emit();
      return;
    }
    if (type === 'STATE_DELTA') {
      this.#updateState(applyStateDelta(this.#state, event.delta ?? event.patch));
      this.#emit();
      return;
    }
    if (type === 'CUSTOM') {
      this.#recordCustom(event);
    } else if (type === 'MESSAGES_SNAPSHOT') {
      // The AG-UI adapter consumes snapshots on its own event stream; the studio
      // state is authoritative elsewhere.
    } else if (isRecordValue(event.state) && (type === 'state' || type === 'SNAPSHOT')) {
      this.#updateState(coerceState(event.state, this.#state));
      this.#emit();
    }
    const runId = readRunId(event);
    if (runId) {
      const listeners = this.#runListeners.get(runId);
      if (listeners) {
        for (const listener of [...listeners]) listener(event);
        if (TERMINAL.has(type)) this.#runListeners.delete(runId);
      }
      return;
    }
    if (this.#runListeners.size === 1 && type !== 'STATE_SNAPSHOT' && type !== 'STATE_DELTA') {
      const [only] = this.#runListeners.values();
      if (only) for (const listener of [...only]) listener(event);
    }
  }

  #recordCustom(event: AguiEvent): void {
    const name = typeof event.name === 'string' ? event.name : '';
    const value = isRecordValue(event.value) ? event.value : {};
    if (name === 'requires-action') {
      const toolCallId = typeof value.id === 'string' ? value.id : '';
      const instruction = typeof value.instruction === 'string' ? value.instruction : '';
      this.#activity = [
        ...this.#activity.slice(-29),
        { id: `approval-${toolCallId}-${Date.now()}`, at: Date.now(), kind: 'approval', caller: 'pi',
          elapsed: this.#state.preview?.elapsed ?? this.#state.timeline.at(-1)?.elapsed ?? 0,
          text: instruction || 'Pi 请求键鼠执行授权', raw: { ...value, type: name, caller: 'pi' } },
      ];
      this.#emit();
      return;
    }
    if (/prompt|message|external/i.test(name) && typeof (value.text ?? value.message ?? value.prompt) === 'string') {
      const text = String(value.text ?? value.message ?? value.prompt);
      const caller = typeof value.caller === 'string' ? value.caller : typeof event.metadata?.caller === 'string' ? String(event.metadata.caller) : undefined;
      this.#activity = [
        ...this.#activity.slice(-29),
        { id: `external-${Date.now()}-${this.#activity.length}`, at: Date.now(), kind: 'external', caller, text,
          elapsed: this.#state.preview?.elapsed ?? this.#state.timeline.at(-1)?.elapsed ?? 0,
          raw: { ...value, type: name, caller } },
      ];
      this.#emit();
    }
  }

  ensureOnline(timeoutMs = 8000): Promise<void> {
    if (this.#connection === 'online') return Promise.resolve();
    if (this.#connection === 'unconfigured') return Promise.reject(new ControlError('unconfigured', this.#error ?? '控制内核未连接'));
    if (!this.#config) return Promise.reject(new ControlError('unconfigured', '控制内核未连接'));
    return new Promise((resolve, reject) => {
      const timer = window.setTimeout(() => {
        this.#onlineWaiters.delete(onOpen);
        this.#offlineWaiters.delete(onClose);
        reject(new ControlError('offline', this.#error ?? '控制事件流连接超时'));
      }, timeoutMs);
      const onOpen = () => {
        window.clearTimeout(timer);
        this.#offlineWaiters.delete(onClose);
        resolve();
      };
      const onClose = (error: Error) => {
        window.clearTimeout(timer);
        this.#onlineWaiters.delete(onOpen);
        reject(error);
      };
      this.#onlineWaiters.add(onOpen);
      this.#offlineWaiters.add(onClose);
      if (!this.#ws) this.#connect();
    });
  }

  async rpc<T = unknown>(operation: string, args: Record<string, unknown> = {}, options: RpcOptions = {}): Promise<T> {
    if (!this.#config) throw new ControlError('unconfigured', '控制内核未连接');
    const timeoutMs = options.timeoutMs ?? 120_000;
    if (this.#config.source === 'tauri') {
      const { invoke } = await import('@tauri-apps/api/core');
      const reply = await invoke<RpcEnvelope<T> | T>(
        'control_call',
        { operation, args },
        { headers: { 'x-lumine-caller': 'ui' } },
      );
      if (isRecordValue(reply) && typeof reply.ok === 'boolean') {
        const envelope = reply as unknown as RpcEnvelope<T>;
        if (envelope.ok) return envelope.result;
        const failure: Record<string, unknown> = isRecordValue(envelope.error) ? envelope.error : {};
        throw new ControlError(String(failure.code ?? 'error'), String(failure.message ?? '控制请求失败'));
      }
      return reply as T;
    }
    const controller = new AbortController();
    const timer = window.setTimeout(() => controller.abort(), timeoutMs);
    try {
      const response = await fetch(`${this.#config.baseUrl}/rpc`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${this.#config.token}`,
          'content-type': 'application/json',
          'x-lumine-caller': 'browser',
        },
        body: JSON.stringify({ operation, args }),
        signal: controller.signal,
      });
      let payload: unknown = null;
      try {
        payload = await response.json();
      } catch {
        payload = null;
      }
      if (!isRecordValue(payload)) {
        throw new ControlError('bad_response', response.ok ? '控制内核返回了无效响应' : `控制请求失败 (HTTP ${response.status})`);
      }
      if (typeof payload.ok === 'boolean') {
        if (payload.ok) return payload.result as T;
        const failure = isRecordValue(payload.error) ? payload.error : {};
        throw new ControlError(String(failure.code ?? 'error'), String(failure.message ?? '控制请求失败'));
      }
      if (!response.ok) throw new ControlError('http_error', `控制请求失败 (HTTP ${response.status})`);
      return payload as T;
    } catch (error) {
      if (error instanceof ControlError) throw error;
      if (error instanceof DOMException && error.name === 'AbortError') throw new ControlError('timeout', '控制请求超时');
      throw new ControlError('network', error instanceof Error ? error.message : String(error));
    } finally {
      window.clearTimeout(timer);
    }
  }

  subscribeRun(runId: string, listener: RunListener): () => void {
    let listeners = this.#runListeners.get(runId);
    if (!listeners) {
      listeners = new Set();
      this.#runListeners.set(runId, listeners);
    }
    listeners.add(listener);
    return () => {
      const current = this.#runListeners.get(runId);
      if (!current) return;
      current.delete(listener);
      if (!current.size) this.#runListeners.delete(runId);
    };
  }

  abortRun(runId: string): void {
    void this.rpc('abort_goal', { run_id: runId }, { timeoutMs: 10_000 }).catch(() => undefined);
  }

  async stopExecution(reason: string): Promise<unknown> {
    return this.rpc('stop_execution', { reason }, { timeoutMs: 20_000 });
  }

  mediaUrl(raw: string | null | undefined, cacheKey?: number | string): string {
    if (!raw) return '';
    if (/^(?:data:|blob:)/i.test(raw)) return raw;
    if (!this.#config) return raw;
    let url: URL;
    try {
      url = new URL(raw, `${this.#config.baseUrl}/`);
    } catch {
      return raw;
    }
    const base = new URL(this.#config.baseUrl);
    if (url.origin === base.origin) {
      url.searchParams.set('token', this.#config.token);
      if (cacheKey !== undefined) url.searchParams.set('t', String(cacheKey));
    }
    return url.toString();
  }

  notify(text: string, tone: ToastMessage['tone'] = 'neutral'): void {
    const message: ToastMessage = { id: ++this.#toastSerial, text, tone };
    this.#toasts = [...this.#toasts.slice(-2), message];
    this.#emit();
    window.setTimeout(() => this.dismissToast(message.id), tone === 'error' ? 6200 : 3800);
  }

  dismissToast(id: number): void {
    this.#toasts = this.#toasts.filter((toast) => toast.id !== id);
    this.#emit();
  }

  clearActivity(): void {
    this.#activity = [];
    this.#emit();
  }

  dispose(): void {
    this.#disposed = true;
    if (this.#retry !== null) window.clearTimeout(this.#retry);
    this.#retry = null;
    const socket = this.#ws;
    this.#ws = null;
    try {
      socket?.close();
    } catch {
      /* already closed */
    }
    this.#runListeners.clear();
    this.#onlineWaiters.clear();
    this.#offlineWaiters.clear();
    this.#listeners.clear();
  }
}
