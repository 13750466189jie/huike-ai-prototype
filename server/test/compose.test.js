import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

test('compose 默认只监听本机，文档要求走反向代理', () => {
  const compose = readFileSync(fileURLToPath(new URL('../../docker-compose.yml', import.meta.url)), 'utf8');
  const doc = readFileSync(fileURLToPath(new URL('../../docs/部署说明.md', import.meta.url)), 'utf8');
  assert.match(compose, /127\.0\.0\.1:\$\{HUIKE_PORT:-8787\}:8787/);
  assert.doesNotMatch(compose, /"8787:8787"/);
  assert.match(doc, /反向代理/);
  assert.match(doc, /不要把 `8787` 直接映射到 `0\.0\.0\.0`/);
});
