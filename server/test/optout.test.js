import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApp } from '../src/app.js';
import { openDatabase, ensureAdmin, ensureSeeds, backfillSuppressions } from '../src/db.js';
import { deriveKey } from '../src/secrets.js';
import { persistCallOutcome, importContacts, createTask, startTask, assertLoginAllowed, recordLoginFailure } from '../src/adminService.js';

const consent = { granted: true, source: '表单留资', evidence: '表单勾选同意电话联系', grantedAt: '2026-12-01T02:00:00.000Z' };
const csrf = { 'Content-Type': 'application/json', 'X-Huike-Request': '1' };

function dbPath() {
  return join(mkdtempSync(join(tmpdir(), 'huike-')), 't.sqlite');
}

test('N1 云蝠话单、同步结果、FreeSWITCH 和阿里云的 D 都写入同一张拒呼表，并挡住再次拨号', async () => {
  const file = dbPath();
  const db = openDatabase(file);
  ensureAdmin(db, 'admin', 'test-pass-123');
  ensureSeeds(db);
  const recording = 'https://ai.telrobot.top/api/agent-api/download-voice?key=example';
  for (const provider of ['yunfu', 'freeswitch', 'aliyun']) {
    const phone = provider === 'yunfu' ? '13800138001' : provider === 'freeswitch' ? '13800138002' : '13800138003';
    persistCallOutcome(db, { phone, provider, grade: 'D', reason: '客户要求停止呼叫', recordingUrl: recording, product: '票务系统' });
  }
  const suppressed = db.prepare('SELECT phone FROM suppressions ORDER BY phone').all().map((row) => row.phone);
  assert.deepEqual(suppressed, ['13800138001', '13800138002', '13800138003']);
  const stored = db.prepare('SELECT recording_url FROM calls WHERE phone = ?').get('13800138001');
  assert.equal(stored.recording_url, recording);

  let called = 0;
  const app = createApp({
    outboundLive: true,
    apiToken: '',
    fetchImpl: async () => { called += 1; throw new Error('不应拨号'); },
    admin: { db, key: deriveKey('test-key-material'), fetchImpl: async () => { called += 1; throw new Error('不应拨号'); }, outboundLive: true },
    yunfu: { baseUrl: 'http://127.0.0.1:9', apiKey: 'k', channelId: 'channel-1' },
    yunfuTask: { baseUrl: 'http://127.0.0.1:9', authorization: 'Bearer t', userId: 'u', taskId: 't', webhookToken: 'whsec' },
    freeswitch: { host: '127.0.0.1', port: '8021', password: 'x', gateway: 'gw', callerId: '', socketTarget: '', audioForkUrl: '' }
  });
  await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${app.server.address().port}`;
  try {
    const blocked = await fetch(`${base}/api/calls`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ to: '13800138001', product: '票务系统', provider: 'yunfu', consent })
    });
    assert.equal(blocked.status, 409);
    assert.equal((await blocked.json()).error, 'SUPPRESSED');
    assert.equal(called, 0);

    const hook = await fetch(`${base}/api/webhooks/yunfu-task`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Webhook-Token': 'whsec' },
      body: JSON.stringify({
        count: 1,
        data: [{
          callid: '93993948-a71c-4d86-a5fb-2474ee99c1b1',
          bill: 8,
          voice_url: recording,
          number_data: { number: '13800138009' },
          customer_data: { extra: 'none' },
          records: [{ question: '别打了', answer_content: '好的，不再打。' }]
        }]
      })
    });
    assert.equal(hook.status, 200);
    const fromCallback = db.prepare('SELECT phone, reason FROM suppressions WHERE phone = ?').get('13800138009');
    assert.ok(fromCallback);
    assert.match(fromCallback.reason, /停止|拒呼|拒绝/);
    const audio = db.prepare('SELECT recording_url FROM calls WHERE phone = ?').get('13800138009');
    assert.equal(audio.recording_url, recording);
  } finally {
    await new Promise((resolve) => app.server.close(resolve));
  }
});

test('N2 同一任务里的重复号码只保留一条待呼，拨号前会再次确认拒呼', async () => {
  const db = openDatabase(dbPath());
  ensureSeeds(db);
  const first = importContacts(db, [
    { name: '甲', phone: '13800138111', product: '电商商城', consent },
    { name: '甲重复', phone: '13800138111', product: '电商商城', consent }
  ]);
  assert.equal(first.accepted.length, 1);
  assert.match(first.rejected[0].reason, /重复/);
  const again = importContacts(db, [{ name: '乙', phone: '13800138111', product: '电商商城', consent }]);
  assert.equal(again.accepted.length, 0);

  const a = importContacts(db, [{ name: 'A', phone: '13800138222', product: '电商商城', consent }]).accepted[0];
  const idB = crypto.randomUUID();
  db.prepare(`INSERT INTO contacts (id, name, company, phone, product, consent_source, consent_evidence, consent_at, created_at)
    VALUES (?, 'B', '', '13800138222', '电商商城', '表单留资', '表单勾选同意电话联系', '2026-12-01T02:00:00.000Z', ?)`).run(idB, new Date().toISOString());
  const task = createTask(db, { name: '重复', product: '电商商城', provider: 'drill', concurrency: 2, windowStart: '00:00', windowEnd: '23:59', contactIds: [db.prepare('SELECT id FROM contacts WHERE name = ?').get('A').id, idB] });
  assert.equal(task.items.pending, 1);
  assert.equal(task.items.duplicate, 1);
  assert.ok(a);

  const phone = '13800138444';
  const id1 = crypto.randomUUID();
  const id2 = crypto.randomUUID();
  const now = new Date().toISOString();
  for (const id of [id1, id2]) {
    db.prepare(`INSERT INTO contacts (id, name, company, phone, product, consent_source, consent_evidence, consent_at, created_at)
      VALUES (?, '连打', '', ?, '票务系统', '表单留资', '表单勾选同意电话联系', '2026-12-01T02:00:00.000Z', ?)`).run(id, phone, now);
  }
  const taskId = crypto.randomUUID();
  db.prepare(`INSERT INTO tasks (id, name, product, provider, concurrency, window_start, window_end, status, note, created_at)
    VALUES (?, '连打', '票务系统', 'drill', 2, '00:00', '23:59', 'draft', '', ?)`).run(taskId, now);
  db.prepare(`INSERT INTO task_items (id, task_id, contact_id, status) VALUES (?, ?, ?, 'pending')`).run(crypto.randomUUID(), taskId, id1);
  db.prepare(`INSERT INTO task_items (id, task_id, contact_id, status) VALUES (?, ?, ?, 'pending')`).run(crypto.randomUUID(), taskId, id2);
  db.prepare(`UPDATE integrations SET fields_json = ? WHERE id = 'drill'`).run(JSON.stringify({ defaultTurns: '别打了' }));
  await startTask(db, deriveKey('test-key-material'), taskId, { outboundLive: false, fetch: async () => { throw new Error('不应拨号'); } });
  const dialed = db.prepare(`SELECT COUNT(*) AS n FROM calls WHERE phone = ? AND grade = 'D'`).get(phone);
  assert.equal(dialed.n, 1);
  const stillPending = db.prepare(`SELECT COUNT(*) AS n FROM task_items WHERE task_id = ? AND status = 'pending'`).get(taskId);
  assert.equal(stillPending.n, 0);
});

test('N3 启动时把历史 D 通话补进拒呼表，重复执行不新增', () => {
  const file = dbPath();
  const db = openDatabase(file);
  const id = crypto.randomUUID();
  db.prepare(`INSERT INTO calls (id, name, company, phone, product, provider, status, grade, grade_reason, transcript_json, recommend_wecom, real_call, created_at)
    VALUES (?, '旧客户', '', '13800138333', '票务系统', 'drill', 'completed', 'D', '客户要求停止呼叫', '[]', 0, 0, ?)`).run(id, '2026-12-01T00:00:00.000Z');
  db.prepare('DELETE FROM suppressions WHERE phone = ?').run('13800138333');
  backfillSuppressions(db);
  const once = db.prepare('SELECT COUNT(*) AS n FROM suppressions WHERE phone = ?').get('13800138333');
  assert.equal(once.n, 1);
  backfillSuppressions(db);
  const twice = db.prepare('SELECT COUNT(*) AS n FROM suppressions WHERE phone = ?').get('13800138333');
  assert.equal(twice.n, 1);
  const reopened = openDatabase(file);
  const afterRestart = reopened.prepare('SELECT COUNT(*) AS n FROM suppressions WHERE phone = ?').get('13800138333');
  assert.equal(afterRestart.n, 1);
});

test('登录锁定写在数据库里，新开连接仍然有效', () => {
  const file = dbPath();
  const db = openDatabase(file);
  for (let i = 0; i < 5; i += 1) recordLoginFailure(db, '127.0.0.1', 'attacker');
  const again = openDatabase(file);
  assert.throws(() => assertLoginAllowed(again, '127.0.0.1', 'attacker'), (err) => err.status === 429);
});
