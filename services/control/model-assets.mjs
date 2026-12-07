import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { lstat, mkdtemp, readFile, realpath, rename, rm } from 'node:fs/promises';
import { get } from 'node:https';
import { join } from 'node:path';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';

const SHARD = /^model-[0-9]{5}-of-[0-9]{5}\.safetensors$/;
const DIGEST = /^[0-9a-f]{64}$/;
const REDIRECT_CODES = new Set([301, 302, 303, 307, 308]);
const DOWNLOAD_TIMEOUT_MS = 60_000;

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

async function readJson(path) {
  return JSON.parse(new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(await readFile(path)));
}

async function checksum(path, signal) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path, { highWaterMark: 1024 * 1024, signal })) hash.update(chunk);
  return hash.digest('hex');
}

function httpsOnly(url) {
  return url?.protocol === 'https:' && Boolean(url.hostname) && !url.username && !url.password;
}

function openDownload(url, signal) {
  return new Promise((resolve, reject) => {
    const timeout = () => request.destroy(new Error('分片下载超时'));
    const request = get(url, { signal }, (response) => {
      clearTimeout(timer);
      resolve(response);
    });
    const timer = setTimeout(timeout, DOWNLOAD_TIMEOUT_MS);
    request.setTimeout(DOWNLOAD_TIMEOUT_MS, timeout);
    request.once('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
  });
}

async function download(source, signal) {
  let url = source;
  for (let redirects = 0; redirects <= 10; redirects += 1) {
    const response = await openDownload(url, signal);
    if (REDIRECT_CODES.has(response.statusCode) && response.headers.location) {
      response.destroy();
      url = URL.parse(response.headers.location, url);
      if (!httpsOnly(url)) throw new Error('下载重定向必须使用 HTTPS');
      continue;
    }
    if (response.statusCode >= 200 && response.statusCode < 300) return response;
    response.destroy();
    throw new Error(`分片下载失败（HTTP ${response.statusCode}）`);
  }
  throw new Error('分片下载重定向次数过多');
}

async function repairShard(root, name, definition, signal) {
  const value = definition.source;
  const source = typeof value === 'string' && /^https:\/\/[^/?#]+/i.test(value) && URL.parse(value);
  if (!httpsOnly(source)) throw new Error(`需提供 HTTPS 修复来源：${name}`);
  const temporary = await mkdtemp(join(root, '.repair-'));
  const file = join(temporary, name);
  try {
    const response = await download(source, signal);
    const checksum = createHash('sha256');
    const hash = new Transform({
      transform(chunk, _encoding, callback) {
        checksum.update(chunk);
        callback(null, chunk);
      },
    });
    await pipeline(response, hash, createWriteStream(file, { flags: 'wx' }), { signal });
    if (checksum.digest('hex') !== definition.sha256) throw new Error(`下载内容校验失败：${name}`);
    await rename(file, join(root, name));
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
}

export async function inspectAssets(modelDir, manifest, { repair = false, shard = null, signal } = {}) {
  const root = await realpath(modelDir);
  const index = await readJson(join(root, 'model.safetensors.index.json'));
  const required = new Set(isObject(index?.weight_map) ? Object.values(index.weight_map) : []);
  const definitions = await readJson(manifest);
  const names = isObject(definitions) ? Object.keys(definitions) : [];
  if (!required.size || names.length !== required.size || names.some((name) => !required.has(name))) {
    throw new Error('校验清单必须覆盖模型索引的全部分片');
  }
  for (const name of names) {
    const definition = definitions[name];
    if (!SHARD.test(name) || !isObject(definition) || typeof definition.sha256 !== 'string' || !DIGEST.test(definition.sha256)) {
      throw new Error('分片名或 SHA-256 无效');
    }
  }
  if (shard !== null) {
    if (typeof shard !== 'string' || !SHARD.test(shard)) throw new Error('修复分片名无效');
    if (!Object.hasOwn(definitions, shard)) throw new Error(`校验清单没有该分片：${shard}`);
  }
  const results = [];
  for (const name of shard === null ? names.sort() : [shard]) {
    signal?.throwIfAborted();
    const destination = join(root, name);
    const file = await lstat(destination).catch((error) => {
      if (error.code !== 'ENOENT') throw error;
    });
    if (file?.isSymbolicLink()) throw new Error(`分片为符号链接：${name}`);
    const definition = definitions[name];
    const expected = definition.sha256;
    const actual = file?.isFile() ? await checksum(destination, signal) : undefined;
    const result = { file: name, verified: actual === expected, repaired: false, sha256: expected };
    if (actual !== undefined) result.actual_sha256 = actual;
    if (repair && !result.verified) {
      await repairShard(root, name, definition, signal);
      Object.assign(result, { verified: true, repaired: true, actual_sha256: expected });
    }
    results.push(result);
  }
  return results;
}
