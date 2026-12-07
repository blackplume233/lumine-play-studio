import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import { nativeBinary } from './worker.mjs';

const RETRY_MS = 1500;
const POLL_MS = 400;
const STOP_MS = 30_000;
const FRAME_FILE = /^frames\/\d{8}\.jpg$/;
const EVIDENCE_TIMEOUT_MS = 700;
const EVIDENCE_POLL_MS = 100;
const EVIDENCE_MAX_WAIT_MS = 5000;
const FRESH_FRAME_MS = 2000;
const UIPI_HINT = '目标游戏以管理员权限运行，请以管理员身份启动 Studio';
const CAPTURE_HINT = '请确认游戏窗口未最小化且仍在渲染；必要时重新附加窗口后重试';
const DISPLAY_HINT = '请确认所选显示器已连接，且采集区域仍在该显示器内';

export function frameAgeMs(capturedAt, now = Date.now()) {
  if (!Number.isFinite(capturedAt)) return null;
  return Math.max(0, Math.round(now - capturedAt * 1000));
}

function observationUnavailable(detail, cause) {
  const error = new Error(detail, cause === undefined ? undefined : { cause });
  error.code = 'observation_unavailable';
  error.status = 503;
  return error;
}

function staleObservation(detail) {
  const error = new Error(detail);
  error.code = 'stale_session';
  error.status = 409;
  return error;
}

function unavailableHint(status) {
  if (status?.target?.kind === 'display') return DISPLAY_HINT;
  return status?.uipi_elevated ? UIPI_HINT : CAPTURE_HINT;
}

export function evidenceWriterActive(status, sessionId) {
  if (!status || status.session_id !== sessionId) return false;
  if (status.state !== undefined && status.state !== 'running') return false;
  const fresh = Number.isFinite(status.frame_age_ms) && status.frame_age_ms <= FRESH_FRAME_MS;
  if (status.last_error) return status.preview_fps > 0 || fresh;
  return status.capture_backend != null || status.preview_fps > 0 || fresh;
}

function describeUnavailable(status, error) {
  const parts = [];
  if (error?.message && !/^OBS 快照不可用 \(HTTP 503\)$/.test(error.message)) parts.push(error.message);
  if (status?.last_error) parts.push(`采集错误：${status.last_error}`);
  else if (status?.capture_backend) parts.push(`采集后端 ${status.capture_backend} 暂未产出可取证帧`);
  else parts.push('当前会话尚未产出可取证帧');
  parts.push(unavailableHint(status));
  return observationUnavailable(parts.join('；'));
}

/**
 * Waits only for the already-running evidence writer to persist a frame. Each
 * attempt is bounded by the caller's signal; a stopped capture fails at once
 * instead of being retried as if it were a delayed write.
 */
export async function waitForEvidence({ sessionId, read, inspect, signal, waitMs = 0, now = Date.now, pause = delay }) {
  const budget = Number.isFinite(waitMs) ? Math.max(0, Math.min(waitMs, EVIDENCE_MAX_WAIT_MS)) : 0;
  signal?.throwIfAborted();
  const started = now();
  let lastStatus;
  for (;;) {
    try {
      return await read();
    } catch (error) {
      if (error?.code !== 'observation_unavailable') throw error;
      const remaining = budget - (now() - started);
      if (budget <= 0) throw error;
      if (remaining <= 0) throw lastStatus ? describeUnavailable(lastStatus, error) : error;
      const status = await inspect();
      lastStatus = status;
      if (!evidenceWriterActive(status, sessionId)) throw describeUnavailable(status, error);
      await pause(Math.min(EVIDENCE_POLL_MS, remaining), undefined, { signal });
    }
  }
}

export class ObsBridge extends EventEmitter {
  #binding;
  #run;
  #retry;
  #status = null;

  constructor(root) {
    super();
    this.root = root;
  }

  snapshot() { return this.#status; }

  #publish(status) {
    this.#status = status;
    this.emit('status', status);
  }

  bind(config) {
    if (this.#binding || this.#run) throw new Error('OBS 会话尚未结束');
    this.#binding = config;
    this.#start(config);
  }

  #start(config) {
    this.#publish({ session_id: config.session_id, state: 'starting', fps: 0, status_at: Date.now() });
    const token = randomBytes(32).toString('hex');
    const bundled = join(this.root, 'runtime', 'ffmpeg.exe');
    const ffmpeg = process.env.LUMINE_FFMPEG || (existsSync(bundled) ? bundled : process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg');
    const executable = nativeBinary(this.root, 'lumine-obs', 'LUMINE_OBS_BIN');
    const env = { ...process.env };
    delete env.LUMINE_UI_TOKEN;
    const child = spawn(executable, [], { cwd: this.root, env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    const run = { child, token, config, failures: 0, diagnostics: '', reason: '', poll: null };
    this.#run = run;
    child.stdin.on('error', () => {});
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (text) => { run.diagnostics = (run.diagnostics + text).slice(-2000); });
    const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
    const startup = setTimeout(() => {
      run.reason = 'OBS 在 5 秒内未提供就绪端口';
      child.kill();
    }, 5000).unref();
    run.done = new Promise((resolve) => {
      child.once('error', (error) => { run.reason = error.message; });
      child.once('close', (code, signal) => {
        lines.close();
        clearTimeout(startup);
        clearTimeout(run.poll);
        if (this.#run === run) this.#run = undefined;
        if (this.#binding === config) {
          const last_error = (run.diagnostics.trim() || run.reason || `OBS 进程已退出 (${code ?? signal ?? 'unknown'})`).replaceAll(token, '[已脱敏]');
          this.#publish({ session_id: config.session_id, state: 'offline', fps: 0, preview_fps: 0,
            frame_age_ms: null, latest: null, last_error, status_at: Date.now() });
          this.emit('source', config.session_id, null);
          this.#retry = setTimeout(() => {
            if (this.#binding === config) this.#start(config);
          }, RETRY_MS).unref();
        } else if (run.diagnostics.trim() || code) {
          this.emit('diagnostic', (run.diagnostics.trim() || `OBS 录像收尾失败 (${code})`).replaceAll(token, '[已脱敏]'));
        }
        resolve();
      });
    });
    lines.once('line', (line) => {
      if (this.#binding !== config) return;
      try {
        const { port } = JSON.parse(line);
        if (!Number.isInteger(port) || port <= 0 || port > 65535) throw new Error('OBS 就绪端口无效');
        clearTimeout(startup);
        run.base = `http://127.0.0.1:${port}`;
        run.stream = this.#url(run, '/stream');
        this.emit('source', config.session_id, this.#url(run, '/latest.jpg', { evidence: '1' }));
        void this.#poll(run);
      } catch (error) {
        run.reason = error.message;
        child.kill();
      }
    });
    child.stdin.write(`${JSON.stringify({ ...config, ffmpeg, token })}\n`);
  }

  #url(run, path, query = {}) {
    const url = new URL(path, run.base);
    url.search = new URLSearchParams({ ...query, token: run.token });
    return url.href;
  }

  async #poll(run) {
    if (this.#binding !== run.config || this.#run !== run) return;
    const started = Date.now();
    try {
      const response = await fetch(this.#url(run, '/status'), { signal: AbortSignal.timeout(700), redirect: 'error' });
      if (!response.ok) throw new Error(`OBS /status HTTP ${response.status}`);
      const status = await response.json();
      if (status.session_id !== run.config.session_id) throw new Error('OBS 状态会话不匹配');
      if (this.#binding !== run.config || this.#run !== run) return;
      run.failures = 0;
      this.#publish({ ...status, state: 'running', stream_url: run.stream, status_at: started });
    } catch (error) {
      if (this.#binding !== run.config || this.#run !== run) return;
      const cause = error.cause?.message;
      run.reason = [error.message, cause].filter(Boolean).join(' · ');
      const { latest: _latest, ...previous } = this.#status ?? {};
      this.#publish({ ...previous, session_id: run.config.session_id, state: 'unreachable', fps: 0,
        preview_fps: 0, frame_age_ms: null, latest: null, last_error: run.reason, status_at: started });
      if (++run.failures >= 4) {
        run.child.kill();
        return;
      }
    }
    run.poll = setTimeout(() => void this.#poll(run), POLL_MS).unref();
  }

  async evidence(sessionId, { signal, waitMs = 0, cursor = false, grid = false } = {}) {
    if (this.#binding?.session_id !== sessionId) throw staleObservation('观察请求已过期');
    const run = this.#run;
    if (!run || run.config.session_id !== sessionId || this.#binding !== run.config) {
      throw observationUnavailable('OBS 采集正在重启，请稍后重试');
    }
    if (!run.base) throw observationUnavailable('OBS 采集尚未就绪，请稍后重试');
    try {
      return await waitForEvidence({
        sessionId, signal, waitMs,
        read: () => this.#readEvidence(run, sessionId, signal, { cursor, grid }),
        inspect: () => this.#inspectEvidence(run, sessionId, signal),
      });
    } catch (error) {
      if (error?.name === 'AbortError' || signal?.aborted) throw signal?.reason ?? error;
      throw this.#failure(error);
    }
  }

  #failure(error) {
    if (error?.code !== 'observation_unavailable') return error;
    const status = this.#status;
    const parts = [error.message];
    if (status?.last_error && !error.message.includes(status.last_error)) parts.push(`采集错误：${status.last_error}`);
    const hint = unavailableHint(status);
    if (!error.message.includes(hint)) parts.push(hint);
    return observationUnavailable(parts.join('；'));
  }

  async #readEvidence(run, sessionId, signal, { cursor = false, grid = false } = {}) {
    const deadline = AbortSignal.timeout(EVIDENCE_TIMEOUT_MS);
    try {
      const query = { evidence: '1', ...(cursor && { cursor: '1' }), ...(grid && { grid: '1' }) };
      const response = await fetch(this.#url(run, '/latest.jpg', query), {
        signal: signal ? AbortSignal.any([signal, deadline]) : deadline, redirect: 'error',
      });
      if (!response.ok) throw observationUnavailable(`OBS 快照不可用 (HTTP ${response.status})`);
      let frame;
      try { frame = JSON.parse(response.headers.get('X-Lumine-Frame')); }
      catch { throw observationUnavailable('OBS 快照缺少有效取证元数据'); }
      let image;
      try { image = Buffer.from(await response.arrayBuffer()); }
      catch (error) { throw observationUnavailable(`读取 OBS 快照失败：${error.message}`, error); }
      if (this.#run !== run || this.#binding !== run.config) throw staleObservation('观察请求已过期');
      if (!frame || !FRAME_FILE.test(frame.file) || !Number.isSafeInteger(frame.frame_id)
          || !Number.isFinite(frame.elapsed) || !Number.isFinite(frame.captured_at) || !image.length) {
        throw observationUnavailable('OBS 快照缺少有效取证元数据');
      }
      if (!existsSync(join(run.config.directory, frame.file))) {
        throw observationUnavailable('OBS 取证帧尚未落盘');
      }
      const age = frameAgeMs(frame.captured_at);
      if (age === null || age > FRESH_FRAME_MS) throw observationUnavailable(`取证帧已过期 (${age ?? '未知'} ms)`);
      return { ...frame, frame_age_ms: age, image: image.toString('base64'), session_id: sessionId };
    } catch (error) {
      signal?.throwIfAborted();
      if (error?.code) throw error;
      if (deadline.aborted) throw observationUnavailable('OBS 快照请求超时');
      throw observationUnavailable(`OBS 快照请求失败：${error.cause?.message ?? error.message}`, error);
    }
  }

  async #inspectEvidence(run, sessionId, signal) {
    if (this.#run !== run || this.#binding !== run.config) throw staleObservation('观察请求已过期');
    const deadline = AbortSignal.timeout(EVIDENCE_TIMEOUT_MS);
    let response;
    try {
      response = await fetch(this.#url(run, '/status'), {
        signal: signal ? AbortSignal.any([signal, deadline]) : deadline, redirect: 'error',
      });
    } catch (error) {
      signal?.throwIfAborted();
      throw observationUnavailable(`OBS 状态不可用：${error.cause?.message ?? error.message}`, error);
    }
    if (!response.ok) throw observationUnavailable(`OBS 状态不可用 (HTTP ${response.status})`);
    let status;
    try { status = await response.json(); }
    catch { throw observationUnavailable('OBS 状态不是有效 JSON'); }
    if (status?.session_id !== sessionId) throw staleObservation('OBS 状态会话不匹配');
    if (this.#run !== run || this.#binding !== run.config) throw staleObservation('观察请求已过期');
    return { ...status, state: 'running' };
  }

  async stop() {
    const run = this.#run;
    this.#binding = undefined;
    clearTimeout(this.#retry);
    if (run) {
      clearTimeout(run.poll);
      const deadline = setTimeout(() => {
        this.emit('diagnostic', 'OBS 录像收尾超时，已保留完成的分段');
        run.child.kill();
      }, STOP_MS).unref();
      run.child.stdin.end();
      await run.done;
      clearTimeout(deadline);
    }
    if (this.#status) this.#publish(null);
  }
}
