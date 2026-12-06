import { readFile, readdir, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { localMedia, SESSION_ID, sessionFile } from './media.mjs';

async function readIndex(folder, file) {
  let raw;
  try { raw = await readFile(join(folder, file), 'utf8'); }
  catch (error) { if (error.code === 'ENOENT') return []; throw error; }
  return raw.split('\n').flatMap((line) => {
    if (!line.trim()) return [];
    try {
      const row = JSON.parse(line);
      return row && typeof row === 'object' && !Array.isArray(row) ? [row] : [];
    } catch { return []; } // A process can exit while appending the last row.
  });
}

export async function listSessions(data) {
  const root = join(data, 'sessions');
  const entries = await readdir(root, { withFileTypes: true }).catch((error) => {
    if (error.code === 'ENOENT') return [];
    throw error;
  });
  const sessions = await Promise.all(entries.filter((entry) => entry.isDirectory() && SESSION_ID.test(entry.name)).map(async ({ name: id }) => {
    const path = join(root, id);
    try {
      const file = await sessionFile(data, id, 'manifest.json');
      const [raw, info] = await Promise.all([readFile(file, 'utf8'), stat(path)]);
      return { id, manifest: JSON.parse(raw), modified: info.mtimeMs };
    } catch (error) {
      if (error.code === 'ENOENT') return null;
      throw error;
    }
  }));
  return sessions.filter(Boolean).sort((a, b) => b.modified - a.modified).map(({ id, manifest }) => ({ id, manifest }));
}

export async function readReplay(data, id) {
  const manifest = await sessionFile(data, id, 'manifest.json');
  const folder = join(manifest, '..');
  const [frames, indexedSegments, decisions, events, files] = await Promise.all([
    readIndex(folder, 'frames.jsonl'), readIndex(folder, 'segments.jsonl'),
    readIndex(folder, 'decisions.jsonl'), readIndex(folder, 'events.jsonl'), readdir(folder),
  ]);
  async function available(name) {
    if (!localMedia(id, name)) return false;
    return sessionFile(data, id, name).then(() => true, () => false);
  }
  const segments = (await Promise.all(indexedSegments.map(async (row) => {
    if (typeof row.file !== 'string' || !row.file.startsWith('segments/') || !await available(row.file)) return null;
    const { file, start, end, frame_start, frame_end } = row;
    return { file, start, end, duration: Number.isFinite(start) && Number.isFinite(end) ? Math.max(0, end - start) : null,
      frame_start, frame_end };
  }))).filter(Boolean);
  const recordings = await Promise.all(files.filter((name) => /^recording(?:-\d{8})?\.mp4$/.test(name)).map(async (file) => {
    const path = await sessionFile(data, id, file).catch(() => null);
    if (!path) return null;
    const current = await stat(path).catch(() => null);
    return current?.isFile() && current.size ? { file, modified: current.mtimeMs } : null;
  }));
  const video = recordings.filter(Boolean).sort((a, b) => b.modified - a.modified)[0]?.file ?? null;
  let poster = null;
  for (const frame of frames) {
    if (await available(frame.file)) { poster = frame.file; break; }
  }
  return { video, video_file: video, poster, poster_file: poster, segments, decisions, events,
    start: frames[0]?.elapsed ?? 0, duration: frames.at(-1)?.elapsed ?? 0 };
}
