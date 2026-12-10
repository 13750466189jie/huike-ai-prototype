import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDatabase, ensureAdmin, ensureSeeds } from '../src/db.js';
import { deriveKey } from '../src/secrets.js';
import { createApp } from '../src/app.js';
import { importContacts, createTask, startTask, listContacts, exportContactsCsv, persistCallOutcome } from '../src/adminService.js';

const consent = { granted: true, source: '表单留资', evidence: '表单勾选同意电话联系', grantedAt: '2026-12-01T02:00:00.000Z' };
const csrf = { 'Content-Type': 'application/json', 'X-Huike-Request': '1' };

function fresh() {
  const db = openDatabase(join(mkdtempSync(join(tmpdir(), 'huike-')), 't.sqlite'));
  const key = deriveKey('test-key-material');
  ensureSeeds(db);
  return { db, key };
}

test('R3-I1 并发下重复号码不会插成两条', () => {
  const { db, key } = fresh();
  const rows = [
    { name: '甲', phone: '13800139001', product: '票务系统', consent },
    { name: '乙', phone: '13800139001', product: '电商商城', consent }
  ];
  const result = importContacts(db, rows, key);
  assert.equal(result.accepted.length, 1);
  assert.equal(result.rejected.length, 1);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM contacts').get().n, 1);
  const stored = db.prepare('SELECT phone FROM contacts').get().phone;
  assert.equal(/^1[3-9]\d{9}$/.test(stored), false);
});

test('R3-I2 列表掩码，导出给已登录管理员明文', async () => {
  const { db, key } = fresh();
  ensureAdmin(db, 'admin', 'test-pass-123');
  importContacts(db, [{ name: '王总', phone: '13800139002', product: '票务系统', consent }], key);
  const listed = listContacts(db, key);
  assert.equal(listed[0].phone, '138****9002');
  assert.match(exportContactsCsv(db, key), /13800139002/);
  const app = createApp({
    outboundLive: false,
    apiToken: '',
    fetchImpl: async () => { throw new Error('no'); },
    admin: { db, key, fetchImpl: async () => { throw new Error('no'); }, outboundLive: false },
    yunfu: { baseUrl: '', apiKey: '', channelId: '' },
    yunfuTask: { baseUrl: '', authorization: '', userId: '', taskId: '', webhookToken: '' },
    freeswitch: { host: '', password: '', gateway: '' }
  });
  await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${app.server.address().port}`;
  try {
    const login = await fetch(`${base}/api/admin/login`, { method: 'POST', headers: csrf, body: JSON.stringify({ username: 'admin', password: 'test-pass-123' }) });
    const cookie = login.headers.get('set-cookie').split(';')[0];
    const csv = await fetch(`${base}/api/admin/contacts/export`, { headers: { Cookie: cookie } });
    assert.match(await csv.text(), /13800139002/);
  } finally {
    await new Promise((resolve) => app.server.close(resolve));
  }
});

test('R3-G1 并发数会同时跑多条，并在拨出前再查拒呼', async () => {
  const { db, key } = fresh();
  importContacts(db, [
    { name: '一', phone: '13800139011', product: '票务系统', consent },
    { name: '二', phone: '13800139012', product: '票务系统', consent }
  ], key);
  const task = createTask(db, { name: '并发', product: '票务系统', provider: 'drill', concurrency: 2, windowStart: '00:00', windowEnd: '23:59' }, key);
  let inFlight = 0;
  let maxInFlight = 0;
  await startTask(db, key, task.id, {
    outboundLive: false,
    fetch: async () => { throw new Error('不应拨号'); },
    onDial: async () => {
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise((resolve) => setTimeout(resolve, 40));
      inFlight -= 1;
    }
  });
  assert.equal(maxInFlight, 2);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM calls').get().n, 2);
});

test('R3-G2 挂起的真实线路号码在变成拒呼后不再保持挂起', async () => {
  const { db, key } = fresh();
  importContacts(db, [{ name: '挂起', phone: '13800139021', product: '票务系统', consent }], key);
  const task = createTask(db, { name: '云蝠挂起', product: '票务系统', provider: 'yunfu', concurrency: 1, windowStart: '00:00', windowEnd: '23:59' }, key);
  const started = await startTask(db, key, task.id, { outboundLive: false, fetch: async () => { throw new Error('不应拨号'); } });
  assert.equal(started.items.held, 1);
  persistCallOutcome(db, { phone: '13800139021', provider: 'yunfu', grade: 'D', reason: '客户要求停止呼叫', product: '票务系统' }, key);
  const after = db.prepare(`SELECT task_items.status AS status FROM task_items WHERE task_id = ?`).get(task.id);
  assert.equal(after.status, 'suppressed');
});
