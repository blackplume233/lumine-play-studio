import { spawn } from 'node:child_process';
import { existsSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { randomUUID } from 'node:crypto';
import { EventEmitter, once } from 'node:events';

export function nativeBinary(root, name, override) {
  const executable = `${name}.exe`;
  if (process.env[override]) return process.env[override];
  const packaged = [join(root, 'runtime', executable), join(root, executable)].find(existsSync);
  if (packaged) return packaged;

  // The documented development build produces debug binaries. An older release
  // build must not shadow a newly built native executable in the same checkout.
  const target = join(root, 'app', 'src-tauri', 'target');
  const debug = join(target, 'debug', executable);
  const release = join(target, 'release', executable);
  const debugStat = statSync(debug, { throwIfNoEntry: false });
  const releaseStat = statSync(release, { throwIfNoEntry: false });
  if (debugStat?.isFile() && (!releaseStat?.isFile() || debugStat.mtimeMs > releaseStat.mtimeMs)) return debug;
  return releaseStat?.isFile() ? release : executable;
}

export class Worker extends EventEmitter {
  #child;
  #pending = new Map();
  #closing = false;

  constructor(root, data, kind) {
    super();
    this.root = root;
    this.data = data;
    this.kind = kind;
  }

  #start() {
    if (this.#closing) throw new Error('服务正在关闭');
    if (this.#child) return this.#child;
    const native = this.kind === 'actuator';
    const bundled = join(this.root, 'runtime', 'node.exe');
    const executable = native ? nativeBinary(this.root, 'lumine-win', 'LUMINE_WIN_BIN')
      : existsSync(bundled) ? bundled : process.execPath;
    const args = native ? [] : [join(this.root, 'services', this.kind, 'main.mjs')];
    const env = { ...process.env, LUMINE_STUDIO_DATA: this.data };
    delete env.LUMINE_UI_TOKEN;
    const child = spawn(executable, args, { cwd: this.root, env, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
    this.#child = child;
    // Child diagnostics can contain provider details. Only publish classified protocol results.
    child.stderr.resume();
    child.stdin.on('error', () => {});
    const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
    lines.on('line', (line) => {
      let event;
      try { event = JSON.parse(line); } catch { return; }
      const request = event.type === 'result' && this.#pending.get(event.id);
      if (request) {
        clearTimeout(request.timer);
        this.#pending.delete(event.id);
        if (event.error) request.reject(new Error(event.error));
        else request.resolve(event.result);
      }
      this.emit('record', event);
    });
    let ended = false;
    const finish = (label) => {
      if (ended) return;
      ended = true;
      lines.close();
      this.#child = undefined;
      for (const { reject, timer } of this.#pending.values()) {
        clearTimeout(timer);
        reject(new Error(label));
      }
      this.#pending.clear();
      this.emit('offline', label);
    };
    child.once('error', (error) => finish(`${this.kind} 启动失败 (${error.code ?? 'process'})`));
    child.once('close', (code) => finish(`${this.kind} 已退出 (${code ?? 'signal'})`));
    return child;
  }

  request(op, fields = {}, timeout = 30_000) {
    const child = this.#start();
    const id = randomUUID();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#pending.delete(id);
        reject(Object.assign(new Error(`${this.kind} 操作 ${op} 超时`), { name: 'TimeoutError' }));
      }, timeout);
      this.#pending.set(id, { resolve, reject, timer });
      child.stdin.write(`${JSON.stringify({ ...fields, op, id })}\n`, (error) => {
        if (!error || !this.#pending.delete(id)) return;
        clearTimeout(timer);
        reject(new Error(`${this.kind} 连接已关闭`));
      });
    });
  }

  notify(op, fields, { start = true } = {}) {
    const child = start ? this.#start() : this.#child;
    child?.stdin.write(`${JSON.stringify({ ...fields, op })}\n`);
  }

  async close() {
    this.#closing = true;
    const child = this.#child;
    if (!child) return;
    const timer = setTimeout(() => child.kill(), 5000);
    child.stdin.end();
    try { await once(child, 'close'); } finally { clearTimeout(timer); }
  }
}
