"""Verify model shards against an explicitly selected checksum manifest."""
import hashlib
import json
import os
from pathlib import Path
import re
import tempfile
import urllib.parse
import urllib.request


SHARD = re.compile(r"model-[0-9]{5}-of-[0-9]{5}\.safetensors\Z")
DIGEST = re.compile(r"[0-9a-f]{64}\Z")


def digest(path):
    with path.open('rb') as stream:
        return hashlib.file_digest(stream, 'sha256').hexdigest()


def inspect_assets(root, manifest, repair=False, shard=None):
    root = Path(root).resolve(strict=True)
    manifest = Path(manifest)
    index = json.loads((root / 'model.safetensors.index.json').read_text(encoding='utf-8'))
    required = set(index['weight_map'].values())
    definitions = json.loads(manifest.read_text(encoding='utf-8'))
    if not isinstance(definitions, dict) or not required or definitions.keys() != required:
        raise ValueError('校验清单必须覆盖模型索引的全部分片')
    for name, item in definitions.items():
        if not SHARD.fullmatch(name) or not isinstance(item, dict) or not DIGEST.fullmatch(item.get('sha256', '')):
            raise ValueError('分片名或 SHA-256 无效')
    if shard is not None:
        if not isinstance(shard, str) or not SHARD.fullmatch(shard):
            raise ValueError('修复分片名无效')
        if shard not in definitions:
            raise ValueError(f'校验清单没有该分片：{shard}')
        selected = [(shard, definitions[shard])]
    else:
        selected = sorted(definitions.items())
    results = []
    for name, item in selected:
        destination = root / name
        if destination.is_symlink():
            raise ValueError(f'分片为符号链接：{name}')
        expected = item['sha256']
        actual = digest(destination) if destination.is_file() else None
        matched = actual == expected
        result = {'file': name, 'verified': matched, 'repaired': False, 'sha256': expected}
        if actual is not None:
            result['actual_sha256'] = actual
        if repair and not matched:
            source = item.get('source', '')
            parsed = urllib.parse.urlsplit(source)
            if parsed.scheme != 'https' or not parsed.hostname or parsed.username or parsed.password:
                raise ValueError(f'需提供 HTTPS 修复来源：{name}')
            with tempfile.NamedTemporaryFile(dir=root, delete=False) as stream:
                temporary = Path(stream.name)
            try:
                with urllib.request.urlopen(source, timeout=60) as response, temporary.open('wb') as output:
                    if urllib.parse.urlsplit(response.url).scheme != 'https':
                        raise ValueError('下载重定向必须使用 HTTPS')
                    checksum = hashlib.sha256()
                    while chunk := response.read(1024 * 1024):
                        checksum.update(chunk)
                        output.write(chunk)
                if checksum.hexdigest() != expected:
                    raise ValueError(f'下载内容校验失败：{name}')
                os.replace(temporary, destination)
                result.update(verified=True, repaired=True, actual_sha256=expected)
            finally:
                temporary.unlink(missing_ok=True)
        results.append(result)
    return results
