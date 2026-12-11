import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { appendFileSync, renameSync, writeFileSync } from 'node:fs';
import { mkdir, stat } from 'node:fs/promises';
import { basename, isAbsolute, join } from 'node:path';
import { Library } from './profiles.mjs';
import { ModelServices } from './model-runtime.mjs';
import { ObsBridge } from './obs-bridge.mjs';
import { SashRunner } from './sash.mjs';
import { listSessions, readReplay } from './session-history.mjs';
import { Worker } from './worker.mjs';
import { SEMANTIC_TOOLS } from './game-tools.mjs';

const INFERENCE = new Set(['health', 'set_endpoint', 'execute', 'model_test', 'analyze', 'start_motor', 'update_goal', 'pause_motor', 'stop_motor']);
const NATIVE = new Set(['grant', 'status', 'focus', 'get_game_context', 'cancel_ui_sequence', ...SEMANTIC_TOOLS]);
const SESSION_EVENTS = new Set(['attached', 'grant', 'game_event', 'motor', 'semantic_ui', 'handoff']);

function accepted(result) {
  if (result?.code && result.error) {
    const status = ['input_not_authorized', 'elevation_required'].includes(result.code) ? 403
      : result.code === 'invalid_argument' ? 400 : 409;
    throw Object.assign(new Error(result.error), { code: result.code, status });
  }
  return result;
}

function startGame(command, args, cwd) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { cwd, windowsHide: true, detached: true, stdio: 'ignore' });
    child.once('error', reject);
    child.once('spawn', () => { child.unref(); resolve(); });
  });
}

export class SessionRuntime extends EventEmitter {
  #binding;
  #faulted = false;
  #obsShutdown;
  #closing = false;

  constructor(root, data, safe) {
    super();
    this.data = data;
    this.safe = safe;
    this.library = new Library(join(root, 'extensions'), join(data, 'extensions'));
    this.models = new ModelServices(root, data);
    this.native = new Worker(root, data, 'actuator');
    this.obs = new ObsBridge(root);
    this.sash = new SashRunner(root, {
      native: this.native,
      observe: (id, signal, options) => this.observe(id, { ...options, signal }),
      safe,
      emit: (record) => this.#record(record),
      persist: async (id, file, row) => this.#append(id, file, row),
    });
    this.native.on('record', (record) => this.#record(record));
    this.native.on('offline', (message) => {
      this.sash.cancel(message);
      this.sash.bind(null);
      this.#seal('actuator_offline');
      this.#obsShutdown = this.obs.stop();
      this.emit('offline', message);
    });
    this.obs.on('source', (session_id, snapshot_url) => {
      if (this.#binding?.session_id !== session_id || this.#closing) return;
      void this.native.request('set_obs_source', { session_id, snapshot_url }, 1500).then(accepted).catch((error) => {
        this.#record({ type: 'error', session_id, error: error.message });
      });
    });
    this.obs.on('status', (status) => this.emit('obs', status));
    this.obs.on('diagnostic', (error) => this.#record({ type: 'error', error }));
  }

  #append(id, file, row) {
    try { appendFileSync(join(this.data, 'sessions', id, file), `${JSON.stringify(this.safe(row))}\n`, { mode: 0o600 }); }
    catch (error) {
      if (this.#binding?.session_id === id && !this.#faulted && !this.#closing) {
        this.#faulted = true;
        this.sash.cancel('evidence_write_failed');
        void this.native.request('stop', { reason: '写入会话审计失败' }, 3000).catch(() => {});
        this.emit('record', { type: 'error', session_id: id, error: error.message });
      }
      throw error;
    }
  }

  #record(record) {
    if (record.session_id && SESSION_EVENTS.has(record.type)) {
      try { this.#append(record.session_id, 'events.jsonl', record); }
      catch { /* #append reports the failure and requests physical release. */ }
    }
    this.emit('record', record);
  }

  async observe(session_id = this.#binding?.session_id, options) {
    const binding = this.#binding;
    if (!binding || binding.session_id !== session_id) {
      throw Object.assign(new Error('观察请求已过期'), { code: 'stale_session', status: 409 });
    }
    const frame = await this.obs.evidence(session_id, options);
    return { ...frame, title: binding.target.title };
  }

  async #launch(profile, fields) {
    if (profile.steam_app_id || profile.playnite_id) {
      const uri = profile.steam_app_id ? `steam://rungameid/${profile.steam_app_id}` : `playnite://playnite/start/${profile.playnite_id}`;
      await startGame('rundll32.exe', ['url.dll,FileProtocolHandler', uri]);
      return { launched: true, via: profile.steam_app_id ? 'steam' : 'playnite' };
    }
    const path = fields.path;
    if (typeof path !== 'string' || !isAbsolute(path) || basename(path).toLowerCase() !== profile.executable.toLowerCase()
        || !await stat(path).then((item) => item.isFile(), () => false)) throw new Error('请指定与预设匹配的游戏可执行文件');
    await startGame(path, [], join(path, '..'));
    return { launched: true, via: 'executable' };
  }

  async #attach({ extension, profile }, hwnd, timeout, video_limit_seconds) {
    if (this.#closing || this.#binding) throw new Error('旧游戏会话仍未结束');
    await this.#obsShutdown;
    if (this.#closing) throw new Error('服务正在关闭');
    const session_id = randomUUID().replaceAll('-', '');
    const directory = join(this.data, 'sessions', session_id);
    await mkdir(directory, { recursive: true, mode: 0o700 });
    const origin = Date.now();
    const attached = accepted(await this.native.request('attach', { hwnd, session_id, profile }, timeout));
    const target = { ...attached.target, extension_id: extension.extension_id, profile_id: profile.profile_id };
    if (!target.hwnd || !target.pid || !Number.isFinite(target.started)) throw new Error('原生执行器缺少窗口进程身份');
    const manifest = { schema_version: 1, session_id, created_at: origin / 1000, clock: 'monotonic', target,
      extension_id: extension.extension_id, version: extension.version, profile_id: profile.profile_id,
      sha256: extension.sha256, controlled: true, recording: { fps: 5, jpeg: true, segments: video_limit_seconds !== 0 } };
    try { writeFileSync(join(directory, 'manifest.json'), JSON.stringify(manifest, null, 2), { mode: 0o600 }); }
    catch (error) {
      await this.native.request('finish', { session_id }, 3000).catch(() => {});
      throw error;
    }
    this.#faulted = false;
    this.#binding = { session_id, directory, manifest, target };
    this.sash.bind(session_id, { profile, extension });
    this.#record({ type: 'attached', session_id, elapsed: 0, ...target });
    this.obs.bind({ hwnd: target.hwnd, pid: target.pid, started: target.started, origin_unix_ms: origin, session_id, directory, video_limit_seconds });
    return { target, session_id, extension_id: extension.extension_id, profile_id: profile.profile_id, manifest };
  }

  #seal(reason) {
    const binding = this.#binding;
    if (!binding) return;
    this.#binding = undefined;
    const { directory, manifest } = binding;
    const latest = this.obs.snapshot()?.latest;
    try {
      const path = join(directory, 'manifest.json');
      const temp = join(directory, 'manifest.new');
      writeFileSync(temp, JSON.stringify({ ...manifest, ended_at: Date.now() / 1000,
        end_reason: reason, duration: latest?.elapsed ?? 0 }, null, 2), { mode: 0o600 });
      renameSync(temp, path);
    } catch (error) { this.emit('record', { type: 'error', error: error.message }); }
  }

  async request(op, fields = {}, timeout) {
    if (op === 'library') return this.library.scan();
    if (op === 'import') return this.library.importFile(fields.path);
    if (op === 'history') return listSessions(this.data);
    if (op === 'replay') return readReplay(this.data, fields.session_id);
    if (op === 'observe') return this.observe(fields.session_id, {
      signal: fields.signal,
      waitMs: fields.wait_ms,
      ...(typeof fields.cursor === 'boolean' && { cursor: fields.cursor }),
      ...(typeof fields.grid === 'boolean' && { grid: fields.grid }),
    });
    if (['windows', 'attach', 'launch'].includes(op)) {
      const binding = await this.library.resolve(fields);
      if (op === 'attach') return this.#attach(binding, fields.hwnd, timeout, fields.video_limit_seconds);
      if (op === 'launch') return this.#launch(binding.profile, fields);
      const matches = accepted(await this.native.request('windows', { profile: binding.profile }, timeout));
      return matches.map((window) => ({ ...window, extension_id: binding.extension.extension_id, profile_id: binding.profile.profile_id,
        executable: binding.profile.executable }));
    }
    if (op === 'stop') {
      const scoped = fields.preserve_delegate === true;
      const settled = this.sash.cancel('revoked', { abortRequest: scoped });
      const result = accepted(await this.native.request(op, fields, timeout));
      if (scoped) await settled;
      return result;
    }
    if (op === 'finish') {
      this.sash.cancel();
      const result = accepted(await this.native.request(op, fields, timeout));
      this.sash.bind(null);
      this.#seal('finish');
      await this.obs.stop();
      return result;
    }
    if (['grant', 'status', 'focus', 'focus_transition'].includes(op)) return accepted(await this.native.request(op, fields, timeout));
    if (NATIVE.has(op)) return this.native.request(op, fields, timeout);
    if (INFERENCE.has(op)) return this.sash.request(op, fields, timeout);
    if (/^(?:model|tunnel)_/.test(op)) return this.models.request(op, fields);
    throw new Error(`未知会话命令：${op}`);
  }

  async close() {
    if (this.#closing) return;
    this.#closing = true;
    this.sash.bind(null);
    this.#seal('control_closed');
    await Promise.all([this.native.close(), this.obs.stop(), this.models.close()]);
  }
}
