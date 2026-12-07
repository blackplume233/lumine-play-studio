import { randomBytes, timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { mkdir, open, readFile, unlink } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { homedir } from 'node:os';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { WebSocket, WebSocketServer } from 'ws';
import { CALLERS, ControlError, Kernel } from './kernel.mjs';
import { redact } from './ag-ui.mjs';
import { streamMedia } from './media.mjs';

const MAX_REQUEST = 256 * 1024;

function sameKey(a, b) {
  if (!a || !b || a.length !== b.length) return false;
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
}

function send(res, status, value) {
  if (res.destroyed || res.writableEnded) return;
  const data = JSON.stringify(value);
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(data), 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
  res.end(data);
}

function reject(res, error) {
  send(res, error.status ?? 409, { ok: false, error: { code: error.code ?? 'operation_failed', message: redact(error.message), input_sent: false } });
}

async function readRequest(req) {
  if (!/^application\/json(?:\s*;|$)/i.test(req.headers['content-type'] ?? '')) throw new ControlError('content_type', '请求应使用 JSON', 415);
  if (Number(req.headers['content-length']) > MAX_REQUEST) throw new ControlError('too_large', '控制请求过大', 413);
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let size = 0;
  let source = '';
  try {
    for await (const chunk of req) {
      size += chunk.length;
      if (size > MAX_REQUEST) throw new ControlError('too_large', '控制请求过大', 413);
      source += decoder.decode(chunk, { stream: true });
    }
    const value = JSON.parse(source + decoder.decode());
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('expected object');
    return value;
  } catch (error) {
    if (error instanceof ControlError) throw error;
    throw new ControlError('invalid_json', '无效的 JSON 控制请求');
  }
}

function permittedOrigin(origin, current) {
  if (!origin) return true;
  if (origin === current || origin === 'http://tauri.localhost' || origin === 'https://tauri.localhost' || origin === 'tauri://localhost') return true;
  return /^http:\/\/(?:127\.0\.0\.1|localhost):(?:1420|4173)$/.test(origin) || origin === process.env.LUMINE_BROWSER_ORIGIN;
}

function credentials(req, url, keys) {
  const auth = /^Bearer (\S+)$/i.exec(req.headers.authorization ?? '')?.[1];
  if (!req.headers.origin && sameKey(auth, keys.ui)) return 'ui';
  if (sameKey(auth ?? (url.pathname === '/rpc' ? undefined : url.searchParams.get('token')), keys.token)) {
    const label = req.headers['x-lumine-caller'];
    return req.headers.origin ? 'browser' : (CALLERS.has(label) ? label : 'cli');
  }
  return undefined;
}

async function claimLock(path, information) {
  await mkdir(dirname(path), { recursive: true });
  let handle;
  try { handle = await open(path, 'wx', 0o600); }
  catch (error) {
    if (error.code !== 'EEXIST') throw error;
    let previous;
    try { previous = JSON.parse(await readFile(path, 'utf8')); } catch { /* A concurrent starter may still be writing. */ }
    if (!Number.isSafeInteger(previous?.pid) || previous.pid <= 0) throw new Error('控制服务发现文件正在初始化或损坏');
    try { process.kill(previous.pid, 0); }
    catch (probe) {
      if (probe.code !== 'ESRCH') throw new Error('无法确定旧控制服务是否仍在运行');
      await unlink(path);
      handle = await open(path, 'wx', 0o600);
    }
    if (!handle) throw new Error('已有控制服务在运行');
  }
  try { await handle.writeFile(`${JSON.stringify(information)}\n`, 'utf8'); }
  finally { await handle.close(); }
}

export async function startControl({ root, data, lock, port = 0, uiToken } = {}) {
  root ??= process.env.LUMINE_STUDIO_ROOT || fileURLToPath(new URL('../../', import.meta.url));
  const envData = process.env.LUMINE_STUDIO_DATA?.trim();
  const envLock = process.env.LUMINE_CONTROL_LOCK?.trim();
  data = resolve(data ?? (envData || join(homedir(), '.lumine-play-studio')));
  lock = resolve(lock ?? (envLock || join(data, 'runtime.json')));
  const keys = { ui: uiToken, token: randomBytes(32).toString('hex') };
  let kernel;
  let claimed = false;
  const sockets = new WebSocketServer({ noServer: true, maxPayload: 4096, perMessageDeflate: false });
  const active = new Set();
  let current;
  let closed = false;

  const server = createServer(async (req, res) => {
    try {
      if (!current || req.headers.host !== new URL(current).host || !permittedOrigin(req.headers.origin, current)) {
        throw new ControlError('origin_denied', '仅接受本机控制连接', 403);
      }
      const url = new URL(req.url, current);
      if (req.headers.origin) {
        res.setHeader('Access-Control-Allow-Origin', req.headers.origin);
        res.setHeader('Vary', 'Origin');
      }
      if (req.method === 'OPTIONS' && url.pathname === '/rpc') {
        res.writeHead(204, { 'Access-Control-Allow-Methods': 'GET, POST', 'Access-Control-Allow-Headers': 'authorization, content-type, x-lumine-caller' }).end();
        return;
      }
      const caller = credentials(req, url, keys);
      if (!caller) throw new ControlError('unauthenticated', '控制连接凭据无效', 401);
      if (req.method === 'GET' && url.pathname === '/rpc') {
        const readOnlyParam = url.searchParams.get('read_only');
        const rpcArgs = {
          ...(url.searchParams.get('category') ? { category: url.searchParams.get('category') } : {}),
          ...(readOnlyParam === 'true' ? { read_only: true } : readOnlyParam === 'false' ? { read_only: false } : {}),
          ...(url.searchParams.get('search') ? { search: url.searchParams.get('search') } : {}),
        };
        const result = await kernel.call('list_rpc', rpcArgs, caller);
        send(res, 200, { ok: true, result });
        return;
      }
      if (req.method === 'POST' && url.pathname === '/rpc') {
        const request = await readRequest(req);
        const controller = new AbortController();
        if (res.destroyed) return;
        const abort = () => { if (!res.writableFinished) controller.abort(); };
        res.once('close', abort);
        try {
          const result = await kernel.call(request.operation, request.args ?? {}, caller, controller.signal);
          send(res, 200, { ok: true, result: result ?? null });
        } finally { res.off('close', abort); }
        return;
      }
      const media = /^\/media\/([0-9a-f]{32})\/(.+)$/i.exec(url.pathname);
      if (media && (req.method === 'GET' || req.method === 'HEAD')) {
        await streamMedia(req, res, data, media[1], media[2]);
        return;
      }
      throw new ControlError('not_found', '未知控制接口', 404);
    } catch (error) { reject(res, error); }
  });

  server.on('upgrade', (req, socket, head) => {
    if (!current) { socket.destroy(); return; }
    try {
      const url = new URL(req.url, current);
      const caller = credentials(req, url, keys);
      if (closed || url.pathname !== '/events' || !caller || req.headers.host !== new URL(current).host || !permittedOrigin(req.headers.origin, current)) {
        socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
        return;
      }
      sockets.handleUpgrade(req, socket, head, (ws) => {
        active.add(ws);
        ws.alive = true;
        ws.on('error', () => ws.terminate());
        ws.on('pong', () => { ws.alive = true; });
        ws.once('close', () => active.delete(ws));
        ws.send(JSON.stringify(kernel.snapshot()));
      });
    } catch { socket.destroy(); }
  });

  const heartbeat = setInterval(() => {
    for (const ws of active) {
      if (!ws.alive) ws.terminate();
      else { ws.alive = false; ws.ping(); }
    }
  }, 1500);
  heartbeat.unref();

  server.listen(port, '127.0.0.1');
  try {
    await once(server, 'listening');
    const url = `http://127.0.0.1:${server.address().port}`;
    const info = { version: 1, pid: process.pid, url, token: keys.token };
    await claimLock(lock, info);
    claimed = true;
    kernel = new Kernel(root, data);
    kernel.on('event', (event) => {
      if (!active.size) return;
      const data = JSON.stringify(event);
      for (const ws of active) {
        if (ws.readyState !== WebSocket.OPEN) continue;
        if (ws.bufferedAmount > 1024 * 1024) ws.terminate();
        else ws.send(data);
      }
    });
    current = url;
    return { info, kernel, async close() {
      if (closed) return;
      closed = true;
      clearInterval(heartbeat);
      for (const ws of active) ws.terminate();
      sockets.close();
      server.close();
      try { await kernel.close(); }
      finally {
        server.closeAllConnections();
        await unlink(lock).catch(() => {});
      }
    } };
  } catch (error) {
    closed = true;
    clearInterval(heartbeat);
    sockets.close();
    server.close();
    try { await kernel?.close(); }
    finally { if (claimed) await unlink(lock).catch(() => {}); }
    throw error;
  }
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  try {
    const argument = process.argv.indexOf('--port');
    const port = Number(argument === -1 ? process.env.LUMINE_CONTROL_PORT ?? 0 : process.argv[argument + 1]);
    if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error('无效的本机控制服务端口');
    const service = await startControl({ port, uiToken: process.env.LUMINE_UI_TOKEN });
    const quit = () => void service.close().catch(() => { process.exitCode = 1; });
    process.on('SIGINT', quit);
    process.on('SIGTERM', quit);
    if (process.env.LUMINE_CONTROL_PARENT === '1') {
      process.stdin.on('end', quit);
      process.stdin.resume();
    }
    process.stdout.write(`${JSON.stringify(service.info)}\n`);
  } catch (error) {
    process.stderr.write(`${redact(error.message)}\n`);
    process.exitCode = 1;
  }
}
