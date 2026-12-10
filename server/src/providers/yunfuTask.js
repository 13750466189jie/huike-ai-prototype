/**
 * 云蝠旧版任务导号。
 * POST /agent-api/user/{user_id}/task/{task_id}/number
 * 文档：https://telrobot.moyincloud.com/APIwd/AIkhll/APIjk/hm/pltjhm.html
 * 请求体按该页示例使用 data 数组、phone、sort。
 * Authorization 的具体拼法这次没有从「统一请求格式」页核对到，由环境变量传入完整头值。
 */

export function buildImportBody({ phone, extra }) {
  return {
    ignore_crm: true,
    skip_error: false,
    data: [{ phone, sort: 0, extra }]
  };
}

export function taskNumberUrl({ baseUrl, userId, taskId }) {
  const root = baseUrl.replace(/\/$/, '');
  return `${root}/agent-api/user/${encodeURIComponent(userId)}/task/${encodeURIComponent(taskId)}/number`;
}

export async function importTaskNumber({ baseUrl, authorization, userId, taskId, phone, extra, fetchImpl }) {
  if (!authorization || !/^[A-Za-z][A-Za-z0-9]*\s+\S+$/.test(authorization) || /[\r\n]/.test(authorization)) {
    const err = new Error('YUNFU_TASK_AUTHORIZATION 要填完整的请求头，例如从文档抄下来的 Authorization 值，程序不猜测格式');
    err.status = 400;
    err.code = 'BAD_AUTHORIZATION';
    throw err;
  }
  const url = taskNumberUrl({ baseUrl, userId, taskId });
  const res = await fetchImpl(url, {
    method: 'POST',
    headers: {
      Authorization: authorization,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify(buildImportBody({ phone, extra }))
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok || json.code !== 200) {
    const err = new Error(json.message || `云蝠导号被拒绝，HTTP ${res.status}`);
    err.status = 502;
    err.code = 'PROVIDER_REJECTED';
    err.providerBody = json;
    throw err;
  }
  return json;
}
