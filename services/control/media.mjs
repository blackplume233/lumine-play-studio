import { createReadStream } from 'node:fs';
import { realpath, stat, readFile } from 'node:fs/promises';
import { join, relative, isAbsolute } from 'node:path';
import { pipeline } from 'node:stream/promises';

export const SESSION_ID = /^[a-f0-9]{32}$/i;
const FRAME_PATH = /^frames\/[0-9]{8}\.jpg$/;
const MEDIA_PATH = /^(?:frames\/[0-9]{8}\.jpg|recording\.mp4|(?:segments\/)?[a-zA-Z0-9_-]+\.mp4)$/;

export function localMedia(sessionId, path) {
  if (!SESSION_ID.test(sessionId) || typeof path !== 'string') return null;
  const name = path.replaceAll('\\', '/').match(/(?:^|\/)(frames\/[0-9]{8}\.jpg|segments\/[a-zA-Z0-9_-]+\.mp4|[a-zA-Z0-9_-]+\.mp4)$/)?.[1];
  return name ? `/media/${sessionId}/${name}` : null;
}

export async function sessionFile(data, id, name) {
  if (!SESSION_ID.test(id) || !(name === 'manifest.json' || MEDIA_PATH.test(name))) throw new Error('无效的会话资源');
  const directory = await realpath(join(data, 'sessions'));
  const path = await realpath(join(directory, id, name));
  const child = relative(directory, path);
  if (child.startsWith('..') || isAbsolute(child) || child.split(/[/\\]/)[0].toLowerCase() !== id.toLowerCase()) {
    throw new Error('无效的会话资源');
  }
  return path;
}

export async function sessionFrame(data, sessionId, fid) {
  if (!/^\d{1,8}$/.test(fid) && !FRAME_PATH.test(fid)) throw new Error('无效的帧编号');
  const file = FRAME_PATH.test(fid) ? fid : `frames/${fid.padStart(8, '0')}.jpg`;
  const image = await readFile(await sessionFile(data, sessionId, file));
  return { mimeType: 'image/jpeg', blob: image.toString('base64'), url: localMedia(sessionId, file) };
}

export async function streamMedia(req, res, data, id, name) {
  if (!MEDIA_PATH.test(name)) { res.writeHead(404).end(); return; }
  let path;
  let size;
  try {
    path = await sessionFile(data, id, name);
    const info = await stat(path);
    if (!info.isFile()) throw new Error('不是媒体文件');
    size = info.size;
  } catch { res.writeHead(404).end(); return; }
  const type = name.endsWith('.mp4') ? 'video/mp4' : 'image/jpeg';
  const headers = { 'Content-Type': type, 'Cache-Control': 'private, no-store', 'Accept-Ranges': 'bytes' };
  const range = req.headers.range;
  let start = 0;
  let end = size - 1;
  if (range) {
    const match = /^bytes=(\d*)-(\d*)$/.exec(range);
    if (!match || (!match[1] && !match[2])) { res.writeHead(416, { 'Content-Range': `bytes */${size}` }).end(); return; }
    if (match[1]) {
      start = Number(match[1]);
      if (match[2]) end = Math.min(end, Number(match[2]));
    } else start = Math.max(0, size - Number(match[2]));
    if (start > end) { res.writeHead(416, { 'Content-Range': `bytes */${size}` }).end(); return; }
    headers['Content-Range'] = `bytes ${start}-${end}/${size}`;
  }
  res.writeHead(range ? 206 : 200, { ...headers, 'Content-Length': Math.max(0, end - start + 1) });
  if (req.method === 'HEAD' || !size) { res.end(); return; }
  await pipeline(createReadStream(path, { start, end }), res).catch(() => res.destroy());
}
