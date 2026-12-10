import { randomUUID } from 'node:crypto';
import { hashPassword, passwordIsStrong } from './secrets.js';

const PERMS = {
  ops: new Set([
    'session.read', 'self.password', 'dashboard.read',
    'contacts.read', 'contacts.write',
    'tasks.read', 'tasks.write',
    'scripts.read', 'scripts.write',
    'calls.read',
    'suppressions.read',
    'leads.read', 'leads.write', 'leads.assign',
    'knowledge.read',
    'wecom.read', 'wecom.write',
    'inbox.read', 'inbox.write'
  ]),
  agent: new Set([
    'session.read', 'self.password', 'dashboard.read',
    'calls.own', 'leads.own', 'leads.note'
  ])
};

export function assertPerm(user, perm) {
  if (!user) throw httpError(401, 'LOGIN_REQUIRED', '请先登录');
  if (user.mustChangePassword && perm !== 'self.password' && perm !== 'session.read') {
    throw httpError(403, 'MUST_CHANGE_PASSWORD', '请先修改初始密码');
  }
  if (user.role === 'admin') return;
  const allowed = PERMS[user.role];
  if (allowed && allowed.has(perm)) return;
  throw httpError(403, 'FORBIDDEN', '没有权限做这件事');
}

export function assertAny(user, perms) {
  if (!user) throw httpError(401, 'LOGIN_REQUIRED', '请先登录');
  if (user.mustChangePassword && !perms.includes('self.password') && !perms.includes('session.read')) {
    throw httpError(403, 'MUST_CHANGE_PASSWORD', '请先修改初始密码');
  }
  if (user.role === 'admin') return;
  const allowed = PERMS[user.role] || new Set();
  if (perms.some((perm) => allowed.has(perm))) return;
  throw httpError(403, 'FORBIDDEN', '没有权限做这件事');
}

const AUDIT_KEEP_DAYS = 180;
const AUDIT_KEEP_MIN = 10000;
const LOGIN_FAIL_KEEP = 5000;
const USERNAME_RE = /^[A-Za-z0-9_\u4e00-\u9fa5]{2,32}$/;

/** 登录失败日志里的用户名。过长或像密码时只留前两位。 */
export function loginAuditName(name) {
  const text = String(name ?? '');
  if (text.length > 64 || !USERNAME_RE.test(text)) return `${text.slice(0, 2)}***`;
  return text;
}

export function audit(db, user, action, detail) {
  db.exec(`CREATE TABLE IF NOT EXISTS audit_logs (
    id TEXT PRIMARY KEY,
    user_id TEXT,
    username TEXT NOT NULL,
    action TEXT NOT NULL,
    detail TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL
  )`);
  db.prepare(`INSERT INTO audit_logs (id, user_id, username, action, detail, created_at) VALUES (?, ?, ?, ?, ?, ?)`).run(
    randomUUID(),
    user?.id || null,
    user?.username || '系统',
    action,
    String(detail || '').slice(0, 500),
    new Date().toISOString()
  );
  pruneAudit(db);
}

function pruneAudit(db) {
  pruneLoginFailures(db);
  const total = db.prepare('SELECT COUNT(*) AS n FROM audit_logs').get().n;
  if (total <= AUDIT_KEEP_MIN) return;
  const cutoff = new Date(Date.now() - AUDIT_KEEP_DAYS * 24 * 60 * 60 * 1000).toISOString();
  const old = db.prepare('SELECT COUNT(*) AS n FROM audit_logs WHERE created_at < ?').get(cutoff).n;
  const deletable = Math.min(old, total - AUDIT_KEEP_MIN);
  if (deletable > 0) {
    db.prepare(`DELETE FROM audit_logs WHERE id IN (SELECT id FROM audit_logs WHERE created_at < ? ORDER BY created_at ASC, id ASC LIMIT ?)`).run(cutoff, deletable);
  }
}

function pruneLoginFailures(db) {
  const extra = db.prepare(`SELECT COUNT(*) AS n FROM audit_logs WHERE action = '登录失败'`).get().n - LOGIN_FAIL_KEEP;
  if (extra <= 0) return;
  db.prepare(`DELETE FROM audit_logs WHERE id IN (SELECT id FROM audit_logs WHERE action = '登录失败' ORDER BY created_at ASC, id ASC LIMIT ?)`).run(extra);
}

export function loginFailureRateLimited(db, ip) {
  db.exec(`CREATE TABLE IF NOT EXISTS audit_logs (
    id TEXT PRIMARY KEY,
    user_id TEXT,
    username TEXT NOT NULL,
    action TEXT NOT NULL,
    detail TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL
  )`);
  const since = new Date(Date.now() - 60 * 1000).toISOString();
  const n = db.prepare(`SELECT COUNT(*) AS n FROM audit_logs WHERE action = '登录失败' AND detail = ? AND created_at >= ?`).get(`IP ${ip || 'unknown'}`, since).n;
  return n >= 20;
}

export function listAudit(db, page = 1, pageSize = 50) {
  const size = Math.min(100, Math.max(1, Number(pageSize) || 50));
  const current = Math.max(1, Number(page) || 1);
  const total = db.prepare('SELECT COUNT(*) AS n FROM audit_logs').get().n;
  const logs = db.prepare('SELECT * FROM audit_logs ORDER BY created_at DESC LIMIT ? OFFSET ?').all(size, (current - 1) * size).map((row) => ({
    id: row.id,
    username: row.username,
    action: row.action,
    detail: row.detail,
    createdAt: row.created_at
  }));
  return { logs, total, page: current, pageSize: size };
}

export function listUsers(db) {
  return db.prepare('SELECT * FROM users ORDER BY created_at').all().map(publicUser);
}

export function listAssignees(db) {
  return db.prepare(`SELECT id, username, display_name FROM users WHERE role = 'agent' AND status = '启用' ORDER BY display_name`).all().map((row) => ({
    id: row.id,
    username: row.username,
    displayName: row.display_name || row.username
  }));
}

export function createUser(db, actor, body) {
  const username = String(body.username || '').trim();
  const displayName = String(body.displayName || '').trim() || username;
  const role = body.role;
  const password = String(body.password || '');
  if (!/^[A-Za-z0-9_\u4e00-\u9fa5]{2,32}$/.test(username)) throw httpError(400, 'BAD_USER', '用户名需要 2 到 32 位字母、数字或中文');
  if (!['admin', 'ops', 'agent'].includes(role)) throw httpError(400, 'BAD_ROLE', '角色只能是管理员、运营或坐席');
  if (!passwordIsStrong(password)) throw httpError(400, 'WEAK_PASSWORD', '初始密码至少 10 位，并且同时包含字母和数字');
  if (db.prepare('SELECT id FROM users WHERE username = ?').get(username)) throw httpError(409, 'DUPLICATE', '用户名已存在');
  const id = randomUUID();
  const now = new Date().toISOString();
  db.prepare(`INSERT INTO users (id, username, display_name, role, password_hash, status, must_change_password, password_local, created_at)
    VALUES (?, ?, ?, ?, ?, '启用', 1, 1, ?)`).run(id, username, displayName.slice(0, 40), role, hashPassword(password), now);
  audit(db, actor, '账号变更', `新建 ${roleLabel(role)} ${username}`);
  return publicUser(db.prepare('SELECT * FROM users WHERE id = ?').get(id));
}

export function updateUser(db, actor, id, body) {
  const row = db.prepare('SELECT * FROM users WHERE id = ?').get(id);
  if (!row) throw httpError(404, 'NOT_FOUND', '没有这个账号');
  const role = body.role || row.role;
  const status = body.status || row.status;
  if (!['admin', 'ops', 'agent'].includes(role)) throw httpError(400, 'BAD_ROLE', '角色只能是管理员、运营或坐席');
  if (!['启用', '停用'].includes(status)) throw httpError(400, 'BAD_STATUS', '状态只能是启用或停用');
  assertKeepsAdmin(db, row, role, status);
  db.prepare('UPDATE users SET role = ?, status = ?, display_name = ? WHERE id = ?').run(role, status, String(body.displayName || row.display_name).slice(0, 40), id);
  if (status === '停用') db.prepare('DELETE FROM sessions WHERE admin_id = ?').run(id);
  audit(db, actor, '账号变更', `${row.username} 角色 ${roleLabel(role)}，状态 ${status}`);
  return publicUser(db.prepare('SELECT * FROM users WHERE id = ?').get(id));
}

export function resetUserPassword(db, actor, id, password) {
  const row = db.prepare('SELECT * FROM users WHERE id = ?').get(id);
  if (!row) throw httpError(404, 'NOT_FOUND', '没有这个账号');
  if (!passwordIsStrong(password)) throw httpError(400, 'WEAK_PASSWORD', '密码至少 10 位，并且同时包含字母和数字');
  db.prepare('UPDATE users SET password_hash = ?, password_local = 1, must_change_password = 1 WHERE id = ?').run(hashPassword(password), id);
  db.prepare('DELETE FROM sessions WHERE admin_id = ?').run(id);
  audit(db, actor, '账号变更', `重置 ${row.username} 的密码`);
  return publicUser(db.prepare('SELECT * FROM users WHERE id = ?').get(id));
}

function assertKeepsAdmin(db, row, role, status) {
  const wasAdmin = row.role === 'admin' && row.status === '启用';
  const stays = role === 'admin' && status === '启用';
  if (!wasAdmin || stays) return;
  const others = db.prepare(`SELECT COUNT(*) AS n FROM users WHERE role = 'admin' AND status = '启用' AND id != ?`).get(row.id).n;
  if (!others) throw httpError(409, 'LAST_ADMIN', '不能停用或降级最后一个启用的管理员');
}

function publicUser(row) {
  return {
    id: row.id,
    username: row.username,
    displayName: row.display_name || row.username,
    role: row.role,
    roleLabel: roleLabel(row.role),
    status: row.status,
    mustChangePassword: Boolean(row.must_change_password),
    createdAt: row.created_at,
    lastLoginAt: row.last_login_at || ''
  };
}

export function roleLabel(role) {
  if (role === 'admin') return '管理员';
  if (role === 'ops') return '运营';
  if (role === 'agent') return '坐席';
  return role;
}

function httpError(status, code, message) {
  const err = new Error(message);
  err.status = status;
  err.code = code;
  return err;
}
