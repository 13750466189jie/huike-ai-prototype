/** 云蝠旧版 SaaS 的 MCP 客户端。无会话，每次请求自带 Authorization。写工具只在调用方确认真实拨号后才带 confirm。 */

const DEFAULT_URL = 'https://ai.telrobot.top/cli/mcp';

export function safeText(message, apiKey) {
  let text = String(message || '');
  if (apiKey) text = text.split(String(apiKey)).join('[redacted]');
  return text.slice(0, 300);
}

export async function mcpCall({ mcpUrl, apiKey, tool, args, fetchImpl, timeoutMs = 15000 }) {
  const fetchFn = fetchImpl;
  if (!fetchFn) throw coded('云蝠 MCP 没有可用的请求函数', 'NO_FETCH');
  let res;
  try {
    res = await fetchFn(mcpUrl || DEFAULT_URL, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream'
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: tool, arguments: args || {} }
      }),
      signal: AbortSignal.timeout(timeoutMs)
    });
  } catch {
    throw coded('云蝠 MCP 请求超时或网络失败', 'PROVIDER_TIMEOUT');
  }
  const raw = await res.text();
  if (res.status === 401) throw coded('云蝠密钥失效', 'KEY_INVALID');
  if (!res.ok) throw coded(`云蝠 MCP HTTP ${res.status}`, 'PROVIDER_HTTP');
  let body;
  try { body = JSON.parse(raw); } catch { throw coded('云蝠返回不是 JSON', 'BAD_RESPONSE'); }
  const result = body.result || {};
  const data = result.structuredContent || readContent(result);
  if (result.isError || data?.success === false) {
    throw coded(safeText(data?.message || '云蝠业务失败', apiKey), data?.error_code || 'PROVIDER_ERROR');
  }
  return data || {};
}

function readContent(result) {
  const text = result.content?.[0]?.text;
  if (!text) return {};
  try { return JSON.parse(text); } catch { return {}; }
}

function coded(message, code) {
  const err = new Error(message);
  err.code = code;
  return err;
}

export function checkPermissions(opts) {
  return mcpCall({ ...opts, tool: 'mcp_permissions_check', args: {} });
}

export function readAccount(opts) {
  return mcpCall({ ...opts, tool: 'account_data', args: { range: 'today' } });
}

export function readInitData(opts) {
  return mcpCall({ ...opts, tool: 'task_init_data', args: {} });
}

export function listRecords(opts) {
  return mcpCall({ ...opts, tool: 'task_records_list', args: opts.args });
}

export function readTranscript(opts) {
  return mcpCall({ ...opts, tool: 'task_records_transcript', args: { task_id: opts.taskId, record_id: opts.recordId } });
}

export function readQuality(opts) {
  return mcpCall({ ...opts, tool: 'task_records_quality_check', args: { task_id: opts.taskId, record_id: opts.recordId } });
}

function writeCall(opts, tool, args) {
  if (opts.live !== true) throw coded('真实拨号未开启，没有调用云蝠写工具', 'LIVE_OFF');
  return mcpCall({ ...opts, tool, args: { ...args, confirm: true } });
}

export function createTask(opts) {
  return writeCall(opts, 'task_add', {
    name: opts.name,
    extension: String(opts.extension),
    line: String(opts.line),
    task_type: Number(opts.taskType || 7),
    enable_type: 2,
    dial_time: opts.dialTimeId ? Number(opts.dialTimeId) : undefined
  });
}

export async function addNumbers(opts) {
  const phones = (opts.phones || []).map((item) => String(item).replace(/\D/g, '')).filter((item) => /^[0-9]{5,20}$/.test(item));
  const batches = [];
  for (let i = 0; i < phones.length; i += 500) batches.push(phones.slice(i, i + 500));
  const results = [];
  for (const batch of batches) {
    results.push(await writeCall(opts, 'number_batch_add', { task_id: String(opts.taskId), phones: batch, to_crm: false }));
  }
  return results;
}

export function activateTask(opts) {
  return writeCall(opts, 'task_activate', { task_id: String(opts.taskId) });
}

export function startTask(opts) {
  return writeCall(opts, 'task_start', { task_id: String(opts.taskId) });
}

export function stopTask(opts) {
  return writeCall(opts, 'task_stop', { task_id: String(opts.taskId) });
}

export function accountBalance(payload) {
  const snap = payload?.data?.bill?.account_snapshot || payload?.data?.account_snapshot || payload?.data || {};
  const value = snap.balance;
  return Number.isFinite(Number(value)) ? Number(value) : 0;
}

export function permissionCount(payload) {
  const list = payload?.data?.capabilities || payload?.capabilities || [];
  return Array.isArray(list) ? list.filter((item) => item.authorized).length : 0;
}

export function initOptions(payload) {
  const meta = payload?.data?.meta || payload?.meta || {};
  const lines = (meta.caller_line_list || []).map((item) => ({ id: String(item.line_id || item.id || ''), name: item.name || '' })).filter((item) => item.id);
  const scripts = []
    .concat(meta.voice_agent || [], meta.outbound_group || [], meta.robots || [], meta.big_model_labels || [])
    .map((item) => ({ id: String(item.id || item.group_id || ''), name: item.name || '' }))
    .filter((item) => item.id);
  const dialTimes = (meta.task_dial_times || []).map((item) => ({ id: String(item.id), name: item.name || '' }));
  return { lines, scripts, dialTimes };
}

export function pickTaskId(payload) {
  const data = payload?.data || payload || {};
  return String(data.task_id || data.id || data.task?.id || data.task?.task_id || '');
}

export function extractRecords(payload) {
  const data = payload?.data || {};
  const list = data.list || data.records || data.data || payload?.list || [];
  return Array.isArray(list) ? list : [];
}

export function recordIdentity(row) {
  return String(row?.record_id || row?.id || row?.call_id || '');
}

/** 默认 A/B/C 照映。云蝠 D 不自动拒呼，只有明确拒绝或投诉才记 D。 */
export function mapIntention(raw, label, customMap) {
  const text = `${raw || ''} ${label || ''}`.trim();
  if (/投诉/.test(text)) return { grade: 'D', reason: '客户投诉', raw: text };
  if (/拒绝/.test(text)) return { grade: 'D', reason: '客户拒绝', raw: text };
  const table = parseMap(customMap);
  const letter = String(raw || label || '').match(/\b([A-F])\b/i)?.[1]?.toUpperCase()
    || String(raw || label || '').match(/([A-F])级/i)?.[1]?.toUpperCase();
  if (/忙/.test(text) || letter === 'D') return { grade: table.D && table.D !== 'D' ? table.D : 'C', reason: text || '云蝠 D 不自动拒呼', raw: text };
  if (letter === 'A' || letter === 'B' || letter === 'C') {
    const grade = table[letter] && table[letter] !== 'D' ? table[letter] : letter;
    return { grade, reason: text, raw: text };
  }
  if (letter === 'E' || letter === 'F') return { grade: null, reason: text, raw: text };
  return { grade: null, reason: text, raw: text };
}

function parseMap(text) {
  const table = { A: 'A', B: 'B', C: 'C' };
  for (const line of String(text || '').split(/\n|,/)) {
    const match = line.trim().match(/^([A-F])\s*[=:]\s*([A-D])$/i);
    if (match && match[2].toUpperCase() !== 'D') table[match[1].toUpperCase()] = match[2].toUpperCase();
  }
  return table;
}

export async function launchSaasOutbound(opts) {
  if (opts.live !== true || opts.enabled !== true) {
    return { started: false, reason: '真实拨号未开启或云蝠卡片未启用，没有调用云蝠写工具' };
  }
  const account = await readAccount(opts);
  const balance = accountBalance(account);
  if (balance <= 0) return { started: false, reason: '云蝠余额为 0，未启动' };
  if (!opts.line || !opts.extension) return { started: false, reason: '还没有线路或话术，未调用云蝠写工具' };
  let taskId = opts.existingTaskId || '';
  if (!taskId) {
    const created = await createTask(opts);
    taskId = pickTaskId(created);
    if (!taskId) return { started: false, reason: '云蝠没有返回任务编号，未继续导号' };
  }
  if (opts.phones?.length) await addNumbers({ ...opts, taskId, phones: opts.phones });
  try { await activateTask({ ...opts, taskId }); } catch (err) {
    if (!/已激活/.test(err.message || '')) throw err;
  }
  await startTask({ ...opts, taskId });
  return { started: true, taskId, balance };
}
