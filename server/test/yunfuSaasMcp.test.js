import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { openDatabase, ensureSeeds } from '../src/db.js';
import { deriveKey } from '../src/secrets.js';
import { createApp } from '../src/app.js';
import { ensureAdmin } from '../src/db.js';
import { dashboard, importContacts, createTask, persistCallOutcome, saveIntegration, startTask, syncSaasCalls, testIntegration } from '../src/adminService.js';
import { launchSaasOutbound, mapIntention } from '../src/providers/yunfuSaasMcp.js';

const SECRET = 'yunfu-secret-should-never-leak';
const key = deriveKey('saas-test-key');

function mcpFetch(handlers, status = 200) {
  const calls = [];
  const fetchImpl = async (_url, opts) => {
    const body = JSON.parse(opts.body);
    const tool = body.params.name;
    calls.push({ tool, args: body.params.arguments });
    if (status === 401) return { ok: false, status: 401, text: async () => `MCP 凭据无效 ${SECRET}` };
    const payload = handlers[tool] ? handlers[tool](body.params.arguments) : { success: true, data: {} };
    const failed = payload.success === false;
    return {
      ok: true,
      status: 200,
      text: async () => JSON.stringify({ result: { isError: failed, structuredContent: payload } })
    };
  };
  return { fetchImpl, calls };
}

function bootDb() {
  const dir = mkdtempSync(join(tmpdir(), 'huike-saas-'));
  const db = openDatabase(join(dir, 't.sqlite'));
  ensureSeeds(db);
  return db;
}

const consent = { granted: true, source: '表单留资', evidence: '表单勾选同意电话联系', grantedAt: '2026-12-01T02:00:00.000Z' };

test('意向映射：A/B/C 照映，云蝠 D 和用户在忙不进拒呼，拒绝和投诉才记 D', () => {
  assert.equal(mapIntention('A', 'A级（有明确意向）').grade, 'A');
  assert.equal(mapIntention('B', '').grade, 'B');
  assert.equal(mapIntention('C', '').grade, 'C');
  assert.equal(mapIntention('D', 'D级（用户在忙）').grade, 'C');
  assert.equal(mapIntention('4', '用户在忙').grade, 'C');
  assert.equal(mapIntention('D', '客户拒绝').grade, 'D');
  assert.equal(mapIntention('', '客户投诉').grade, 'D');
  assert.equal(mapIntention('F', '智能助理').grade, null);
});

test('测试连接读取授权、余额和线路，401 标成密钥失效，返回里没有密钥', async () => {
  const db = bootDb();
  saveIntegration(db, key, 'yunfu-saas-mcp', {
    enabled: true,
    fields: { mcpUrl: 'https://ai.telrobot.top/cli/mcp' },
    secrets: { apiKey: SECRET }
  });
  const ok = mcpFetch({
    mcp_permissions_check: () => ({ success: true, data: { capabilities: [{ authorized: true }, { authorized: true }, { authorized: false }] } }),
    account_data: () => ({ success: true, data: { bill: { account_snapshot: { balance: 12 } } } }),
    task_init_data: () => ({ success: true, data: { meta: { caller_line_list: [{ id: '9', name: '线路' }], voice_agent: [] } } })
  });
  const result = await testIntegration(db, key, 'yunfu-saas-mcp', { fetch: ok.fetchImpl });
  assert.equal(result.status, '连接正常');
  assert.match(result.message, /授权 2 项/);
  assert.match(result.message, /余额 12 元/);
  assert.match(result.message, /线路 1 条/);
  assert.equal(JSON.stringify(result).includes(SECRET), false);
  assert.deepEqual(ok.calls.map((item) => item.tool), ['mcp_permissions_check', 'account_data', 'task_init_data']);

  const denied = mcpFetch({}, 401);
  const failed = await testIntegration(db, key, 'yunfu-saas-mcp', { fetch: denied.fetchImpl });
  assert.equal(failed.status, '密钥失效');
  assert.equal(JSON.stringify(failed).includes(SECRET), false);
});

test('余额为 0 时不调用写工具', async () => {
  const mock = mcpFetch({
    account_data: () => ({ success: true, data: { bill: { account_snapshot: { balance: 0 } } } })
  });
  const result = await launchSaasOutbound({
    live: true,
    enabled: true,
    mcpUrl: 'https://ai.telrobot.top/cli/mcp',
    apiKey: SECRET,
    line: '9',
    extension: '3',
    name: '余额测试',
    phones: ['13800138000'],
    fetchImpl: mock.fetchImpl
  });
  assert.equal(result.started, false);
  assert.match(result.reason, /余额为 0/);
  assert.deepEqual(mock.calls.map((item) => item.tool), ['account_data']);
});

test('建任务全流程带 confirm，超过 500 个号码分两批', async () => {
  const phones = Array.from({ length: 501 }, (_item, index) => `1380013${String(index).padStart(4, '0')}`);
  const mock = mcpFetch({
    account_data: () => ({ success: true, data: { bill: { account_snapshot: { balance: 20 } } } }),
    task_add: () => ({ success: true, data: { task_id: 'task-88' } }),
    number_batch_add: () => ({ success: true, data: { accepted: 500 } }),
    task_activate: () => ({ success: true, data: {} }),
    task_start: () => ({ success: true, data: {} })
  });
  const result = await launchSaasOutbound({
    live: true,
    enabled: true,
    mcpUrl: 'https://ai.telrobot.top/cli/mcp',
    apiKey: SECRET,
    line: '9',
    extension: 'agent-1',
    dialTimeId: '22259',
    name: '全流程',
    phones,
    fetchImpl: mock.fetchImpl
  });
  assert.equal(result.started, true);
  assert.equal(result.taskId, 'task-88');
  const writes = mock.calls.filter((item) => item.tool !== 'account_data');
  assert.deepEqual(writes.map((item) => item.tool), ['task_add', 'number_batch_add', 'number_batch_add', 'task_activate', 'task_start']);
  for (const item of writes) assert.equal(item.args.confirm, true);
  assert.equal(writes[1].args.phones.length, 500);
  assert.equal(writes[2].args.phones.length, 1);
  assert.equal(JSON.stringify(mock.calls).includes(SECRET), false);
});

test('OUTBOUND_LIVE 不是 true 时走本地演练，不调用云蝠写工具', async () => {
  const db = bootDb();
  const imported = importContacts(db, [{ name: '王总', company: '乐园', phone: '13800138009', product: '票务系统', consent }], key);
  assert.equal(imported.accepted.length, 1);
  const task = createTask(db, { name: '演练兜底', product: '票务系统', provider: 'yunfu-saas-mcp', concurrency: 1, windowStart: '00:00', windowEnd: '23:59', contactIds: [imported.accepted[0].id] }, key);
  const calls = [];
  const fetchImpl = async (_url, opts) => {
    calls.push(JSON.parse(opts.body).params.name);
    return { ok: true, status: 200, text: async () => '{"result":{"structuredContent":{"success":true}}}' };
  };
  const started = await startTask(db, key, task.id, { outboundLive: false, fetch: fetchImpl });
  assert.equal(started.status, 'done');
  assert.match(started.note, /没有调用云蝠写工具/);
  assert.deepEqual(calls, []);
});

test('话单轮询按 provider_call_id 去重，用户在忙不进拒呼', async () => {
  const db = bootDb();
  saveIntegration(db, key, 'yunfu-saas-mcp', {
    enabled: false,
    fields: { mcpUrl: 'https://ai.telrobot.top/cli/mcp', pollSeconds: '60' },
    secrets: { apiKey: SECRET }
  });
  let blockedCalls = 0;
  const skipped = await syncSaasCalls(db, key, { fetch: async () => { blockedCalls += 1; throw new Error('不应请求'); }, force: true });
  assert.equal(skipped.skipped, true);
  assert.equal(blockedCalls, 0);
  saveIntegration(db, key, 'yunfu-saas-mcp', {
    enabled: true,
    fields: { mcpUrl: 'https://ai.telrobot.top/cli/mcp', pollSeconds: '60' },
    secrets: { apiKey: SECRET }
  });
  db.prepare(`INSERT INTO tasks (id, name, product, provider, concurrency, window_start, window_end, status, note, created_at, provider_task_id)
    VALUES ('saas-task', '云蝠任务', '票务系统', 'yunfu-saas-mcp', 1, '00:00', '23:59', 'running', '', ?, 'task-88')`).run(new Date().toISOString());
  const records = {
    success: true,
    data: {
      list: [
        { record_id: 'rec-1', callee: '13800138001', intention_tag: 'D级（用户在忙）' },
        { record_id: 'rec-3', callee: '13800138001', intention_tag: 'A' },
        { record_id: 'rec-2', callee: '13800138002', intention_tag: '客户拒绝' },
        { record_id: 'rec-1', callee: '13800138001', intention_tag: 'D级（用户在忙）' }
      ]
    }
  };
  const mock = mcpFetch({ task_records_list: () => records });
  const first = await syncSaasCalls(db, key, { fetch: mock.fetchImpl, force: true });
  const second = await syncSaasCalls(db, key, { fetch: mock.fetchImpl, force: true });
  assert.equal(first.added, 3);
  assert.equal(second.added, 0);
  const stored = db.prepare(`SELECT provider_call_id, grade FROM calls WHERE provider = 'yunfu-saas-mcp' ORDER BY provider_call_id`).all()
    .map((row) => ({ provider_call_id: row.provider_call_id, grade: row.grade }));
  assert.deepEqual(stored, [
    { provider_call_id: 'rec-1', grade: 'C' },
    { provider_call_id: 'rec-2', grade: 'D' },
    { provider_call_id: 'rec-3', grade: 'A' }
  ]);
  assert.equal(db.prepare(`SELECT COUNT(*) AS n FROM calls WHERE provider = 'yunfu-saas-mcp'`).get().n, 3);
  const blocked = db.prepare('SELECT COUNT(*) AS n FROM suppressions').get().n;
  assert.equal(blocked, 1);
  assert.equal(mock.calls.every((item) => item.tool === 'task_records_list'), true);
});

test('旧库升级补列后原通话还在', () => {
  const file = join(mkdtempSync(join(tmpdir(), 'huike-old-')), 'old.sqlite');
  const raw = new DatabaseSync(file);
  raw.exec(`CREATE TABLE calls (
    id TEXT PRIMARY KEY, task_id TEXT, contact_id TEXT, name TEXT NOT NULL DEFAULT '', company TEXT NOT NULL DEFAULT '',
    phone TEXT NOT NULL, product TEXT NOT NULL, provider TEXT NOT NULL, status TEXT NOT NULL, grade TEXT,
    grade_reason TEXT NOT NULL DEFAULT '', transcript_json TEXT NOT NULL DEFAULT '[]', recommend_wecom INTEGER NOT NULL DEFAULT 0,
    real_call INTEGER NOT NULL DEFAULT 0, recording_url TEXT, created_at TEXT NOT NULL
  )`);
  raw.exec(`CREATE TABLE tasks (
    id TEXT PRIMARY KEY, name TEXT NOT NULL, product TEXT NOT NULL, provider TEXT NOT NULL, concurrency INTEGER NOT NULL,
    window_start TEXT NOT NULL, window_end TEXT NOT NULL, status TEXT NOT NULL, note TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL
  )`);
  raw.exec(`INSERT INTO calls (id, name, phone, product, provider, status, created_at) VALUES ('keep-me', '旧客户', 'sealed-phone', '票务系统', 'drill', 'completed', '2026-12-01')`);
  raw.exec(`INSERT INTO tasks (id, name, product, provider, concurrency, window_start, window_end, status, created_at) VALUES ('task-old', '旧任务', '票务系统', 'drill', 1, '09:00', '18:00', 'done', '2026-12-01')`);
  raw.close();
  const db = openDatabase(file);
  const callCols = db.prepare('PRAGMA table_info(calls)').all().map((col) => col.name);
  const taskCols = db.prepare('PRAGMA table_info(tasks)').all().map((col) => col.name);
  for (const name of ['provider_task_id', 'provider_call_id', 'provider_intention', 'synced_at']) assert.ok(callCols.includes(name));
  assert.ok(taskCols.includes('provider_task_id'));
  assert.equal(db.prepare(`SELECT phone FROM calls WHERE id = 'keep-me'`).get().phone, 'sealed-phone');
  assert.equal(db.prepare(`SELECT name FROM tasks WHERE id = 'task-old'`).get().name, '旧任务');
});

test('同一号码的两通云蝠话单按 provider_call_id 各留一条，不会按号码覆盖', () => {
  const db = bootDb();
  const first = persistCallOutcome(db, { phone: '13800138007', provider: 'yunfu-saas-mcp', providerCallId: 'c1', grade: 'A', product: '票务系统' }, key);
  const second = persistCallOutcome(db, { phone: '13800138007', provider: 'yunfu-saas-mcp', providerCallId: 'c2', grade: 'B', product: '票务系统' }, key);
  assert.notEqual(first, second);
  const again = persistCallOutcome(db, { phone: '13800138007', provider: 'yunfu-saas-mcp', providerCallId: 'c1', grade: 'C', product: '票务系统' }, key);
  assert.equal(again, first);
  const rows = db.prepare(`SELECT provider_call_id, grade FROM calls ORDER BY provider_call_id`).all()
    .map((row) => ({ provider_call_id: row.provider_call_id, grade: row.grade }));
  assert.deepEqual(rows, [
    { provider_call_id: 'c1', grade: 'C' },
    { provider_call_id: 'c2', grade: 'B' }
  ]);
});

test('密钥到期日当天显示今天到期', () => {
  const db = bootDb();
  const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
  saveIntegration(db, key, 'yunfu-saas-mcp', {
    enabled: false,
    fields: { mcpUrl: 'https://ai.telrobot.top/cli/mcp', keyExpiresAt: today },
    secrets: { apiKey: SECRET }
  });
  const board = dashboard(db, { role: 'admin' });
  assert.match(board.keyWarning, /今天到期/);
  assert.equal(/已过期/.test(board.keyWarning), false);
  assert.equal(JSON.stringify(board).includes(SECRET), false);
});

test('options 路径里的接入 id 必须是云蝠 SaaS', async () => {
  const db = bootDb();
  ensureAdmin(db, 'admin', 'test-pass-123');
  let called = 0;
  const fetchImpl = async () => { called += 1; throw new Error('不应请求'); };
  const app = createApp({
    outboundLive: false,
    apiToken: '',
    fetchImpl,
    admin: { db, key, fetchImpl, outboundLive: false },
    yunfu: { baseUrl: '', apiKey: '', channelId: '' },
    yunfuTask: { baseUrl: '', authorization: '', userId: '', taskId: '', webhookToken: '' },
    freeswitch: { host: '', port: '8021', password: '', gateway: '', callerId: '', socketTarget: '', audioForkUrl: '' }
  });
  await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  try {
    const base = `http://127.0.0.1:${app.server.address().port}`;
    const login = await fetch(`${base}/api/admin/login`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Huike-Request': '1' }, body: JSON.stringify({ username: 'admin', password: 'test-pass-123' }) });
    const cookie = login.headers.get('set-cookie').split(';')[0];
    const headers = { 'Content-Type': 'application/json', 'X-Huike-Request': '1', Cookie: cookie };
    const bad = await fetch(`${base}/api/admin/integrations/drill/options`, { method: 'POST', headers });
    const missing = await fetch(`${base}/api/admin/integrations/not-a-provider/options`, { method: 'POST', headers });
    assert.equal(bad.status, 404);
    assert.equal(missing.status, 404);
    assert.equal(called, 0);
    assert.equal(JSON.stringify(await bad.json()).includes(SECRET), false);
  } finally {
    await new Promise((resolve) => app.server.close(resolve));
  }
});

test('密钥到期前 7 天在看板上提醒，提醒文字不含密钥', () => {
  const db = bootDb();
  const soon = new Date(Date.now() + 3 * 86400000).toISOString().slice(0, 10);
  saveIntegration(db, key, 'yunfu-saas-mcp', {
    enabled: false,
    fields: { mcpUrl: 'https://ai.telrobot.top/cli/mcp', keyExpiresAt: soon },
    secrets: { apiKey: SECRET }
  });
  const board = dashboard(db, { role: 'admin' });
  assert.match(board.keyWarning, /还剩 \d+ 天|明天到期/);
  assert.equal(/天内到期/.test(board.keyWarning), false);
  assert.equal(JSON.stringify(board).includes(SECRET), false);
  const tomorrow = new Date(`${todayBeijing()}T00:00:00+08:00`);
  tomorrow.setUTCDate(tomorrow.getUTCDate() + 1);
  const tomorrowText = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit' }).format(tomorrow);
  saveIntegration(db, key, 'yunfu-saas-mcp', {
    enabled: false,
    fields: { mcpUrl: 'https://ai.telrobot.top/cli/mcp', keyExpiresAt: tomorrowText },
    secrets: { apiKey: SECRET }
  });
  assert.match(dashboard(db, { role: 'admin' }).keyWarning, /明天到期/);
  const later = new Date(`${todayBeijing()}T00:00:00+08:00`);
  later.setUTCDate(later.getUTCDate() + 5);
  const laterText = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit' }).format(later);
  const [year, month, day] = laterText.split('-');
  saveIntegration(db, key, 'yunfu-saas-mcp', {
    enabled: false,
    fields: { mcpUrl: 'https://ai.telrobot.top/cli/mcp', keyExpiresAt: `${year}/${month}/${day}` },
    secrets: { apiKey: SECRET }
  });
  assert.match(dashboard(db, { role: 'admin' }).keyWarning, /还剩 5 天/);
  saveIntegration(db, key, 'yunfu-saas-mcp', {
    enabled: false,
    fields: { mcpUrl: 'https://ai.telrobot.top/cli/mcp', keyExpiresAt: '2026/02/30' },
    secrets: { apiKey: SECRET }
  });
  assert.match(dashboard(db, { role: 'admin' }).keyWarning, /无法识别/);
  saveIntegration(db, key, 'yunfu-saas-mcp', {
    enabled: false,
    fields: { mcpUrl: 'https://ai.telrobot.top/cli/mcp', keyExpiresAt: `${tomorrowText} 12:00` },
    secrets: { apiKey: SECRET }
  });
  assert.match(dashboard(db, { role: 'admin' }).keyWarning, /明天到期/);
  saveIntegration(db, key, 'yunfu-saas-mcp', {
    enabled: false,
    fields: { mcpUrl: 'https://ai.telrobot.top/cli/mcp', keyExpiresAt: `${year}/${month}-${day}` },
    secrets: { apiKey: SECRET }
  });
  assert.match(dashboard(db, { role: 'admin' }).keyWarning, /无法识别/);
});

function todayBeijing() {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
}
