import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import * as svc from './adminService.js';
import * as accounts from './accounts.js';

const files = {
  '/admin/': fileUrl('../public/index.html'),
  '/admin/index.html': fileUrl('../public/index.html'),
  '/admin/admin.js': fileUrl('../public/admin.js'),
  '/admin/extra.css': fileUrl('../public/extra.css'),
  '/admin/app.css': firstExisting(['../../app.css', '../public/app.css'])
};

function fileUrl(rel) {
  return fileURLToPath(new URL(rel, import.meta.url));
}

function firstExisting(list) {
  for (const rel of list) {
    try {
      const path = fileUrl(rel);
      readFileSync(path);
      return path;
    } catch { /* try next */ }
  }
  return fileUrl('../public/extra.css');
}

const types = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8' };

function sendJson(res, status, body, headers = {}) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...headers });
  res.end(JSON.stringify(body));
}

function readJson(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      if (!chunks.length) return resolve({});
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); }
      catch { reject(Object.assign(new Error('请求体不是 JSON'), { status: 400, code: 'BAD_JSON' })); }
    });
    req.on('error', reject);
  });
}

function cookieToken(req) {
  const raw = req.headers.cookie || '';
  const hit = raw.split(';').map((part) => part.trim()).find((part) => part.startsWith('huike_session='));
  return hit ? decodeURIComponent(hit.slice('huike_session='.length)) : '';
}

function sessionCookie(token, secure, clear = false) {
  return `huike_session=${clear ? '' : encodeURIComponent(token)}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${clear ? 0 : 43200}${secure ? '; Secure' : ''}`;
}

function clientIp(req) {
  return req.socket?.remoteAddress || 'unknown';
}

function prototypeAsset(pathname) {
  const map = {
    '/prototype/': 'index.html',
    '/prototype/index.html': 'index.html',
    '/prototype/app.css': 'app.css',
    '/prototype/app.js': 'app.js',
    '/prototype/data.js': 'data.js',
    '/prototype/doc.js': 'doc.js'
  };
  const name = map[pathname];
  if (!name) return null;
  const ext = name.slice(name.lastIndexOf('.'));
  return { path: fileURLToPath(new URL(`../../${name}`, import.meta.url)), ext };
}

export async function handleAdmin(req, res, ctx) {
  const url = new URL(req.url, 'http://127.0.0.1');
  if (url.pathname === '/') {
    res.writeHead(302, { Location: '/admin/' });
    res.end();
    return true;
  }
  if (url.pathname === '/admin') {
    res.writeHead(302, { Location: '/admin/' });
    res.end();
    return true;
  }
  const proto = prototypeAsset(url.pathname);
  if (proto) {
    res.writeHead(200, { 'Content-Type': types[proto.ext] || 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(readFileSync(proto.path));
    return true;
  }
  if (files[url.pathname]) {
    const path = files[url.pathname];
    const ext = path.slice(path.lastIndexOf('.'));
    res.writeHead(200, { 'Content-Type': types[ext] || 'text/plain', 'Cache-Control': 'no-store' });
    res.end(readFileSync(path));
    return true;
  }
  if (!url.pathname.startsWith('/api/admin')) return false;
  try {
    if (['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method) && req.headers['x-huike-request'] !== '1') {
      sendJson(res, 403, { error: 'CSRF', message: '缺少 X-Huike-Request，已拒绝跨站请求' });
      return true;
    }
    if (req.method === 'POST' && url.pathname === '/api/admin/login') {
      const body = await readJson(req);
      const username = String(body.username || '');
      const ip = clientIp(req);
      try {
        svc.assertLoginAllowed(ctx.db, ip, username);
        const session = svc.login(ctx.db, username, String(body.password || ''), ip);
        svc.clearLoginFailures(ctx.db, ip, username);
        sendJson(res, 200, { username: session.username, live: ctx.outboundLive === true }, { 'Set-Cookie': sessionCookie(session.token, ctx.cookieSecure) });
      } catch (err) {
        if (err.code === 'BAD_LOGIN' && svc.recordLoginFailure(ctx.db, ip, username)) {
          err.status = 429;
          err.code = 'LOCKED';
          err.message = '登录失败次数过多，请 15 分钟后再试';
        }
        throw err;
      }
      return true;
    }
    if (req.method === 'POST' && url.pathname === '/api/admin/logout') {
      svc.logout(ctx.db, cookieToken(req));
      sendJson(res, 200, { ok: true }, { 'Set-Cookie': sessionCookie('', ctx.cookieSecure, true) });
      return true;
    }
    const admin = svc.sessionAdmin(ctx.db, cookieToken(req));
    if (!admin) {
      sendJson(res, 401, { error: 'LOGIN_REQUIRED', message: '请先登录' });
      return true;
    }
    const deps = { fetch: ctx.fetchImpl, outboundLive: ctx.outboundLive === true };
    if (req.method === 'GET' && url.pathname === '/api/admin/me') {
      accounts.assertPerm(admin, 'session.read');
      sendJson(res, 200, { username: admin.username, displayName: admin.displayName, role: admin.role, mustChangePassword: admin.mustChangePassword, live: deps.outboundLive });
      return true;
    }
    if (req.method === 'POST' && url.pathname === '/api/admin/password') {
      accounts.assertPerm(admin, 'self.password');
      svc.changeOwnPassword(ctx.db, admin, await readJson(req), clientIp(req));
      sendJson(res, 200, { ok: true, message: '密码已更新，请重新登录' }, { 'Set-Cookie': sessionCookie('', ctx.cookieSecure, true) });
      return true;
    }
    if (req.method === 'GET' && url.pathname === '/api/admin/integrations') {
      accounts.assertPerm(admin, 'settings.read');
      sendJson(res, 200, { integrations: svc.listIntegrations(ctx.db, ctx.key) });
      return true;
    }
    const save = url.pathname.match(/^\/api\/admin\/integrations\/([^/]+)$/);
    if (req.method === 'PUT' && save) {
      accounts.assertPerm(admin, 'settings.write');
      const body = await readJson(req);
      sendJson(res, 200, { integration: svc.saveIntegration(ctx.db, ctx.key, decodeURIComponent(save[1]), body) });
      accounts.audit(ctx.db, admin, '改平台配置', decodeURIComponent(save[1]));
      return true;
    }
    const test = url.pathname.match(/^\/api\/admin\/integrations\/([^/]+)\/test$/);
    if (req.method === 'POST' && test) {
      accounts.assertPerm(admin, 'settings.write');
      sendJson(res, 200, await svc.testIntegration(ctx.db, ctx.key, decodeURIComponent(test[1]), deps));
      return true;
    }
    if (req.method === 'GET' && url.pathname === '/api/admin/dashboard') {
      accounts.assertPerm(admin, 'dashboard.read');
      sendJson(res, 200, svc.dashboard(ctx.db, admin));
      return true;
    }
    if (req.method === 'POST' && url.pathname === '/api/admin/contacts/export') {
      accounts.assertPerm(admin, 'export');
      const csv = svc.exportContactsCsv(ctx.db, ctx.key);
      accounts.audit(ctx.db, admin, '导出名单', '导出明文号码');
      res.writeHead(200, { 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': 'attachment; filename="contacts.csv"' });
      res.end(csv);
      return true;
    }
    if (req.method === 'GET' && url.pathname === '/api/admin/contacts') {
      accounts.assertPerm(admin, 'contacts.read');
      sendJson(res, 200, { contacts: svc.listContacts(ctx.db, ctx.key) });
      return true;
    }
    if (req.method === 'POST' && url.pathname === '/api/admin/contacts') {
      accounts.assertPerm(admin, 'contacts.write');
      const body = await readJson(req);
      const result = svc.importContacts(ctx.db, body.rows || [], ctx.key);
      svc.recordImport(ctx.db, admin, result);
      sendJson(res, result.accepted.length ? 201 : 400, result);
      return true;
    }
    if (req.method === 'GET' && url.pathname === '/api/admin/scripts') {
      accounts.assertPerm(admin, 'scripts.read');
      sendJson(res, 200, { scripts: svc.listScripts(ctx.db) });
      return true;
    }
    const script = url.pathname.match(/^\/api\/admin\/scripts\/([^/]+)$/);
    if (req.method === 'PUT' && script) {
      accounts.assertPerm(admin, 'scripts.write');
      const body = await readJson(req);
      sendJson(res, 200, { script: svc.saveScript(ctx.db, decodeURIComponent(script[1]), body) });
      return true;
    }
    if (req.method === 'GET' && url.pathname === '/api/admin/tasks') {
      accounts.assertPerm(admin, 'tasks.read');
      sendJson(res, 200, { tasks: svc.listTasks(ctx.db) });
      return true;
    }
    if (req.method === 'POST' && url.pathname === '/api/admin/tasks') {
      accounts.assertPerm(admin, 'tasks.write');
      const body = await readJson(req);
      const task = svc.createTask(ctx.db, body, ctx.key);
      svc.recordTask(ctx.db, admin, '创建任务', task);
      sendJson(res, 201, { task });
      return true;
    }
    const start = url.pathname.match(/^\/api\/admin\/tasks\/([^/]+)\/start$/);
    if (req.method === 'POST' && start) {
      accounts.assertPerm(admin, 'tasks.write');
      const task = await svc.startTask(ctx.db, ctx.key, decodeURIComponent(start[1]), deps);
      svc.recordTask(ctx.db, admin, '启动任务', task);
      sendJson(res, 200, { task });
      return true;
    }
    const pause = url.pathname.match(/^\/api\/admin\/tasks\/([^/]+)\/pause$/);
    if (req.method === 'POST' && pause) {
      accounts.assertPerm(admin, 'tasks.write');
      const task = svc.pauseTask(ctx.db, decodeURIComponent(pause[1]));
      svc.recordTask(ctx.db, admin, '暂停任务', task);
      sendJson(res, 200, { task });
      return true;
    }
    if (req.method === 'GET' && url.pathname === '/api/admin/suppressions') {
      accounts.assertPerm(admin, 'suppressions.read');
      sendJson(res, 200, { suppressions: svc.listSuppressions(ctx.db, ctx.key) });
      return true;
    }
    if (req.method === 'GET' && url.pathname === '/api/admin/calls') {
      accounts.assertAny(admin, ['calls.read', 'calls.own']);
      sendJson(res, 200, { calls: svc.listCalls(ctx.db, ctx.key, admin) });
      return true;
    }
    const call = url.pathname.match(/^\/api\/admin\/calls\/([^/]+)$/);
    if (req.method === 'GET' && call) {
      accounts.assertAny(admin, ['calls.read', 'calls.own']);
      sendJson(res, 200, { call: svc.getCall(ctx.db, decodeURIComponent(call[1]), ctx.key, admin) });
      return true;
    }
    if (req.method === 'GET' && url.pathname === '/api/admin/leads') {
      accounts.assertAny(admin, ['leads.read', 'leads.own']);
      sendJson(res, 200, { leads: svc.listLeads(ctx.db, ctx.key, admin) });
      return true;
    }
    const stage = url.pathname.match(/^\/api\/admin\/leads\/([^/]+)\/stage$/);
    if (req.method === 'POST' && stage) {
      accounts.assertPerm(admin, 'leads.write');
      const body = await readJson(req);
      sendJson(res, 200, { lead: svc.setLeadStage(ctx.db, decodeURIComponent(stage[1]), body.stage, ctx.key, admin) });
      return true;
    }
    const assign = url.pathname.match(/^\/api\/admin\/leads\/([^/]+)\/assign$/);
    if (req.method === 'POST' && assign) {
      accounts.assertPerm(admin, 'leads.assign');
      const body = await readJson(req);
      sendJson(res, 200, { lead: svc.assignLead(ctx.db, decodeURIComponent(assign[1]), body.userId || '', ctx.key) });
      return true;
    }
    const note = url.pathname.match(/^\/api\/admin\/leads\/([^/]+)\/note$/);
    if (req.method === 'POST' && note) {
      accounts.assertAny(admin, ['leads.note', 'leads.write']);
      const body = await readJson(req);
      sendJson(res, 200, { lead: svc.setLeadNote(ctx.db, decodeURIComponent(note[1]), body.note, ctx.key, admin) });
      return true;
    }
    if (req.method === 'GET' && url.pathname === '/api/admin/wecom') {
      accounts.assertPerm(admin, 'wecom.read');
      sendJson(res, 200, { queue: svc.listWecom(ctx.db, ctx.key) });
      return true;
    }
    if (req.method === 'POST' && url.pathname === '/api/admin/wecom/process') {
      accounts.assertPerm(admin, 'wecom.write');
      sendJson(res, 200, await svc.processWecom(ctx.db, ctx.key, deps));
      return true;
    }
    if (req.method === 'GET' && url.pathname === '/api/admin/threads') {
      accounts.assertPerm(admin, 'inbox.read');
      sendJson(res, 200, { threads: svc.listThreads(ctx.db) });
      return true;
    }
    const thread = url.pathname.match(/^\/api\/admin\/threads\/([^/]+)$/);
    if (req.method === 'GET' && thread) {
      accounts.assertPerm(admin, 'inbox.read');
      sendJson(res, 200, { thread: svc.getThread(ctx.db, decodeURIComponent(thread[1])) });
      return true;
    }
    if (req.method === 'POST' && thread) {
      accounts.assertPerm(admin, 'inbox.write');
      const body = await readJson(req);
      sendJson(res, 200, { thread: svc.postThreadMessage(ctx.db, ctx.key, decodeURIComponent(thread[1]), body.text) });
      return true;
    }
    const handoff = url.pathname.match(/^\/api\/admin\/threads\/([^/]+)\/handoff$/);
    if (req.method === 'POST' && handoff) {
      accounts.assertPerm(admin, 'inbox.write');
      sendJson(res, 200, { thread: svc.handoffThread(ctx.db, decodeURIComponent(handoff[1])) });
      return true;
    }
    if (req.method === 'GET' && url.pathname === '/api/admin/market') {
      accounts.assertPerm(admin, 'market.read');
      sendJson(res, 200, { skus: svc.listSkus(ctx.db), agents: svc.listAgents(ctx.db) });
      return true;
    }
    if (req.method === 'POST' && url.pathname === '/api/admin/skus') {
      accounts.assertPerm(admin, 'market.write');
      sendJson(res, 201, { sku: svc.saveSku(ctx.db, await readJson(req)) });
      return true;
    }
    if (req.method === 'POST' && url.pathname === '/api/admin/agents') {
      accounts.assertPerm(admin, 'market.write');
      sendJson(res, 201, { agent: svc.saveAgent(ctx.db, await readJson(req)) });
      return true;
    }
    if (req.method === 'GET' && url.pathname === '/api/admin/users') {
      accounts.assertPerm(admin, 'users.write');
      sendJson(res, 200, { users: accounts.listUsers(ctx.db) });
      return true;
    }
    if (req.method === 'POST' && url.pathname === '/api/admin/users') {
      accounts.assertPerm(admin, 'users.write');
      sendJson(res, 201, { user: accounts.createUser(ctx.db, admin, await readJson(req)) });
      return true;
    }
    const userUpdate = url.pathname.match(/^\/api\/admin\/users\/([^/]+)$/);
    if (req.method === 'POST' && userUpdate) {
      accounts.assertPerm(admin, 'users.write');
      sendJson(res, 200, { user: accounts.updateUser(ctx.db, admin, decodeURIComponent(userUpdate[1]), await readJson(req)) });
      return true;
    }
    const userReset = url.pathname.match(/^\/api\/admin\/users\/([^/]+)\/reset$/);
    if (req.method === 'POST' && userReset) {
      accounts.assertPerm(admin, 'users.write');
      const body = await readJson(req);
      sendJson(res, 200, { user: accounts.resetUserPassword(ctx.db, admin, decodeURIComponent(userReset[1]), String(body.password || '')) });
      return true;
    }
    if (req.method === 'GET' && url.pathname === '/api/admin/assignees') {
      accounts.assertPerm(admin, 'leads.assign');
      sendJson(res, 200, { users: accounts.listAssignees(ctx.db) });
      return true;
    }
    if (req.method === 'GET' && url.pathname === '/api/admin/audit') {
      accounts.assertPerm(admin, 'audit.read');
      const page = Number(url.searchParams.get('page') || 1);
      const pageSize = Number(url.searchParams.get('pageSize') || 50);
      sendJson(res, 200, accounts.listAudit(ctx.db, page, pageSize));
      return true;
    }
    sendJson(res, 404, { error: 'NOT_FOUND' });
  } catch (err) {
    sendJson(res, err.status || 500, { error: err.code || 'ERROR', message: err.message });
  }
  return true;
}
