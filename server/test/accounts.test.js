import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApp } from '../src/app.js';
import { openDatabase, ensureAdmin, ensureSeeds } from '../src/db.js';
import { deriveKey, hashPassword, verifyPassword } from '../src/secrets.js';
import { changeOwnPassword, login, importContacts, prepareDatabase, recordLoginFailure } from '../src/adminService.js';
import { createUser, updateUser, listAudit, audit, loginAuditName } from '../src/accounts.js';

const csrf = { 'Content-Type': 'application/json', 'X-Huike-Request': '1' };
const consent = { granted: true, source: '表单留资', evidence: '表单勾选同意电话联系', grantedAt: '2026-12-01T02:00:00.000Z' };

function file() {
  return join(mkdtempSync(join(tmpdir(), 'huike-')), 't.sqlite');
}

async function boot(db) {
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
  return { base, close: () => new Promise((resolve) => app.server.close(resolve)) };
}

async function loginAs(base, username, password) {
  const res = await fetch(`${base}/api/admin/login`, { method: 'POST', headers: csrf, body: JSON.stringify({ username, password }) });
  const body = await res.json();
  return { status: res.status, body, cookie: (res.headers.get('set-cookie') || '').split(';')[0] };
}

test('旧库里的管理员迁到用户表后仍能用原来的密码登录', async () => {
  const db = openDatabase(file());
  db.exec('DROP TABLE IF EXISTS users');
  const hash = hashPassword('Keep-me-12345');
  db.prepare('INSERT INTO admins (id, username, password_hash, created_at) VALUES (?, ?, ?, ?)').run('admin-1', 'admin', hash, '2026-12-01T00:00:00.000Z');
  ensureAdmin(db, 'admin', 'Keep-me-12345');
  const srv = await boot(db);
  try {
    const session = await loginAs(srv.base, 'admin', 'Keep-me-12345');
    assert.equal(session.status, 200);
    const me = await fetch(`${srv.base}/api/admin/me`, { headers: { Cookie: session.cookie } });
    const body = await me.json();
    assert.equal(body.role, 'admin');
  } finally {
    await srv.close();
  }
});

test('改密码：旧密码错误、弱密码、改后登录与会话、重启保留、重置开关', async () => {
  const path = file();
  const db = openDatabase(path);
  ensureAdmin(db, 'admin', 'test-pass-123');
  const srv = await boot(db);
  try {
    const first = await loginAs(srv.base, 'admin', 'test-pass-123');
    const second = await loginAs(srv.base, 'admin', 'test-pass-123');
    const headers = { ...csrf, Cookie: first.cookie };
    assert.equal((await fetch(`${srv.base}/api/admin/me`, { headers: { Cookie: first.cookie } })).status, 200);
    assert.equal((await fetch(`${srv.base}/api/admin/me`, { headers: { Cookie: second.cookie } })).status, 200);
    const weak = await fetch(`${srv.base}/api/admin/password`, { method: 'POST', headers, body: JSON.stringify({ oldPassword: 'test-pass-123', newPassword: 'abcdefghij', confirm: 'abcdefghij' }) });
    assert.equal(weak.status, 400);
    const wrong = await fetch(`${srv.base}/api/admin/password`, { method: 'POST', headers, body: JSON.stringify({ oldPassword: 'wrong-pass-1', newPassword: 'New-pass-123', confirm: 'New-pass-123' }) });
    assert.equal(wrong.status, 401);
    const changed = await fetch(`${srv.base}/api/admin/password`, { method: 'POST', headers, body: JSON.stringify({ oldPassword: 'test-pass-123', newPassword: 'New-pass-123', confirm: 'New-pass-123' }) });
    assert.equal(changed.status, 200);
    assert.equal((await fetch(`${srv.base}/api/admin/me`, { headers: { Cookie: first.cookie } })).status, 401);
    assert.equal((await fetch(`${srv.base}/api/admin/me`, { headers: { Cookie: second.cookie } })).status, 401);
    assert.equal((await loginAs(srv.base, 'admin', 'test-pass-123')).status, 401);
    assert.equal((await loginAs(srv.base, 'admin', 'New-pass-123')).status, 200);
  } finally {
    await srv.close();
  }
  const reopened = openDatabase(path);
  ensureAdmin(reopened, 'admin', 'test-pass-123');
  assert.equal(login(reopened, 'admin', 'New-pass-123').username, 'admin');
  assert.throws(() => login(reopened, 'admin', 'test-pass-123'), /不正确/);
  ensureAdmin(reopened, 'admin', 'test-pass-123', { reset: true });
  assert.equal(login(reopened, 'admin', 'test-pass-123').username, 'admin');
  assert.throws(() => login(reopened, 'admin', 'New-pass-123'), /不正确/);
  const row = reopened.prepare('SELECT password_hash FROM users WHERE username = ?').get('admin');
  assert.equal(verifyPassword('test-pass-123', row.password_hash), true);
});

test('连续用错旧密码会锁定，锁定期内正确旧密码也不能改', () => {
  const db = openDatabase(file());
  ensureAdmin(db, 'admin', 'test-pass-123');
  const user = db.prepare('SELECT * FROM users WHERE username = ?').get('admin');
  const before = user.password_hash;
  for (let i = 0; i < 4; i += 1) {
    assert.throws(() => changeOwnPassword(db, { id: user.id, username: 'admin' }, { oldPassword: 'bad-pass-00', newPassword: 'New-pass-123', confirm: 'New-pass-123' }, '127.0.0.1'), /旧密码/);
  }
  assert.throws(() => changeOwnPassword(db, { id: user.id, username: 'admin' }, { oldPassword: 'bad-pass-00', newPassword: 'New-pass-123', confirm: 'New-pass-123' }, '127.0.0.1'), /15 分钟/);
  assert.throws(() => changeOwnPassword(db, { id: user.id, username: 'admin' }, { oldPassword: 'test-pass-123', newPassword: 'New-pass-123', confirm: 'New-pass-123' }, '127.0.0.1'), /15 分钟/);
  assert.throws(() => login(db, 'admin', 'test-pass-123', '127.0.0.1'), /15 分钟/);
  const after = db.prepare('SELECT password_hash FROM users WHERE username = ?').get('admin');
  assert.equal(after.password_hash, before);
  const logs = db.prepare(`SELECT action, detail FROM audit_logs WHERE action IN ('登录失败', '锁定')`).all();
  assert.ok(logs.some((row) => row.action === '登录失败' && row.detail.includes('127.0.0.1')));
  assert.ok(logs.some((row) => row.action === '锁定'));
  assert.equal(logs.some((row) => /bad-pass|test-pass/.test(row.detail)), false);
});

test('新密码不能与当前密码相同', () => {
  const db = openDatabase(file());
  ensureAdmin(db, 'admin', 'Old-pass-123');
  const user = db.prepare('SELECT * FROM users WHERE username = ?').get('admin');
  assert.throws(() => changeOwnPassword(db, { id: user.id, username: 'admin' }, { oldPassword: 'Old-pass-123', newPassword: 'Old-pass-123', confirm: 'Old-pass-123' }, '10.0.0.8'), /不能与当前密码相同/);
});

test('角色越权返回 403，坐席只看自己的线索，停用吊销会话，最后一个管理员受保护', async () => {
  const db = openDatabase(file());
  ensureAdmin(db, 'admin', 'test-pass-123');
  const admin = db.prepare('SELECT * FROM users WHERE username = ?').get('admin');
  createUser(db, admin, { username: 'ops01', displayName: '运营一', role: 'ops', password: 'Ops-pass-123' });
  const agent = createUser(db, admin, { username: 'seat01', displayName: '坐席一', role: 'agent', password: 'Seat-pass-123' });
  createUser(db, admin, { username: 'seat02', displayName: '坐席二', role: 'agent', password: 'Seat-pass-123' });
  db.prepare(`INSERT INTO leads (id, name, company, phone, product, grade, stage, created_at, assignee_id, note) VALUES ('l1', '自己的', '', '13800138001', '票务系统', 'A', '新线索', '2026-12-01T00:00:00.000Z', ?, '')`).run(agent.id);
  db.prepare(`INSERT INTO leads (id, name, company, phone, product, grade, stage, created_at, assignee_id, note) VALUES ('l2', '别人的', '', '13800138002', '票务系统', 'B', '新线索', '2026-12-01T00:00:00.000Z', '', '')`).run();
  const srv = await boot(db);
  try {
    const ops = await loginAs(srv.base, 'ops01', 'Ops-pass-123');
    assert.equal(ops.body.mustChangePassword, undefined);
    const me = await (await fetch(`${srv.base}/api/admin/me`, { headers: { Cookie: ops.cookie } })).json();
    assert.equal(me.mustChangePassword, true);
    const blocked = await fetch(`${srv.base}/api/admin/contacts`, { headers: { Cookie: ops.cookie } });
    assert.equal(blocked.status, 403);
    await fetch(`${srv.base}/api/admin/password`, { method: 'POST', headers: { ...csrf, Cookie: ops.cookie }, body: JSON.stringify({ oldPassword: 'Ops-pass-123', newPassword: 'Ops-pass-456', confirm: 'Ops-pass-456' }) });
    const ops2 = await loginAs(srv.base, 'ops01', 'Ops-pass-456');
    const headers = { ...csrf, Cookie: ops2.cookie };
    assert.equal((await fetch(`${srv.base}/api/admin/integrations`, { headers })).status, 403);
    assert.equal((await fetch(`${srv.base}/api/admin/contacts/export`, { method: 'POST', headers })).status, 403);
    assert.equal((await fetch(`${srv.base}/api/admin/users`, { headers })).status, 403);
    const block = await fetch(`${srv.base}/api/admin/suppressions`, { headers });
    assert.equal(block.status, 200);
    const listed = await block.json();
    for (const row of listed.suppressions) assert.match(row.phone, /\*/);
    assert.equal((await fetch(`${srv.base}/api/admin/contacts`, { headers })).status, 200);

    const seatLogin = await loginAs(srv.base, 'seat01', 'Seat-pass-123');
    await fetch(`${srv.base}/api/admin/password`, { method: 'POST', headers: { ...csrf, Cookie: seatLogin.cookie }, body: JSON.stringify({ oldPassword: 'Seat-pass-123', newPassword: 'Seat-pass-456', confirm: 'Seat-pass-456' }) });
    const seat = await loginAs(srv.base, 'seat01', 'Seat-pass-456');
    const seatHeaders = { ...csrf, Cookie: seat.cookie };
    assert.equal((await fetch(`${srv.base}/api/admin/contacts`, { headers: seatHeaders })).status, 403);
    assert.equal((await fetch(`${srv.base}/api/admin/tasks`, { method: 'POST', headers: seatHeaders, body: '{}' })).status, 403);
    const leads = await (await fetch(`${srv.base}/api/admin/leads`, { headers: seatHeaders })).json();
    assert.deepEqual(leads.leads.map((row) => row.name), ['自己的']);
    assert.equal((await fetch(`${srv.base}/api/admin/leads/l2/note`, { method: 'POST', headers: seatHeaders, body: JSON.stringify({ note: '偷看' }) })).status, 404);
    const noted = await fetch(`${srv.base}/api/admin/leads/l1/note`, { method: 'POST', headers: seatHeaders, body: JSON.stringify({ note: '已跟进' }) });
    assert.equal(noted.status, 200);

    const adminSession = await loginAs(srv.base, 'admin', 'test-pass-123');
    const adminHeaders = { ...csrf, Cookie: adminSession.cookie };
    const deny = await fetch(`${srv.base}/api/admin/users/${admin.id}`, { method: 'POST', headers: adminHeaders, body: JSON.stringify({ role: 'ops' }) });
    assert.equal(deny.status, 409);
    const stopped = await fetch(`${srv.base}/api/admin/users/${agent.id}`, { method: 'POST', headers: adminHeaders, body: JSON.stringify({ status: '停用' }) });
    assert.equal(stopped.status, 200);
    assert.equal((await fetch(`${srv.base}/api/admin/me`, { headers: seatHeaders })).status, 401);
  } finally {
    await srv.close();
  }
  assert.throws(() => updateUser(db, admin, admin.id, { status: '停用' }), /最后一个启用的管理员/);
});

test('同库同密钥升级不改已有密码和号码密文', () => {
  const path = file();
  const key = deriveKey('test-key-material');
  const db = openDatabase(path);
  ensureAdmin(db, 'admin', 'Keep-me-12345');
  ensureSeeds(db);
  importContacts(db, [{ name: '老客户', phone: '13800138111', product: '票务系统', consent }], key);
  const before = db.prepare('SELECT phone, phone_hmac FROM contacts').get();
  const adminHash = db.prepare('SELECT password_hash FROM admins WHERE username = ?').get('admin').password_hash;
  db.exec('DROP TABLE users');
  const reopened = openDatabase(path);
  prepareDatabase(reopened, key);
  ensureAdmin(reopened, 'admin', 'Different-env-999');
  const user = reopened.prepare('SELECT password_hash, status FROM users WHERE username = ?').get('admin');
  assert.equal(user.password_hash, adminHash);
  assert.equal(verifyPassword('Keep-me-12345', user.password_hash), true);
  const after = reopened.prepare('SELECT phone, phone_hmac FROM contacts').get();
  assert.equal(after.phone, before.phone);
  assert.equal(after.phone_hmac, before.phone_hmac);
  reopened.prepare(`UPDATE users SET status = '停用', role = 'ops' WHERE username = 'admin'`).run();
  ensureAdmin(reopened, 'admin', 'Reset-pass-123', { reset: true });
  const restored = reopened.prepare('SELECT password_hash, status, role FROM users WHERE username = ?').get('admin');
  assert.equal(restored.status, '启用');
  assert.equal(restored.role, 'admin');
  assert.equal(verifyPassword('Reset-pass-123', restored.password_hash), true);
  const still = reopened.prepare('SELECT phone FROM contacts').get();
  assert.equal(still.phone, before.phone);
});

test('日志分页，超过一万条才删除 180 天前的记录', () => {
  const db = openDatabase(file());
  ensureAdmin(db, 'admin', 'test-pass-123');
  const insert = db.prepare(`INSERT INTO audit_logs (id, user_id, username, action, detail, created_at) VALUES (?, NULL, 'admin', '导入名单', '写入', ?)`);
  const old = '2020-01-01T00:00:00.000Z';
  for (let i = 0; i < 10001; i += 1) insert.run(`old-${i}`, old);
  audit(db, { username: 'admin' }, '登录', '登录成功');
  const left = db.prepare('SELECT COUNT(*) AS n FROM audit_logs').get().n;
  assert.equal(left, 10000);
  assert.equal(db.prepare(`SELECT COUNT(*) AS n FROM audit_logs WHERE action = '登录'`).get().n, 1);
  const page = listAudit(db, 1, 2);
  assert.equal(page.logs.length, 2);
  assert.equal(page.total, 10000);
  assert.equal(page.page, 1);
});

test('登录失败最多 5000 条，同一 IP 每分钟最多 20 条', () => {
  const db = openDatabase(file());
  ensureAdmin(db, 'admin', 'test-pass-123');
  const insert = db.prepare(`INSERT INTO audit_logs (id, user_id, username, action, detail, created_at) VALUES (?, NULL, 'admin', '登录失败', 'IP 9.9.9.9', ?)`);
  for (let i = 0; i < 5000; i += 1) insert.run(`fail-${String(i).padStart(5, '0')}`, '2020-01-01T00:00:00.000Z');
  recordLoginFailure(db, '9.9.9.9', 'admin');
  assert.equal(db.prepare(`SELECT COUNT(*) AS n FROM audit_logs WHERE action = '登录失败'`).get().n, 5000);
  assert.equal(db.prepare(`SELECT id FROM audit_logs WHERE id = 'fail-00000'`).get(), undefined);
  assert.ok(db.prepare(`SELECT id FROM audit_logs WHERE detail = 'IP 9.9.9.9' AND created_at > '2020-01-02'`).get());
  for (let i = 0; i < 25; i += 1) recordLoginFailure(db, '8.8.8.8', 'admin');
  assert.equal(db.prepare(`SELECT COUNT(*) AS n FROM audit_logs WHERE action = '登录失败' AND detail = 'IP 8.8.8.8'`).get().n, 20);
});

test('登录失败里过长或像密码的用户名只留前两位', () => {
  assert.equal(loginAuditName('admin'), 'admin');
  assert.equal(loginAuditName('张三'), '张三');
  assert.equal(loginAuditName('x'.repeat(70)), 'xx***');
  assert.equal(loginAuditName('Secret-Pass-99'), 'Se***');
  const db = openDatabase(file());
  ensureAdmin(db, 'admin', 'test-pass-123');
  recordLoginFailure(db, '1.1.1.1', 'admin');
  recordLoginFailure(db, '1.1.1.2', 'x'.repeat(70));
  recordLoginFailure(db, '1.1.1.3', 'Secret-Pass-99');
  const names = db.prepare(`SELECT username, detail FROM audit_logs WHERE action = '登录失败' ORDER BY detail`).all();
  assert.deepEqual(names.map((row) => row.username), ['admin', 'xx***', 'Se***']);
  assert.equal(names.some((row) => /Secret-Pass|xxxxx/.test(`${row.username} ${row.detail}`)), false);
});
