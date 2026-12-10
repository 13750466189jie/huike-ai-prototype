import { createHmac, randomUUID } from 'node:crypto';

/**
 * 阿里云智能外呼 OutboundBot 2025-11-11。
 * CreateCampaign 字段来自：
 * https://help.aliyun.com/zh/ccs/outbound-bot/developer-reference/api-outboundbot-2025-11-11-createcampaign
 * ListInstances 字段来自：
 * https://help.aliyun.com/zh/ccs/outbound-bot/developer-reference/api-outboundbot-2025-11-11-listinstances
 * 测试连接只调用 ListInstances。
 */

const VERSION = '2025-11-11';

function percentEncode(text) {
  return encodeURIComponent(text)
    .replace(/!/g, '%21')
    .replace(/'/g, '%27')
    .replace(/\(/g, '%28')
    .replace(/\)/g, '%29')
    .replace(/\*/g, '%2A')
    .replace(/%7E/g, '~');
}

export function signRpc(params, accessKeySecret) {
  const canonical = Object.keys(params).sort().map((key) => `${percentEncode(key)}=${percentEncode(params[key])}`).join('&');
  const stringToSign = `POST&${percentEncode('/')}&${percentEncode(canonical)}`;
  return createHmac('sha1', `${accessKeySecret}&`).update(stringToSign).digest('base64');
}

function commonParams(action, accessKeyId, now = new Date(), nonce = randomUUID()) {
  return {
    Action: action,
    Version: VERSION,
    Format: 'JSON',
    AccessKeyId: accessKeyId,
    SignatureMethod: 'HMAC-SHA1',
    SignatureVersion: '1.0',
    SignatureNonce: nonce,
    Timestamp: now.toISOString().replace(/\.\d{3}Z$/, 'Z')
  };
}

export function buildListInstancesRequest({ accessKeyId, accessKeySecret, regionId }, now, nonce) {
  const params = { ...commonParams('ListInstances', accessKeyId, now, nonce), PageNumber: '1', PageSize: '10', RegionId: regionId };
  params.Signature = signRpc(params, accessKeySecret);
  return {
    url: `https://outboundbot.${regionId}.aliyuncs.com/`,
    body: new URLSearchParams(params).toString()
  };
}

/** 只组装文档里出现过的 CreateCampaign 字段。调用方负责是否真的发送。 */
export function buildCreateCampaignParams({ instanceId, name, scriptId, callerId, startTime, endTime, phone, referenceId }) {
  const params = {
    InstanceId: instanceId,
    Name: name,
    StartTime: String(startTime),
    EndTime: String(endTime),
    CallableTime: JSON.stringify([{ beginTime: '09:00:00', endTime: '18:00:00' }]),
    ScriptId: scriptId,
    MaxAttemptCount: '1',
    MinAttemptInterval: '5',
    HolidayRestricted: 'true'
  };
  if (callerId) params['Numbers.1'] = callerId;
  if (phone) {
    params['Cases.1.PhoneNumber'] = phone;
    if (referenceId) params['Cases.1.ReferenceId'] = referenceId;
  }
  return params;
}

export async function testAliyunConnection(creds, fetchImpl, now, nonce) {
  const request = buildListInstancesRequest(creds, now, nonce);
  if (request.body.includes('PhoneNumber') || request.body.includes('CreateCampaign')) {
    throw new Error('测试连接不应包含拨号字段');
  }
  const res = await fetchImpl(request.url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: request.body,
    signal: AbortSignal.timeout(5000)
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok || json.Success === false) {
    const err = new Error(json.Message || `阿里云返回 HTTP ${res.status}`);
    err.code = 'PROVIDER_REJECTED';
    throw err;
  }
  return { instances: json.Data?.TotalCount ?? null };
}
