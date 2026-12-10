import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApp } from '../src/app.js';
import { openDatabase, ensureAdmin, ensureSeeds } from '../src/db.js';
import { deriveKey } from '../src/secrets.js';

async function boot() {
  const dir = mkdtempSync(join(tmpdir(), 'huike-'));
  const db = openDatabase(join(dir, 't.sqlite'));
  ensureAdmin(db, 'admin', 'test-pass-123');
  ensureSeeds(db);
  const fetchImpl = async () => { throw new Error('测试不应访问外部网络'); };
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
  return { base, close: () => new Promise((resolve) => app.server.close(resolve)) };
}

async function login(base) {
  const res = await fetch(`${base}/api/admin/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username: 'admin', password: 'test-pass-123' }) });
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
    const headers = { 'Content-Type': 'application/json', Cookie: cookie };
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
    const headers = { 'Content-Type': 'application/json', Cookie: cookie };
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
