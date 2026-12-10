/**
 * 云蝠新平台拨号。路径和字段来自 2026-12-10 下载的接口手册：
 * https://chat.ccgpt.net/developers/download?format=markdown
 * POST /v1/operations/phone-calls.dial
 * GET  /v1/operations/phone-detail.read?view=call&id=
 * 手册写明：调用会产生真实电话并可能计费。调用方必须先经过 OUTBOUND_LIVE 开关。
 */

export function buildDialBody({ requestId, channelId, toE164, businessId }) {
  return {
    action: 'dial',
    requestId,
    channelId,
    to: toE164,
    businessId,
    confirmed: true
  };
}

export async function dialYunfu({ baseUrl, apiKey, channelId, toE164, businessId, requestId, idempotencyKey, fetchImpl }) {
  const url = `${baseUrl.replace(/\/$/, '')}/v1/operations/phone-calls.dial`;
  const body = buildDialBody({ requestId, channelId, toE164, businessId });
  const res = await fetchImpl(url, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${apiKey}`,
      'Idempotency-Key': idempotencyKey,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify(body)
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok || !json.call?.id) {
    const err = new Error(json.error || `云蝠拨号被拒绝，HTTP ${res.status}`);
    err.status = 502;
    err.code = 'PROVIDER_REJECTED';
    err.providerBody = json;
    throw err;
  }
  return json;
}

export async function readYunfuDetail({ baseUrl, apiKey, callId, fetchImpl }) {
  const url = `${baseUrl.replace(/\/$/, '')}/v1/operations/phone-detail.read?view=call&id=${encodeURIComponent(callId)}`;
  const res = await fetchImpl(url, {
    method: 'GET',
    headers: { Authorization: `Bearer ${apiKey}` }
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok || !json.call) {
    const err = new Error(json.error || `云蝠话单读取失败，HTTP ${res.status}`);
    err.status = 502;
    err.code = 'PROVIDER_DETAIL';
    throw err;
  }
  return json;
}

/**
 * 手册示例里的 messages 是空数组，没有给出每一句的字段名。
 * 只在元素本身是字符串，或带 text 字段时取出文字；其他形状不猜测。
 * 取不出客户原话时，等级必须是 null。
 */
export function customerTextsFromVoiceDetail(detail) {
  const messages = detail?.call?.messages;
  if (!Array.isArray(messages) || messages.length === 0) return { texts: [], note: '话单没有转写，不能打分' };
  const texts = [];
  for (const message of messages) {
    if (typeof message === 'string') {
      texts.push(message);
      continue;
    }
    if (message && typeof message.text === 'string' && message.text) {
      const role = String(message.role || '');
      if (!role || /customer|user|callee|客户|human/i.test(role)) texts.push(message.text);
    }
  }
  if (!texts.length) return { texts: [], note: '转写字段无法识别为客户原话，不能打分' };
  return { texts, note: '' };
}
