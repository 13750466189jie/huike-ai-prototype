import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApp } from '../src/app.js';
import { openDatabase, ensureAdmin, ensureSeeds } from '../src/db.js';
import { deriveKey, hashPassword, verifyPassword } from '../src/secrets.js';
import { changeOwnPassword, login } from '../src/adminService.js';
import { createUser, updateUser } from '../src/accounts.js';

const csrf = { 'Content-Type': 'application/json', 'X-Huike-Request': '1' };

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

test('连续用错旧密码会触发登录限流', () => {
  const db = openDatabase(file());
  ensureAdmin(db, 'admin', 'test-pass-123');
  const user = db.prepare('SELECT * FROM users WHERE username = ?').get('admin');
  for (let i = 0; i < 4; i += 1) {
    assert.throws(() => changeOwnPassword(db, { id: user.id, username: 'admin' }, { oldPassword: 'bad-pass-00', newPassword: 'New-pass-123', confirm: 'New-pass-123' }, '127.0.0.1'), /旧密码/);
  }
  assert.throws(() => changeOwnPassword(db, { id: user.id, username: 'admin' }, { oldPassword: 'bad-pass-00', newPassword: 'New-pass-123', confirm: 'New-pass-123' }, '127.0.0.1'), /15 分钟/);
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
    assert.equal((await fetch(`${srv.base}/api/admin/suppressions`, { headers })).status, 403);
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
