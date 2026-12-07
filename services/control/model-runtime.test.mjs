import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { ModelServices } from './model-runtime.mjs';

const present = 'model-00001-of-00002.safetensors';
const missing = 'model-00002-of-00002.safetensors';
const checksum = (data) => createHash('sha256').update(data).digest('hex');

async function setup(t) {
  const root = await mkdtemp(join(tmpdir(), 'lumine-model-'));
  const service = new ModelServices(root, join(root, 'data'));
  t.after(async () => {
    await service.close();
    await rm(root, { recursive: true, force: true });
  });
  const model_dir = join(root, 'weights');
  const manifests = join(root, 'models');
  const manifest = join(manifests, 'lumine2-checksums.sha256.json');
  await Promise.all([mkdir(model_dir), mkdir(manifests)]);
  await writeFile(join(model_dir, 'model.safetensors.index.json'), JSON.stringify({ weight_map: { a: missing, b: present } }));
  await writeFile(join(model_dir, present), 'present');
  return { service, model_dir, manifest };
}

test('reports idle ownership and refuses to stop unmanaged processes', async (t) => {
  const { service } = await setup(t);
  assert.deepEqual(await service.request('model_status'), { state: 'idle' });
  assert.deepEqual(await service.request('tunnel_status'), { state: 'idle' });
  await assert.rejects(service.request('model_stop'), /没有可停止的工作台模型进程/);
  await assert.rejects(service.request('tunnel_stop'), /没有正在运行的工作台 SSH 隧道/);
});

test('verifies the default checksum manifest against all indexed shards', async (t) => {
  const { service, model_dir, manifest } = await setup(t);
  const expected = checksum('present');
  await writeFile(manifest, JSON.stringify({ [missing]: { sha256: expected }, [present]: { sha256: expected } }));
  assert.deepEqual(await service.request('model_verify', { model_dir }), [
    { file: present, verified: true, repaired: false, sha256: expected, actual_sha256: expected },
    { file: missing, verified: false, repaired: false, sha256: expected },
  ]);
  await writeFile(manifest, JSON.stringify({ [present]: { sha256: expected } }));
  await assert.rejects(service.request('model_verify', { model_dir, manifest, shard: present }), /覆盖模型索引的全部分片/);
});

test('rejects insecure repair sources and keeps the existing shard intact', async (t) => {
  const { service, model_dir, manifest } = await setup(t);
  const expected = checksum('replacement');
  await writeFile(manifest, JSON.stringify({ [present]: { sha256: expected, source: 'http://example.com/model' }, [missing]: { sha256: expected } }));
  await assert.rejects(service.request('model_repair', { model_dir, shard: present }), /需提供 HTTPS 修复来源/);
  assert.equal(await readFile(join(model_dir, present), 'utf8'), 'present');
  await assert.rejects(service.request('model_repair', { model_dir, shard: '../config.json' }), /修复分片名无效/);
});
