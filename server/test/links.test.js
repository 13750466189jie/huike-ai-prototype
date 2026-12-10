import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApp } from '../src/app.js';
import { openDatabase, ensureAdmin, ensureSeeds } from '../src/db.js';
import { deriveKey } from '../src/secrets.js';

const csrf = { 'Content-Type': 'application/json', 'X-Huike-Request': '1' };
const pages = ['dashboard', 'contacts', 'tasks', 'scripts', 'calls', 'blocklist', 'leads', 'knowledge', 'wecom', 'inbox', 'market', 'settings', 'accounts', 'audit'];
const reads = ['/api/admin/me', '/api/admin/dashboard', '/api/admin/contacts', '/api/admin/scripts', '/api/admin/tasks', '/api/admin/suppressions', '/api/admin/calls', '/api/admin/leads', '/api/admin/wecom', '/api/admin/threads', '/api/admin/market', '/api/admin/integrations', '/api/admin/users', '/api/admin/assignees', '/api/admin/audit'];

test('后台没有产品方案入口，侧栏对应的接口都不是 404', async () => {
  const source = readFileSync(new URL('../public/admin.js', import.meta.url), 'utf8');
  assert.equal(source.includes('产品方案'), false);
  assert.equal(source.includes('/prototype/'), false);
  assert.equal(source.includes('value="王总"'), false);
  assert.equal(source.includes('2026-12-01T02:00:00.000Z'), false);
  const db = openDatabase(join(mkdtempSync(join(tmpdir(), 'huike-')), 't.sqlite'));
  ensureAdmin(db, 'admin', 'test-pass-123');
  ensureSeeds(db);
  const app = createApp({
    outboundLive: false,
    apiToken: '',
    fetchImpl: async () => { throw new Error('no'); },
    admin: { db, key: deriveKey('test-key-material'), fetchImpl: async () => { throw new Error('no'); }, outboundLive: false },
    yunfu: { baseUrl: '', apiKey: '', channelId: '' },
    yunfuTask: { baseUrl: '', authorization: '', userId: '', taskId: '', webhookToken: '' },
    freeswitch: { host: '', password: '', gateway: '' }
  });
  await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${app.server.address().port}`;
  try {
    const icon = await fetch(`${base}/favicon.ico`);
    assert.equal(icon.status, 200);
    assert.match(icon.headers.get('content-type') || '', /image/);
    const adminIcon = await fetch(`${base}/admin/favicon.ico`);
    assert.equal(adminIcon.status, 200);
    assert.match(adminIcon.headers.get('content-type') || '', /image/);
    assert.equal((await fetch(`${base}/prototype/`)).status, 404);
    assert.equal((await fetch(`${base}/prototype/index.html`)).status, 404);
    assert.equal((await fetch(`${base}/prototype/doc.js`)).status, 404);
    for (const path of ['/admin/', '/admin/admin.js', '/admin/extra.css', '/admin/app.css']) {
      const res = await fetch(`${base}${path}`);
      assert.equal(res.status, 200, path);
    }
    const login = await fetch(`${base}/api/admin/login`, { method: 'POST', headers: csrf, body: JSON.stringify({ username: 'admin', password: 'test-pass-123' }) });
    const cookie = login.headers.get('set-cookie').split(';')[0];
    for (const path of reads) {
      const res = await fetch(`${base}${path}`, { headers: { Cookie: cookie } });
      assert.notEqual(res.status, 404, path);
      assert.equal(res.status, 200, path);
    }
    const html = await (await fetch(`${base}/admin/admin.js`)).text();
    for (const id of pages) assert.match(html, new RegExp(`#/\\$\\{key\\}|'${id}'`));
  } finally {
    await new Promise((resolve) => app.server.close(resolve));
  }
});

test('管理后台图标不需要登录，带 API_TOKEN 也不返回 401', async () => {
  const db = openDatabase(join(mkdtempSync(join(tmpdir(), 'huike-')), 't.sqlite'));
  ensureAdmin(db, 'admin', 'test-pass-123');
  ensureSeeds(db);
  const app = createApp({
    outboundLive: false,
    apiToken: 'gate-token',
    fetchImpl: async () => { throw new Error('no'); },
    admin: { db, key: deriveKey('test-key-material'), fetchImpl: async () => { throw new Error('no'); }, outboundLive: false },
    yunfu: { baseUrl: '', apiKey: '', channelId: '' },
    yunfuTask: { baseUrl: '', authorization: '', userId: '', taskId: '', webhookToken: '' },
    freeswitch: { host: '', password: '', gateway: '' }
  });
  await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${app.server.address().port}`;
  try {
    for (const path of ['/favicon.ico', '/admin/favicon.ico']) {
      const res = await fetch(`${base}${path}`);
      assert.equal(res.status, 200, path);
      assert.match(res.headers.get('content-type') || '', /image/);
    }
  } finally {
    await new Promise((resolve) => app.server.close(resolve));
  }
});
