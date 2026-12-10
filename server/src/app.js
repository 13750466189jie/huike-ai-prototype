import http from 'node:http';
import { randomUUID } from 'node:crypto';
import { nationalMobile, toE164, maskPhone } from './phone.js';
import { PRODUCTS, linesFromClassicDetail, readClassicCallbackItem, gradeCustomerLines } from './dialogue.js';
import { createStore, publicCall } from './store.js';
import { runMediaConversation, createMockSession, createScriptAsr, createMockTts } from './pipeline.js';
import { dialYunfu, readYunfuDetail, customerTextsFromVoiceDetail } from './providers/yunfuVoice.js';
import { importTaskNumber } from './providers/yunfuTask.js';
import { originateCall, buildAudioForkCommand } from './providers/freeswitch.js';
import { handleAdmin } from './adminHttp.js';
import { persistCallOutcome, phoneIsSuppressed } from './adminService.js';

function httpError(status, code, message) {
  const err = new Error(message);
  err.status = status;
  err.code = code;
  return err;
}

function readBody(req, limit = 1_000_000) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > limit) {
        reject(httpError(413, 'BODY_TOO_LARGE', '请求体过大'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (!chunks.length) return resolve({});
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); }
      catch { reject(httpError(400, 'BAD_JSON', '请求体不是 JSON')); }
    });
    req.on('error', reject);
  });
}

function send(res, status, body) {
  const raw = JSON.stringify(body);
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(raw);
}

function requireConsent(consent) {
  if (!consent || consent.granted !== true) throw httpError(400, 'NO_CONSENT', '没有同意记录，拒绝拨号');
  if (!consent.source || String(consent.source).trim().length < 2) throw httpError(400, 'NO_CONSENT', '同意来源不能为空');
  if (!consent.evidence || String(consent.evidence).trim().length < 4) throw httpError(400, 'NO_CONSENT', '要留下可核对的同意依据');
  const at = Date.parse(consent.grantedAt || '');
  if (!Number.isFinite(at)) throw httpError(400, 'NO_CONSENT', 'grantedAt 必须是时间');
  if (at > Date.now() + 60_000) throw httpError(400, 'NO_CONSENT', '同意时间不能是未来');
  return {
    granted: true,
    source: String(consent.source).trim(),
    evidence: String(consent.evidence).trim(),
    grantedAt: new Date(at).toISOString()
  };
}

function providerCatalog(env) {
  const yunfuReady = Boolean(env.yunfu.baseUrl && env.yunfu.apiKey && env.yunfu.channelId);
  const taskReady = Boolean(env.yunfuTask.baseUrl && env.yunfuTask.authorization && env.yunfuTask.userId && env.yunfuTask.taskId);
  const fsReady = Boolean(env.freeswitch.host && env.freeswitch.password && env.freeswitch.gateway);
  return [
    {
      id: 'mock',
      implemented: true,
      kind: 'media',
      configured: true,
      placesRealCalls: false,
      liveRequired: false,
      summary: '本机模拟线路。音频进 ASR，脚本决定下一句，TTS 生成播放内容，然后打分。不会拨号。'
    },
    {
      id: 'yunfu',
      implemented: true,
      kind: 'managed',
      configured: yunfuReady,
      placesRealCalls: true,
      liveRequired: true,
      summary: '云蝠新平台 phone-calls.dial。电话和对话在云蝠语音智能体上。本服务负责拨号、拉话单，并用同一套规则打分。转写字段对不上时不打分。'
    },
    {
      id: 'yunfu-task',
      implemented: true,
      kind: 'managed',
      configured: taskReady,
      placesRealCalls: true,
      liveRequired: true,
      summary: '云蝠旧版任务导号。话术在云蝠任务里。本服务只把已同意的号码导入任务，并接收话单回调。'
    },
    {
      id: 'freeswitch',
      implemented: true,
      kind: 'media',
      configured: fsReady,
      placesRealCalls: true,
      liveRequired: true,
      summary: 'FreeSWITCH ESL originate 到 SIP 中继。提交呼叫不等于客户已接听。逐句识别要另接音频桥，未接上时不会编造客户说话。'
    },
    {
      id: 'aliyun',
      implemented: true,
      kind: 'managed',
      configured: Boolean(env.aliyun?.accessKeyId && env.aliyun?.accessKeySecret && env.aliyun?.regionId && env.aliyun?.instanceId),
      placesRealCalls: true,
      liveRequired: true,
      summary: '阿里云智能外呼 OutboundBot 2025-11-11。测试连接只调用 ListInstances；CreateCampaign 仅在 OUTBOUND_LIVE=true 且后台启用后才会提交。'
    }
  ];
}

function applyGrade(call, graded, transcript) {
  return {
    ...call,
    status: 'completed',
    transcript: transcript || call.transcript || [],
    grade: graded.grade,
    gradeReason: graded.reason,
    disposition: graded.disposition,
    recommendWecom: graded.recommendWecom,
    suppression: graded.suppression,
    acquisition: graded.recommendWecom ? { status: 'not_sent', note: '未配置企业微信发送，链接没有发出' } : null
  };
}

export function createApp(env) {
  const store = createStore();
  const fetchImpl = env.fetchImpl || globalThis.fetch;

  async function place(body) {
    const provider = body.provider || 'mock';
    const known = new Set(['mock', 'yunfu', 'yunfu-task', 'freeswitch']);
    if (!known.has(provider)) throw httpError(400, 'UNKNOWN_PROVIDER', '未知线路。可选 mock、yunfu、yunfu-task、freeswitch');
    if (!PRODUCTS.includes(body.product)) throw httpError(400, 'BAD_PRODUCT', '产品必须是：' + PRODUCTS.join('、'));
    const consent = requireConsent(body.consent);
    const phone = nationalMobile(body.to);
    if (env.admin?.db && phoneIsSuppressed(env.admin.db, phone, env.admin.key)) {
      throw httpError(409, 'SUPPRESSED', '该号码在拒呼名单中，没有拨号');
    }
    if (provider !== 'mock' && body.customerTurns) {
      throw httpError(400, 'TURNS_ONLY_FOR_MOCK', 'customerTurns 只给本地模拟线路，不能当成真实客户的回答');
    }
    if (provider !== 'mock' && env.outboundLive !== true) {
      throw httpError(409, 'LIVE_DISABLED', '真实外呼是关的（OUTBOUND_LIVE 不是 true）。没有向供应商发请求，也没有打出电话。');
    }

    const now = new Date().toISOString();
    const call = store.create({
      id: randomUUID(),
      provider,
      product: body.product,
      customerName: body.customerName ? String(body.customerName).slice(0, 40) : '',
      phone,
      phoneMasked: maskPhone(phone),
      consent,
      status: 'created',
      transcript: [],
      grade: null,
      gradeReason: '',
      recommendWecom: false,
      suppression: null,
      acquisition: null,
      providerCallId: null,
      recording: null,
      createdAt: now,
      updatedAt: now
    });

    if (provider === 'mock') {
      const turns = Array.isArray(body.customerTurns) ? body.customerTurns.map((t) => String(t)) : [];
      const session = createMockSession(turns.length);
      const result = await runMediaConversation({
        product: body.product,
        session,
        asr: createScriptAsr(turns),
        tts: createMockTts()
      });
      await session.hangup();
      const updated = store.update(call.id, applyGrade({
        ...call,
        recording: result.recording,
        pipelineTrace: result.trace
      }, result, result.transcript));
      if (env.admin?.db) {
        persistCallOutcome(env.admin.db, {
          phone,
          provider: 'mock',
          grade: updated.grade,
          reason: updated.gradeReason,
          product: body.product,
          name: call.customerName,
          transcript: updated.transcript
        }, env.admin.key);
      }
      return updated;
    }

    if (provider === 'yunfu') {
      if (!env.yunfu.baseUrl || !env.yunfu.apiKey || !env.yunfu.channelId) {
        throw httpError(400, 'NOT_CONFIGURED', '云蝠新平台还缺 YUNFU_BASE_URL、YUNFU_API_KEY 或 YUNFU_CHANNEL_ID');
      }
      const requestId = randomUUID();
      const placed = await dialYunfu({
        baseUrl: env.yunfu.baseUrl,
        apiKey: env.yunfu.apiKey,
        channelId: env.yunfu.channelId,
        toE164: toE164(phone),
        businessId: call.id,
        requestId,
        idempotencyKey: `dial-${requestId}`,
        fetchImpl
      });
      return store.update(call.id, {
        status: placed.call.status || 'queued',
        providerCallId: placed.call.id,
        providerNotice: placed.notice || ''
      });
    }

    if (provider === 'yunfu-task') {
      const cfg = env.yunfuTask;
      if (!cfg.baseUrl || !cfg.authorization || !cfg.userId || !cfg.taskId) {
        throw httpError(400, 'NOT_CONFIGURED', '云蝠旧版任务还缺主机、Authorization、用户 ID 或任务 ID');
      }
      const imported = await importTaskNumber({
        baseUrl: cfg.baseUrl,
        authorization: cfg.authorization,
        userId: cfg.userId,
        taskId: cfg.taskId,
        phone,
        extra: call.id,
        fetchImpl
      });
      return store.update(call.id, {
        status: 'submitted',
        providerResult: { taskNumberCount: imported.data?.taskNumberCount ?? null }
      });
    }

    const fs = env.freeswitch;
    if (!fs.host || !fs.password || !fs.gateway) {
      throw httpError(400, 'NOT_CONFIGURED', 'FreeSWITCH 还缺主机、ESL 密码或网关名');
    }
    const originated = await originateCall(fs, phone);
    let audioFork = null;
    if (originated.ok && originated.channelUuid && fs.audioForkUrl) {
      audioFork = buildAudioForkCommand(originated.channelUuid, fs.audioForkUrl);
    }
    return store.update(call.id, {
      status: originated.ok ? 'originated' : 'failed',
      providerCallId: originated.channelUuid || originated.jobUuid,
      originate: { command: originated.command, jobUuid: originated.jobUuid, cause: originated.cause || null, audioFork },
      gradeReason: originated.ok
        ? '呼叫命令已被 FreeSWITCH 接受。这还不是通话转写。没有音频桥时不会编造客户原话，因此没有 A/B/C/D。'
        : `FreeSWITCH 返回失败：${originated.cause}`
    });
  }

  async function syncYunfu(id) {
    const call = store.get(id);
    if (!call) throw httpError(404, 'NOT_FOUND', '没有这通呼叫');
    if (call.provider !== 'yunfu') throw httpError(400, 'WRONG_PROVIDER', '只有云蝠新平台的呼叫可以拉话单');
    if (env.outboundLive !== true) throw httpError(409, 'LIVE_DISABLED', '真实外呼是关的，没有去云蝠拉话单');
    const detail = await readYunfuDetail({
      baseUrl: env.yunfu.baseUrl,
      apiKey: env.yunfu.apiKey,
      callId: call.providerCallId,
      fetchImpl
    });
    const parsed = customerTextsFromVoiceDetail(detail);
    const lines = parsed.texts.map((text) => ({ role: 'customer', text }));
    const recordingUrl = detail.call?.voice_url || detail.call?.recording_url || detail.call?.recordingUrl || '';
    if (!lines.length) {
      const updated = store.update(id, {
        status: detail.call.status || call.status,
        providerDetail: { status: detail.call.status, summary: detail.call.summary || '' },
        grade: null,
        gradeReason: parsed.note,
        recording: recordingUrl ? { type: 'provider', url: recordingUrl } : call.recording
      });
      if (env.admin?.db && recordingUrl) {
        persistCallOutcome(env.admin.db, { phone: call.phone, provider: 'yunfu', recordingUrl, product: call.product, name: call.customerName }, env.admin.key);
      }
      return updated;
    }
    const graded = gradeCustomerLines(call.product, lines);
    const updated = store.update(id, applyGrade({
      ...call,
      providerDetail: { status: detail.call.status, summary: detail.call.summary || '' },
      recording: recordingUrl ? { type: 'provider', url: recordingUrl } : call.recording
    }, graded, lines));
    if (env.admin?.db) {
      persistCallOutcome(env.admin.db, {
        phone: call.phone,
        provider: 'yunfu',
        grade: updated.grade,
        reason: updated.gradeReason,
        recordingUrl,
        transcript: lines,
        product: call.product,
        name: call.customerName
      }, env.admin.key);
    }
    return updated;
  }

  function ingestCallback(payload, token) {
    if (!env.yunfuTask.webhookToken || token !== env.yunfuTask.webhookToken) {
      throw httpError(401, 'BAD_WEBHOOK', '回调密钥不对，话单没有入库');
    }
    const items = Array.isArray(payload?.data) ? payload.data : [];
    const saved = [];
    for (const item of items) {
      const read = readClassicCallbackItem(item);
      const found = read.extra ? store.findByExtra(read.extra) : null;
      if (!found) {
        if (env.admin?.db && read.phone) {
          const lines = linesFromClassicDetail({ records: item.records || item.detail?.records || [] });
          const graded = lines.some((line) => line.role === 'customer') ? gradeCustomerLines('票务系统', lines) : null;
          persistCallOutcome(env.admin.db, {
            phone: read.phone,
            provider: 'yunfu-task',
            grade: graded?.grade || null,
            reason: graded?.reason || '',
            recordingUrl: read.recordingUrl,
            transcript: lines
          }, env.admin.key);
          saved.push({ matched: false, stored: true, providerCallId: read.providerCallId, grade: graded?.grade || null });
        } else {
          saved.push({ matched: false, providerCallId: read.providerCallId });
        }
        continue;
      }
      const lines = linesFromClassicDetail({ records: item.records || item.detail?.records || [] });
      const graded = lines.some((line) => line.role === 'customer') ? gradeCustomerLines(found.product || '票务系统', lines) : null;
      store.update(found.id, {
        status: 'callback_received',
        providerCallId: read.providerCallId || found.providerCallId,
        recording: read.recordingUrl ? { type: 'provider', url: read.recordingUrl } : found.recording,
        durationSec: read.durationSec,
        providerIntention: read.providerIntention,
        grade: graded?.grade || null,
        gradeReason: graded?.reason || read.gradeNote,
        transcript: lines
      });
      if (env.admin?.db && read.phone) {
        persistCallOutcome(env.admin.db, {
          phone: read.phone,
          provider: 'yunfu-task',
          grade: graded?.grade || null,
          reason: graded?.reason || '',
          recordingUrl: read.recordingUrl,
          transcript: lines,
          product: found.product
        }, env.admin.key);
      }
      saved.push({ matched: true, id: found.id, providerCallId: read.providerCallId, grade: graded?.grade || null });
    }
    return { count: items.length, saved };
  }

  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url, 'http://127.0.0.1');
      if (env.admin) {
        const handled = await handleAdmin(req, res, env.admin);
        if (handled) return;
      }
      const token = req.headers.authorization || '';
      const open = url.pathname === '/api/health' || url.pathname === '/api/webhooks/yunfu-task';
      if (env.apiToken && !open && token !== `Bearer ${env.apiToken}`) {
        return send(res, 401, { error: 'UNAUTHORIZED', message: '缺少 API_TOKEN' });
      }
      if (req.method === 'GET' && url.pathname === '/api/health') {
        return send(res, 200, { ok: true, live: env.outboundLive === true, service: 'huike-outbound' });
      }
      if (req.method === 'GET' && url.pathname === '/api/providers') {
        return send(res, 200, { live: env.outboundLive === true, providers: providerCatalog(env) });
      }
      if (req.method === 'GET' && url.pathname === '/api/calls') {
        return send(res, 200, { calls: store.list().map(publicCall) });
      }
      const sync = url.pathname.match(/^\/api\/calls\/([^/]+)\/sync$/);
      if (req.method === 'POST' && sync) return send(res, 200, { call: publicCall(await syncYunfu(decodeURIComponent(sync[1]))) });
      const one = url.pathname.match(/^\/api\/calls\/([^/]+)$/);
      if (req.method === 'GET' && one) {
        const call = store.get(decodeURIComponent(one[1]));
        if (!call) return send(res, 404, { error: 'NOT_FOUND' });
        return send(res, 200, { call: publicCall(call) });
      }
      if (req.method === 'POST' && url.pathname === '/api/calls') {
        const body = await readBody(req);
        const call = await place(body);
        const status = call.provider === 'mock' ? 201 : 202;
        return send(res, status, { call: publicCall(call) });
      }
      if (req.method === 'POST' && url.pathname === '/api/webhooks/yunfu-task') {
        const body = await readBody(req);
        const header = req.headers['x-webhook-token'];
        return send(res, 200, ingestCallback(body, typeof header === 'string' ? header : ''));
      }
      return send(res, 404, { error: 'NOT_FOUND' });
    } catch (err) {
      const status = err.status || 500;
      return send(res, status, { error: err.code || 'ERROR', message: err.message });
    }
  });

  return { server, store };
}

export function loadEnv(source = process.env) {
  const live = source.OUTBOUND_LIVE === 'true';
  return {
    outboundLive: live,
    host: source.HOST || '127.0.0.1',
    port: Number(source.PORT || 8787),
    apiToken: source.API_TOKEN || '',
    fetchImpl: globalThis.fetch,
    databasePath: source.DATABASE_PATH || '',
    adminUser: source.ADMIN_USER || 'admin',
    adminPassword: source.ADMIN_PASSWORD || '',
    encryptionKey: source.CONFIG_ENCRYPTION_KEY || '',
    yunfu: {
      baseUrl: source.YUNFU_BASE_URL || '',
      apiKey: source.YUNFU_API_KEY || '',
      channelId: source.YUNFU_CHANNEL_ID || ''
    },
    yunfuTask: {
      baseUrl: source.YUNFU_TASK_BASE_URL || '',
      authorization: source.YUNFU_TASK_AUTHORIZATION || '',
      userId: source.YUNFU_TASK_USER_ID || '',
      taskId: source.YUNFU_TASK_ID || '',
      webhookToken: source.YUNFU_TASK_WEBHOOK_TOKEN || ''
    },
    freeswitch: {
      host: source.FREESWITCH_ESL_HOST || '',
      port: source.FREESWITCH_ESL_PORT || '8021',
      password: source.FREESWITCH_ESL_PASSWORD || '',
      gateway: source.FREESWITCH_GATEWAY || '',
      callerId: source.FREESWITCH_CALLER_ID || '',
      socketTarget: source.FREESWITCH_SOCKET || '',
      audioForkUrl: source.FREESWITCH_AUDIO_FORK_URL || ''
    }
  };
}
