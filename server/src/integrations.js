/** 后台「平台接入」卡片。密钥字段只加密保存，接口永不回传原文。 */

export const INTEGRATIONS = [
  {
    id: 'drill',
    name: '本地演练线路',
    group: '线路',
    placesCalls: false,
    help: '不访问运营商，也不消耗电话费。用本机话术引擎把名单跑成通话记录、意向等级和线索。',
    fields: [
      { key: 'defaultTurns', label: '默认演练回答', placeholder: '是的，我是负责人|多少钱|可以，加微信' }
    ]
  },
  {
    id: 'yunfu',
    name: '云蝠新平台',
    group: '线路',
    placesCalls: true,
    help: '对应手册 POST /v1/operations/phone-calls.dial。测试连接只请求 GET /v1/capabilities，不会拨号。',
    fields: [
      { key: 'baseUrl', label: 'API 根地址', placeholder: 'https://example.invalid', required: true },
      { key: 'apiKey', label: 'API Key', secret: true, required: true },
      { key: 'channelId', label: '电话渠道 ID', required: true },
      { key: 'callerId', label: '外显号码' },
      { key: 'callbackUrl', label: '回调 URL' }
    ]
  },
  {
    id: 'yunfu-task',
    name: '云蝠旧版任务',
    group: '线路',
    placesCalls: true,
    help: '把号码导入已有任务。测试连接只请求云节点列表，不会导号，也不会拨号。',
    fields: [
      { key: 'baseUrl', label: 'API 根地址', placeholder: 'https://ai.telrobot.top/api', required: true },
      { key: 'authorization', label: 'Authorization 完整值', secret: true, required: true },
      { key: 'userId', label: '用户 ID', required: true },
      { key: 'taskId', label: '任务 ID', required: true },
      { key: 'callerId', label: '外显号码' },
      { key: 'callbackUrl', label: '回调 URL' }
    ]
  },
  {
    id: 'yunfu-saas-mcp',
    name: '云蝠旧版 SaaS（MCP）',
    group: '线路',
    placesCalls: true,
    help: '旧版 SaaS 只提供 MCP。测试连接只读授权和余额，不建任务、不导号。真实拨号还要打开 OUTBOUND_LIVE，并有余额和线路。',
    fields: [
      { key: 'mcpUrl', label: 'MCP 地址', placeholder: 'https://ai.telrobot.top/cli/mcp', required: true },
      { key: 'apiKey', label: '接口密钥', secret: true, presenceOnly: true, required: true },
      { key: 'keyExpiresAt', label: '密钥到期日', placeholder: '2026-06-01 或 2026/06/01' },
      { key: 'lineId', label: '线路 ID', placeholder: '从云蝠读取后填入' },
      { key: 'extension', label: '话术 ID', placeholder: '从云蝠读取后填入' },
      { key: 'dialTimeId', label: '呼叫时间组', placeholder: '22259' },
      { key: 'pollSeconds', label: '轮询间隔（秒）', placeholder: '60' },
      { key: 'intentionMap', label: '意向映射', placeholder: 'A=A\nB=B\nC=C' }
    ]
  },
  {
    id: 'freeswitch',
    name: 'FreeSWITCH / SIP',
    group: '线路',
    placesCalls: true,
    help: '测试连接只做 ESL 鉴权并执行 api status，不会 originate。音频桥地址填到回调 URL 一栏时，应对准本服务的 /audio。',
    fields: [
      { key: 'host', label: 'ESL 主机', required: true },
      { key: 'port', label: 'ESL 端口', placeholder: '8021' },
      { key: 'password', label: 'ESL 密码', secret: true, required: true },
      { key: 'gateway', label: 'SIP 网关名', required: true },
      { key: 'callerId', label: '外显号码' },
      { key: 'callbackUrl', label: '音频桥 WebSocket' }
    ]
  },
  {
    id: 'aliyun',
    name: '阿里云智能外呼',
    group: '线路',
    placesCalls: true,
    help: '测试连接只调用 ListInstances（2025-11-11）。创建任务的字段已按官方 CreateCampaign 文档核对，但默认不会拨号。',
    fields: [
      { key: 'accessKeyId', label: 'AccessKey ID', required: true },
      { key: 'accessKeySecret', label: 'AccessKey Secret', secret: true, required: true },
      { key: 'regionId', label: '地域', placeholder: 'cn-shanghai', required: true },
      { key: 'instanceId', label: '实例 ID', required: true },
      { key: 'scriptId', label: '场景 ID' },
      { key: 'callerId', label: '外显号码' }
    ]
  },
  {
    id: 'asr',
    name: '语音识别 ASR',
    group: '智能',
    placesCalls: false,
    help: '留空时，音频桥只接收转写文本，不会把二进制语音猜成文字。测试连接只访问地址，不上传语音。',
    fields: [
      { key: 'baseUrl', label: '服务地址', placeholder: 'ws://127.0.0.1:10095', required: true },
      { key: 'apiKey', label: '密钥', secret: true }
    ]
  },
  {
    id: 'tts',
    name: '语音合成 TTS',
    group: '智能',
    placesCalls: false,
    help: '未配置时，演练线路仍会生成文本话术。测试连接不提交合成文本。',
    fields: [
      { key: 'baseUrl', label: '服务地址', required: true },
      { key: 'apiKey', label: '密钥', secret: true },
      { key: 'voice', label: '音色' }
    ]
  },
  {
    id: 'llm',
    name: '大模型',
    group: '智能',
    placesCalls: false,
    help: '未配置或未另行打开调用时，微信接待使用规则回复，避免产生模型费用。测试连接不向模型发内容。',
    fields: [
      { key: 'baseUrl', label: '兼容接口地址', placeholder: 'https://example.invalid/v1', required: true },
      { key: 'apiKey', label: 'API Key', secret: true, required: true },
      { key: 'model', label: '模型名' }
    ]
  },
  {
    id: 'wecom',
    name: '企业微信获客链接',
    group: '承接',
    placesCalls: false,
    help: '未配置时，A/B 线索进入队列并保持「待配置」。测试连接不发送链接或短信。',
    fields: [
      { key: 'webhookUrl', label: '发送地址', required: true },
      { key: 'linkTemplate', label: '获客链接模板' },
      { key: 'secret', label: '通道密钥', secret: true },
      { key: 'callerId', label: '短信签名 / 外显' }
    ]
  }
];

export function integrationById(id) {
  return INTEGRATIONS.find((item) => item.id === id) || null;
}

export function publicIntegration(defn, row, secrets) {
  const fields = {};
  const secretMasks = {};
  for (const field of defn.fields) {
    if (field.secret) secretMasks[field.key] = secrets[field.key] ? { set: true, mask: field.presenceOnly ? '已填写' : maskOf(secrets[field.key]) } : { set: false, mask: '' };
    else fields[field.key] = row.fields[field.key] || '';
  }
  const missing = defn.fields.filter((field) => field.required).some((field) => {
    if (field.secret) return !secrets[field.key];
    return !String(row.fields[field.key] || '').trim();
  });
  let status = row.lastTestStatus || (missing ? '未配置' : '已配置');
  if (!row.lastTestStatus) status = missing ? '未配置' : '已配置';
  return {
    id: defn.id,
    name: defn.name,
    group: defn.group,
    help: defn.help,
    placesCalls: defn.placesCalls,
    enabled: row.enabled,
    fields,
    secrets: secretMasks,
    fieldDefs: defn.fields.map((field) => ({ key: field.key, label: field.label, secret: Boolean(field.secret), presenceOnly: Boolean(field.presenceOnly), required: Boolean(field.required), placeholder: field.placeholder || '' })),
    status,
    testMessage: row.lastTestMessage || '',
    testedAt: row.lastTestAt || ''
  };
}

function maskOf(value) {
  const text = String(value);
  return text.length <= 2 ? '••••' : `••••${text.slice(-2)}`;
}
