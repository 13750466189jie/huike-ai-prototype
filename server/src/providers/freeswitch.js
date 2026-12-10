import net from 'node:net';

/**
 * FreeSWITCH 入站 ESL。
 * 文档：https://developer.signalwire.com/freeswitch/integration/event-socket/
 * originate 的 &应用(参数) 形式见：
 * https://developer.signalwire.com/freeswitch/recipes/click-to-call/
 * socket 应用是 mod_event_socket 的出站模式，不是自造命令。
 */

export function buildOriginate({ gateway, number, callerId, socketTarget }) {
  if (!/^[A-Za-z0-9_.-]+$/.test(gateway || '')) {
    throw Object.assign(new Error('FREESWITCH_GATEWAY 只能包含字母、数字、点、下划线和横线'), { status: 400, code: 'BAD_GATEWAY' });
  }
  if (!/^1[3-9]\d{9}$/.test(number || '')) {
    throw Object.assign(new Error('拨号串只接受 11 位大陆手机号，不自动加 0 或 86'), { status: 400, code: 'BAD_NUMBER' });
  }
  let vars = '';
  if (callerId) {
    if (!/^\+?\d{5,20}$/.test(callerId)) {
      throw Object.assign(new Error('主叫号码格式不正确'), { status: 400, code: 'BAD_CALLER_ID' });
    }
    vars = `{origination_caller_id_number=${callerId}}`;
  }
  let app = '&park';
  if (socketTarget) {
    if (!/^[\w.-]+:\d{2,5}$/.test(socketTarget)) {
      throw Object.assign(new Error('FREESWITCH_SOCKET 必须是 host:port'), { status: 400, code: 'BAD_SOCKET' });
    }
    app = `&socket(${socketTarget} async full)`;
  }
  return `bgapi originate ${vars}sofia/gateway/${gateway}/${number} ${app}`;
}

/**
 * 第三方模块 mod_audio_fork 的命令，不是 FreeSWITCH 核心命令。
 * 来源：https://github.com/W1ck3dZA/mod_audio_fork
 * 没安装该模块时，FreeSWITCH 会返回错误。本函数只拼命令，不假装模块存在。
 */
export function buildAudioForkCommand(uuid, wsUrl) {
  if (!/^[0-9a-fA-F-]{36}$/.test(uuid || '')) {
    throw Object.assign(new Error('通道 UUID 必须是 36 位'), { status: 400, code: 'BAD_UUID' });
  }
  if (!/^wss?:\/\/\S+$/.test(wsUrl || '')) {
    throw Object.assign(new Error('音频桥地址必须以 ws:// 或 wss:// 开头'), { status: 400, code: 'BAD_FORK_URL' });
  }
  return `api uuid_audio_fork ${uuid} start ${wsUrl} mono 16000`;
}

function headerEnd(buf) {
  const lf = buf.indexOf('\n\n');
  const crlf = buf.indexOf('\r\n\r\n');
  if (lf < 0 && crlf < 0) return null;
  if (lf < 0) return { index: crlf, length: 4 };
  if (crlf < 0) return { index: lf, length: 2 };
  return lf < crlf ? { index: lf, length: 2 } : { index: crlf, length: 4 };
}

export function takeEslFrame(buf) {
  const mark = headerEnd(buf);
  if (!mark) return null;
  const head = buf.slice(0, mark.index).toString('utf8');
  const headers = {};
  for (const line of head.split(/\r?\n/)) {
    const i = line.indexOf(':');
    if (i > 0) headers[line.slice(0, i).trim()] = line.slice(i + 1).trim();
  }
  let rest = buf.slice(mark.index + mark.length);
  const len = headers['Content-Length'] ? Number(headers['Content-Length']) : 0;
  if (len) {
    if (rest.length < len) return null;
    const body = rest.slice(0, len).toString('utf8');
    rest = rest.slice(len);
    return { frame: { headers, body }, rest };
  }
  return { frame: { headers, body: '' }, rest };
}

export function createEslClient(socket, password) {
  let buf = Buffer.alloc(0);
  const waiters = [];
  const queue = [];
  let settled = false;
  let resolveReady;
  let rejectReady;
  const ready = new Promise((resolve, reject) => { resolveReady = resolve; rejectReady = reject; });

  function deliver(frame) {
    const type = frame.headers['Content-Type'] || '';
    const reply = frame.headers['Reply-Text'] || '';
    if (!settled) {
      if (type === 'auth/request') {
        socket.write(`auth ${password}\n\n`);
        return;
      }
      if (reply.startsWith('+OK')) {
        settled = true;
        resolveReady();
        return;
      }
      if (reply.startsWith('-ERR') || type === 'text/rude-rejection') {
        settled = true;
        rejectReady(Object.assign(new Error(reply || 'FreeSWITCH 拒绝连接'), { status: 502, code: 'ESL_AUTH' }));
        return;
      }
    }
    if (waiters.length) waiters.shift().resolve(frame);
    else queue.push(frame);
  }

  socket.on('data', (chunk) => {
    buf = Buffer.concat([buf, chunk]);
    while (true) {
      const parsed = takeEslFrame(buf);
      if (!parsed) break;
      buf = parsed.rest;
      deliver(parsed.frame);
    }
  });
  socket.on('error', (err) => {
    if (!settled) {
      settled = true;
      rejectReady(err);
    }
    while (waiters.length) waiters.shift().reject(err);
  });

  function nextFrame(timeoutMs) {
    if (queue.length) return Promise.resolve(queue.shift());
    return new Promise((resolve, reject) => {
      const entry = {};
      const timer = setTimeout(() => {
        const i = waiters.indexOf(entry);
        if (i >= 0) waiters.splice(i, 1);
        reject(Object.assign(new Error('等待 FreeSWITCH 事件超时'), { status: 504, code: 'ESL_TIMEOUT' }));
      }, timeoutMs);
      entry.resolve = (frame) => { clearTimeout(timer); resolve(frame); };
      entry.reject = reject;
      waiters.push(entry);
    });
  }

  async function command(line) {
    await ready;
    const pending = nextFrame(5000);
    socket.write(`${line}\n\n`);
    return pending;
  }

  return { ready, command, nextFrame, socket };
}

export function connectEsl({ host, port, password, timeoutMs = 5000 }) {
  if (/[\r\n]/.test(password || '')) {
    return Promise.reject(Object.assign(new Error('ESL 密码不能包含换行'), { status: 400, code: 'BAD_PASSWORD' }));
  }
  return new Promise((resolve, reject) => {
    const socket = net.connect({ host, port });
    const client = createEslClient(socket, password);
    const timer = setTimeout(() => {
      socket.destroy();
      reject(Object.assign(new Error('连接 FreeSWITCH 超时'), { status: 504, code: 'ESL_TIMEOUT' }));
    }, timeoutMs);
    client.ready.then(() => { clearTimeout(timer); resolve(client); }, (err) => { clearTimeout(timer); socket.destroy(); reject(err); });
  });
}

export function parseOriginateResult(eventFrame) {
  const body = eventFrame?.body || '';
  const ok = body.match(/\+OK\s+([0-9a-fA-F-]{36})/);
  if (ok) return { ok: true, channelUuid: ok[1] };
  const bad = body.match(/-ERR\s+(.+)/);
  if (bad) return { ok: false, cause: bad[1].trim() };
  return { ok: false, cause: 'BACKGROUND_JOB 里没有 +OK 或 -ERR' };
}

export async function originateCall(cfg, nationalNumber) {
  const command = buildOriginate({
    gateway: cfg.gateway,
    number: nationalNumber,
    callerId: cfg.callerId,
    socketTarget: cfg.socketTarget
  });
  const client = await connectEsl({ host: cfg.host, port: Number(cfg.port || 8021), password: cfg.password });
  try {
    const reply = await client.command(command);
    const replyText = reply.headers['Reply-Text'] || '';
    const jobUuid = (replyText.match(/Job-UUID:\s*(\S+)/) || [])[1] || reply.headers['Job-UUID'] || null;
    if (!replyText.includes('+OK') || !jobUuid) {
      throw Object.assign(new Error(replyText || 'FreeSWITCH 没有接受 originate'), { status: 502, code: 'ESL_ORIGINATE' });
    }
    const event = await client.nextFrame(5000);
    const result = parseOriginateResult(event);
    return { command, jobUuid, ...result, audioFork: null };
  } finally {
    client.socket.end();
  }
}
