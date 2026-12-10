import { chmodSync, existsSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { hashPassword } from './secrets.js';
import { INTEGRATIONS } from './integrations.js';
import { scriptSeed } from './dialogue.js';

const SCHEMA = `
CREATE TABLE IF NOT EXISTS admins (
  id TEXT PRIMARY KEY,
  username TEXT UNIQUE NOT NULL,
  password_hash TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS sessions (
  token TEXT PRIMARY KEY,
  admin_id TEXT NOT NULL,
  expires_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS integrations (
  id TEXT PRIMARY KEY,
  enabled INTEGER NOT NULL DEFAULT 0,
  fields_json TEXT NOT NULL DEFAULT '{}',
  secrets_blob TEXT NOT NULL DEFAULT '',
  last_test_status TEXT,
  last_test_message TEXT,
  last_test_at TEXT
);
CREATE TABLE IF NOT EXISTS contacts (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL DEFAULT '',
  company TEXT NOT NULL DEFAULT '',
  phone TEXT NOT NULL,
  product TEXT NOT NULL,
  consent_source TEXT NOT NULL,
  consent_evidence TEXT NOT NULL,
  consent_at TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS scripts (
  product TEXT PRIMARY KEY,
  opening TEXT NOT NULL,
  discover TEXT NOT NULL,
  pitch TEXT NOT NULL,
  price TEXT NOT NULL,
  wechat_ask TEXT NOT NULL,
  wechat_yes TEXT NOT NULL,
  reject_line TEXT NOT NULL,
  busy TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS tasks (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  product TEXT NOT NULL,
  provider TEXT NOT NULL,
  concurrency INTEGER NOT NULL,
  window_start TEXT NOT NULL,
  window_end TEXT NOT NULL,
  status TEXT NOT NULL,
  note TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS task_items (
  id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL,
  contact_id TEXT NOT NULL,
  status TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS calls (
  id TEXT PRIMARY KEY,
  task_id TEXT,
  contact_id TEXT,
  name TEXT NOT NULL DEFAULT '',
  company TEXT NOT NULL DEFAULT '',
  phone TEXT NOT NULL,
  product TEXT NOT NULL,
  provider TEXT NOT NULL,
  status TEXT NOT NULL,
  grade TEXT,
  grade_reason TEXT NOT NULL DEFAULT '',
  transcript_json TEXT NOT NULL DEFAULT '[]',
  recommend_wecom INTEGER NOT NULL DEFAULT 0,
  real_call INTEGER NOT NULL DEFAULT 0,
  recording_url TEXT,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS suppressions (
  phone TEXT PRIMARY KEY,
  reason TEXT NOT NULL,
  source_call_id TEXT,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS leads (
  id TEXT PRIMARY KEY,
  call_id TEXT,
  contact_id TEXT,
  name TEXT NOT NULL,
  company TEXT NOT NULL DEFAULT '',
  phone TEXT NOT NULL,
  product TEXT NOT NULL,
  grade TEXT NOT NULL,
  stage TEXT NOT NULL,
  price_yuan INTEGER,
  sku_id TEXT,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS wecom_queue (
  id TEXT PRIMARY KEY,
  lead_id TEXT NOT NULL,
  status TEXT NOT NULL,
  detail TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS threads (
  id TEXT PRIMARY KEY,
  lead_id TEXT,
  name TEXT NOT NULL,
  product TEXT NOT NULL,
  grade TEXT NOT NULL,
  handoff INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS messages (
  id TEXT PRIMARY KEY,
  thread_id TEXT NOT NULL,
  role TEXT NOT NULL,
  body TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS skus (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  grade TEXT NOT NULL,
  price_yuan INTEGER NOT NULL,
  rule TEXT NOT NULL DEFAULT ''
);
CREATE TABLE IF NOT EXISTS agents (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  rate_percent INTEGER NOT NULL,
  status TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS login_lockouts (
  lock_key TEXT PRIMARY KEY,
  fails_json TEXT NOT NULL,
  locked_until INTEGER NOT NULL DEFAULT 0
);
`;

const databaseFiles = new WeakMap();

export function openDatabase(file) {
  if (file !== ':memory:') mkdirSync(dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  databaseFiles.set(db, file);
  db.exec('PRAGMA secure_delete = ON');
  db.exec(SCHEMA);
  ensureColumn(db, 'calls', 'recording_url', 'recording_url TEXT');
  ensureColumn(db, 'calls', 'provider_task_id', 'provider_task_id TEXT');
  ensureColumn(db, 'calls', 'provider_call_id', 'provider_call_id TEXT');
  ensureColumn(db, 'calls', 'provider_intention', 'provider_intention TEXT');
  ensureColumn(db, 'calls', 'synced_at', 'synced_at TEXT');
  ensureColumn(db, 'tasks', 'provider_task_id', 'provider_task_id TEXT');
  ensureColumn(db, 'threads', 'handoff', 'handoff INTEGER NOT NULL DEFAULT 0');
  db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_calls_provider_call ON calls(provider, provider_call_id) WHERE provider_call_id IS NOT NULL');
  if (file !== ':memory:') db.exec('PRAGMA journal_mode = WAL');
  tightenDbPermissions(file);
  return db;
}

export function databaseFile(db) {
  return databaseFiles.get(db) || '';
}

export function tightenDbPermissions(file) {
  if (!file || file === ':memory:') return;
  for (const suffix of ['', '-wal', '-shm']) {
    const path = `${file}${suffix}`;
    if (existsSync(path)) chmodSync(path, 0o600);
  }
}

function ensureColumn(db, table, name, definition) {
  const cols = db.prepare(`PRAGMA table_info(${table})`).all();
  if (!cols.some((col) => col.name === name)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${definition}`);
}

export function ensureAdmin(db, username, password, options = {}) {
  db.exec(`CREATE TABLE IF NOT EXISTS users (
    id TEXT PRIMARY KEY,
    username TEXT UNIQUE NOT NULL,
    display_name TEXT NOT NULL DEFAULT '',
    role TEXT NOT NULL,
    password_hash TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT '启用',
    must_change_password INTEGER NOT NULL DEFAULT 0,
    password_local INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL,
    last_login_at TEXT
  )`);
  db.exec(`CREATE TABLE IF NOT EXISTS audit_logs (
    id TEXT PRIMARY KEY,
    user_id TEXT,
    username TEXT NOT NULL,
    action TEXT NOT NULL,
    detail TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL
  )`);
  ensureColumn(db, 'leads', 'assignee_id', 'assignee_id TEXT');
  ensureColumn(db, 'leads', 'note', 'note TEXT NOT NULL DEFAULT \'\'');
  const admins = db.prepare('SELECT * FROM admins').all();
  const copy = db.prepare(`INSERT OR IGNORE INTO users (id, username, display_name, role, password_hash, status, must_change_password, password_local, created_at)
    VALUES (?, ?, ?, 'admin', ?, '启用', 0, 0, ?)`);
  for (const row of admins) copy.run(row.id, row.username, row.username, row.password_hash, row.created_at);
  const name = username || 'admin';
  const existing = db.prepare('SELECT * FROM users WHERE username = ?').get(name);
  if (!existing) {
    const id = cryptoId();
    const hash = hashPassword(password);
    const now = new Date().toISOString();
    db.prepare(`INSERT INTO users (id, username, display_name, role, password_hash, status, must_change_password, password_local, created_at)
      VALUES (?, ?, ?, 'admin', ?, '启用', 0, 0, ?)`).run(id, name, name, hash, now);
    db.prepare(`INSERT OR IGNORE INTO admins (id, username, password_hash, created_at) VALUES (?, ?, ?, ?)`).run(id, name, hash, now);
    return id;
  }
  if (options.reset === true) {
    const hash = hashPassword(password);
    db.prepare(`UPDATE users SET password_hash = ?, password_local = 0, must_change_password = 0, status = '启用', role = 'admin' WHERE id = ?`).run(hash, existing.id);
    db.prepare('UPDATE admins SET password_hash = ? WHERE id = ?').run(hash, existing.id);
    db.prepare('DELETE FROM sessions WHERE admin_id = ?').run(existing.id);
  }
  return existing.id;
}

export function ensureSeeds(db) {
  const insert = db.prepare('INSERT OR IGNORE INTO integrations (id, enabled, fields_json, secrets_blob) VALUES (?, ?, ?, ?)');
  for (const item of INTEGRATIONS) {
    const enabled = item.id === 'drill' ? 1 : 0;
    const fields = item.id === 'drill' ? JSON.stringify({ defaultTurns: '是的，我是负责人|多少钱|可以，加微信' }) : '{}';
    insert.run(item.id, enabled, fields, '');
  }
  const scriptInsert = db.prepare(`INSERT OR IGNORE INTO scripts
    (product, opening, discover, pitch, price, wechat_ask, wechat_yes, reject_line, busy, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  for (const row of scriptSeed()) {
    scriptInsert.run(row.product, row.opening, row.discover, row.pitch, row.price, row.wechatAsk, row.wechatYes, row.reject, row.busy, new Date().toISOString());
  }
  const skuCount = db.prepare('SELECT COUNT(*) AS n FROM skus').get().n;
  if (!skuCount) {
    const sku = db.prepare('INSERT INTO skus (id, name, grade, price_yuan, rule) VALUES (?, ?, ?, ?, ?)');
    sku.run(cryptoId(), '票务系统 A 级线索', 'A', 120, '同意加微且问过价格或表达需求');
    sku.run(cryptoId(), '通用 B 级线索', 'B', 40, '同意加微，需求尚未说清');
  }
  const agentCount = db.prepare('SELECT COUNT(*) AS n FROM agents').get().n;
  if (!agentCount) {
    db.prepare('INSERT INTO agents (id, name, rate_percent, status) VALUES (?, ?, ?, ?)').run(cryptoId(), '直营', 0, '启用');
  }
}

function cryptoId() {
  return globalThis.crypto.randomUUID();
}
