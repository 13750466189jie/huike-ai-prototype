import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, statSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApp } from '../src/app.js';
import { openDatabase, ensureAdmin, ensureSeeds } from '../src/db.js';
import { deriveKey, verifyPassword } from '../src/secrets.js';

async function boot(options = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'huike-'));
  const db = openDatabase(join(dir, 't.sqlite'));
  ensureAdmin(db, 'admin', 'test-pass-123');
  ensureSeeds(db);
  const fetchImpl = async () => { throw new Error('测试不应访问外部网络'); };
  const app = createApp({
    outboundLive: false,
    apiToken: '',
    fetchImpl,
    admin: { db, key: deriveKey('test-key-material'), fetchImpl, outboundLive: false, cookieSecure: Boolean(options.cookieSecure) },
    yunfu: { baseUrl: '', apiKey: '', channelId: '' },
    yunfuTask: { baseUrl: '', authorization: '', userId: '', taskId: '', webhookToken: '' },
    freeswitch: { host: '', port: '8021', password: '', gateway: '', callerId: '', socketTarget: '', audioForkUrl: '' }
  });
  await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${app.server.address().port}`;
  return { base, close: () => new Promise((resolve) => app.server.close(resolve)) };
}

const csrf = { 'Content-Type': 'application/json', 'X-Huike-Request': '1' };

async function login(base) {
  const res = await fetch(`${base}/api/admin/login`, { method: 'POST', headers: csrf, body: JSON.stringify({ username: 'admin', password: 'test-pass-123' }) });
  assert.equal(res.status, 200);
  const cookie = res.headers.get('set-cookie');
  return cookie.split(';')[0];
}

test('管理后台登录、密钥掩码、无同意拒绝、演练任务出 A 级', async () => {
  const srv = await boot();
  try {
    const page = await fetch(`${srv.base}/admin/`);
    assert.equal(page.status, 200);
    assert.match(await page.text(), /管理后台/);
    const anon = await fetch(`${srv.base}/api/admin/integrations`);
    assert.equal(anon.status, 401);

    const cookie = await login(srv.base);
    const headers = { ...csrf, Cookie: cookie };
    const secret = 'super-secret-value';
    const saved = await fetch(`${srv.base}/api/admin/integrations/yunfu`, { method: 'PUT', headers, body: JSON.stringify({ enabled: false, fields: { baseUrl: 'https://example.invalid', channelId: 'ch-1' }, secrets: { apiKey: secret } }) });
    const savedBody = await saved.json();
    assert.equal(saved.status, 200);
    assert.equal(JSON.stringify(savedBody).includes(secret), false);
    assert.equal(savedBody.integration.secrets.apiKey.set, true);
    assert.match(savedBody.integration.secrets.apiKey.mask, /ue$/);

    const denied = await fetch(`${srv.base}/api/admin/contacts`, { method: 'POST', headers, body: JSON.stringify({ rows: [{ name: '无同意', phone: '13800138000', product: '票务系统' }] }) });
    const deniedBody = await denied.json();
    assert.equal(denied.status, 400);
    assert.equal(deniedBody.accepted.length, 0);
    assert.match(deniedBody.rejected[0].reason, /同意/);

    const imported = await fetch(`${srv.base}/api/admin/contacts`, { method: 'POST', headers, body: JSON.stringify({ rows: [{ name: '王总', company: '清远山水乐园', phone: '13800138000', product: '票务系统', consent: { granted: true, source: '表单留资', evidence: '表单勾选同意电话联系', grantedAt: '2026-12-01T02:00:00.000Z' } }] }) });
    assert.equal(imported.status, 201);

    const taskRes = await fetch(`${srv.base}/api/admin/tasks`, { method: 'POST', headers, body: JSON.stringify({ name: '演练', product: '票务系统', provider: 'drill', concurrency: 2, windowStart: '00:00', windowEnd: '23:59' }) });
    const task = (await taskRes.json()).task;
    assert.equal(task.concurrency, 2);
    const started = await fetch(`${srv.base}/api/admin/tasks/${task.id}/start`, { method: 'POST', headers });
    const startedBody = await started.json();
    assert.equal(started.status, 200, startedBody.message);
    assert.equal(startedBody.task.status, 'done');

    const calls = await (await fetch(`${srv.base}/api/admin/calls`, { headers })).json();
    assert.equal(calls.calls[0].grade, 'A');
    assert.equal(calls.calls[0].realCall, false);
    const detail = await (await fetch(`${srv.base}/api/admin/calls/${calls.calls[0].id}`, { headers })).json();
    assert.ok(detail.call.transcript.some((line) => line.role === 'customer' && line.text.includes('多少钱')));

    const leads = await (await fetch(`${srv.base}/api/admin/leads`, { headers })).json();
    assert.equal(leads.leads[0].grade, 'A');
    assert.equal(leads.leads[0].priceYuan, 120);
    const queue = await (await fetch(`${srv.base}/api/admin/wecom`, { headers })).json();
    assert.equal(queue.queue[0].status, 'queued_unconfigured');
    const held = await fetch(`${srv.base}/api/admin/wecom/process`, { method: 'POST', headers });
    assert.match((await held.json()).message, /没有发送/);

    const threads = await (await fetch(`${srv.base}/api/admin/threads`, { headers })).json();
    const replied = await fetch(`${srv.base}/api/admin/threads/${threads.threads[0].id}`, { method: 'POST', headers, body: JSON.stringify({ text: '多少钱' }) });
    const thread = await replied.json();
    assert.match(thread.thread.messages.at(-1).body, /未配置|没有打开调用|不报固定价格/);

    const dash = await (await fetch(`${srv.base}/api/admin/dashboard`, { headers })).json();
    assert.equal(dash.gradeA, 1);
    assert.equal(dash.realCalls, 0);

    const tested = await fetch(`${srv.base}/api/admin/integrations/drill/test`, { method: 'POST', headers });
    assert.equal((await tested.json()).status, '连接正常');
  } finally {
    await srv.close();
  }
});

test('真实线路在开关关闭时启动任务不会发请求', async () => {
  let called = 0;
  const dir = mkdtempSync(join(tmpdir(), 'huike-'));
  const db = openDatabase(join(dir, 't.sqlite'));
  ensureAdmin(db, 'admin', 'test-pass-123');
  ensureSeeds(db);
  const fetchImpl = async () => { called += 1; throw new Error('不应拨号'); };
  const app = createApp({
    outboundLive: false,
    apiToken: '',
    fetchImpl,
    admin: { db, key: deriveKey('test-key-material'), fetchImpl, outboundLive: false },
    yunfu: { baseUrl: '', apiKey: '', channelId: '' },
    yunfuTask: { baseUrl: '', authorization: '', userId: '', taskId: '', webhookToken: '' },
    freeswitch: { host: '', port: '8021', password: '', gateway: '', callerId: '', socketTarget: '', audioForkUrl: '' }
  });
  await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${app.server.address().port}`;
  try {
    const cookie = await login(base);
    const headers = { ...csrf, Cookie: cookie };
    await fetch(`${base}/api/admin/contacts`, { method: 'POST', headers, body: JSON.stringify({ rows: [{ name: '李', phone: '13900139000', product: '电商商城', consent: { granted: true, source: '老客户', evidence: '合同约定可回访', grantedAt: '2026-12-01T02:00:00.000Z' } }] }) });
    const task = await (await fetch(`${base}/api/admin/tasks`, { method: 'POST', headers, body: JSON.stringify({ name: '云蝠', product: '电商商城', provider: 'yunfu', concurrency: 1, windowStart: '00:00', windowEnd: '23:59' }) })).json();
    const started = await (await fetch(`${base}/api/admin/tasks/${task.task.id}/start`, { method: 'POST', headers })).json();
    assert.equal(started.task.status, 'paused');
    assert.match(started.task.note, /没有向供应商发请求/);
    assert.equal(called, 0);
  } finally {
    await new Promise((resolve) => app.server.close(resolve));
  }
});

test('拒呼号码不能再次进入待呼', async () => {
  const srv = await boot();
  try {
    const cookie = await login(srv.base);
    const headers = { ...csrf, Cookie: cookie };
    const consent = { granted: true, source: '表单留资', evidence: '表单勾选同意电话联系', grantedAt: '2026-12-01T02:00:00.000Z' };
    await fetch(`${srv.base}/api/admin/integrations/drill`, { method: 'PUT', headers, body: JSON.stringify({ enabled: true, fields: { defaultTurns: '别打了' }, secrets: {} }) });
    await fetch(`${srv.base}/api/admin/contacts`, { method: 'POST', headers, body: JSON.stringify({ rows: [{ name: '拒绝客户', phone: '13800138000', product: '票务系统', consent }] }) });
    const first = await (await fetch(`${srv.base}/api/admin/tasks`, { method: 'POST', headers, body: JSON.stringify({ name: '第一次', product: '票务系统', provider: 'drill', concurrency: 1, windowStart: '00:00', windowEnd: '23:59' }) })).json();
    assert.equal(first.task.items.pending, 1);
    await fetch(`${srv.base}/api/admin/tasks/${first.task.id}/start`, { method: 'POST', headers });
    const calls = await (await fetch(`${srv.base}/api/admin/calls`, { headers })).json();
    assert.equal(calls.calls.length, 1);
    assert.equal(calls.calls[0].grade, 'D');
    const blocked = await (await fetch(`${srv.base}/api/admin/suppressions`, { headers })).json();
    assert.equal(blocked.suppressions.length, 1);
    assert.equal(blocked.suppressions[0].phone, '138****8000');
    const second = await (await fetch(`${srv.base}/api/admin/tasks`, { method: 'POST', headers, body: JSON.stringify({ name: '第二次', product: '票务系统', provider: 'drill', concurrency: 1, windowStart: '00:00', windowEnd: '23:59' }) })).json();
    assert.equal(second.task.items.pending || 0, 0);
    assert.equal(second.task.items.suppressed, 1);
    await fetch(`${srv.base}/api/admin/tasks/${second.task.id}/start`, { method: 'POST', headers });
    const again = await (await fetch(`${srv.base}/api/admin/calls`, { headers })).json();
    assert.equal(again.calls.filter((row) => row.grade === 'D').length, 1);
  } finally {
    await srv.close();
  }
});

test('登录需要 CSRF 头，连续失败会锁定该账号', async () => {
  const srv = await boot();
  try {
    const missing = await fetch(`${srv.base}/api/admin/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username: 'admin', password: 'test-pass-123' }) });
    assert.equal(missing.status, 403);
    for (let i = 0; i < 4; i += 1) {
      const res = await fetch(`${srv.base}/api/admin/login`, { method: 'POST', headers: csrf, body: JSON.stringify({ username: 'attacker', password: 'wrong-pass' }) });
      assert.equal(res.status, 401);
    }
    const locked = await fetch(`${srv.base}/api/admin/login`, { method: 'POST', headers: csrf, body: JSON.stringify({ username: 'attacker', password: 'wrong-pass' }) });
    assert.equal(locked.status, 429);
    const admin = await fetch(`${srv.base}/api/admin/login`, { method: 'POST', headers: csrf, body: JSON.stringify({ username: 'admin', password: 'test-pass-123' }) });
    assert.equal(admin.status, 200);
  } finally {
    await srv.close();
  }
});

test('HTTPS 开关会给会话 Cookie 加上 Secure', async () => {
  const srv = await boot({ cookieSecure: true });
  try {
    const res = await fetch(`${srv.base}/api/admin/login`, { method: 'POST', headers: csrf, body: JSON.stringify({ username: 'admin', password: 'test-pass-123' }) });
    assert.match(res.headers.get('set-cookie'), /Secure/);
  } finally {
    await srv.close();
  }
});

test('阿里云在线路清单里标记为已实现', async () => {
  const srv = await boot();
  try {
    const body = await (await fetch(`${srv.base}/api/providers`)).json();
    const aliyun = body.providers.find((item) => item.id === 'aliyun');
    assert.equal(aliyun.implemented, true);
    assert.equal(aliyun.placesRealCalls, true);
  } finally {
    await srv.close();
  }
});

test('数据库文件权限是 0600，已有密码不会被环境变量覆盖', () => {
  const dir = mkdtempSync(join(tmpdir(), 'huike-'));
  const file = join(dir, 't.sqlite');
  const db = openDatabase(file);
  assert.equal(statSync(file).mode & 0o777, 0o600);
  if (existsSync(`${file}-wal`)) assert.equal(statSync(`${file}-wal`).mode & 0o777, 0o600);
  ensureAdmin(db, 'admin', 'old-password-1');
  ensureAdmin(db, 'admin', 'new-password-1');
  const kept = db.prepare('SELECT password_hash, status FROM users WHERE username = ?').get('admin');
  assert.equal(verifyPassword('old-password-1', kept.password_hash), true);
  assert.equal(verifyPassword('new-password-1', kept.password_hash), false);
  db.prepare(`UPDATE users SET status = '停用' WHERE username = 'admin'`).run();
  ensureAdmin(db, 'admin', 'new-password-1', { reset: true });
  const reset = db.prepare('SELECT password_hash, status, role FROM users WHERE username = ?').get('admin');
  assert.equal(reset.status, '启用');
  assert.equal(reset.role, 'admin');
  assert.equal(verifyPassword('new-password-1', reset.password_hash), true);
});
