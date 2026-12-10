import { randomBytes, randomUUID } from 'node:crypto';
import { PRODUCTS } from './dialogue.js';
import { nationalMobile, maskPhone, toE164 } from './phone.js';
import { encryptJson, decryptJson, verifyPassword } from './secrets.js';
import { INTEGRATIONS, integrationById, publicIntegration } from './integrations.js';
import { runMediaConversation, createMockSession, createScriptAsr, createMockTts } from './pipeline.js';
import { buildListInstancesRequest, buildCreateCampaignParams, signRpc } from './providers/aliyun.js';
import { connectEsl, originateCall } from './providers/freeswitch.js';
import { dialYunfu } from './providers/yunfuVoice.js';
import { importTaskNumber } from './providers/yunfuTask.js';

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

export function recordLoginFailure(db, ip, username) {
  const key = loginKey(ip, username);
  const now = Date.now();
  const row = readLock(db, key);
  const fails = row.fails.filter((at) => now - at < LOGIN_WINDOW_MS);
  fails.push(now);
  const lockedUntil = fails.length >= LOGIN_MAX ? now + LOGIN_LOCK_MS : 0;
  db.prepare(`INSERT INTO login_lockouts (lock_key, fails_json, locked_until) VALUES (?, ?, ?)
    ON CONFLICT(lock_key) DO UPDATE SET fails_json = excluded.fails_json, locked_until = excluded.locked_until`).run(key, JSON.stringify(fails), lockedUntil);
  return lockedUntil > now;
}

export function clearLoginFailures(db, ip, username) {
  db.prepare('DELETE FROM login_lockouts WHERE lock_key = ?').run(loginKey(ip, username));
}

export function login(db, username, password) {
  const admin = db.prepare('SELECT * FROM admins WHERE username = ?').get(username);
  if (!admin || !verifyPassword(password, admin.password_hash)) {
    const err = new Error('账号或密码不正确');
    err.status = 401;
    err.code = 'BAD_LOGIN';
    throw err;
  }
  const token = randomBytes(24).toString('hex');
  db.prepare('INSERT INTO sessions (token, admin_id, expires_at) VALUES (?, ?, ?)').run(token, admin.id, Date.now() + SESSION_MS);
  return { token, username: admin.username, expiresAt: Date.now() + SESSION_MS };
}

export function sessionAdmin(db, token) {
  if (!token) return null;
  const row = db.prepare(`SELECT admins.username AS username, sessions.expires_at AS expires_at
    FROM sessions JOIN admins ON admins.id = sessions.admin_id WHERE sessions.token = ?`).get(token);
  if (!row || row.expires_at < Date.now()) return null;
  return { username: row.username };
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
      if (typeof value === 'string' && value.trim() && !value.startsWith('••••')) secrets[field.key] = value.trim();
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
    rememberTest(db, id, '失败', message);
    return { status: '失败', message };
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
  const at = Date.parse(consent.grantedAt || '');
  if (!Number.isFinite(at) || at > Date.now() + 60_000) throw httpError(400, 'NO_CONSENT', '同意时间不正确');
  return { source: String(consent.source).trim(), evidence: String(consent.evidence).trim(), grantedAt: new Date(at).toISOString() };
}

export function importContacts(db, rows) {
  const accepted = [];
  const rejected = [];
  const seen = new Set();
  const exists = db.prepare('SELECT id FROM contacts WHERE phone = ?');
  const insert = db.prepare(`INSERT INTO contacts (id, name, company, phone, product, consent_source, consent_evidence, consent_at, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  for (const row of rows || []) {
    try {
      if (!PRODUCTS.includes(row.product)) throw httpError(400, 'BAD_PRODUCT', '产品不在四条产品线里');
      const phone = nationalMobile(row.phone);
      if (seen.has(phone) || exists.get(phone)) throw httpError(409, 'DUPLICATE', '号码重复，已跳过');
      const consent = requireConsent(row.consent);
      const id = randomUUID();
      insert.run(id, String(row.name || '').slice(0, 40), String(row.company || '').slice(0, 80), phone, row.product, consent.source, consent.evidence, consent.grantedAt, new Date().toISOString());
      seen.add(phone);
      accepted.push({ id, phone: maskPhone(phone) });
    } catch (err) {
      rejected.push({ phone: String(row.phone || ''), reason: err.message });
    }
  }
  return { accepted, rejected };
}

export function listContacts(db) {
  return db.prepare('SELECT * FROM contacts ORDER BY created_at DESC').all().map(publicContact);
}

function publicContact(row) {
  return { id: row.id, name: row.name, company: row.company, phone: maskPhone(row.phone), product: row.product, consentSource: row.consent_source, consentAt: row.consent_at, createdAt: row.created_at };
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

export function createTask(db, body) {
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
    if (seenPhones.has(contact.phone)) {
      duplicates += 1;
      insert.run(randomUUID(), id, contact.id, 'duplicate');
      continue;
    }
    seenPhones.add(contact.phone);
    const suppressed = isSuppressed(db, contact.phone);
    if (suppressed) blocked += 1;
    insert.run(randomUUID(), id, contact.id, suppressed ? 'suppressed' : 'pending');
  }
  const notes = [];
  if (blocked) notes.push(`创建时已排除拒呼号码 ${blocked} 个，未进入待呼。`);
  if (duplicates) notes.push(`同一任务里的重复号码 ${duplicates} 个已跳过。`);
  if (notes.length) db.prepare('UPDATE tasks SET note = ? WHERE id = ?').run(notes.join(''), id);
  return getTask(db, id);
}

function chooseContacts(db, body) {
  if (Array.isArray(body.contactIds) && body.contactIds.length) {
    const rows = body.contactIds.map((id) => db.prepare('SELECT * FROM contacts WHERE id = ?').get(id)).filter(Boolean);
    if (rows.length !== body.contactIds.length) throw httpError(400, 'BAD_CONTACT', '有名单不存在');
    return rows;
  }
  return db.prepare('SELECT * FROM contacts WHERE product = ? ORDER BY created_at').all(body.product);
}

function isSuppressed(db, phone) {
  return Boolean(db.prepare('SELECT phone FROM suppressions WHERE phone = ?').get(phone));
}

export function suppressNumber(db, phone, reason, callId) {
  const now = new Date().toISOString();
  const existing = db.prepare('SELECT phone FROM suppressions WHERE phone = ?').get(phone);
  if (existing) {
    db.prepare('UPDATE suppressions SET reason = ?, source_call_id = ?, created_at = ? WHERE phone = ?').run(reason, callId || null, now, phone);
    return;
  }
  db.prepare('INSERT INTO suppressions (phone, reason, source_call_id, created_at) VALUES (?, ?, ?, ?)').run(phone, reason, callId || null, now);
}

export function listSuppressions(db) {
  return db.prepare('SELECT * FROM suppressions ORDER BY created_at DESC').all().map((row) => ({
    phone: maskPhone(row.phone),
    reason: row.reason,
    createdAt: row.created_at
  }));
}

function releaseSuppressedPending(db, taskId) {
  const pending = db.prepare(`SELECT task_items.id AS item_id, contacts.phone AS phone
    FROM task_items JOIN contacts ON contacts.id = task_items.contact_id
    WHERE task_items.task_id = ? AND task_items.status = 'pending'`).all(taskId);
  let blocked = 0;
  for (const row of pending) {
    if (!isSuppressed(db, row.phone)) continue;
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
  const row = db.prepare('SELECT * FROM tasks WHERE id = ?').get(id);
  if (!row) throw httpError(404, 'NOT_FOUND', '没有这个任务');
  if (row.status === 'done') throw httpError(409, 'TASK_DONE', '任务已经跑完');
  if (!inWindow(row.window_start, row.window_end)) {
    db.prepare(`UPDATE tasks SET status = 'scheduled', note = ? WHERE id = ?`).run(`当前不在外呼时段 ${row.window_start}-${row.window_end}（北京时间），没有拨号。`, id);
    return getTask(db, id);
  }
  if (row.provider === 'drill') {
    const ready = integrationRow(db, key, 'drill');
    if (!ready.enabled) throw httpError(409, 'DRILL_OFF', '本地演练线路未启用');
  }
  const blockedNow = releaseSuppressedPending(db, id);
  const note = blockedNow ? `启动前又排除拒呼号码 ${blockedNow} 个。` : (row.note || '');
  db.prepare(`UPDATE tasks SET status = 'running', note = ? WHERE id = ?`).run(note, id);
  if (row.provider !== 'drill') {
    if (!deps.outboundLive) {
      const note = '真实拨号未开启（OUTBOUND_LIVE 不是 true）。号码已挂在任务上，没有向供应商发请求。';
      db.prepare(`UPDATE task_items SET status = 'held' WHERE task_id = ? AND status = 'pending'`).run(id);
      db.prepare(`UPDATE tasks SET status = 'paused', note = ? WHERE id = ?`).run(note, id);
      return getTask(db, id);
    }
    await dialLive(db, key, row, deps);
    db.prepare(`UPDATE tasks SET status = 'done', note = '已按已启用的线路提交。是否振铃以供应商话单为准。' WHERE id = ?`).run(id);
    return getTask(db, id);
  }
  const drill = integrationRow(db, key, 'drill');
  if (!drill.enabled) throw httpError(409, 'DRILL_OFF', '本地演练线路未启用');
  const turns = String(drill.fields.defaultTurns || '').split('|').map((item) => item.trim()).filter(Boolean);
  const script = engineScript(db.prepare('SELECT * FROM scripts WHERE product = ?').get(row.product));
  while (true) {
    const fresh = db.prepare('SELECT status FROM tasks WHERE id = ?').get(id);
    if (fresh.status === 'paused') break;
    const next = db.prepare(`SELECT task_items.id AS item_id, contacts.* FROM task_items JOIN contacts ON contacts.id = task_items.contact_id
      WHERE task_items.task_id = ? AND task_items.status = 'pending' ORDER BY task_items.rowid LIMIT 1`).get(id);
    if (!next) break;
    if (!claimItem(db, next.item_id)) continue;
    await runDrillCall(db, row, next, script, turns);
  }
  const left = db.prepare(`SELECT COUNT(*) AS n FROM task_items WHERE task_id = ? AND status = 'pending'`).get(id).n;
  db.prepare(`UPDATE tasks SET status = ? WHERE id = ?`).run(left ? 'paused' : 'done', id);
  return getTask(db, id);
}

async function dialLive(db, key, task, deps) {
  const cfg = integrationRow(db, key, task.provider);
  if (!cfg.enabled) throw httpError(409, 'PROVIDER_OFF', '这条线路没有在平台接入里启用');
  while (true) {
    const contact = db.prepare(`SELECT task_items.id AS item_id, contacts.* FROM task_items JOIN contacts ON contacts.id = task_items.contact_id
      WHERE task_items.task_id = ? AND task_items.status = 'pending' ORDER BY task_items.rowid LIMIT 1`).get(task.id);
    if (!contact) break;
    if (!claimItem(db, contact.item_id)) continue;
    const summary = await submitOne(task.provider, cfg, contact, deps);
    db.prepare(`INSERT INTO calls (id, task_id, contact_id, name, company, phone, product, provider, status, grade, grade_reason, transcript_json, recommend_wecom, real_call, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'submitted', NULL, ?, '[]', 0, 1, ?)`).run(
      randomUUID(), task.id, contact.id, contact.name, contact.company, contact.phone, task.product, task.provider,
      summary, new Date().toISOString()
    );
    db.prepare(`UPDATE task_items SET status = 'submitted' WHERE id = ?`).run(contact.item_id);
  }
}

function claimItem(db, itemId) {
  const row = db.prepare(`SELECT contacts.phone AS phone FROM task_items JOIN contacts ON contacts.id = task_items.contact_id WHERE task_items.id = ?`).get(itemId);
  if (!row) return false;
  if (isSuppressed(db, row.phone)) {
    db.prepare(`UPDATE task_items SET status = 'suppressed' WHERE id = ? AND status = 'pending'`).run(itemId);
    return false;
  }
  const result = db.prepare(`UPDATE task_items SET status = 'dialing' WHERE id = ? AND status = 'pending'`).run(itemId);
  return result.changes === 1;
}

export function phoneIsSuppressed(db, phone) {
  return isSuppressed(db, phone);
}

/** 云蝠话单、同步、FreeSWITCH、阿里云和模拟线路共用这一处写入拒呼。 */
export function persistCallOutcome(db, input) {
  const phone = nationalMobile(input.phone);
  const recordingUrl = input.recordingUrl && /^https?:\/\//i.test(input.recordingUrl) ? input.recordingUrl : null;
  const existing = input.callId
    ? db.prepare('SELECT * FROM calls WHERE id = ?').get(input.callId)
    : db.prepare('SELECT * FROM calls WHERE phone = ? ORDER BY created_at DESC LIMIT 1').get(phone);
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
  } else {
    id = randomUUID();
    db.prepare(`INSERT INTO calls (id, task_id, contact_id, name, company, phone, product, provider, status, grade, grade_reason, transcript_json, recommend_wecom, real_call, recording_url, created_at)
      VALUES (?, NULL, NULL, ?, '', ?, ?, ?, 'completed', ?, ?, ?, 0, ?, ?, ?)`).run(
      id,
      String(input.name || '').slice(0, 40),
      phone,
      input.product || '票务系统',
      input.provider || 'provider',
      input.grade || null,
      input.reason || '',
      JSON.stringify(input.transcript || []),
      input.provider === 'drill' || input.provider === 'mock' ? 0 : 1,
      recordingUrl,
      new Date().toISOString()
    );
  }
  if (input.grade === 'D') suppressNumber(db, phone, input.reason || '拒呼', id);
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

async function runDrillCall(db, task, contact, script, turns) {
  const session = createMockSession(turns.length);
  const result = await runMediaConversation({
    product: task.product,
    session,
    asr: createScriptAsr(turns),
    tts: createMockTts(),
    script
  });
  const callId = randomUUID();
  db.prepare(`INSERT INTO calls (id, task_id, contact_id, name, company, phone, product, provider, status, grade, grade_reason, transcript_json, recommend_wecom, real_call, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, 'drill', 'completed', ?, ?, ?, ?, 0, ?)`).run(
    callId, task.id, contact.id, contact.name, contact.company, contact.phone, task.product,
    result.grade, result.reason, JSON.stringify(result.transcript), result.recommendWecom ? 1 : 0, new Date().toISOString()
  );
  db.prepare(`UPDATE task_items SET status = 'done' WHERE id = ?`).run(contact.item_id);
  if (result.grade === 'D') suppressNumber(db, contact.phone, result.suppression?.reason || result.reason || '明确拒绝', callId);
  if (result.grade === 'A' || result.grade === 'B') createLeadFromCall(db, { id: callId, ...contact, product: task.product, grade: result.grade });
}

function createLeadFromCall(db, call) {
  const leadId = randomUUID();
  const sku = db.prepare('SELECT * FROM skus WHERE grade = ? ORDER BY price_yuan DESC LIMIT 1').get(call.grade);
  db.prepare(`INSERT INTO leads (id, call_id, contact_id, name, company, phone, product, grade, stage, price_yuan, sku_id, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, '新线索', ?, ?, ?)`).run(leadId, call.id, call.contact_id || call.id, call.name, call.company, call.phone, call.product, call.grade, sku ? sku.price_yuan : null, sku ? sku.id : null, new Date().toISOString());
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

export function pauseTask(db, id) {
  const row = db.prepare('SELECT * FROM tasks WHERE id = ?').get(id);
  if (!row) throw httpError(404, 'NOT_FOUND', '没有这个任务');
  if (row.status === 'done') throw httpError(409, 'TASK_DONE', '已完成的任务不能暂停');
  db.prepare(`UPDATE tasks SET status = 'paused', note = '已暂停，没有新的拨号。' WHERE id = ?`).run(id);
  return getTask(db, id);
}

export function listCalls(db) {
  return db.prepare('SELECT * FROM calls ORDER BY created_at DESC').all().map(publicCallRow);
}

export function getCall(db, id) {
  const row = db.prepare('SELECT * FROM calls WHERE id = ?').get(id);
  if (!row) throw httpError(404, 'NOT_FOUND', '没有这通通话');
  return { ...publicCallRow(row), transcript: JSON.parse(row.transcript_json || '[]') };
}

function publicCallRow(row) {
  return {
    id: row.id, taskId: row.task_id, name: row.name, company: row.company, phone: maskPhone(row.phone), product: row.product,
    provider: row.provider, status: row.status, grade: row.grade, gradeReason: row.grade_reason,
    recommendWecom: Boolean(row.recommend_wecom), realCall: Boolean(row.real_call), recordingUrl: safeRecordingUrl(row.recording_url), createdAt: row.created_at
  };
}

function safeRecordingUrl(url) {
  if (!url || !/^https?:\/\//i.test(url)) return '';
  return url;
}

export function listLeads(db) {
  return db.prepare('SELECT * FROM leads ORDER BY created_at DESC').all().map(publicLead);
}

export function setLeadStage(db, id, stage) {
  const allowed = ['新线索', '已加微', '需求确认', '方案报价', '赢单'];
  if (!allowed.includes(stage)) throw httpError(400, 'BAD_STAGE', '阶段不正确');
  const row = db.prepare('SELECT * FROM leads WHERE id = ?').get(id);
  if (!row) throw httpError(404, 'NOT_FOUND', '没有这条线索');
  db.prepare('UPDATE leads SET stage = ? WHERE id = ?').run(stage, id);
  return publicLead(db.prepare('SELECT * FROM leads WHERE id = ?').get(id));
}

function publicLead(row) {
  return { id: row.id, name: row.name, company: row.company, phone: maskPhone(row.phone), product: row.product, grade: row.grade, stage: row.stage, priceYuan: row.price_yuan, skuId: row.sku_id, createdAt: row.created_at };
}

export function listWecom(db) {
  return db.prepare(`SELECT wecom_queue.*, leads.name AS name, leads.product AS product, leads.grade AS grade, leads.phone AS phone
    FROM wecom_queue JOIN leads ON leads.id = wecom_queue.lead_id ORDER BY wecom_queue.created_at DESC`).all().map((row) => ({
    id: row.id, leadId: row.lead_id, name: row.name, product: row.product, grade: row.grade, phone: maskPhone(row.phone), status: row.status, detail: row.detail, createdAt: row.created_at
  }));
}

export async function processWecom(db, key, deps) {
  const row = integrationRow(db, key, 'wecom');
  if (!row.enabled || !row.fields.webhookUrl) {
    return { sent: 0, pending: db.prepare(`SELECT COUNT(*) AS n FROM wecom_queue WHERE status = 'queued_unconfigured'`).get().n, message: '企业微信未配置，队列继续等待，没有发送。' };
  }
  const items = db.prepare(`SELECT wecom_queue.id, leads.name, leads.phone, leads.product FROM wecom_queue JOIN leads ON leads.id = wecom_queue.lead_id WHERE wecom_queue.status = 'queued'`).all();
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

export function dashboard(db) {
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
    realCalls: count('SELECT COUNT(*) AS n FROM calls WHERE real_call = 1')
  };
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

function httpError(status, code, message) {
  const err = new Error(message);
  err.status = status;
  err.code = code;
  return err;
}

