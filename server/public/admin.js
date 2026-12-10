const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const $ = (s) => document.querySelector(s);
const NAV = [
  ['获客', 'dashboard', '数据看板', ['admin', 'ops', 'agent']],
  ['获客', 'contacts', '名单导入', ['admin', 'ops']],
  ['获客', 'tasks', '外呼任务', ['admin', 'ops']],
  ['获客', 'scripts', 'AI话术', ['admin', 'ops']],
  ['获客', 'calls', '通话记录', ['admin', 'ops', 'agent']],
  ['获客', 'blocklist', '拒呼名单', ['admin', 'ops']],
  ['转化', 'leads', '线索池', ['admin', 'ops', 'agent']],
  ['转化', 'knowledge', '知识库', ['admin', 'ops']],
  ['转化', 'wecom', '自动加微信', ['admin', 'ops']],
  ['转化', 'inbox', '微信AI接待', ['admin', 'ops']],
  ['变现', 'market', '线索售卖', ['admin']],
  ['系统', 'settings', '平台接入', ['admin']],
  ['系统', 'accounts', '账号管理', ['admin']],
  ['系统', 'audit', '操作日志', ['admin']]
];
const ROLE_NAME = { admin: '管理员', ops: '运营', agent: '坐席' };
let me = { role: 'admin', username: '' };
const noteDrafts = {};

function stashOpenNotes() {
  document.querySelectorAll('textarea[data-note]').forEach((area) => {
    if (area.offsetParent === null) return;
    noteDrafts[area.dataset.note] = area.value;
  });
}

function speaker(role) {
  if (role === 'ai' || role === 'agent') return 'AI';
  if (role === 'system') return '系统';
  return '客户';
}

function beijingParts(date) {
  const parts = new Intl.DateTimeFormat('en-US', { timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(date);
  const get = (type) => parts.find((part) => part.type === type).value;
  return { year: get('year'), month: get('month'), day: get('day'), hour: get('hour'), minute: get('minute') };
}

function beijing(iso) {
  if (!iso) return '';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '';
  const p = beijingParts(date);
  return `${p.year}-${p.month}-${p.day} ${p.hour}:${p.minute} 北京时间`;
}

function nowBeijingInput() {
  const p = beijingParts(new Date());
  return `${p.year}-${p.month}-${p.day}T${p.hour}:${p.minute}`;
}

function rememberImport(parts) {
  sessionStorage.setItem('huike-import-msg', JSON.stringify({ ok: parts.ok || '', bad: parts.bad || '', until: Date.now() + 3000 }));
}

function savedImportMessage() {
  try {
    const item = JSON.parse(sessionStorage.getItem('huike-import-msg') || 'null');
    if (!item || item.until <= Date.now()) return { ok: '', bad: '' };
    return { ok: String(item.ok || ''), bad: String(item.bad || '') };
  } catch {
    return { ok: '', bad: '' };
  }
}

function rememberSettings(id, text, ok) {
  sessionStorage.setItem('huike-settings-msg', JSON.stringify({ id, text, ok }));
}

function savedSettings() {
  try {
    const item = JSON.parse(sessionStorage.getItem('huike-settings-msg') || 'null');
    if (!item || !item.text) return null;
    return item;
  } catch {
    return null;
  }
}

function clearSettings() {
  sessionStorage.removeItem('huike-settings-msg');
  const banner = document.getElementById('settings-banner');
  if (banner) { banner.hidden = true; banner.textContent = ''; }
  document.querySelectorAll('.cfg-card [data-msg]').forEach((node) => {
    if (node.classList.contains('alert')) { node.className = 'small'; node.textContent = ''; }
  });
}

function describeFailure(data, status) {
  if (data && Array.isArray(data.rejected)) {
    const lines = [`写入 ${data.accepted?.length || 0} 条，拒绝 ${data.rejected.length} 条`];
    for (const row of data.rejected) if (row.reason) lines.push(row.reason);
    return lines.join('\n');
  }
  return data?.message || data?.error || `请求失败（${status}）`;
}

function showError(err) {
  const text = err?.message || '请求失败';
  const node = $('#c-msg') || $('#u-msg') || $('#wx-msg') || $('#form-msg');
  if (!node) return;
  node.textContent = text;
  node.style.color = 'var(--err)';
  node.style.whiteSpace = 'pre-line';
}

async function api(path, options = {}) {
  const res = await fetch(path, { credentials: 'same-origin', headers: { 'Content-Type': 'application/json', 'X-Huike-Request': '1', ...(options.headers || {}) }, ...options, body: options.body ? JSON.stringify(options.body) : undefined });
  const data = await res.json().catch(() => ({}));
  if (res.status === 401 && !path.endsWith('/login')) {
    showLogin();
    const err = new Error(data.message || '请先登录');
    err.data = data;
    err.status = res.status;
    throw err;
  }
  if (!res.ok) {
    const err = new Error(describeFailure(data, res.status));
    err.data = data;
    err.status = res.status;
    throw err;
  }
  return data;
}

function showLogin() {
  $('#shell').hidden = true;
  $('#login').innerHTML = `<div class="login-screen"><form class="login-card" id="login-form">
    <div class="brand" style="padding:0;color:#111"><div class="logo">趣</div><div><b>趣获客 AI</b><small style="color:#6b7280">广东趣买票科技 · 管理后台</small></div></div>
    <h1>登录</h1>
    <p class="muted">平台密钥在登录后的「平台接入」里填写。这里不保存浏览器里的明文密码。</p>
    <div class="fi"><label>账号</label><input id="user" autocomplete="username" value="admin"></div>
    <div class="fi"><label>密码</label><input id="pass" type="password" autocomplete="current-password"></div>
    <p id="login-err" class="small" style="color:var(--err);min-height:1.2em"></p>
    <button class="btn pr" type="submit">进入后台</button>
  </form></div>`;
  $('#login-form').onsubmit = async (event) => {
    event.preventDefault();
    try {
      await api('/api/admin/login', { method: 'POST', body: { username: $('#user').value, password: $('#pass').value } });
      $('#login').innerHTML = '';
      await boot();
    } catch (err) {
      $('#login-err').textContent = err.message;
    }
  };
}

async function boot() {
  me = await api('/api/admin/me');
  $('#shell').hidden = false;
  $('#who').textContent = me.displayName || me.username;
  $('#role-label').textContent = ROLE_NAME[me.role] || '已登录';
  $('#avatar').textContent = (me.displayName || me.username || '管').slice(0, 1);
  $('#live-label').textContent = me.live ? '真实拨号已打开' : '真实拨号关闭，不会打出电话';
  $('#logout').onclick = async () => { await api('/api/admin/logout', { method: 'POST' }); showLogin(); };
  $('#password').onclick = () => showPassword(false);
  $('#nav-toggle').onclick = () => $('#shell').classList.toggle('nav-open');
  $('#nav-mask').onclick = () => $('#shell').classList.remove('nav-open');
  if (!boot.bound) {
    window.addEventListener('hashchange', () => { $('#shell').classList.remove('nav-open'); render(); });
    boot.bound = true;
  }
  if (me.mustChangePassword) showPassword(true);
  if (!location.hash) location.hash = '#/dashboard';
  render();
}

function showPassword(force) {
  const box = document.createElement('div');
  box.className = 'pass-screen';
  box.innerHTML = `<form class="pass-card" id="pass-form">
    <h2>${force ? '请先修改初始密码' : '修改密码'}</h2>
    <p class="muted">至少 10 位，并且同时包含字母和数字。修改后需要重新登录。</p>
    <div class="fi"><label>旧密码</label><input id="old-pass" type="password" autocomplete="current-password"></div>
    <div class="fi"><label>新密码</label><input id="new-pass" type="password" autocomplete="new-password"></div>
    <div class="fi"><label>确认新密码</label><input id="new-pass2" type="password" autocomplete="new-password"></div>
    <p id="pass-err" class="small" style="color:var(--err);min-height:1.2em"></p>
    <div class="btns"><button class="btn pr" type="submit">保存</button>${force ? '' : '<button class="btn" id="pass-cancel" type="button">取消</button>'}</div>
  </form>`;
  document.body.appendChild(box);
  if (!force) $('#pass-cancel').onclick = () => box.remove();
  $('#pass-form').onsubmit = async (event) => {
    event.preventDefault();
    try {
      await api('/api/admin/password', { method: 'POST', body: { oldPassword: $('#old-pass').value, newPassword: $('#new-pass').value, confirm: $('#new-pass2').value } });
      box.remove();
      showLogin();
    } catch (err) {
      $('#pass-err').textContent = err.message;
    }
  };
}

function render() {
  const id = (location.hash.replace('#/', '') || 'dashboard').split('?')[0];
  const visible = NAV.filter((item) => item[3].includes(me.role));
  let group = '';
  $('#nav').innerHTML = visible.map(([g, key, name]) => {
    const head = g === group ? '' : `<div class="ng">${g}</div>`;
    group = g;
    return `${head}<a href="#/${key}" class="${key === id ? 'on' : ''}">${name}</a>`;
  }).join('');
  const current = NAV.find((item) => item[1] === id);
  const allowed = current && current[3].includes(me.role);
  $('#crumb').innerHTML = `<span class="crumb-wide">趣获客 AI / </span><b>${allowed ? current[2] : '数据看板'}</b>`;
  const pages = { dashboard, contacts, tasks, scripts, calls, blocklist, leads, wecom, inbox, knowledge, market, settings, accounts, audit };
  (allowed ? pages[id] : dashboard)().catch((err) => { $('#view').innerHTML = `<div class="sheet"><div class="alert">${esc(err.message)}</div></div>`; });
}

function page(title, desc, body) {
  $('#view').innerHTML = `<div class="sheet"><div class="ph"><div><h1>${title}</h1><p>${desc}</p></div></div>${body}<p id="form-msg" class="small" style="color:var(--err);white-space:pre-line"></p></div>`;
}

async function dashboard() {
  const data = await api('/api/admin/dashboard');
  const rows = [['名单', data.contacts], ['通话', data.calls], ['接通完成', data.connected], ['A级', data.gradeA], ['B级', data.gradeB], ['线索', data.leads], ['加微待发', data.wecomWaiting]];
  const max = Math.max(...rows.map((row) => row[1]), 1);
  page('数据看板', '数字来自本机数据库。真实拨号关闭时，这里的通话是演练线路生成的，没有打到手机。', `
    ${data.keyWarning ? `<div class="alert">${esc(data.keyWarning)}</div>` : ''}
    <div class="alert info">真实外呼次数：${data.realCalls}。演练和未配置线路都不会产生话费。</div>
    <div class="grid g4">
      <div class="kpi ns"><div class="l">A/B 线索</div><div class="v">${data.gradeA + data.gradeB}</div><div class="d">A ${data.gradeA} · B ${data.gradeB}</div></div>
      <div class="kpi"><div class="l">名单</div><div class="v">${data.contacts}</div></div>
      <div class="kpi"><div class="l">通话记录</div><div class="v">${data.calls}</div></div>
      <div class="kpi"><div class="l">加微队列</div><div class="v">${data.wecomWaiting}</div><div class="d">已提交 ${data.wecomSent}</div></div>
    </div>
    <div class="card mt"><h3>漏斗</h3><div class="funnel">${rows.map(([name, n]) => `<div class="row"><div class="nm">${name}</div><div style="flex:1"><div class="bar" style="width:${Math.max(n / max * 100, 8)}%">${n}</div></div></div>`).join('')}</div></div>`);
}

async function contacts() {
  const data = await api('/api/admin/contacts');
  page('名单导入', '没有同意来源、依据和同意时间的号码不会入库。', `
    <div class="card"><h3>导入</h3>
      <div class="grid g2">
        <div class="fi"><label>姓名</label><input id="c-name" placeholder="例如王总"></div>
        <div class="fi"><label>公司</label><input id="c-co" placeholder="例如清远山水乐园"></div>
        <div class="fi"><label>手机号</label><input id="c-phone" placeholder="11位大陆手机号"></div>
        <div class="fi"><label>产品</label><select id="c-prod"><option>票务系统</option><option>电商商城</option><option>多业态系统</option><option>软件定制开发</option></select></div>
        <div class="fi"><label>同意来源</label><select id="c-src"><option value="">请选择</option><option>表单留资</option><option>活动报名</option><option>老客户</option><option>客户主动咨询</option><option value="其他">其他</option></select><input id="c-src-other" placeholder="填写其他来源" hidden></div>
        <div class="fi"><label>同意时间（北京时间）</label><input id="c-at" type="datetime-local"></div>
      </div>
      <div class="fi"><label>同意依据</label><input id="c-ev" placeholder="例如表单勾选同意电话联系"></div>
      <div class="fi"><label>批量导入 CSV</label><input id="c-file" type="file" accept=".csv,text/csv"><p class="small muted">表头：姓名,公司,手机号,产品,同意来源,同意依据,同意时间。同意时间可写 2026-12-01 10:00 或 2026-12-01 10:00:00（北京时间），也可以写带 Z 或 +08:00 的 ISO。ISO 的小数保留到毫秒，更细的位数会截掉。</p></div>
      <button class="btn pr" id="c-add" type="button">写入名单</button>
      <button class="btn" id="c-csv" type="button">导入 CSV</button>
      <button class="btn" id="c-export" type="button">导出明文号码</button>
      <div id="c-msg">${savedImportMessage().ok ? `<p class="import-msg ok">${esc(savedImportMessage().ok)}</p>` : ''}${savedImportMessage().bad ? `<p class="import-msg bad">${esc(savedImportMessage().bad)}</p>` : ''}</div>
    </div>
    <div class="card"><table><tr><th>客户</th><th>手机</th><th>产品</th><th>同意来源</th><th>同意时间</th></tr>
      ${data.contacts.map((row) => `<tr><td><b>${esc(row.name)}</b><div class="small muted">${esc(row.company)}</div></td><td>${esc(row.phone)}</td><td>${esc(row.product)}</td><td>${esc(row.consentSource)}</td><td class="small">${esc(beijing(row.consentAt))}</td></tr>`).join('') || '<tr><td colspan="5">还没有名单</td></tr>'}
    </table></div>`);
  const clock = nowBeijingInput();
  $('#c-at').value = clock;
  $('#c-at').max = clock;
  $('#c-src').onchange = () => { $('#c-src-other').hidden = $('#c-src').value !== '其他'; };
  const finishImport = (result) => {
    const accepted = result.accepted?.length || 0;
    const reasons = (result.rejected || []).map((row) => row.reason).filter(Boolean);
    rememberImport({
      ok: accepted ? `写入 ${accepted} 条` : '',
      bad: reasons.length ? [`拒绝 ${reasons.length} 条`, ...reasons].join('\n') : ''
    });
    contacts();
  };
  const failImport = (err) => {
    const text = err?.message || '请求失败';
    rememberImport({ bad: text });
    const node = $('#c-msg');
    if (!node) return;
    node.innerHTML = `<p class="import-msg bad"></p>`;
    node.querySelector('p').textContent = text;
  };
  $('#c-add').onclick = async () => {
    const rawTime = $('#c-at').value;
    if (!rawTime) { failImport({ message: '同意时间不能为空' }); return; }
    const grantedAt = rawTime.replace('T', ' ');
    if (grantedAt > nowBeijingInput().replace('T', ' ')) { failImport({ message: '同意时间不能晚于当前时间' }); return; }
    const source = $('#c-src').value === '其他' ? $('#c-src-other').value.trim() : $('#c-src').value;
    try {
      const result = await api('/api/admin/contacts', { method: 'POST', body: { rows: [{ name: $('#c-name').value, company: $('#c-co').value, phone: $('#c-phone').value, product: $('#c-prod').value, consent: { granted: true, source, evidence: $('#c-ev').value, grantedAt } }] } });
      finishImport(result);
    } catch (err) {
      if (err.data && Array.isArray(err.data.rejected)) finishImport(err.data);
      else failImport(err);
    }
  };
  $('#c-csv').onclick = async () => {
    const file = $('#c-file').files && $('#c-file').files[0];
    if (!file) { failImport({ message: '请先选择 CSV 文件' }); return; }
    try {
      const result = await api('/api/admin/contacts', { method: 'POST', body: { csv: await file.text() } });
      finishImport(result);
    } catch (err) {
      if (err.data && Array.isArray(err.data.rejected)) finishImport(err.data);
      else failImport(err);
    }
  };
  $('#c-export').onclick = async () => {
    const res = await fetch('/api/admin/contacts/export', { method: 'POST', credentials: 'same-origin', headers: { 'X-Huike-Request': '1' } });
    if (!res.ok) {
      const data = await res.json().catch(() => ({}));
      failImport({ message: data.message || '导出失败' });
      return;
    }
    const blob = await res.blob();
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = 'contacts.csv';
    link.click();
    URL.revokeObjectURL(url);
  };
}

async function tasks() {
  const [list, people] = await Promise.all([api('/api/admin/tasks'), api('/api/admin/contacts')]);
  page('外呼任务', '演练线路在服务器上跑话术并打分。其他线路在真实拨号关闭时只挂起，不发请求。', `
    <div class="card"><div class="grid g4">
      <div class="fi"><label>任务名</label><input id="t-name" placeholder="例如票务邀约演练"></div>
      <div class="fi"><label>产品</label><select id="t-prod"><option>票务系统</option><option>电商商城</option><option>多业态系统</option><option>软件定制开发</option></select></div>
      <div class="fi"><label>线路</label><select id="t-line"><option value="drill">本地演练</option><option value="yunfu">云蝠新平台</option><option value="yunfu-task">云蝠旧版任务</option><option value="yunfu-saas-mcp">云蝠旧版 SaaS（MCP）</option><option value="freeswitch">FreeSWITCH</option><option value="aliyun">阿里云智能外呼</option></select></div>
      <div class="fi"><label>并发</label><input id="t-con" value="2"></div>
      <div class="fi"><label>开始</label><input id="t-a" value="00:00"></div>
      <div class="fi"><label>结束</label><input id="t-b" value="23:59"></div>
    </div><button class="btn pr" id="t-add" type="button">创建任务</button> <span class="small muted">当前名单 ${people.contacts.length} 条。时段按北京时间。</span></div>
    <div class="card"><table><tr><th>任务</th><th>产品</th><th>线路</th><th>并发</th><th>时段</th><th>状态</th><th></th></tr>
      ${list.tasks.map((task) => `<tr><td><b>${esc(task.name)}</b><div class="small muted">${esc(task.note)}</div></td><td>${esc(task.product)}</td><td>${esc(task.provider)}</td><td>${task.concurrency}</td><td>${esc(task.windowStart)}-${esc(task.windowEnd)}</td><td>${esc(task.status)}</td><td><button class="btn sm pr" data-start="${task.id}" type="button">启动</button> <button class="btn sm" data-pause="${task.id}" type="button">暂停</button></td></tr>`).join('') || '<tr><td colspan="7">还没有任务</td></tr>'}
    </table></div>`);
  $('#t-add').onclick = async () => {
    try {
      await api('/api/admin/tasks', { method: 'POST', body: { name: $('#t-name').value, product: $('#t-prod').value, provider: $('#t-line').value, concurrency: Number($('#t-con').value), windowStart: $('#t-a').value, windowEnd: $('#t-b').value } });
      tasks();
    } catch (err) { showError(err); }
  };
  document.querySelectorAll('[data-start]').forEach((btn) => { btn.onclick = async () => { try { await api(`/api/admin/tasks/${btn.dataset.start}/start`, { method: 'POST' }); tasks(); } catch (err) { showError(err); } }; });
  document.querySelectorAll('[data-pause]').forEach((btn) => { btn.onclick = async () => { try { await api(`/api/admin/tasks/${btn.dataset.pause}/pause`, { method: 'POST' }); tasks(); } catch (err) { showError(err); } }; });
}

async function scripts() {
  const data = await api('/api/admin/scripts');
  const row = data.scripts[0];
  page('AI话术', '四条产品线各自保存。演练和外呼都读这里的开场、探需求和加微话术。', `
    <div class="tabs" id="script-tabs">${data.scripts.map((item) => `<button type="button" data-prod="${esc(item.product)}" class="${item.product === row.product ? 'on' : ''}">${esc(item.product)}</button>`).join('')}</div>
    <div class="card" id="script-form"></div>`);
  const draw = (product) => {
    const item = data.scripts.find((row) => row.product === product);
    const labels = { opening: '开场白', discover: '需求探询', pitch: '产品说明', price: '报价口径', wechatAsk: '加微询问', wechatYes: '同意加微后', reject: '拒绝结束', busy: '不方便' };
    $('#script-form').innerHTML = Object.keys(labels).map((key) => `<div class="fi"><label>${labels[key]}</label><textarea id="s-${key}" rows="2">${esc(item[key])}</textarea></div>`).join('') + `<button class="btn pr" id="s-save" type="button">保存 ${esc(product)}</button>`;
    $('#s-save').onclick = async () => {
      const body = {};
      ['opening', 'discover', 'pitch', 'price', 'wechatAsk', 'wechatYes', 'reject', 'busy'].forEach((key) => { body[key] = $(`#s-${key}`).value; });
      try {
        await api(`/api/admin/scripts/${encodeURIComponent(product)}`, { method: 'PUT', body });
        scripts();
      } catch (err) { showError(err); }
    };
  };
  draw(row.product);
  document.querySelectorAll('#script-tabs button').forEach((btn) => { btn.onclick = () => { document.querySelectorAll('#script-tabs button').forEach((el) => el.classList.remove('on')); btn.classList.add('on'); draw(btn.dataset.prod); }; });
}

async function calls() {
  const data = await api('/api/admin/calls');
  page('通话记录', '演练记录 realCall 为否。等级按客户回答里的需要、不需要、多少钱、加微信、别打了来判定。', `
    <div class="card"><table><tr><th>时间（北京时间）</th><th>客户</th><th>号码</th><th>产品</th><th>线路</th><th>等级</th><th>真实拨号</th><th>录音</th><th></th></tr>
      ${data.calls.map((row) => `<tr><td class="small">${esc(beijing(row.createdAt))}</td><td><b>${esc(row.name)}</b><div class="small muted">${esc(row.company)}</div></td><td>${esc(row.phone)}</td><td>${esc(row.product)}</td><td>${esc(row.provider)}</td><td>${row.grade ? `<span class="tag ${esc(row.grade)}">${esc(row.grade)}级</span>` : '—'}</td><td>${row.realCall ? '是' : '否'}</td><td>${row.recordingUrl ? `<audio controls src="${esc(row.recordingUrl)}"></audio>` : '<span class="small muted">无录音</span>'}</td><td><button class="btn sm" data-call="${row.id}" type="button">转写</button></td></tr>`).join('') || '<tr><td colspan="9">还没有通话</td></tr>'}
    </table><div id="transcript" class="mt"></div></div>`);
  document.querySelectorAll('[data-call]').forEach((btn) => {
    btn.onclick = async () => {
      const detail = await api(`/api/admin/calls/${btn.dataset.call}`);
      $('#transcript').innerHTML = `<h3>${esc(detail.call.grade || '未定级')} · ${esc(detail.call.gradeReason)}</h3>` + (detail.call.transcript || []).map((line) => `<div class="tr-line"><span class="sp ${line.role === 'agent' ? 'ai' : 'cu'}">${speaker(line.role)}</span><div>${esc(line.text)}</div></div>`).join('');
    };
  });
}

async function blocklist() {
  const data = await api('/api/admin/suppressions');
  page('拒呼名单', '客户说不需要或别打了之后，号码写在这里。之后新建任务和启动前都会跳过，不能再进入待呼。', `
    <div class="alert">拒呼一旦写入就会拦住再次外呼。本页不提供解除，避免误把拒绝过的号码打回去。</div>
    <div class="card"><table><tr><th>号码</th><th>原因</th><th>时间（北京时间）</th></tr>
      ${data.suppressions.map((row) => `<tr><td>${esc(row.phone)}</td><td>${esc(row.reason)}</td><td class="small">${esc(beijing(row.createdAt))}</td></tr>`).join('') || '<tr><td colspan="3">还没有拒呼号码</td></tr>'}
    </table></div>`);
}

async function knowledge() {
  page('知识库 / CRM', '外部知识库和完整 CRM 还没接。接待目前只用本机规则回复。', `
    <div class="card"><h3>知识库 <span class="tag warn">待接入</span></h3><p>这里预留给话术知识库。当前不调用外部检索，也不会上传客户对话。</p></div>
    <div class="card"><h3>客户档案 <span class="tag warn">待接入</span></h3><p>线索池只保留本次外呼产生的姓名、公司和意向。更深的 CRM 字段待接入。</p></div>`);
}

async function leads() {
  const data = await api('/api/admin/leads');
  const assignees = me.role === 'agent' ? { users: [] } : await api('/api/admin/assignees');
  const canAssign = me.role !== 'agent';
  const noteButton = (row) => `<button class="btn sm note-open" data-open-note="${row.id}" type="button">${row.note ? esc(row.note) : '写备注'}</button>`;
  const noteEditor = (row) => {
    const draft = Object.prototype.hasOwnProperty.call(noteDrafts, row.id) ? noteDrafts[row.id] : null;
    const text = draft === null ? (row.note || '') : draft;
    return `<div class="note-editor"><textarea data-note="${row.id}" rows="3">${esc(text)}</textarea><button class="btn sm" data-save-note="${row.id}" type="button">保存</button></div>`;
  };
  const noteOpen = (row) => Object.prototype.hasOwnProperty.call(noteDrafts, row.id);
  const actions = (row) => canAssign ? `<div class="stack"><select data-assign="${row.id}"><option value="">未分配</option>${assignees.users.map((user) => `<option value="${user.id}" ${user.id === row.assigneeId ? 'selected' : ''}>${esc(user.displayName)}</option>`).join('')}</select><button class="btn sm" data-stage="${row.id}" type="button">推进阶段</button></div>` : '';
  page('线索池', me.role === 'agent' ? '这里只显示分配给你的线索。号码已脱敏，可以写跟进备注。' : 'A/B 通话自动入库。管理员和运营可以把线索分给坐席。', `
    <div class="card lead-table"><table class="fit"><tr><th>客户</th><th>号码</th><th>产品</th><th>等级</th><th>阶段</th><th>坐席</th><th>跟进</th><th></th></tr>
      ${data.leads.map((row) => `<tr><td><b>${esc(row.name)}</b><div class="small muted">${esc(row.company)}</div><div class="small muted lead-time">${esc(beijing(row.createdAt))}</div></td><td>${esc(row.phone)}</td><td>${esc(row.product)}</td><td><span class="tag ${esc(row.grade)}">${esc(row.grade)}级</span></td><td>${esc(row.stage)}</td><td>${esc(row.assigneeName || '未分配')}</td><td class="note-cell">${noteButton(row)}</td><td>${actions(row)}</td></tr><tr class="note-row" data-note-row="${row.id}" ${noteOpen(row) ? '' : 'hidden'}><td colspan="8">${noteEditor(row)}</td></tr>`).join('') || '<tr><td colspan="8">还没有线索</td></tr>'}
    </table></div>
    <div class="lead-cards">${data.leads.map((row) => `<article class="lead-card"><b>${esc(row.name)}</b><div class="small muted">${esc(row.company)}</div><div>${esc(row.phone)}</div><div>意向 <span class="tag ${esc(row.grade)}">${esc(row.grade)}级</span> · ${esc(row.product)}</div><div>状态 ${esc(row.stage)}${row.assigneeName ? ` · ${esc(row.assigneeName)}` : ''}</div><div class="lead-time">${esc(beijing(row.createdAt))}</div><div class="note-cell">${noteButton(row)}</div><div class="note-panel" ${noteOpen(row) ? '' : 'hidden'}>${noteEditor(row)}</div>${actions(row)}</article>`).join('') || '<p class="muted">还没有线索</p>'}</div>`);
  const order = ['新线索', '已加微', '需求确认', '方案报价', '赢单'];
  document.querySelectorAll('[data-stage]').forEach((btn) => {
    btn.onclick = async () => {
      const current = data.leads.find((row) => row.id === btn.dataset.stage);
      const next = order[Math.min(order.indexOf(current.stage) + 1, order.length - 1)];
      stashOpenNotes();
      try {
        await api(`/api/admin/leads/${btn.dataset.stage}/stage`, { method: 'POST', body: { stage: next } });
        leads();
      } catch (err) { showError(err); }
    };
  });
  document.querySelectorAll('[data-assign]').forEach((select) => {
    select.onchange = async () => {
      stashOpenNotes();
      try {
        await api(`/api/admin/leads/${select.dataset.assign}/assign`, { method: 'POST', body: { userId: select.value } });
        leads();
      } catch (err) { showError(err); }
    };
  });
  document.querySelectorAll('[data-open-note]').forEach((btn) => {
    btn.onclick = () => {
      const card = btn.closest('.lead-card');
      const editor = card
        ? card.querySelector('.note-panel')
        : document.querySelector(`.lead-table tr[data-note-row="${btn.dataset.openNote}"]`);
      if (!editor) return;
      editor.hidden = !editor.hidden;
      if (editor.hidden) delete noteDrafts[btn.dataset.openNote];
      else editor.querySelector('textarea').focus();
    };
  });
  document.querySelectorAll('[data-save-note]').forEach((btn) => {
    btn.onclick = async () => {
      const input = [...document.querySelectorAll(`[data-note="${btn.dataset.saveNote}"]`)].find((el) => el.offsetParent !== null) || document.querySelector(`[data-note="${btn.dataset.saveNote}"]`);
      try {
        await api(`/api/admin/leads/${btn.dataset.saveNote}/note`, { method: 'POST', body: { note: input.value } });
        delete noteDrafts[btn.dataset.saveNote];
        leads();
      } catch (err) { showError(err); }
    };
  });
}

async function accounts() {
  const data = await api('/api/admin/users');
  page('账号管理', '新建账号后，对方第一次登录必须修改密码。停用会立刻让该账号的登录失效。', `
    <div class="card"><h3>新建账号</h3>
      <div class="grid g4">
        <div class="fi"><label>用户名</label><input id="u-name" placeholder="例如 sales01"></div>
        <div class="fi"><label>显示名</label><input id="u-display" placeholder="张三"></div>
        <div class="fi"><label>角色</label><select id="u-role"><option value="ops">运营</option><option value="agent">坐席</option><option value="admin">管理员</option></select></div>
        <div class="fi"><label>初始密码</label><input id="u-pass" type="password" placeholder="至少10位，含字母和数字"></div>
      </div>
      <button class="btn pr" id="u-add" type="button">创建</button>
      <p id="u-msg" class="small muted"></p>
    </div>
    <div class="card"><table><tr><th>账号</th><th>角色</th><th>状态</th><th>最后登录</th><th></th></tr>
      ${data.users.map((user) => `<tr><td><b>${esc(user.displayName)}</b><div class="small muted">${esc(user.username)}</div></td><td><select data-role="${user.id}">${['admin', 'ops', 'agent'].map((role) => `<option value="${role}" ${user.role === role ? 'selected' : ''}>${ROLE_NAME[role]}</option>`).join('')}</select></td><td>${esc(user.status)}</td><td class="small">${esc(beijing(user.lastLoginAt))}</td><td><button class="btn sm" data-toggle="${user.id}" data-status="${user.status === '启用' ? '停用' : '启用'}" type="button">${user.status === '启用' ? '停用' : '启用'}</button> <button class="btn sm" data-reset="${user.id}" type="button">重置密码</button></td></tr>`).join('')}
    </table></div>`);
  $('#u-add').onclick = async () => {
    try {
      await api('/api/admin/users', { method: 'POST', body: { username: $('#u-name').value, displayName: $('#u-display').value, role: $('#u-role').value, password: $('#u-pass').value } });
      accounts();
    } catch (err) { $('#u-msg').textContent = err.message; }
  };
  document.querySelectorAll('[data-role]').forEach((select) => {
    select.dataset.prev = select.value;
    select.onchange = async () => {
      const name = select.closest('tr').querySelector('b').textContent;
      if (!window.confirm(`确定把「${name}」的角色改为${ROLE_NAME[select.value]}？`)) {
        select.value = select.dataset.prev;
        return;
      }
      try { await api(`/api/admin/users/${select.dataset.role}`, { method: 'POST', body: { role: select.value } }); accounts(); }
      catch (err) { window.alert(err.message); accounts(); }
    };
  });
  document.querySelectorAll('[data-toggle]').forEach((btn) => {
    btn.onclick = async () => {
      const name = btn.closest('tr').querySelector('b').textContent;
      const next = btn.dataset.status;
      if (!window.confirm(`确定${next}「${name}」？停用会立刻让该账号退出登录。`)) return;
      try { await api(`/api/admin/users/${btn.dataset.toggle}`, { method: 'POST', body: { status: next } }); accounts(); }
      catch (err) { window.alert(err.message); }
    };
  });
  document.querySelectorAll('[data-reset]').forEach((btn) => {
    btn.onclick = async () => {
      const name = btn.closest('tr').querySelector('b').textContent;
      if (!window.confirm(`确定重置「${name}」的密码？该账号的全部登录会失效。`)) return;
      const password = window.prompt('输入新的初始密码（至少 10 位，含字母和数字）');
      if (!password) return;
      try { await api(`/api/admin/users/${btn.dataset.reset}/reset`, { method: 'POST', body: { password } }); accounts(); }
      catch (err) { window.alert(err.message); }
    };
  });
}

async function audit(pageNo = 1) {
  const data = await api(`/api/admin/audit?page=${pageNo}&pageSize=50`);
  const pages = Math.max(1, Math.ceil((data.total || 0) / (data.pageSize || 50)));
  page('操作日志', '记录登录成功、登录失败、锁定、导入、任务、导出、拒呼、平台配置和账号变更。一般日志保留 180 天且至少 10000 条。登录失败最多 5000 条，同一 IP 每分钟最多 20 条。不记录密码。', `
    <div class="card"><table><tr><th>时间（北京时间）</th><th>谁</th><th>动作</th><th>说明</th></tr>
      ${(data.logs || []).map((row) => `<tr><td class="small">${esc(beijing(row.createdAt))}</td><td>${esc(row.username)}</td><td>${esc(row.action)}</td><td>${esc(row.detail)}</td></tr>`).join('') || '<tr><td colspan="4">还没有记录</td></tr>'}
    </table>
    <div class="btns mt"><button class="btn sm" id="audit-prev" type="button" ${pageNo <= 1 ? 'disabled' : ''}>上一页</button><span class="small">第 ${pageNo} / ${pages} 页，共 ${data.total || 0} 条</span><button class="btn sm" id="audit-next" type="button" ${pageNo >= pages ? 'disabled' : ''}>下一页</button></div>
    </div>`);
  $('#audit-prev').onclick = () => audit(pageNo - 1);
  $('#audit-next').onclick = () => audit(pageNo + 1);
}

async function wecom() {
  const data = await api('/api/admin/wecom');
  page('自动加企业微信', '通道未配置时队列停在「待配置」。处理队列只有在平台接入里启用并填写发送地址后才会投递。', `
    <div class="btns"><button class="btn pr" id="wx-go" type="button">处理队列</button></div>
    <p id="wx-msg" class="small muted"></p>
    <div class="card"><table><tr><th>客户</th><th>号码</th><th>产品</th><th>等级</th><th>状态</th><th>说明</th></tr>
      ${data.queue.map((row) => `<tr><td>${esc(row.name)}</td><td>${esc(row.phone)}</td><td>${esc(row.product)}</td><td>${esc(row.grade)}</td><td>${esc(row.status)}</td><td>${esc(row.detail)}</td></tr>`).join('') || '<tr><td colspan="6">队列是空的</td></tr>'}
    </table></div>`);
  $('#wx-go').onclick = async () => {
    try {
      const result = await api('/api/admin/wecom/process', { method: 'POST' });
      $('#wx-msg').textContent = result.message;
      setTimeout(wecom, 500);
    } catch (err) { showError(err); }
  };
}

async function inbox() {
  const data = await api('/api/admin/threads');
  const first = data.threads[0];
  page('微信AI接待', '大模型未配置或未打开调用时，回复来自规则，不产生模型费用。', `
    <div class="card"><div class="tabs" id="th-tabs">${data.threads.map((thread) => `<button type="button" data-th="${thread.id}">${esc(thread.name)} · ${esc(thread.grade)}</button>`).join('') || '<span class="muted">还没有会话</span>'}</div>
      <div class="btns"><button class="btn" id="handoff" type="button">转人工</button></div>
      <div id="msgs"></div>
      <div class="flex mt"><input id="say" style="flex:1" placeholder="输入客户的话"><button class="btn pr" id="send" type="button">发送</button></div>
    </div>`);
  let current = first && first.id;
  const draw = async (id) => {
    current = id;
    const detail = await api(`/api/admin/threads/${id}`);
    $('#msgs').innerHTML = detail.thread.messages.map((msg) => `<div class="tr-line"><span class="sp ${msg.role === 'agent' || msg.role === 'ai' ? 'ai' : 'cu'}">${speaker(msg.role)}</span><div>${esc(msg.body)}</div></div>`).join('');
  };
  if (current) draw(current);
  document.querySelectorAll('[data-th]').forEach((btn) => { btn.onclick = () => draw(btn.dataset.th); });
  $('#send').onclick = async () => {
    if (!current) return;
    try {
      await api(`/api/admin/threads/${current}`, { method: 'POST', body: { text: $('#say').value } });
      $('#say').value = '';
      draw(current);
    } catch (err) { showError(err); }
  };
  $('#handoff').onclick = async () => {
    if (!current) return;
    try {
      await api(`/api/admin/threads/${current}/handoff`, { method: 'POST' });
      draw(current);
    } catch (err) { showError(err); }
  };
}

async function market() {
  const data = await api('/api/admin/market');
  page('线索售卖 / 代理', '按条标价和代理分佣存在本机。这里不收款、不打款。', `
    <div class="grid g2">
      <div class="card"><h3>线索商品</h3><table><tr><th>名称</th><th>等级</th><th>单价</th><th>规则</th></tr>${data.skus.map((sku) => `<tr><td>${esc(sku.name)}</td><td>${esc(sku.grade)}</td><td>¥${sku.price_yuan}</td><td class="small">${esc(sku.rule)}</td></tr>`).join('')}</table>
        <div class="grid g2 mt"><div class="fi"><label>名称</label><input id="sku-name" placeholder="例如商城 B 级"></div><div class="fi"><label>等级</label><select id="sku-grade"><option>B</option><option>A</option><option>C</option></select></div><div class="fi"><label>单价（元）</label><input id="sku-price" placeholder="例如 45"></div></div>
        <button class="btn pr" id="sku-add" type="button">添加商品</button></div>
      <div class="card"><h3>代理</h3><table><tr><th>名称</th><th>分佣</th><th>状态</th></tr>${data.agents.map((agent) => `<tr><td>${esc(agent.name)}</td><td>${agent.rate_percent}%</td><td>${esc(agent.status)}</td></tr>`).join('')}</table>
        <div class="grid g2 mt"><div class="fi"><label>名称</label><input id="ag-name" placeholder="渠道名"></div><div class="fi"><label>分佣 %</label><input id="ag-rate" placeholder="例如 15"></div></div>
        <button class="btn" id="ag-add" type="button">添加代理</button></div>
    </div>`);
  $('#sku-add').onclick = async () => { try { await api('/api/admin/skus', { method: 'POST', body: { name: $('#sku-name').value, grade: $('#sku-grade').value, priceYuan: Number($('#sku-price').value), rule: '后台新增' } }); market(); } catch (err) { showError(err); } };
  $('#ag-add').onclick = async () => { try { await api('/api/admin/agents', { method: 'POST', body: { name: $('#ag-name').value, ratePercent: Number($('#ag-rate').value) } }); market(); } catch (err) { showError(err); } };
}

async function settings() {
  const data = await api('/api/admin/integrations');
  const flash = savedSettings();
  page('平台接入', '密钥加密后存在数据库，页面只显示掩码。留空表示不修改已保存的密钥。测试连接不会拨号，也不会向大模型或短信通道发内容。', `
    ${flash ? `<div id="settings-banner" class="alert ${flash.ok ? 'info' : 'bad'}"><span>${esc(flash.text)}</span> <button class="btn sm" id="settings-close" type="button">关闭</button></div>` : '<div id="settings-banner" class="alert bad" hidden></div>'}
    <div class="alert info">这些卡片现在可以空着。线路、号码、识别、合成、模型和企微都等以后再填。本地演练默认开启，用来把产品流程跑通。</div>
    <div class="cfg-grid">${data.integrations.map((item) => card(item)).join('')}</div>`);
  if (flash) {
    const msg = document.querySelector(`#card-${flash.id} [data-msg]`);
    if (msg) {
      msg.className = flash.ok ? 'alert info' : 'alert bad';
      msg.textContent = flash.text;
    }
  }
  const close = document.getElementById('settings-close');
  if (close) close.onclick = () => clearSettings();
  document.querySelectorAll('[data-save]').forEach((btn) => { btn.onclick = () => saveCard(btn.dataset.save); });
  document.querySelectorAll('[data-test]').forEach((btn) => { btn.onclick = () => testCard(btn.dataset.test); });
  document.querySelectorAll('[data-load]').forEach((btn) => { btn.onclick = () => loadSaas(btn.dataset.load); });
}

function showCardMessage(id, text, ok) {
  rememberSettings(id, text, ok);
  const msg = document.querySelector(`#card-${id} [data-msg]`);
  if (msg) {
    msg.className = ok ? 'alert info' : 'alert bad';
    msg.textContent = text;
  }
  let banner = document.getElementById('settings-banner');
  if (!banner) {
    banner = document.createElement('div');
    banner.id = 'settings-banner';
    document.querySelector('#view .sheet')?.prepend(banner);
  }
  banner.hidden = false;
  banner.className = ok ? 'alert info' : 'alert bad';
  banner.innerHTML = `<span></span> <button class="btn sm" id="settings-close" type="button">关闭</button>`;
  banner.querySelector('span').textContent = text;
  document.getElementById('settings-close').onclick = () => clearSettings();
  banner.scrollIntoView({ block: 'nearest' });
}

function card(item) {
  const fields = item.fieldDefs.map((field) => {
    if (field.secret) {
      const secret = item.secrets[field.key] || { set: false, mask: '' };
      const hint = field.presenceOnly ? (secret.set ? '已填写' : '未填写') : (secret.set ? secret.mask : (field.placeholder || '未设置'));
      return `<div class="fi"><label>${esc(field.label)}${field.required ? ' *' : ''}</label><input data-secret="${esc(field.key)}" placeholder="${esc(hint)}" autocomplete="off">${field.presenceOnly ? `<span class="small muted">${secret.set ? '已填写' : '未填写'}</span>` : ''}</div>`;
    }
    return `<div class="fi"><label>${esc(field.label)}${field.required ? ' *' : ''}</label><input data-field="${esc(field.key)}" value="${esc(item.fields[field.key] || '')}" placeholder="${esc(field.placeholder || '')}"></div>`;
  }).join('');
  return `<div class="card cfg-card" id="card-${esc(item.id)}"><h3>${esc(item.name)} <span class="tag ${item.status === '连接正常' ? 'ok' : item.status === '失败' ? 'err' : item.status === '已配置' ? 'p' : ''}">${esc(item.status)}</span></h3>
    <p class="small muted">${esc(item.help)}</p>
    <label class="small"><input type="checkbox" data-enabled ${item.enabled ? 'checked' : ''}> 启用</label>
    ${fields}
    <div class="btns"><button class="btn" type="button" data-save="${esc(item.id)}">保存</button><button class="btn pr" type="button" data-test="${esc(item.id)}">测试连接</button>${item.id === 'yunfu-saas-mcp' ? '<button class="btn" type="button" data-load="yunfu-saas-mcp">从云蝠读取</button>' : ''}</div>
    <p class="small" data-msg>${esc(item.testMessage || '')}</p></div>`;
}

async function saveCard(id) {
  const root = document.getElementById(`card-${id}`);
  const fields = {};
  const secrets = {};
  root.querySelectorAll('[data-field]').forEach((input) => { fields[input.dataset.field] = input.value; });
  root.querySelectorAll('[data-secret]').forEach((input) => { if (input.value.trim()) secrets[input.dataset.secret] = input.value.trim(); });
  try {
    await api(`/api/admin/integrations/${id}`, { method: 'PUT', body: { enabled: root.querySelector('[data-enabled]').checked, fields, secrets } });
    rememberSettings(id, '已保存。密钥不会显示在页面上。', true);
    settings();
  } catch (err) { showCardMessage(id, err.message || '保存失败', false); }
}

async function loadSaas(id) {
  const root = document.getElementById(`card-${id}`);
  try {
    const data = await api(`/api/admin/integrations/${id}/options`, { method: 'POST' });
    const line = root.querySelector('[data-field="lineId"]');
    const script = root.querySelector('[data-field="extension"]');
    const dial = root.querySelector('[data-field="dialTimeId"]');
    if (line && data.lines[0] && !line.value) line.value = data.lines[0].id;
    if (script && data.scripts[0] && !script.value) script.value = data.scripts[0].id;
    if (dial && data.dialTimes[0] && !dial.value) dial.value = data.dialTimes[0].id;
    showCardMessage(id, `线路 ${data.lines.length} 条，话术 ${data.scripts.length} 个。只读，没有拨号。`, true);
  } catch (err) { showCardMessage(id, err.message || '读取失败', false); }
}

async function testCard(id) {
  try {
    const result = await api(`/api/admin/integrations/${id}/test`, { method: 'POST' });
    const ok = result.status === '连接正常';
    rememberSettings(id, `${result.status}：${result.message}`, ok);
    settings();
  } catch (err) { showCardMessage(id, err.message || '连接失败', false); }
}

api('/api/admin/me').then(boot).catch(() => showLogin());
