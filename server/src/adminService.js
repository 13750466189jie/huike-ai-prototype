import { randomBytes, randomUUID } from 'node:crypto';
import { PRODUCTS } from './dialogue.js';
import { nationalMobile, maskPhone, toE164 } from './phone.js';
import { parseConsentTime, formatBeijing } from './time.js';
import { phoneHmac, sealPhone, openPhone, isPlainPhone, keyFingerprint } from './phoneVault.js';
import { databaseFile, tightenDbPermissions } from './db.js';
import { encryptJson, decryptJson, verifyPassword, hashPassword, passwordIsStrong } from './secrets.js';
import { audit, loginAuditName, loginFailureRateLimited } from './accounts.js';
import { INTEGRATIONS, integrationById, publicIntegration } from './integrations.js';
import { runMediaConversation, createMockSession, createScriptAsr, createMockTts } from './pipeline.js';
import { buildListInstancesRequest, buildCreateCampaignParams, signRpc } from './providers/aliyun.js';
import { connectEsl, originateCall } from './providers/freeswitch.js';
import { dialYunfu } from './providers/yunfuVoice.js';
import { importTaskNumber } from './providers/yunfuTask.js';
import {
  accountBalance, checkPermissions, extractRecords, initOptions, launchSaasOutbound, listRecords,
  mapIntention, permissionCount, readAccount, readInitData, recordIdentity, stopTask
} from './providers/yunfuSaasMcp.js';

const SESSION_MS = 12 * 60 * 60 * 1000;
const LOGIN_WINDOW_MS = 15 * 60 * 1000;
const LOGIN_LOCK_MS = 15 * 60 * 1000;
const LOGIN_MAX = 5;

function loginKey(ip, username) {
  return `${ip || 'unknown'}|${String(username || '')}`;
}

function readLock(db, key) {
  const row = db.prepare('SELECT fails_json, locked_until FROM login_lockouts WHERE lock_key = ?').get(key);
  if (!row) return { fails: [], lockedUntil: 0 };
  let fails = [];
  try { fails = JSON.parse(row.fails_json || '[]'); } catch { fails = []; }
  return { fails, lockedUntil: row.locked_until || 0 };
}

export function assertLoginAllowed(db, ip, username) {
  const row = readLock(db, loginKey(ip, username));
  if (row.lockedUntil > Date.now()) {
    throw httpError(429, 'LOCKED', '登录失败次数过多，请 15 分钟后再试');
  }
}

export function recordLoginFailure(db, ip, username, action = '登录失败') {
  const key = loginKey(ip, username);
  const now = Date.now();
  const row = readLock(db, key);
  const fails = row.fails.filter((at) => now - at < LOGIN_WINDOW_MS);
  fails.push(now);
  const lockedUntil = fails.length >= LOGIN_MAX ? now + LOGIN_LOCK_MS : 0;
  db.prepare(`INSERT INTO login_lockouts (lock_key, fails_json, locked_until) VALUES (?, ?, ?)
    ON CONFLICT(lock_key) DO UPDATE SET fails_json = excluded.fails_json, locked_until = excluded.locked_until`).run(key, JSON.stringify(fails), lockedUntil);
  const where = `IP ${ip || 'unknown'}`;
  const shown = loginAuditName(username, accountKnown(db, username));
  if (action !== '登录失败' || !loginFailureRateLimited(db, ip)) audit(db, { username: shown }, action, where);
  if (lockedUntil > now) audit(db, { username: shown }, '锁定', where);
  return lockedUntil > now;
}

function accountKnown(db, username) {
  const name = String(username || '');
  if (!name) return false;
  for (const table of ['users', 'admins']) {
    try {
      if (db.prepare(`SELECT 1 AS ok FROM ${table} WHERE username = ?`).get(name)) return true;
    } catch { /* 旧库可能还没有这张表 */ }
  }
  return false;
}

export function clearLoginFailures(db, ip, username) {
  db.prepare('DELETE FROM login_lockouts WHERE lock_key = ?').run(loginKey(ip, username));
}

export function login(db, username, password, ip = 'unknown') {
  assertLoginAllowed(db, ip, username);
  const admin = db.prepare('SELECT * FROM users WHERE username = ?').get(username);
  if (!admin || admin.status !== '启用' || !verifyPassword(password, admin.password_hash)) {
    const err = new Error('账号或密码不正确');
    err.status = 401;
    err.code = 'BAD_LOGIN';
    throw err;
  }
  const token = randomBytes(24).toString('hex');
  db.prepare('UPDATE users SET last_login_at = ? WHERE id = ?').run(new Date().toISOString(), admin.id);
  db.prepare('INSERT INTO sessions (token, admin_id, expires_at) VALUES (?, ?, ?)').run(token, admin.id, Date.now() + SESSION_MS);
  audit(db, { id: admin.id, username: admin.username }, '登录', '登录成功');
  return {
    token,
    userId: admin.id,
    username: admin.username,
    role: admin.role,
    mustChangePassword: Boolean(admin.must_change_password),
    expiresAt: Date.now() + SESSION_MS
  };
}

export function sessionAdmin(db, token) {
  if (!token) return null;
  const row = db.prepare(`SELECT users.id AS id, users.username AS username, users.display_name AS display_name, users.role AS role,
      users.status AS status, users.must_change_password AS must_change_password, sessions.expires_at AS expires_at
    FROM sessions JOIN users ON users.id = sessions.admin_id WHERE sessions.token = ?`).get(token);
  if (!row || row.expires_at < Date.now() || row.status !== '启用') return null;
  return {
    id: row.id,
    username: row.username,
    displayName: row.display_name || row.username,
    role: row.role,
    mustChangePassword: Boolean(row.must_change_password)
  };
}

export function changeOwnPassword(db, user, body, ip) {
  assertLoginAllowed(db, ip, user.username);
  const next = String(body.newPassword || '');
  if (next !== String(body.confirm || '')) throw httpError(400, 'MISMATCH', '两次新密码不一致');
  if (!passwordIsStrong(next)) throw httpError(400, 'WEAK_PASSWORD', '新密码至少 10 位，并且同时包含字母和数字');
  const row = db.prepare('SELECT * FROM users WHERE id = ?').get(user.id);
  if (!row || !verifyPassword(String(body.oldPassword || ''), row.password_hash)) {
    const locked = recordLoginFailure(db, ip, user.username, '登录失败');
    throw httpError(locked ? 429 : 401, locked ? 'LOCKED' : 'BAD_LOGIN', locked ? '登录失败次数过多，请 15 分钟后再试' : '旧密码不正确');
  }
  if (verifyPassword(next, row.password_hash)) throw httpError(400, 'SAME_PASSWORD', '新密码不能与当前密码相同');
  db.prepare('UPDATE users SET password_hash = ?, password_local = 1, must_change_password = 0 WHERE id = ?').run(hashPassword(next), user.id);
  db.prepare('DELETE FROM sessions WHERE admin_id = ?').run(user.id);
  clearLoginFailures(db, ip, user.username);
  audit(db, user, '账号变更', '修改了自己的密码');
}

export function logout(db, token) {
  if (token) db.prepare('DELETE FROM sessions WHERE token = ?').run(token);
}

function integrationRow(db, key, id) {
  const row = db.prepare('SELECT * FROM integrations WHERE id = ?').get(id);
  const fields = JSON.parse(row.fields_json || '{}');
  const secrets = row.secrets_blob ? decryptJson(row.secrets_blob, key) : {};
  return { enabled: Boolean(row.enabled), fields, secrets, lastTestStatus: row.last_test_status, lastTestMessage: row.last_test_message, lastTestAt: row.last_test_at };
}

export function listIntegrations(db, key) {
  return INTEGRATIONS.map((defn) => publicIntegration(defn, integrationRow(db, key, defn.id), integrationRow(db, key, defn.id).secrets));
}

export function saveIntegration(db, key, id, body) {
  const defn = integrationById(id);
  if (!defn) throw httpError(404, 'NOT_FOUND', '没有这项接入');
  const current = integrationRow(db, key, id);
  const fields = { ...current.fields };
  const secrets = { ...current.secrets };
  const incomingFields = body.fields || {};
  const incomingSecrets = body.secrets || {};
  for (const field of defn.fields) {
    if (field.secret) {
      const value = incomingSecrets[field.key];
      if (typeof value === 'string' && value.trim() && !value.startsWith('••••') && value !== '已填写') secrets[field.key] = value.trim();
    } else if (Object.prototype.hasOwnProperty.call(incomingFields, field.key)) {
      fields[field.key] = String(incomingFields[field.key] ?? '');
    }
  }
  const enabled = body.enabled === undefined ? current.enabled : Boolean(body.enabled);
  db.prepare(`UPDATE integrations SET enabled = ?, fields_json = ?, secrets_blob = ?, last_test_status = NULL, last_test_message = '', last_test_at = NULL WHERE id = ?`)
    .run(enabled ? 1 : 0, JSON.stringify(fields), encryptJson(secrets, key), id);
  return publicIntegration(defn, { enabled, fields, secrets, lastTestStatus: null, lastTestMessage: '', lastTestAt: '' }, secrets);
}

export async function testIntegration(db, key, id, deps) {
  const defn = integrationById(id);
  if (!defn) throw httpError(404, 'NOT_FOUND', '没有这项接入');
  const row = integrationRow(db, key, id);
  const missing = defn.fields.filter((field) => field.required).filter((field) => field.secret ? !row.secrets[field.key] : !String(row.fields[field.key] || '').trim());
  if (missing.length && id !== 'drill') {
    const message = `还缺：${missing.map((field) => field.label).join('、')}`;
    rememberTest(db, id, '未配置', message);
    return { status: '未配置', message };
  }
  try {
    const message = await ping(id, row, deps);
    rememberTest(db, id, '连接正常', message);
    return { status: '连接正常', message };
  } catch (err) {
    const message = err.message || '连接失败';
    const status = err.code === 'KEY_INVALID' ? '密钥失效' : '失败';
    rememberTest(db, id, status, message);
    return { status, message };
  }
}

function rememberTest(db, id, status, message) {
  db.prepare('UPDATE integrations SET last_test_status = ?, last_test_message = ?, last_test_at = ? WHERE id = ?')
    .run(status, message, new Date().toISOString(), id);
}

async function ping(id, row, deps) {
  if (id === 'drill') return row.enabled ? '演练线路可用，不会拨打电话。' : '演练线路已关闭。打开开关后才能跑任务。';
  if (id === 'llm') {
    let parsed;
    try { parsed = new URL(row.fields.baseUrl); } catch { throw new Error('大模型地址不是合法 URL'); }
    if (!['http:', 'https:'].includes(parsed.protocol)) throw new Error('大模型地址必须是 http 或 https');
    return '密钥已保存。测试没有向模型发送内容，避免产生费用。接待仍走规则回复，直到另行打开模型调用。';
  }
  if (id === 'wecom') {
    let parsed;
    try { parsed = new URL(row.fields.webhookUrl); } catch { throw new Error('获客链接发送地址不是合法 URL'); }
    if (!['http:', 'https:'].includes(parsed.protocol)) throw new Error('发送地址必须是 http 或 https');
    return '地址格式正确。测试没有发送获客链接或短信。';
  }
  if (id === 'asr' || id === 'tts') {
    const url = row.fields.baseUrl;
    if (!/^https?:\/\//.test(url) && !/^wss?:\/\//.test(url)) throw new Error('地址需要以 http、https、ws 或 wss 开头');
    if (url.startsWith('ws')) return '地址已记录。测试没有上传语音，也没有请求合成。';
    const res = await deps.fetch(url, { method: 'GET', signal: AbortSignal.timeout(4000) });
    return `服务有响应，HTTP ${res.status}。测试没有上传语音。`;
  }
  if (id === 'yunfu') {
    const res = await deps.fetch(`${row.fields.baseUrl.replace(/\/$/, '')}/v1/capabilities`, {
      headers: { Authorization: `Bearer ${row.secrets.apiKey}` },
      signal: AbortSignal.timeout(5000)
    });
    if (!res.ok) throw new Error(`云蝠返回 HTTP ${res.status}`);
    return '已读到能力接口。没有发起拨号。';
  }
  if (id === 'yunfu-task') {
    const res = await deps.fetch(`${row.fields.baseUrl.replace(/\/$/, '')}/agent-api/tenant`, {
      headers: { Authorization: row.secrets.authorization },
      signal: AbortSignal.timeout(5000)
    });
    if (!res.ok) throw new Error(`云蝠返回 HTTP ${res.status}`);
    return '已读到云节点列表。没有导入号码，也没有拨号。';
  }
  if (id === 'freeswitch') {
    const client = await connectEsl({ host: row.fields.host, port: Number(row.fields.port || 8021), password: row.secrets.password, timeoutMs: 4000 });
    try {
      const status = await client.command('api status');
      if ((status.headers['Content-Type'] || '').includes('api/response') || status.body || status.headers['Reply-Text']) {
        return 'ESL 鉴权成功，只执行了 api status，没有 originate。';
      }
      return 'ESL 鉴权成功，没有 originate。';
    } finally {
      client.socket.end();
    }
  }
  if (id === 'yunfu-saas-mcp') {
    const opts = { mcpUrl: row.fields.mcpUrl, apiKey: row.secrets.apiKey, fetchImpl: deps.fetch };
    const perms = await checkPermissions(opts);
    const account = await readAccount(opts);
    const init = await readInitData(opts);
    return `已连接，授权 ${permissionCount(perms)} 项，余额 ${accountBalance(account)} 元，线路 ${initOptions(init).lines.length} 条。没有建任务，也没有拨号。`;
  }
  if (id === 'aliyun') {
    const request = buildListInstancesRequest({
      accessKeyId: row.fields.accessKeyId,
      accessKeySecret: row.secrets.accessKeySecret,
      regionId: row.fields.regionId
    });
    if (request.body.includes('CreateCampaign') || request.body.includes('PhoneNumber')) throw new Error('测试请求含有拨号字段，已中止');
    const res = await deps.fetch(request.url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: request.body,
      signal: AbortSignal.timeout(5000)
    });
    const json = await res.json().catch(() => ({}));
    if (!res.ok || json.Success === false) throw new Error(json.Message || `阿里云返回 HTTP ${res.status}`);
    return `已调用 ListInstances，实例数 ${json.Data?.TotalCount ?? '未知'}。没有创建外呼任务。`;
  }
  throw new Error('这项接入没有测试动作');
}

export function requireConsent(consent) {
  if (!consent || consent.granted !== true) throw httpError(400, 'NO_CONSENT', '没有同意记录，拒绝入库');
  if (!consent.source || String(consent.source).trim().length < 2) throw httpError(400, 'NO_CONSENT', '同意来源不能为空');
  if (!consent.evidence || String(consent.evidence).trim().length < 4) throw httpError(400, 'NO_CONSENT', '要留下可核对的同意依据');
  return { source: String(consent.source).trim(), evidence: String(consent.evidence).trim(), grantedAt: parseConsentTime(consent.grantedAt) };
}

export function importContacts(db, rows, key) {
  prepareDatabase(db, key);
  const accepted = [];
  const rejected = [];
  const seen = new Set();
  const insert = db.prepare(`INSERT OR IGNORE INTO contacts (id, name, company, phone, phone_hmac, product, consent_source, consent_evidence, consent_at, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  (rows || []).forEach((row, index) => {
    const line = Number(row.line) || index + 1;
    try {
      if (!PRODUCTS.includes(row.product)) throw httpError(400, 'BAD_PRODUCT', '产品不在四条产品线里');
      const phone = nationalMobile(row.phone);
      if (seen.has(phone)) throw httpError(409, 'DUPLICATE', '号码重复，已跳过');
      const consent = requireConsent(row.consent);
      const id = randomUUID();
      const result = insert.run(id, String(row.name || '').slice(0, 40), String(row.company || '').slice(0, 80), sealPhone(phone, key), phoneHmac(phone, key), row.product, consent.source, consent.evidence, consent.grantedAt, new Date().toISOString());
      if (!result.changes) throw httpError(409, 'DUPLICATE', '号码重复，已跳过');
      seen.add(phone);
      accepted.push({ id, phone: maskPhone(phone) });
    } catch (err) {
      rejected.push({ phone: String(row.phone || ''), line, reason: `第 ${line} 行：${err.message}` });
    }
  });
  return { accepted, rejected };
}

export function parseContactCsv(text) {
  const table = parseCsv(text);
  if (!table.length) return [];
  const header = table[0].map((cell) => cell.trim());
  const index = (name) => header.indexOf(name);
  const columns = ['姓名', '公司', '手机号', '产品', '同意来源', '同意依据', '同意时间'];
  if (columns.some((name) => index(name) < 0)) throw httpError(400, 'BAD_CSV', '第 1 行：CSV 表头需要包含姓名、公司、手机号、产品、同意来源、同意依据、同意时间');
  const rows = [];
  for (let i = 1; i < table.length; i += 1) {
    const row = table[i];
    if (!row.some((cell) => String(cell).trim())) continue;
    rows.push({
      line: i + 1,
      name: unshieldCsv(row[index('姓名')] || ''),
      company: unshieldCsv(row[index('公司')] || ''),
      phone: unshieldCsv(row[index('手机号')] || ''),
      product: unshieldCsv(row[index('产品')] || ''),
      consent: {
        granted: true,
        source: unshieldCsv(row[index('同意来源')] || ''),
        evidence: unshieldCsv(row[index('同意依据')] || ''),
        grantedAt: unshieldCsv(row[index('同意时间')] || '')
      }
    });
  }
  return rows;
}

function parseCsv(text) {
  const rows = [];
  let row = [];
  let cell = '';
  let quoted = false;
  const source = String(text || '').replace(/^\uFEFF/, '');
  for (let i = 0; i < source.length; i += 1) {
    const char = source[i];
    if (quoted) {
      if (char === '"') {
        if (source[i + 1] === '"') { cell += '"'; i += 1; }
        else quoted = false;
      } else cell += char;
    } else if (char === '"') quoted = true;
    else if (char === ',') { row.push(cell); cell = ''; }
    else if (char === '\n') { row.push(cell); rows.push(row); row = []; cell = ''; }
    else if (char !== '\r') cell += char;
  }
  if (cell.length || row.length) { row.push(cell); rows.push(row); }
  return rows;
}

export function recordImport(db, user, result) {
  audit(db, user, '导入名单', `写入 ${result.accepted.length} 条，拒绝 ${result.rejected.length} 条`);
}

export function exportContactsCsv(db, key) {
  prepareDatabase(db, key);
  const rows = db.prepare('SELECT name, company, phone, product, consent_source, consent_evidence, consent_at FROM contacts ORDER BY created_at').all();
  const lines = ['姓名,公司,手机号,产品,同意来源,同意依据,同意时间'];
  for (const row of rows) {
    lines.push([row.name, row.company, openPhone(row.phone, key), row.product, row.consent_source, row.consent_evidence, formatBeijing(row.consent_at, true, true)].map(csvCell).join(','));
  }
  return lines.join('\n');
}

function csvCell(value) {
  let text = String(value ?? '');
  if (/^'*[=+\-@\t\r]/.test(text)) text = `'${text}`;
  if (/[",\n\r]/.test(text)) return `"${text.replace(/"/g, '""')}"`;
  return text;
}

function unshieldCsv(value) {
  const text = String(value ?? '');
  return /^'+[=+\-@\t\r]/.test(text) ? text.slice(1) : text;
}

export function listContacts(db, key) {
  return db.prepare('SELECT * FROM contacts ORDER BY created_at DESC').all().map((row) => publicContact(row, key));
}

function publicContact(row, key) {
  return { id: row.id, name: row.name, company: row.company, phone: maskPhone(openPhone(row.phone, key)), product: row.product, consentSource: row.consent_source, consentAt: row.consent_at, createdAt: row.created_at };
}

export function listScripts(db) {
  return db.prepare('SELECT * FROM scripts ORDER BY product').all().map(publicScript);
}

export function saveScript(db, product, body) {
  if (!PRODUCTS.includes(product)) throw httpError(400, 'BAD_PRODUCT', '产品不在四条产品线里');
  const current = db.prepare('SELECT * FROM scripts WHERE product = ?').get(product);
  const next = {
    opening: textOr(body.opening, current.opening),
    discover: textOr(body.discover, current.discover),
    pitch: textOr(body.pitch, current.pitch),
    price: textOr(body.price, current.price),
    wechat_ask: textOr(body.wechatAsk, current.wechat_ask),
    wechat_yes: textOr(body.wechatYes, current.wechat_yes),
    reject_line: textOr(body.reject, current.reject_line),
    busy: textOr(body.busy, current.busy)
  };
  db.prepare(`UPDATE scripts SET opening=?, discover=?, pitch=?, price=?, wechat_ask=?, wechat_yes=?, reject_line=?, busy=?, updated_at=? WHERE product=?`)
    .run(next.opening, next.discover, next.pitch, next.price, next.wechat_ask, next.wechat_yes, next.reject_line, next.busy, new Date().toISOString(), product);
  return publicScript(db.prepare('SELECT * FROM scripts WHERE product = ?').get(product));
}

function publicScript(row) {
  return { product: row.product, opening: row.opening, discover: row.discover, pitch: row.pitch, price: row.price, wechatAsk: row.wechat_ask, wechatYes: row.wechat_yes, reject: row.reject_line, busy: row.busy, updatedAt: row.updated_at };
}

export function createTask(db, body, key) {
  prepareDatabase(db, key);
  if (!PRODUCTS.includes(body.product)) throw httpError(400, 'BAD_PRODUCT', '产品不在四条产品线里');
  if (!integrationById(body.provider || 'drill')) throw httpError(400, 'BAD_PROVIDER', '未知线路');
  const concurrency = Number(body.concurrency || 1);
  if (!Number.isInteger(concurrency) || concurrency < 1 || concurrency > 50) throw httpError(400, 'BAD_CONCURRENCY', '并发要在 1 到 50 之间');
  const id = randomUUID();
  const windowStart = body.windowStart || '09:00';
  const windowEnd = body.windowEnd || '20:00';
  db.prepare(`INSERT INTO tasks (id, name, product, provider, concurrency, window_start, window_end, status, note, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, 'draft', '', ?)`).run(id, String(body.name || '未命名任务').slice(0, 80), body.product, body.provider || 'drill', concurrency, windowStart, windowEnd, new Date().toISOString());
  const contacts = chooseContacts(db, body);
  const insert = db.prepare('INSERT INTO task_items (id, task_id, contact_id, status) VALUES (?, ?, ?, ?)');
  const seenPhones = new Set();
  let blocked = 0;
  let duplicates = 0;
  for (const contact of contacts) {
    const phone = openPhone(contact.phone, key);
    if (seenPhones.has(phone)) {
      duplicates += 1;
      insert.run(randomUUID(), id, contact.id, 'duplicate');
      continue;
    }
    seenPhones.add(phone);
    const suppressed = isSuppressed(db, phone, key);
    if (suppressed) blocked += 1;
    insert.run(randomUUID(), id, contact.id, suppressed ? 'suppressed' : 'pending');
  }
  const notes = [];
  if (blocked) notes.push(`创建时已排除拒呼号码 ${blocked} 个，未进入待呼。`);
  if (duplicates) notes.push(`同一任务里的重复号码 ${duplicates} 个已跳过。`);
  if (notes.length) db.prepare('UPDATE tasks SET note = ? WHERE id = ?').run(notes.join(''), id);
  return getTask(db, id);
}

export function recordTask(db, user, action, task) {
  audit(db, user, action, task?.name || '');
}

function chooseContacts(db, body) {
  if (Array.isArray(body.contactIds) && body.contactIds.length) {
    const rows = body.contactIds.map((id) => db.prepare('SELECT * FROM contacts WHERE id = ?').get(id)).filter(Boolean);
    if (rows.length !== body.contactIds.length) throw httpError(400, 'BAD_CONTACT', '有名单不存在');
    return rows;
  }
  return db.prepare('SELECT * FROM contacts WHERE product = ? ORDER BY created_at').all(body.product);
}

function isSuppressed(db, phone, key) {
  return Boolean(db.prepare('SELECT phone_hmac FROM suppressions WHERE phone_hmac = ?').get(phoneHmac(phone, key)));
}

export function suppressNumber(db, phone, reason, callId, key) {
  const now = new Date().toISOString();
  const hmac = phoneHmac(phone, key);
  const existing = db.prepare('SELECT phone_hmac FROM suppressions WHERE phone_hmac = ?').get(hmac);
  if (existing) {
    db.prepare('UPDATE suppressions SET reason = ?, source_call_id = ?, created_at = ?, phone = ? WHERE phone_hmac = ?').run(reason, callId || null, now, sealPhone(phone, key), hmac);
  } else {
    db.prepare('INSERT INTO suppressions (phone, phone_hmac, reason, source_call_id, created_at) VALUES (?, ?, ?, ?, ?)').run(sealPhone(phone, key), hmac, reason, callId || null, now);
  }
  db.prepare(`UPDATE task_items SET status = 'suppressed'
    WHERE status IN ('held', 'pending') AND contact_id IN (SELECT id FROM contacts WHERE phone_hmac = ?)`).run(hmac);
  audit(db, null, '拒呼', `${maskPhone(phone)} ${reason || ''}`.trim());
}

export function listSuppressions(db, key) {
  return db.prepare('SELECT * FROM suppressions ORDER BY created_at DESC').all().map((row) => ({
    phone: maskPhone(openPhone(row.phone, key)),
    reason: row.reason,
    createdAt: row.created_at
  }));
}

function releaseSuppressedPending(db, key, taskId) {
  const pending = db.prepare(`SELECT task_items.id AS item_id, contacts.phone AS phone
    FROM task_items JOIN contacts ON contacts.id = task_items.contact_id
    WHERE task_items.task_id = ? AND task_items.status = 'pending'`).all(taskId);
  let blocked = 0;
  for (const row of pending) {
    if (!isSuppressed(db, openPhone(row.phone, key), key)) continue;
    db.prepare(`UPDATE task_items SET status = 'suppressed' WHERE id = ?`).run(row.item_id);
    blocked += 1;
  }
  return blocked;
}

export function listTasks(db) {
  return db.prepare('SELECT * FROM tasks ORDER BY created_at DESC').all().map((row) => getTask(db, row.id));
}

function getTask(db, id) {
  const row = db.prepare('SELECT * FROM tasks WHERE id = ?').get(id);
  if (!row) return null;
  const items = db.prepare('SELECT status, COUNT(*) AS n FROM task_items WHERE task_id = ? GROUP BY status').all(id);
  return {
    id: row.id,
    name: row.name,
    product: row.product,
    provider: row.provider,
    concurrency: row.concurrency,
    windowStart: row.window_start,
    windowEnd: row.window_end,
    status: row.status,
    note: row.note,
    createdAt: row.created_at,
    items: Object.fromEntries(items.map((item) => [item.status, item.n]))
  };
}

export async function startTask(db, key, id, deps) {
  prepareDatabase(db, key);
  const row = db.prepare('SELECT * FROM tasks WHERE id = ?').get(id);
  if (!row) throw httpError(404, 'NOT_FOUND', '没有这个任务');
  if (row.status === 'done') throw httpError(409, 'TASK_DONE', '任务已经跑完');
  if (!inWindow(row.window_start, row.window_end)) {
    db.prepare(`UPDATE tasks SET status = 'scheduled', note = ? WHERE id = ?`).run(`当前不在外呼时段 ${row.window_start}-${row.window_end}（北京时间），没有拨号。`, id);
    return getTask(db, id);
  }
  const blockedNow = releaseSuppressedPending(db, key, id);
  const pending = db.prepare(`SELECT COUNT(*) AS n FROM task_items WHERE task_id = ? AND status = 'pending'`).get(id).n;
  if (!pending) {
    const suppressed = db.prepare(`SELECT COUNT(*) AS n FROM task_items WHERE task_id = ? AND status = 'suppressed'`).get(id).n;
    const note = suppressed ? `待呼号码都已在拒呼名单（${suppressed} 个），没有拨号。` : '没有待呼号码。';
    db.prepare(`UPDATE tasks SET status = 'done', note = ? WHERE id = ?`).run(note, id);
    return getTask(db, id);
  }
  if (row.provider === 'drill') {
    const ready = integrationRow(db, key, 'drill');
    if (!ready.enabled) throw httpError(409, 'DRILL_OFF', '本地演练线路未启用');
  }
  const note = blockedNow ? `启动前又排除拒呼号码 ${blockedNow} 个。` : (row.note || '');
  db.prepare(`UPDATE tasks SET status = 'running', note = ? WHERE id = ?`).run(note, id);
  if (row.provider === 'yunfu-saas-mcp') {
    const card = integrationRow(db, key, 'yunfu-saas-mcp');
    if (!deps.outboundLive || !card.enabled) {
      await runLocalDrill(db, key, row, deps);
      const why = !deps.outboundLive
        ? '真实拨号未开启（OUTBOUND_LIVE 不是 true）。已改走本地演练，没有调用云蝠写工具。'
        : '云蝠卡片未启用。已改走本地演练，没有调用云蝠写工具。';
      db.prepare(`UPDATE tasks SET note = ? WHERE id = ?`).run(why, id);
      return getTask(db, id);
    }
    await startYunfuSaas(db, key, row, deps);
    return getTask(db, id);
  }
  if (row.provider !== 'drill') {
    if (!deps.outboundLive) {
      const held = '真实拨号未开启（OUTBOUND_LIVE 不是 true）。号码已挂在任务上，没有向供应商发请求。';
      db.prepare(`UPDATE task_items SET status = 'held' WHERE task_id = ? AND status = 'pending'`).run(id);
      db.prepare(`UPDATE tasks SET status = 'paused', note = ? WHERE id = ?`).run(held, id);
      return getTask(db, id);
    }
    await dialLive(db, key, row, deps);
    db.prepare(`UPDATE tasks SET status = 'done', note = '已按已启用的线路提交。是否振铃以供应商话单为准。' WHERE id = ?`).run(id);
    return getTask(db, id);
  }
  await runLocalDrill(db, key, row, deps);
  return getTask(db, id);
}

async function runLocalDrill(db, key, row, deps) {
  const drill = integrationRow(db, key, 'drill');
  if (!drill.enabled) throw httpError(409, 'DRILL_OFF', '本地演练线路未启用');
  const turns = String(drill.fields.defaultTurns || '').split('|').map((item) => item.trim()).filter(Boolean);
  const script = engineScript(db.prepare('SELECT * FROM scripts WHERE product = ?').get(row.product));
  await runPool(db, key, row.id, row.concurrency, async (contact) => {
    if (deps.onDial) await deps.onDial(contact);
    if (isSuppressed(db, contact.phone, key)) {
      db.prepare(`UPDATE task_items SET status = 'suppressed' WHERE id = ?`).run(contact.item_id);
      return;
    }
    await runDrillCall(db, key, row, contact, script, turns);
  });
  const left = db.prepare(`SELECT COUNT(*) AS n FROM task_items WHERE task_id = ? AND status = 'pending'`).get(row.id).n;
  db.prepare(`UPDATE tasks SET status = ? WHERE id = ?`).run(left ? 'paused' : 'done', row.id);
}

async function startYunfuSaas(db, key, task, deps) {
  const cfg = integrationRow(db, key, 'yunfu-saas-mcp');
  const pending = db.prepare(`SELECT task_items.id AS item_id, contacts.phone AS phone FROM task_items JOIN contacts ON contacts.id = task_items.contact_id WHERE task_items.task_id = ? AND task_items.status = 'pending'`).all(task.id);
  const phones = [];
  for (const item of pending) {
    const phone = openPhone(item.phone, key);
    if (isSuppressed(db, phone, key)) {
      db.prepare(`UPDATE task_items SET status = 'suppressed' WHERE id = ?`).run(item.item_id);
      continue;
    }
    phones.push(phone);
  }
  const result = await launchSaasOutbound({
    live: true,
    enabled: cfg.enabled,
    mcpUrl: cfg.fields.mcpUrl,
    apiKey: cfg.secrets.apiKey,
    line: cfg.fields.lineId,
    extension: cfg.fields.extension,
    dialTimeId: cfg.fields.dialTimeId,
    name: task.name,
    phones,
    existingTaskId: task.provider_task_id || '',
    fetchImpl: deps.fetch
  });
  if (!result.started) {
    db.prepare(`UPDATE task_items SET status = 'held' WHERE task_id = ? AND status = 'pending'`).run(task.id);
    db.prepare(`UPDATE tasks SET status = 'paused', note = ? WHERE id = ?`).run(result.reason, task.id);
    return;
  }
  db.prepare(`UPDATE tasks SET provider_task_id = ?, status = 'running', note = ? WHERE id = ?`).run(result.taskId, '已提交云蝠。话单靠轮询同步，任务先保持进行中。', task.id);
  db.prepare(`UPDATE task_items SET status = 'submitted' WHERE task_id = ? AND status = 'pending'`).run(task.id);
}

async function dialLive(db, key, task, deps) {
  const cfg = integrationRow(db, key, task.provider);
  if (!cfg.enabled) throw httpError(409, 'PROVIDER_OFF', '这条线路没有在平台接入里启用');
  await runPool(db, key, task.id, task.concurrency, async (contact) => {
    if (isSuppressed(db, contact.phone, key)) {
      db.prepare(`UPDATE task_items SET status = 'suppressed' WHERE id = ?`).run(contact.item_id);
      return;
    }
    const summary = await submitOne(task.provider, cfg, contact, deps);
    const callId = randomUUID();
    db.prepare(`INSERT INTO calls (id, task_id, contact_id, name, company, phone, phone_hmac, product, provider, status, grade, grade_reason, transcript_json, recommend_wecom, real_call, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'submitted', NULL, ?, '[]', 0, 1, ?)`).run(
      callId, task.id, contact.id, contact.name, contact.company, sealPhone(contact.phone, key), phoneHmac(contact.phone, key), task.product, task.provider,
      summary, new Date().toISOString()
    );
    db.prepare(`UPDATE task_items SET status = 'submitted' WHERE id = ?`).run(contact.item_id);
  });
}

async function runPool(db, key, taskId, concurrency, dial) {
  const workers = Math.max(1, Math.min(50, Number(concurrency) || 1));
  await Promise.all(Array.from({ length: workers }, async () => {
    while (true) {
      const fresh = db.prepare('SELECT status FROM tasks WHERE id = ?').get(taskId);
      if (!fresh || fresh.status === 'paused') return;
      const next = db.prepare(`SELECT task_items.id AS item_id, contacts.* FROM task_items JOIN contacts ON contacts.id = task_items.contact_id
        WHERE task_items.task_id = ? AND task_items.status = 'pending' ORDER BY task_items.rowid LIMIT 1`).get(taskId);
      if (!next) return;
      if (!claimItem(db, key, next.item_id)) {
        const status = db.prepare('SELECT status FROM task_items WHERE id = ?').get(next.item_id)?.status;
        if (status === 'pending') await new Promise((resolve) => setTimeout(resolve, 5));
        continue;
      }
      const phone = openPhone(next.phone, key);
      if (isSuppressed(db, phone, key)) {
        db.prepare(`UPDATE task_items SET status = 'suppressed' WHERE id = ?`).run(next.item_id);
        continue;
      }
      await dial({ ...next, phone });
    }
  }));
}

function claimItem(db, key, itemId) {
  const row = db.prepare(`SELECT contacts.phone AS phone FROM task_items JOIN contacts ON contacts.id = task_items.contact_id WHERE task_items.id = ?`).get(itemId);
  if (!row) return false;
  const phone = openPhone(row.phone, key);
  const hmac = phoneHmac(phone, key);
  const sameNumberDialing = db.prepare(`SELECT task_items.id FROM task_items JOIN contacts ON contacts.id = task_items.contact_id
    WHERE contacts.phone_hmac = ? AND task_items.status = 'dialing' AND task_items.id != ?`).get(hmac, itemId);
  if (sameNumberDialing) return false;
  if (isSuppressed(db, phone, key)) {
    db.prepare(`UPDATE task_items SET status = 'suppressed' WHERE id = ? AND status = 'pending'`).run(itemId);
    return false;
  }
  const result = db.prepare(`UPDATE task_items SET status = 'dialing' WHERE id = ? AND status = 'pending'`).run(itemId);
  return result.changes === 1;
}

export function phoneIsSuppressed(db, phone, key) {
  prepareDatabase(db, key);
  return isSuppressed(db, phone, key);
}

/** 云蝠话单、同步、FreeSWITCH、阿里云和模拟线路共用这一处写入拒呼。 */
export function persistCallOutcome(db, input, key) {
  prepareDatabase(db, key);
  const phone = nationalMobile(input.phone);
  const recordingUrl = input.recordingUrl && /^https?:\/\//i.test(input.recordingUrl) ? input.recordingUrl : null;
  const hmac = phoneHmac(phone, key);
  const existing = input.providerCallId
    ? db.prepare('SELECT * FROM calls WHERE provider = ? AND provider_call_id = ?').get(input.provider || '', input.providerCallId)
    : input.callId
      ? db.prepare('SELECT * FROM calls WHERE id = ?').get(input.callId)
      : db.prepare('SELECT * FROM calls WHERE phone_hmac = ? ORDER BY created_at DESC LIMIT 1').get(hmac);
  let id = existing?.id;
  if (existing) {
    db.prepare(`UPDATE calls SET grade = ?, grade_reason = ?, recording_url = ?, provider = ?, transcript_json = ? WHERE id = ?`).run(
      input.grade || existing.grade,
      input.grade ? (input.reason || existing.grade_reason || '') : (existing.grade_reason || ''),
      recordingUrl || existing.recording_url || null,
      input.provider || existing.provider,
      input.transcript ? JSON.stringify(input.transcript) : existing.transcript_json,
      existing.id
    );
    if (!existing.phone_hmac) db.prepare('UPDATE calls SET phone = ?, phone_hmac = ? WHERE id = ?').run(sealPhone(phone, key), hmac, existing.id);
    if (input.providerCallId) {
      db.prepare(`UPDATE calls SET provider_task_id = ?, provider_call_id = ?, provider_intention = ?, synced_at = ? WHERE id = ?`).run(
        input.providerTaskId || existing.provider_task_id || null,
        input.providerCallId,
        input.providerIntention || existing.provider_intention || null,
        new Date().toISOString(),
        existing.id
      );
    }
  } else {
    id = randomUUID();
    db.prepare(`INSERT INTO calls (id, task_id, contact_id, name, company, phone, phone_hmac, product, provider, status, grade, grade_reason, transcript_json, recommend_wecom, real_call, recording_url, provider_task_id, provider_call_id, provider_intention, synced_at, created_at)
      VALUES (?, ?, NULL, ?, '', ?, ?, ?, ?, 'completed', ?, ?, ?, 0, ?, ?, ?, ?, ?, ?, ?)`).run(
      id,
      input.taskId || null,
      String(input.name || '').slice(0, 40),
      sealPhone(phone, key),
      hmac,
      input.product || '票务系统',
      input.provider || 'provider',
      input.grade || null,
      input.reason || '',
      JSON.stringify(input.transcript || []),
      input.provider === 'drill' || input.provider === 'mock' ? 0 : 1,
      recordingUrl,
      input.providerTaskId || null,
      input.providerCallId || null,
      input.providerIntention || null,
      input.providerCallId ? new Date().toISOString() : null,
      new Date().toISOString()
    );
  }
  if (input.grade === 'D') suppressNumber(db, phone, input.reason || '拒呼', id, key);
  return id;
}

async function submitOne(provider, cfg, contact, deps) {
  if (provider === 'yunfu') {
    const requestId = randomUUID();
    const placed = await dialYunfu({
      baseUrl: cfg.fields.baseUrl,
      apiKey: cfg.secrets.apiKey,
      channelId: cfg.fields.channelId,
      toE164: toE164(contact.phone),
      businessId: contact.item_id,
      requestId,
      idempotencyKey: `dial-${requestId}`,
      fetchImpl: deps.fetch
    });
    return `云蝠已受理 ${placed.call.id}，状态 ${placed.call.status}`;
  }
  if (provider === 'yunfu-task') {
    await importTaskNumber({
      baseUrl: cfg.fields.baseUrl,
      authorization: cfg.secrets.authorization,
      userId: cfg.fields.userId,
      taskId: cfg.fields.taskId,
      phone: contact.phone,
      extra: contact.item_id,
      fetchImpl: deps.fetch
    });
    return '已导入云蝠任务，等待对方拨打';
  }
  if (provider === 'freeswitch') {
    const originated = await originateCall({
      host: cfg.fields.host,
      port: cfg.fields.port || 8021,
      password: cfg.secrets.password,
      gateway: cfg.fields.gateway,
      callerId: cfg.fields.callerId || '',
      socketTarget: ''
    }, contact.phone);
    if (!originated.ok) throw httpError(502, 'ESL_ORIGINATE', originated.cause || 'FreeSWITCH 未接受呼叫');
    return `FreeSWITCH 已接受，通道 ${originated.channelUuid}`;
  }
  if (provider === 'aliyun') {
    if (!cfg.fields.scriptId) throw httpError(400, 'NOT_CONFIGURED', '阿里云还缺场景 ID，没有创建任务');
    const business = buildCreateCampaignParams({
      instanceId: cfg.fields.instanceId,
      name: `趣获客-${contact.item_id.slice(0, 8)}`,
      scriptId: cfg.fields.scriptId,
      callerId: cfg.fields.callerId,
      startTime: Date.now(),
      endTime: Date.now() + 3600_000,
      phone: contact.phone,
      referenceId: contact.item_id
    });
    const signed = { ...business, AccessKeyId: cfg.fields.accessKeyId, Action: 'CreateCampaign', Version: '2025-11-11', Format: 'JSON', SignatureMethod: 'HMAC-SHA1', SignatureVersion: '1.0', SignatureNonce: randomUUID(), Timestamp: new Date().toISOString().replace(/\.\d{3}Z$/, 'Z'), RegionId: cfg.fields.regionId };
    signed.Signature = signRpc(signed, cfg.secrets.accessKeySecret);
    const res = await deps.fetch(`https://outboundbot.${cfg.fields.regionId}.aliyuncs.com/`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams(signed).toString(),
      signal: AbortSignal.timeout(8000)
    });
    const json = await res.json().catch(() => ({}));
    if (!res.ok || json.Success === false) throw httpError(502, 'PROVIDER_REJECTED', json.Message || `阿里云返回 HTTP ${res.status}`);
    return `阿里云已创建任务 ${json.Data || ''}`.trim();
  }
  throw httpError(400, 'BAD_PROVIDER', '这条线路不能直接拨号');
}

async function runDrillCall(db, key, task, contact, script, turns) {
  const session = createMockSession(turns.length);
  const result = await runMediaConversation({
    product: task.product,
    session,
    asr: createScriptAsr(turns),
    tts: createMockTts(),
    script
  });
  const callId = randomUUID();
  db.prepare(`INSERT INTO calls (id, task_id, contact_id, name, company, phone, phone_hmac, product, provider, status, grade, grade_reason, transcript_json, recommend_wecom, real_call, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'drill', 'completed', ?, ?, ?, ?, 0, ?)`).run(
    callId, task.id, contact.id, contact.name, contact.company, sealPhone(contact.phone, key), phoneHmac(contact.phone, key), task.product,
    result.grade, result.reason, JSON.stringify(result.transcript), result.recommendWecom ? 1 : 0, new Date().toISOString()
  );
  db.prepare(`UPDATE task_items SET status = 'done' WHERE id = ?`).run(contact.item_id);
  if (result.grade === 'D') suppressNumber(db, contact.phone, result.suppression?.reason || result.reason || '明确拒绝', callId, key);
  if (result.grade === 'A' || result.grade === 'B') createLeadFromCall(db, key, { id: callId, ...contact, product: task.product, grade: result.grade });
}

function createLeadFromCall(db, key, call) {
  const leadId = randomUUID();
  const sku = db.prepare('SELECT * FROM skus WHERE grade = ? ORDER BY price_yuan DESC LIMIT 1').get(call.grade);
  db.prepare(`INSERT INTO leads (id, call_id, contact_id, name, company, phone, phone_hmac, product, grade, stage, price_yuan, sku_id, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, '新线索', ?, ?, ?)`).run(leadId, call.id, call.contact_id || call.id, call.name, call.company, sealPhone(call.phone, key), phoneHmac(call.phone, key), call.product, call.grade, sku ? sku.price_yuan : null, sku ? sku.id : null, new Date().toISOString());
  const wecom = db.prepare('SELECT enabled, fields_json, secrets_blob FROM integrations WHERE id = ?').get('wecom');
  const configured = wecom && wecom.enabled && JSON.parse(wecom.fields_json || '{}').webhookUrl;
  db.prepare('INSERT INTO wecom_queue (id, lead_id, status, detail, created_at) VALUES (?, ?, ?, ?, ?)').run(
    randomUUID(), leadId, configured ? 'queued' : 'queued_unconfigured', configured ? '等待发送' : '企业微信通道未配置，链接未发送', new Date().toISOString()
  );
  const threadId = randomUUID();
  const now = new Date().toISOString();
  db.prepare('INSERT INTO threads (id, lead_id, name, product, grade, updated_at) VALUES (?, ?, ?, ?, ?, ?)').run(threadId, leadId, call.name || '客户', call.product, call.grade, now);
  db.prepare('INSERT INTO messages (id, thread_id, role, body, created_at) VALUES (?, ?, ?, ?, ?)').run(randomUUID(), threadId, 'ai', `您好，我是趣买票的顾问。刚才的${call.product}沟通已记录，等级 ${call.grade}。大模型未调用，这是规则欢迎语。`, now);
}

export async function pauseTask(db, key, id, deps = {}) {
  const row = db.prepare('SELECT * FROM tasks WHERE id = ?').get(id);
  if (!row) throw httpError(404, 'NOT_FOUND', '没有这个任务');
  if (row.status === 'done') throw httpError(409, 'TASK_DONE', '已完成的任务不能暂停');
  if (row.provider === 'yunfu-saas-mcp' && deps.outboundLive && row.provider_task_id) {
    const cfg = integrationRow(db, key, 'yunfu-saas-mcp');
    if (cfg.enabled && cfg.secrets.apiKey) {
      try {
        await stopTask({ live: true, mcpUrl: cfg.fields.mcpUrl, apiKey: cfg.secrets.apiKey, taskId: row.provider_task_id, fetchImpl: deps.fetch });
      } catch (err) {
        if (err.code === 'KEY_INVALID') rememberTest(db, 'yunfu-saas-mcp', '密钥失效', '云蝠密钥失效');
        else throw httpError(502, err.code || 'PROVIDER_ERROR', safeProviderMessage(err.message, cfg.secrets.apiKey));
      }
    }
  }
  db.prepare(`UPDATE tasks SET status = 'paused', note = '已暂停，没有新的拨号。' WHERE id = ?`).run(id);
  return getTask(db, id);
}

function safeProviderMessage(message, apiKey) {
  return String(message || '云蝠请求失败').split(String(apiKey || '')).join('[redacted]').slice(0, 300);
}

export function listCalls(db, key, user) {
  const rows = user?.role === 'agent'
    ? db.prepare(`SELECT DISTINCT calls.* FROM calls
        WHERE calls.id IN (SELECT call_id FROM leads WHERE assignee_id = ? AND call_id IS NOT NULL)
           OR calls.contact_id IN (SELECT contact_id FROM leads WHERE assignee_id = ? AND contact_id IS NOT NULL)
        ORDER BY calls.created_at DESC`).all(user.id, user.id)
    : db.prepare('SELECT * FROM calls ORDER BY created_at DESC').all();
  return rows.map((row) => publicCallRow(row, key));
}

export function getCall(db, id, key, user) {
  const row = db.prepare('SELECT * FROM calls WHERE id = ?').get(id);
  if (!row) throw httpError(404, 'NOT_FOUND', '没有这通通话');
  if (user?.role === 'agent' && !listCalls(db, key, user).some((item) => item.id === id)) throw httpError(404, 'NOT_FOUND', '没有这通通话');
  return { ...publicCallRow(row, key), transcript: JSON.parse(row.transcript_json || '[]') };
}

function publicCallRow(row, key) {
  return {
    id: row.id, taskId: row.task_id, name: row.name, company: row.company, phone: maskPhone(openPhone(row.phone, key)), product: row.product,
    provider: row.provider, status: row.status, grade: row.grade, gradeReason: row.grade_reason,
    recommendWecom: Boolean(row.recommend_wecom), realCall: Boolean(row.real_call), recordingUrl: safeRecordingUrl(row.recording_url), createdAt: row.created_at
  };
}

function safeRecordingUrl(url) {
  if (!url || !/^https?:\/\//i.test(url)) return '';
  return url;
}

export function listLeads(db, key, user) {
  const rows = user?.role === 'agent'
    ? db.prepare('SELECT * FROM leads WHERE assignee_id = ? ORDER BY created_at DESC').all(user.id)
    : db.prepare('SELECT * FROM leads ORDER BY created_at DESC').all();
  return rows.map((row) => publicLead(db, row, key));
}

export function setLeadStage(db, id, stage, key, user) {
  const allowed = ['新线索', '已加微', '需求确认', '方案报价', '赢单'];
  if (!allowed.includes(stage)) throw httpError(400, 'BAD_STAGE', '阶段不正确');
  const row = ownedLead(db, id, user);
  db.prepare('UPDATE leads SET stage = ? WHERE id = ?').run(stage, id);
  return publicLead(db, db.prepare('SELECT * FROM leads WHERE id = ?').get(id), key);
}

export function assignLead(db, id, assigneeId, key) {
  const row = db.prepare('SELECT * FROM leads WHERE id = ?').get(id);
  if (!row) throw httpError(404, 'NOT_FOUND', '没有这条线索');
  if (assigneeId) {
    const assignee = db.prepare(`SELECT id FROM users WHERE id = ? AND role = 'agent' AND status = '启用'`).get(assigneeId);
    if (!assignee) throw httpError(400, 'BAD_ASSIGNEE', '只能分配给启用中的坐席');
  }
  db.prepare('UPDATE leads SET assignee_id = ? WHERE id = ?').run(assigneeId || null, id);
  return publicLead(db, db.prepare('SELECT * FROM leads WHERE id = ?').get(id), key);
}

export function setLeadNote(db, id, note, key, user) {
  const row = ownedLead(db, id, user);
  db.prepare('UPDATE leads SET note = ? WHERE id = ?').run(String(note || '').slice(0, 500), row.id);
  return publicLead(db, db.prepare('SELECT * FROM leads WHERE id = ?').get(id), key);
}

function ownedLead(db, id, user) {
  const row = db.prepare('SELECT * FROM leads WHERE id = ?').get(id);
  if (!row) throw httpError(404, 'NOT_FOUND', '没有这条线索');
  if (user?.role === 'agent' && row.assignee_id !== user.id) throw httpError(404, 'NOT_FOUND', '没有这条线索');
  return row;
}

function publicLead(db, row, key) {
  const assignee = row.assignee_id ? db.prepare('SELECT display_name, username FROM users WHERE id = ?').get(row.assignee_id) : null;
  return {
    id: row.id, name: row.name, company: row.company, phone: maskPhone(openPhone(row.phone, key)), product: row.product,
    grade: row.grade, stage: row.stage, priceYuan: row.price_yuan, skuId: row.sku_id, createdAt: row.created_at,
    assigneeId: row.assignee_id || '', assigneeName: assignee ? (assignee.display_name || assignee.username) : '', note: row.note || ''
  };
}

export function listWecom(db, key) {
  return db.prepare(`SELECT wecom_queue.*, leads.name AS name, leads.product AS product, leads.grade AS grade, leads.phone AS phone
    FROM wecom_queue JOIN leads ON leads.id = wecom_queue.lead_id ORDER BY wecom_queue.created_at DESC`).all().map((row) => ({
    id: row.id, leadId: row.lead_id, name: row.name, product: row.product, grade: row.grade, phone: maskPhone(openPhone(row.phone, key)), status: row.status, detail: row.detail, createdAt: row.created_at
  }));
}

export async function processWecom(db, key, deps) {
  const row = integrationRow(db, key, 'wecom');
  if (!row.enabled || !row.fields.webhookUrl) {
    return { sent: 0, pending: db.prepare(`SELECT COUNT(*) AS n FROM wecom_queue WHERE status = 'queued_unconfigured'`).get().n, message: '企业微信未配置，队列继续等待，没有发送。' };
  }
  const items = db.prepare(`SELECT wecom_queue.id, leads.name, leads.phone, leads.product FROM wecom_queue JOIN leads ON leads.id = wecom_queue.lead_id WHERE wecom_queue.status = 'queued'`).all().map((item) => ({ ...item, phone: openPhone(item.phone, key) }));
  let sent = 0;
  for (const item of items) {
    const res = await deps.fetch(row.fields.webhookUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...(row.secrets.secret ? { Authorization: `Bearer ${row.secrets.secret}` } : {}) },
      body: JSON.stringify({ name: item.name, phone: item.phone, product: item.product, link: row.fields.linkTemplate || '' }),
      signal: AbortSignal.timeout(5000)
    });
    if (!res.ok) {
      db.prepare(`UPDATE wecom_queue SET status = 'failed', detail = ? WHERE id = ?`).run(`发送失败 HTTP ${res.status}`, item.id);
      continue;
    }
    db.prepare(`UPDATE wecom_queue SET status = 'sent', detail = '已交给配置的发送地址' WHERE id = ?`).run(item.id);
    sent += 1;
  }
  return { sent, pending: 0, message: sent ? `已提交 ${sent} 条。` : '没有待发送的队列。' };
}

export function listThreads(db) {
  return db.prepare('SELECT * FROM threads ORDER BY updated_at DESC').all().map((row) => ({ ...row, handoff: Boolean(row.handoff) }));
}

export function handoffThread(db, id) {
  const thread = db.prepare('SELECT * FROM threads WHERE id = ?').get(id);
  if (!thread) throw httpError(404, 'NOT_FOUND', '没有这个会话');
  const now = new Date().toISOString();
  db.prepare('UPDATE threads SET handoff = 1, updated_at = ? WHERE id = ?').run(now, id);
  db.prepare('INSERT INTO messages (id, thread_id, role, body, created_at) VALUES (?, ?, ?, ?, ?)').run(randomUUID(), id, 'system', '已转人工，AI 暂停自动回复。', now);
  return getThread(db, id);
}

export function getThread(db, id) {
  const thread = db.prepare('SELECT * FROM threads WHERE id = ?').get(id);
  if (!thread) throw httpError(404, 'NOT_FOUND', '没有这个会话');
  const messages = db.prepare('SELECT role, body, created_at FROM messages WHERE thread_id = ? ORDER BY created_at').all(id);
  return { ...thread, handoff: Boolean(thread.handoff), messages };
}

export function postThreadMessage(db, key, id, text) {
  const thread = db.prepare('SELECT * FROM threads WHERE id = ?').get(id);
  if (!thread) throw httpError(404, 'NOT_FOUND', '没有这个会话');
  const body = String(text || '').trim();
  if (!body) throw httpError(400, 'EMPTY', '消息是空的');
  const now = new Date().toISOString();
  db.prepare('INSERT INTO messages (id, thread_id, role, body, created_at) VALUES (?, ?, ?, ?, ?)').run(randomUUID(), id, 'customer', body, now);
  if (thread.handoff) {
    db.prepare('INSERT INTO messages (id, thread_id, role, body, created_at) VALUES (?, ?, ?, ?, ?)').run(randomUUID(), id, 'system', '人工接待中，AI 未自动回复。', new Date().toISOString());
    db.prepare('UPDATE threads SET updated_at = ? WHERE id = ?').run(new Date().toISOString(), id);
    return getThread(db, id);
  }
  const llm = integrationRow(db, key, 'llm');
  const llmReady = llm.enabled && llm.fields.baseUrl && llm.secrets.apiKey;
  const reply = ruleReply(body, thread.product, llmReady);
  db.prepare('INSERT INTO messages (id, thread_id, role, body, created_at) VALUES (?, ?, ?, ?, ?)').run(randomUUID(), id, 'ai', reply, new Date().toISOString());
  db.prepare('UPDATE threads SET updated_at = ? WHERE id = ?').run(new Date().toISOString(), id);
  return getThread(db, id);
}

function ruleReply(text, product, llmReady) {
  const prefix = llmReady ? '大模型已配置，但没有打开调用，避免产生费用。' : '大模型未配置。';
  if (/多少钱|价格|报价/.test(text)) return `${prefix} ${product}按规模和模块说明，电话里不报固定价格。`;
  if (/微信/.test(text)) return `${prefix} 获客链接还在队列里，通道未配置就不会发出。`;
  if (/不需要|别打/.test(text)) return `${prefix} 已记下拒绝，不会再安排触达。`;
  return `${prefix} 已记录您关于${product}的这句话，顾问可以稍后接手。`;
}

export function listSkus(db) { return db.prepare('SELECT * FROM skus').all(); }
export function listAgents(db) { return db.prepare('SELECT * FROM agents').all(); }

export function saveSku(db, body) {
  const price = Number(body.priceYuan);
  if (!body.name || !['A', 'B', 'C'].includes(body.grade) || !Number.isFinite(price) || price < 0) throw httpError(400, 'BAD_SKU', '线索商品需要名称、等级和价格');
  const id = randomUUID();
  db.prepare('INSERT INTO skus (id, name, grade, price_yuan, rule) VALUES (?, ?, ?, ?, ?)').run(id, String(body.name).slice(0, 40), body.grade, Math.round(price), String(body.rule || ''));
  return db.prepare('SELECT * FROM skus WHERE id = ?').get(id);
}

export function saveAgent(db, body) {
  const rate = Number(body.ratePercent);
  if (!body.name || !Number.isInteger(rate) || rate < 0 || rate > 100) throw httpError(400, 'BAD_AGENT', '代理需要名称和 0 到 100 的分佣比例');
  const id = randomUUID();
  db.prepare('INSERT INTO agents (id, name, rate_percent, status) VALUES (?, ?, ?, ?)').run(id, String(body.name).slice(0, 40), rate, '启用');
  return db.prepare('SELECT * FROM agents WHERE id = ?').get(id);
}

export function dashboard(db, user) {
  if (user?.role === 'agent') {
    const leads = db.prepare('SELECT COUNT(*) AS n FROM leads WHERE assignee_id = ?').get(user.id).n;
    const calls = db.prepare(`SELECT COUNT(DISTINCT calls.id) AS n FROM calls
      WHERE calls.id IN (SELECT call_id FROM leads WHERE assignee_id = ? AND call_id IS NOT NULL)
         OR calls.contact_id IN (SELECT contact_id FROM leads WHERE assignee_id = ? AND contact_id IS NOT NULL)`).get(user.id, user.id).n;
    return { contacts: 0, tasks: 0, calls, connected: 0, gradeA: 0, gradeB: 0, gradeC: 0, gradeD: 0, leads, wecomWaiting: 0, wecomSent: 0, realCalls: 0 };
  }
  const count = (sql) => db.prepare(sql).get().n;
  const grades = db.prepare(`SELECT grade, COUNT(*) AS n FROM calls WHERE grade IS NOT NULL GROUP BY grade`).all();
  const byGrade = Object.fromEntries(grades.map((row) => [row.grade, row.n]));
  return {
    contacts: count('SELECT COUNT(*) AS n FROM contacts'),
    tasks: count('SELECT COUNT(*) AS n FROM tasks'),
    calls: count('SELECT COUNT(*) AS n FROM calls'),
    connected: count(`SELECT COUNT(*) AS n FROM calls WHERE status = 'completed'`),
    gradeA: byGrade.A || 0,
    gradeB: byGrade.B || 0,
    gradeC: byGrade.C || 0,
    gradeD: byGrade.D || 0,
    leads: count('SELECT COUNT(*) AS n FROM leads'),
    wecomWaiting: count(`SELECT COUNT(*) AS n FROM wecom_queue WHERE status LIKE 'queued%'`),
    wecomSent: count(`SELECT COUNT(*) AS n FROM wecom_queue WHERE status = 'sent'`),
    realCalls: count('SELECT COUNT(*) AS n FROM calls WHERE real_call = 1'),
    keyWarning: saasKeyWarning(db)
  };
}

function beijingDay(date = new Date()) {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit' }).format(date);
}

function parseKeyExpiry(raw) {
  const text = String(raw || '').trim();
  if (!text) return { empty: true };
  const match = text.match(/^(\d{4})([-/])(\d{1,2})\2(\d{1,2})(?:[ T](\d{1,2}):(\d{2})(?::(\d{2}))?)?$/);
  if (!match) return { invalid: text };
  const year = Number(match[1]);
  const month = Number(match[3]);
  const day = Number(match[4]);
  const hour = match[5] == null ? null : Number(match[5]);
  const minute = match[6] == null ? null : Number(match[6]);
  const second = match[7] == null ? null : Number(match[7]);
  const dim = new Date(Date.UTC(year, month, 0)).getUTCDate();
  if (month < 1 || month > 12 || day < 1 || day > dim) return { invalid: text };
  if (hour != null && (hour > 23 || minute > 59 || (second != null && second > 59))) return { invalid: text };
  return { iso: `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}` };
}

function saasKeyWarning(db) {
  const row = db.prepare(`SELECT fields_json FROM integrations WHERE id = 'yunfu-saas-mcp'`).get();
  if (!row) return '';
  let fields = {};
  try { fields = JSON.parse(row.fields_json || '{}'); } catch { return ''; }
  const parsed = parseKeyExpiry(fields.keyExpiresAt);
  if (parsed.empty) return '';
  if (parsed.invalid) return `云蝠密钥到期日「${String(parsed.invalid).slice(0, 40)}」无法识别，请写成 2026-06-01 或 2026/06/01。页面不显示密钥。`;
  const today = beijingDay();
  if (parsed.iso === today) return '云蝠接口密钥今天到期，请尽快更换。页面不显示密钥。';
  if (parsed.iso < today) return '云蝠接口密钥已过期，请在平台接入里更换。页面不显示密钥。';
  const days = Math.round((Date.parse(`${parsed.iso}T00:00:00+08:00`) - Date.parse(`${today}T00:00:00+08:00`)) / 86400000);
  if (days === 1) return '云蝠接口密钥明天到期，请尽快更换。页面不显示密钥。';
  if (days <= 7) return `云蝠接口密钥还剩 ${days} 天，请提前更换。页面不显示密钥。`;
  return '';
}

export async function loadSaasOptions(db, key, id, deps) {
  if (id !== 'yunfu-saas-mcp') throw httpError(404, 'NOT_FOUND', '这项接入不能从云蝠读取线路');
  const cfg = integrationRow(db, key, 'yunfu-saas-mcp');
  if (!cfg.secrets.apiKey) throw httpError(400, 'NOT_CONFIGURED', '还没有接口密钥');
  try {
    const payload = await readInitData({ mcpUrl: cfg.fields.mcpUrl, apiKey: cfg.secrets.apiKey, fetchImpl: deps.fetch });
    return initOptions(payload);
  } catch (err) {
    if (err.code === 'KEY_INVALID') {
      rememberTest(db, 'yunfu-saas-mcp', '密钥失效', '云蝠密钥失效');
      throw httpError(401, 'KEY_INVALID', '云蝠密钥失效');
    }
    throw httpError(502, err.code || 'PROVIDER_ERROR', safeProviderMessage(err.message, cfg.secrets.apiKey));
  }
}

export async function syncSaasCalls(db, key, deps) {
  prepareDatabase(db, key);
  const cfg = integrationRow(db, key, 'yunfu-saas-mcp');
  if (!cfg.enabled || cfg.lastTestStatus === '密钥失效') return { skipped: true };
  const poll = Math.min(300, Math.max(30, Number(cfg.fields.pollSeconds) || 60));
  const last = db.prepare(`SELECT v FROM app_meta WHERE k = 'saas_polled_at'`).get();
  if (!deps.force && last && Date.now() - Date.parse(last.v) < poll * 1000) return { skipped: true };
  const tasks = db.prepare(`SELECT * FROM tasks WHERE provider = 'yunfu-saas-mcp' AND status = 'running' AND provider_task_id IS NOT NULL AND provider_task_id != ''`).all();
  if (!tasks.length) return { added: 0 };
  const end = beijingStamp(new Date());
  const start = beijingStamp(new Date(Date.now() - 10 * 60 * 1000));
  let added = 0;
  try {
    for (const task of tasks) {
      let page = 1;
      while (page <= 20) {
        const payload = await listRecords({
          mcpUrl: cfg.fields.mcpUrl,
          apiKey: cfg.secrets.apiKey,
          fetchImpl: deps.fetch,
          args: { task_id: task.provider_task_id, page, page_size: 100, start_at: start, end_at: end }
        });
        const rows = extractRecords(payload);
        for (const record of rows) {
          const callKey = recordIdentity(record);
          if (!callKey) continue;
          const dup = db.prepare(`SELECT id FROM calls WHERE provider = 'yunfu-saas-mcp' AND provider_call_id = ?`).get(callKey);
          if (dup) continue;
          let phone = '';
          try { phone = nationalMobile(record.callee || record.phone || ''); } catch { phone = ''; }
          if (!phone) continue;
          const mapped = mapIntention(record.intention_tag || record.tag, record.intention_label || '', cfg.fields.intentionMap);
          const id = persistCallOutcome(db, {
            phone,
            provider: 'yunfu-saas-mcp',
            providerCallId: callKey,
            providerTaskId: task.provider_task_id,
            providerIntention: mapped.raw,
            taskId: task.id,
            product: task.product,
            grade: mapped.grade,
            reason: mapped.reason,
            transcript: [],
            recordingUrl: record.call_link || ''
          }, key);
          db.prepare(`UPDATE calls SET task_id = ?, provider_task_id = ?, provider_call_id = ?, provider_intention = ?, synced_at = ? WHERE id = ?`)
            .run(task.id, task.provider_task_id, callKey, mapped.raw, new Date().toISOString(), id);
          added += 1;
        }
        if (rows.length < 100) break;
        page += 1;
      }
    }
  } catch (err) {
    if (err.code === 'KEY_INVALID') {
      rememberTest(db, 'yunfu-saas-mcp', '密钥失效', '云蝠密钥失效');
      return { stopped: true, added };
    }
    throw err;
  }
  db.prepare(`INSERT INTO app_meta (k, v) VALUES ('saas_polled_at', ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v`).run(new Date().toISOString());
  return { added };
}

function beijingStamp(date) {
  const shifted = new Date(date.getTime() + 8 * 3600 * 1000);
  return shifted.toISOString().slice(0, 19).replace('T', ' ');
}

export function campaignPreview(config) {
  return buildCreateCampaignParams(config);
}

function engineScript(row) {
  if (!row) return null;
  return { open: row.opening, discover: row.discover, pitch: row.pitch, price: row.price, wechatAsk: row.wechat_ask, wechatYes: row.wechat_yes, reject: row.reject_line, busy: row.busy };
}

function textOr(value, fallback) {
  const text = value === undefined || value === null ? '' : String(value).trim();
  return text || fallback;
}

export function inWindow(start, end, date = new Date()) {
  const parts = new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Shanghai', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(date);
  const cur = `${parts.find((p) => p.type === 'hour').value}:${parts.find((p) => p.type === 'minute').value}`;
  return cur >= start && cur <= end;
}

function ensureCol(db, table, name, definition) {
  const cols = db.prepare(`PRAGMA table_info(${table})`).all();
  if (!cols.some((col) => col.name === name)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${definition}`);
}

/** 明文手机号迁成密文，并按手机号（不是产品）去重。可重复执行。 */
export function prepareDatabase(db, key, options = {}) {
  db.exec('PRAGMA secure_delete = ON');
  db.exec(`CREATE TABLE IF NOT EXISTS app_meta (k TEXT PRIMARY KEY, v TEXT NOT NULL)`);
  ensureCol(db, 'contacts', 'phone_hmac', 'phone_hmac TEXT');
  ensureCol(db, 'calls', 'phone_hmac', 'phone_hmac TEXT');
  ensureCol(db, 'leads', 'phone_hmac', 'phone_hmac TEXT');
  ensureCol(db, 'suppressions', 'phone_hmac', 'phone_hmac TEXT');
  const guard = assertEncryptionKey(db, key, options);
  let rewrote = guard.reencrypted ? 1 : 0;
  rewrote += migrateStoredPhones(db, key, 'contacts', true);
  rewrote += migrateStoredPhones(db, key, 'calls', false);
  rewrote += migrateStoredPhones(db, key, 'leads', false);
  rewrote += migrateSuppressions(db, key);
  db.exec('CREATE UNIQUE INDEX IF NOT EXISTS contacts_phone_hmac ON contacts(phone_hmac)');
  backfillSuppressions(db, key);
  const vacuumed = db.prepare(`SELECT v FROM app_meta WHERE k = 'freelist_vacuum'`).get();
  if (rewrote || !vacuumed) scrubFreedPages(db);
  return { reencrypted: guard.reencrypted };
}

function scrubFreedPages(db) {
  db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
  db.exec('VACUUM');
  db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
  db.prepare(`INSERT INTO app_meta (k, v) VALUES ('freelist_vacuum', '1')
    ON CONFLICT(k) DO UPDATE SET v = '1'`).run();
  const file = databaseFile(db);
  if (file && file !== ':memory:') tightenDbPermissions(file);
}

function assertEncryptionKey(db, key, options) {
  const current = keyFingerprint(key);
  const row = db.prepare(`SELECT v FROM app_meta WHERE k = 'encryption_key_fingerprint'`).get();
  if (row?.v === current) return { reencrypted: false };
  if (existingPayloadsOpen(db, key)) {
    if (!row) {
      db.prepare(`INSERT INTO app_meta (k, v) VALUES ('encryption_key_fingerprint', ?)`).run(current);
      return { reencrypted: false };
    }
    throw keyMismatchError();
  }
  const previous = options.previousKey;
  if (options.allowReencrypt && previous && existingPayloadsOpen(db, previous) && (!row || row.v === keyFingerprint(previous))) {
    reencryptPayloads(db, previous, key);
    db.prepare(`INSERT INTO app_meta (k, v) VALUES ('encryption_key_fingerprint', ?)
      ON CONFLICT(k) DO UPDATE SET v = excluded.v`).run(current);
    return { reencrypted: true };
  }
  throw keyMismatchError();
}

function existingPayloadsOpen(db, key) {
  for (const table of ['contacts', 'calls', 'leads', 'suppressions']) {
    const rows = db.prepare(`SELECT phone FROM ${table}`).all();
    for (const row of rows) {
      if (!row.phone || isPlainPhone(row.phone)) continue;
      if (!isPlainPhone(openPhone(row.phone, key))) return false;
    }
  }
  let secrets = [];
  try {
    secrets = db.prepare(`SELECT secrets_blob FROM integrations WHERE secrets_blob != ''`).all();
  } catch {
    secrets = [];
  }
  for (const row of secrets) {
    try { decryptJson(row.secrets_blob, key); }
    catch { return false; }
  }
  return true;
}

function reencryptPayloads(db, oldKey, newKey) {
  for (const table of ['contacts', 'calls', 'leads']) {
    for (const row of db.prepare(`SELECT id, phone FROM ${table}`).all()) {
      const plain = openPhone(row.phone, oldKey);
      if (!isPlainPhone(plain)) throw keyMismatchError();
      db.prepare(`UPDATE ${table} SET phone = ?, phone_hmac = ? WHERE id = ?`).run(sealPhone(plain, newKey), phoneHmac(plain, newKey), row.id);
    }
  }
  for (const row of db.prepare('SELECT rowid AS rid, phone FROM suppressions').all()) {
    const plain = isPlainPhone(row.phone) ? row.phone : openPhone(row.phone, oldKey);
    if (!isPlainPhone(plain)) throw keyMismatchError();
    db.prepare('UPDATE suppressions SET phone = ?, phone_hmac = ? WHERE rowid = ?').run(sealPhone(plain, newKey), phoneHmac(plain, newKey), row.rid);
  }
  for (const row of db.prepare(`SELECT id, secrets_blob FROM integrations WHERE secrets_blob != ''`).all()) {
    db.prepare('UPDATE integrations SET secrets_blob = ? WHERE id = ?').run(encryptJson(decryptJson(row.secrets_blob, oldKey), newKey), row.id);
  }
}

function keyMismatchError() {
  const err = new Error('CONFIG_ENCRYPTION_KEY 与库里的密钥指纹不一致。已拒绝启动，避免同一手机号被当成新号码、拒呼被绕过。请改回原来的密钥。若确要更换，先停服务，同时设置 PREVIOUS_CONFIG_ENCRYPTION_KEY 为旧密钥、REENCRYPT_CONFIRM=yes，启动一次完成重加密后再去掉这两项。');
  err.code = 'KEY_MISMATCH';
  err.status = 500;
  return err;
}

function migrateStoredPhones(db, key, table, dedupe) {
  const rows = db.prepare(`SELECT id, phone, phone_hmac, created_at FROM ${table} ORDER BY created_at`).all();
  const seen = new Map();
  let changed = 0;
  for (const row of rows) {
    const plain = openPhone(row.phone, key);
    if (!isPlainPhone(plain)) continue;
    const hmac = phoneHmac(plain, key);
    if (dedupe && seen.has(hmac)) {
      db.prepare('UPDATE task_items SET contact_id = ? WHERE contact_id = ?').run(seen.get(hmac), row.id);
      db.prepare('UPDATE leads SET contact_id = ? WHERE contact_id = ?').run(seen.get(hmac), row.id);
      db.prepare(`DELETE FROM ${table} WHERE id = ?`).run(row.id);
      changed += 1;
      continue;
    }
    seen.set(hmac, row.id);
    if (row.phone_hmac === hmac && !isPlainPhone(row.phone)) continue;
    db.prepare(`UPDATE ${table} SET phone = ?, phone_hmac = ? WHERE id = ?`).run(sealPhone(plain, key), hmac, row.id);
    changed += 1;
  }
  return changed;
}

function migrateSuppressions(db, key) {
  const rows = db.prepare('SELECT rowid AS rid, phone, phone_hmac FROM suppressions').all();
  const seen = new Set();
  let changed = 0;
  for (const row of rows) {
    const plain = isPlainPhone(row.phone) ? row.phone : openPhone(row.phone, key);
    if (!isPlainPhone(plain)) continue;
    const hmac = phoneHmac(plain, key);
    if (seen.has(hmac)) {
      db.prepare('DELETE FROM suppressions WHERE rowid = ?').run(row.rid);
      changed += 1;
      continue;
    }
    seen.add(hmac);
    if (row.phone_hmac === hmac && !isPlainPhone(row.phone)) continue;
    db.prepare('UPDATE suppressions SET phone = ?, phone_hmac = ? WHERE rowid = ?').run(sealPhone(plain, key), hmac, row.rid);
    changed += 1;
  }
  db.exec('CREATE UNIQUE INDEX IF NOT EXISTS suppressions_phone_hmac ON suppressions(phone_hmac)');
  return changed;
}

export function backfillSuppressions(db, key) {
  const rows = db.prepare(`SELECT id, phone, grade_reason FROM calls WHERE grade = 'D'`).all();
  for (const row of rows) {
    const plain = openPhone(row.phone, key);
    if (!isPlainPhone(plain) || isSuppressed(db, plain, key)) continue;
    suppressNumber(db, plain, row.grade_reason || '历史通话判定为拒呼', row.id, key);
  }
}

function httpError(status, code, message) {
  const err = new Error(message);
  err.status = status;
  err.code = code;
  return err;
}

