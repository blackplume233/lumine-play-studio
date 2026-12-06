import { randomUUID } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { redact } from './ag-ui.mjs';

const MAX_BYTES = 4 * 1024 * 1024;
const RING_LIMIT = 500;
const VALID_LEVELS = new Set(['info', 'warn', 'error']);
const VALID_SOURCES = new Set(['control', 'model', 'tunnel', 'planner', 'session', 'rpc', 'obs']);

export class StudioLogger {
  #entries = [];

  constructor(dataDir) {
    this.dir = join(dataDir, 'logs');
    mkdirSync(this.dir, { recursive: true });
    this.path = join(this.dir, 'studio.log');
    this.#hydrate();
  }

  #hydrate() {
    if (!existsSync(this.path)) return;
    try {
      const raw = readFileSync(this.path, 'utf8');
      const lines = raw.trimEnd().split('\n');
      const tail = lines.slice(-RING_LIMIT);
      for (const line of tail) {
        if (!line.trim()) continue;
        try {
          const parsed = JSON.parse(line);
          if (parsed && typeof parsed === 'object' && typeof parsed.message === 'string') {
            this.#entries.push(parsed);
          }
        } catch { /* ignore malformed historical line */ }
      }
    } catch { /* unreadable log starts fresh */ }
  }

  #rotateIfNeeded() {
    try {
      if (!existsSync(this.path)) return;
      if (statSync(this.path).size < MAX_BYTES) return;
      renameSync(this.path, `${this.path}.1`);
    } catch { /* best-effort rotation */ }
  }

  write(level, source, message, detail) {
    const safeLevel = VALID_LEVELS.has(level) ? level : 'info';
    const safeSource = VALID_SOURCES.has(source) ? source : 'control';
    const entry = {
      id: randomUUID(),
      ts: new Date().toISOString(),
      level: safeLevel,
      source: safeSource,
      message: String(redact(String(message ?? ''))).slice(0, 1000),
      ...(detail !== undefined ? { detail: redact(detail) } : {}),
    };
    this.#entries.push(entry);
    if (this.#entries.length > RING_LIMIT) this.#entries.splice(0, this.#entries.length - RING_LIMIT);
    try {
      this.#rotateIfNeeded();
      appendFileSync(this.path, `${JSON.stringify(entry)}\n`, { mode: 0o600 });
    } catch { /* never crash control loop on log IO error */ }
    return entry;
  }

  query({ limit = 200, level, source, search } = {}) {
    const max = Number.isInteger(limit) && limit >= 1 ? Math.min(limit, RING_LIMIT) : 200;
    const needle = typeof search === 'string' && search.trim() ? search.trim().toLowerCase() : '';
    let rows = this.#entries;
    if (level && VALID_LEVELS.has(level)) rows = rows.filter((item) => item.level === level);
    if (source && VALID_SOURCES.has(source)) rows = rows.filter((item) => item.source === source);
    if (needle) {
      rows = rows.filter((item) => {
        if (item.message.toLowerCase().includes(needle)) return true;
        if (item.detail !== undefined) {
          try { return JSON.stringify(item.detail).toLowerCase().includes(needle); }
          catch { return false; }
        }
        return false;
      });
    }
    return {
      path: this.path,
      total: rows.length,
      entries: rows.slice(-max),
    };
  }

  clear() {
    this.#entries = [];
    try {
      writeFileSync(this.path, '', { mode: 0o600 });
    } catch { /* ignore */ }
    this.write('info', 'control', '已清空工作台日志文件');
    return { cleared: true, path: this.path };
  }
}
