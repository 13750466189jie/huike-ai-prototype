import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createApp } from '../src/app.js';
import { buildDialBody } from '../src/providers/yunfuVoice.js';
import { buildImportBody, taskNumberUrl } from '../src/providers/yunfuTask.js';

const consent = {
  granted: true,
  source: '表单留资',
  evidence: '2026-12-01 勾选同意电话联系',
  grantedAt: '2026-12-01T02:00:00.000Z'
};

function baseEnv(over = {}) {
  return {
    outboundLive: false,
    apiToken: '',
    fetchImpl: async () => { throw new Error('测试不允许访问真实网络'); },
    yunfu: { baseUrl: '', apiKey: '', channelId: '' },
    yunfuTask: { baseUrl: '', authorization: '', userId: '', taskId: '', webhookToken: 'whsec' },
    freeswitch: { host: '', port: '8021', password: '', gateway: '', callerId: '', socketTarget: '', audioForkUrl: '' },
    ...over
  };
}

async function start(env) {
  const app = createApp(env);
  await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  const port = app.server.address().port;
  return {
    app,
    base: `http://127.0.0.1:${port}`,
    close: () => new Promise((resolve) => app.server.close(resolve))
  };
}

test('模拟外呼接口跑完全程并拒绝没有同意的号码', async () => {
  const srv = await start(baseEnv());
  try {
    const health = await fetch(`${srv.base}/api/health`);
    assert.equal((await health.json()).live, false);

    const denied = await fetch(`${srv.base}/api/calls`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ to: '13800138000', product: '票务系统', provider: 'mock', customerTurns: ['别打了'] })
    });
    assert.equal(denied.status, 400);
    assert.equal((await denied.json()).error, 'NO_CONSENT');

    const ok = await fetch(`${srv.base}/api/calls`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        to: '+8613800138000',
        product: '票务系统',
        provider: 'mock',
        customerName: '王总',
        consent,
        customerTurns: ['是的，我是负责人', '多少钱', '可以，加微信']
      })
    });
    assert.equal(ok.status, 201);
    const body = await ok.json();
    assert.equal(body.call.grade, 'A');
    assert.equal(body.call.phoneMasked, '138****8000');
    assert.equal(body.call.recommendWecom, true);
    assert.equal(body.call.acquisition.status, 'not_sent');
    assert.equal(body.call.pipelineTrace[2], 'asr');
    const customer = body.call.transcript.filter((l) => l.role === 'customer').map((l) => l.text);
    assert.deepEqual(customer, ['是的，我是负责人', '多少钱', '可以，加微信']);

    const listed = await fetch(`${srv.base}/api/calls/${body.call.id}`);
    assert.equal((await listed.json()).call.grade, 'A');
  } finally {
    await srv.close();
  }
});

test('真实供应商在开关关闭时不会发请求', async () => {
  let called = 0;
  const srv = await start(baseEnv({
    fetchImpl: async () => { called += 1; throw new Error('不应拨号'); },
    yunfu: { baseUrl: 'https://example.invalid', apiKey: 'k', channelId: 'channel-1' },
    freeswitch: { host: '127.0.0.1', port: '8021', password: 'ClueCon', gateway: 'carrier' }
  }));
  try {
    for (const provider of ['yunfu', 'yunfu-task', 'freeswitch']) {
      const res = await fetch(`${srv.base}/api/calls`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ to: '13800138000', product: '电商商城', provider, consent })
      });
      const body = await res.json();
      assert.equal(res.status, 409, `${provider} ${body.message}`);
      assert.equal(body.error, 'LIVE_DISABLED');
    }
    assert.equal(called, 0);
  } finally {
    await srv.close();
  }
});

test('带上模拟客户回答去打真实线路会被拒绝', async () => {
  const srv = await start(baseEnv({ outboundLive: true }));
  try {
    const res = await fetch(`${srv.base}/api/calls`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ to: '13800138000', product: '票务系统', provider: 'yunfu', consent, customerTurns: ['你好'] })
    });
    assert.equal(res.status, 400);
    assert.equal((await res.json()).error, 'TURNS_ONLY_FOR_MOCK');
  } finally {
    await srv.close();
  }
});

test('云蝠新平台拨号请求与手册一致，空转写不打分', async () => {
  const seen = [];
  const fake = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      seen.push({ method: req.method, url: req.url, auth: req.headers.authorization, key: req.headers['idempotency-key'], body: raw ? JSON.parse(raw) : null });
      if (req.url.includes('phone-calls.dial')) {
        res.end(JSON.stringify({ call: { id: '33333333-3333-4333-8333-333333333333', status: 'queued', businessId: 'x' }, notice: '' }));
      } else {
        res.end(JSON.stringify({ call: { id: '33333333-3333-4333-8333-333333333333', status: 'completed', summary: '', messages: [] }, previous: null, next: null }));
      }
    });
  });
  await new Promise((resolve) => fake.listen(0, '127.0.0.1', resolve));
  const fakePort = fake.address().port;
  const srv = await start(baseEnv({
    outboundLive: true,
    fetchImpl: globalThis.fetch,
    yunfu: { baseUrl: `http://127.0.0.1:${fakePort}`, apiKey: 'test-key', channelId: '22222222-2222-4222-8222-222222222222' }
  }));
  try {
    const res = await fetch(`${srv.base}/api/calls`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ to: '13800138000', product: '票务系统', provider: 'yunfu', consent, customerName: '王总' })
    });
    assert.equal(res.status, 202);
    const created = await res.json();
    assert.equal(created.call.status, 'queued');
    assert.equal(created.call.providerCallId, '33333333-3333-4333-8333-333333333333');
    assert.equal(created.call.grade, null);
    assert.equal(seen[0].auth, 'Bearer test-key');
    assert.match(seen[0].key, /^dial-/);
    assert.deepEqual(seen[0].body, buildDialBody({
      requestId: seen[0].body.requestId,
      channelId: '22222222-2222-4222-8222-222222222222',
      toE164: '+8613800138000',
      businessId: created.call.id
    }));
    assert.equal(seen[0].body.confirmed, true);

    const synced = await fetch(`${srv.base}/api/calls/${created.call.id}/sync`, { method: 'POST' });
    const detail = await synced.json();
    assert.equal(synced.status, 200);
    assert.equal(detail.call.grade, null);
    assert.match(detail.call.gradeReason, /不能打分/);
    assert.match(seen[1].url, /phone-detail\.read\?view=call&id=33333333-3333-4333-8333-333333333333/);
  } finally {
    await srv.close();
    await new Promise((resolve) => fake.close(resolve));
  }
});

test('云蝠旧版导号走文档里的路径，回调不把意向数字换成等级', async () => {
  const seen = [];
  const fake = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      seen.push({ url: req.url, auth: req.headers.authorization, body: JSON.parse(Buffer.concat(chunks).toString('utf8')) });
      res.end(JSON.stringify({ code: 200, status: 'success', message: '号码导入任务成功', data: { taskNumberCount: 1, crmCustomerCount: 0 } }));
    });
  });
  await new Promise((resolve) => fake.listen(0, '127.0.0.1', resolve));
  const port = fake.address().port;
  const srv = await start(baseEnv({
    outboundLive: true,
    fetchImpl: globalThis.fetch,
    yunfuTask: {
      baseUrl: `http://127.0.0.1:${port}`,
      authorization: 'Bearer task-token',
      userId: '4d99d91c-f5d9-49da-88da-758977cc58a9',
      taskId: 'b15b7392-a83f-4e0e-9570-31dd2ec8f85c',
      webhookToken: 'whsec'
    }
  }));
  try {
    const res = await fetch(`${srv.base}/api/calls`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ to: '13800138000', product: '电商商城', provider: 'yunfu-task', consent })
    });
    assert.equal(res.status, 202);
    const created = await res.json();
    assert.equal(created.call.status, 'submitted');
    assert.equal(seen[0].auth, 'Bearer task-token');
    assert.equal(seen[0].url, taskNumberUrl({
      baseUrl: `http://127.0.0.1:${port}`,
      userId: '4d99d91c-f5d9-49da-88da-758977cc58a9',
      taskId: 'b15b7392-a83f-4e0e-9570-31dd2ec8f85c'
    }).replace(`http://127.0.0.1:${port}`, ''));
    assert.deepEqual(seen[0].body, buildImportBody({ phone: '13800138000', extra: created.call.id }));

    const denied = await fetch(`${srv.base}/api/webhooks/yunfu-task`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ count: 1, data: [] })
    });
    assert.equal(denied.status, 401);

    const hook = await fetch(`${srv.base}/api/webhooks/yunfu-task`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Webhook-Token': 'whsec' },
      body: JSON.stringify({
        count: 1,
        data: [{
          callid: '93993948-a71c-4d86-a5fb-2474ee99c1b1',
          bill: 13,
          intention_results: 1,
          voice_url: 'https://ai.telrobot.top/api/agent-api/download-voice?key=example',
          number_data: { number: '13800138000' },
          customer_data: { extra: created.call.id }
        }]
      })
    });
    assert.equal(hook.status, 200);
    const after = await (await fetch(`${srv.base}/api/calls/${created.call.id}`)).json();
    assert.equal(after.call.grade, null);
    assert.equal(after.call.providerIntention, 1);
    assert.match(after.call.gradeReason, /不换算/);
    assert.equal(after.call.recording.url, 'https://ai.telrobot.top/api/agent-api/download-voice?key=example');
  } finally {
    await srv.close();
    await new Promise((resolve) => fake.close(resolve));
  }
});
