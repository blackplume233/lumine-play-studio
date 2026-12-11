import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { redact } from '../../control/ag-ui.mjs';

export const MEMORY_KINDS = new Set(['playbook', 'mechanic', 'lesson', 'walkthrough']);
const EXTENSION_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;
const MAX_CONTENT_CHARS = 4000;
const MAX_SUMMARY_CHARS = 240;
const MAX_ENTRIES = 200;

function atomicWrite(filePath, content) {
  mkdirSync(dirname(filePath), { recursive: true });
  const temp = `${filePath}.new`;
  writeFileSync(temp, content, { mode: 0o600 });
  renameSync(temp, filePath);
}

function normalizeTopic(topic) {
  return String(topic ?? '').trim().slice(0, 160);
}

function normalizeTags(tags) {
  if (!Array.isArray(tags)) return [];
  const out = [];
  const seen = new Set();
  for (const raw of tags) {
    const clean = String(raw ?? '').trim().toLowerCase().slice(0, 48);
    if (!clean || seen.has(clean)) continue;
    seen.add(clean);
    out.push(clean);
    if (out.length >= 16) break;
  }
  return out;
}

function summarize(content) {
  const oneLine = String(content ?? '').replace(/\s+/g, ' ').trim();
  return oneLine.length <= MAX_SUMMARY_CHARS ? oneLine : `${oneLine.slice(0, MAX_SUMMARY_CHARS - 1)}…`;
}

function entryId(kind, topic) {
  return createHash('sha256').update(`${kind}:${topic.toLowerCase()}`).digest('hex').slice(0, 16);
}

function tokenize(query) {
  return String(query ?? '')
    .toLowerCase()
    .split(/[\s,，。；;、/|+]+/)
    .map((part) => part.trim())
    .filter((part) => part.length >= 1);
}

export function memoryDirFor(extensionId, dataDir = process.env.LUMINE_STUDIO_DATA) {
  if (!dataDir || typeof extensionId !== 'string' || !EXTENSION_ID_RE.test(extensionId)) return null;
  return join(dataDir, 'memory', extensionId);
}

/**
 * Cross-session persistent game knowledge & experience store scoped per extension_id.
 */
export class MemoryStore {
  #extensionId;
  #dir;
  #indexPath;
  #entriesDir;
  #entries = new Map();
  #bodies = new Map();

  constructor({ extensionId, dataDir = process.env.LUMINE_STUDIO_DATA } = {}) {
    this.#extensionId = typeof extensionId === 'string' && EXTENSION_ID_RE.test(extensionId) ? extensionId : null;
    this.#dir = memoryDirFor(this.#extensionId, dataDir);
    this.#indexPath = this.#dir ? join(this.#dir, 'index.json') : null;
    this.#entriesDir = this.#dir ? join(this.#dir, 'entries') : null;
    this.#load();
  }

  #load() {
    if (!this.#indexPath || !existsSync(this.#indexPath)) return;
    try {
      const parsed = JSON.parse(readFileSync(this.#indexPath, 'utf8'));
      const items = Array.isArray(parsed?.entries) ? parsed.entries : [];
      for (const item of items) {
        if (!item || !/^[a-f0-9]{16}$/.test(item.id) || !MEMORY_KINDS.has(item.kind)) continue;
        this.#entries.set(item.id, item);
      }
    } catch {
      // Corrupt index starts clean in-memory; does not overwrite until next valid save.
    }
  }

  #readBody(id) {
    if (this.#bodies.has(id)) return this.#bodies.get(id);
    if (!this.#entriesDir) return '';
    const file = join(this.#entriesDir, `${id}.md`);
    if (!existsSync(file)) return '';
    try {
      const text = readFileSync(file, 'utf8');
      this.#bodies.set(id, text);
      return text;
    } catch {
      return '';
    }
  }

  #persistIndex() {
    if (!this.#indexPath) return;
    const payload = redact({
      schema_version: 1,
      extension_id: this.#extensionId,
      updated_at: new Date().toISOString(),
      entries: [...this.#entries.values()],
    });
    atomicWrite(this.#indexPath, `${JSON.stringify(payload, null, 2)}\n`);
  }

  get extensionId() {
    return this.#extensionId;
  }

  count() {
    return this.#entries.size;
  }

  save({ topic, kind = 'mechanic', content, tags = [], evidence } = {}) {
    if (!MEMORY_KINDS.has(kind)) throw new TypeError(`记忆分类无效：${kind}`);
    const cleanTopic = normalizeTopic(redact(String(topic ?? '')));
    if (!cleanTopic) throw new TypeError('memory.topic 不能为空');
    const safeContent = redact(String(content ?? '').trim()).slice(0, MAX_CONTENT_CHARS);
    if (!safeContent) throw new TypeError('memory.content 不能为空');
    const safeEvidence = evidence ? redact(String(evidence).trim()).slice(0, 400) : null;
    const cleanTags = normalizeTags(redact(tags));
    const id = entryId(kind, cleanTopic);
    const existing = this.#entries.get(id);
    const now = new Date().toISOString();

    const mergedTags = existing ? normalizeTags([...existing.tags, ...cleanTags]) : cleanTags;
    const fullContent = safeEvidence
      ? `${safeContent}\n\n验证依据: ${safeEvidence}`
      : safeContent;

    const entry = {
      id,
      kind,
      topic: cleanTopic,
      tags: mergedTags,
      summary: summarize(safeContent),
      verified_count: (existing?.verified_count ?? 0) + 1,
      created_at: existing?.created_at ?? now,
      updated_at: now,
    };

    if (!existing && this.#entries.size >= MAX_ENTRIES) {
      const oldest = [...this.#entries.values()].sort((a, b) => a.updated_at.localeCompare(b.updated_at))[0];
      if (oldest) {
        this.#entries.delete(oldest.id);
        this.#bodies.delete(oldest.id);
      }
    }

    this.#entries.set(id, entry);
    this.#bodies.set(id, fullContent);
    if (this.#entriesDir) {
      atomicWrite(join(this.#entriesDir, `${id}.md`), `${fullContent}\n`);
      this.#persistIndex();
    }
    return { ...entry, content: fullContent, merged: Boolean(existing) };
  }

  recall({ query = '', kind, limit = 6 } = {}) {
    if (kind !== undefined && !MEMORY_KINDS.has(kind)) throw new TypeError(`记忆分类无效：${kind}`);
    const boundedLimit = Math.min(20, Math.max(1, Number.isInteger(limit) ? limit : 6));
    const tokens = tokenize(query);
    const kindWeight = { playbook: 3, lesson: 3, mechanic: 2, walkthrough: 1 };

    const scored = [];
    for (const entry of this.#entries.values()) {
      if (kind && entry.kind !== kind) continue;
      const body = this.#readBody(entry.id);
      const haystack = `${entry.topic} ${entry.tags.join(' ')} ${entry.summary} ${body}`.toLowerCase();
      let matchScore = 0;
      if (tokens.length === 0) {
        matchScore = 1;
      } else {
        for (const token of tokens) {
          if (entry.topic.toLowerCase().includes(token)) matchScore += 4;
          if (entry.tags.some((t) => t.includes(token))) matchScore += 3;
          if (haystack.includes(token)) matchScore += 1;
        }
      }
      if (tokens.length > 0 && matchScore === 0) continue;
      const totalScore = matchScore * 10 + (kindWeight[entry.kind] ?? 1) + Math.min(5, entry.verified_count ?? 1);
      scored.push({ entry, body, score: totalScore });
    }

    scored.sort((a, b) => b.score - a.score || b.entry.updated_at.localeCompare(a.entry.updated_at));
    return scored.slice(0, boundedLimit).map(({ entry, body }) => ({
      ...entry,
      content: body || entry.summary,
    }));
  }

  guidanceFor(instruction) {
    const text = instruction.toLowerCase();
    const words = ` ${text.replace(/[^\p{L}\p{N}]+/gu, ' ')} `;
    let best;
    let longest = 0;
    for (const entry of this.#entries.values()) {
      if (entry.kind !== 'playbook' || !entry.summary) continue;
      for (const tag of entry.tags) {
        if (tag.length < 3 || tag.length < longest) continue;
        const matches = /\p{Script=Han}/u.test(tag) ? text.includes(tag) : words.includes(` ${tag} `);
        if (matches && (tag.length > longest || entry.updated_at > best.updated_at)) {
          best = entry;
          longest = tag.length;
        }
      }
    }
    return best?.summary;
  }

  formatPromptHighlights({ maxChars = 1500, limit = 6 } = {}) {
    if (!this.#entries.size) return '';
    const items = this.recall({ query: '', limit });
    const lines = [`[游戏长期记忆 · ${this.#extensionId ?? 'session'}]`];
    let used = lines[0].length;
    for (const item of items) {
      const line = `- [${item.kind}] ${item.topic}: ${item.summary}`;
      if (used + line.length + 1 > maxChars) break;
      lines.push(line);
      used += line.length + 1;
    }
    return lines.length > 1 ? lines.join('\n') : '';
  }
}
