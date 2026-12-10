import http from 'node:http';
import { createHash } from 'node:crypto';
import { createDialogue } from './dialogue.js';

/**
 * FreeSWITCH 音频桥。
 * mod_audio_fork 连到 ws://本机/audio ，上行是 16 kHz PCM。
 * 没有配置 ASR 时，二进制语音只计数，不编造转写。
 * 文本帧 {type:'transcript', text} 走本服务话术，便于在没有线路时验证桥本身。
 * 文档见 docs/部署说明.md。
 */

const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

export function acceptKey(secKey) {
  return createHash('sha1').update(String(secKey) + GUID).digest('base64');
}

export function encodeServerFrame(opcode, payload) {
  const data = Buffer.isBuffer(payload) ? payload : Buffer.from(payload);
  const header = [0x80 | opcode];
  if (data.length < 126) header.push(data.length);
  else if (data.length < 65536) header.push(126, data.length >> 8, data.length & 0xff);
  else throw new Error('帧过长');
  return Buffer.concat([Buffer.from(header), data]);
}

export function decodeClientFrames(buffer) {
  const frames = [];
  let offset = 0;
  while (offset + 2 <= buffer.length) {
    const b0 = buffer[offset];
    const b1 = buffer[offset + 1];
    const opcode = b0 & 0x0f;
    const masked = (b1 & 0x80) !== 0;
    let length = b1 & 0x7f;
    let start = offset + 2;
    if (length === 126) {
      if (buffer.length < start + 2) break;
      length = buffer.readUInt16BE(start);
      start += 2;
    } else if (length === 127) break;
    const maskLen = masked ? 4 : 0;
    if (buffer.length < start + maskLen + length) break;
    let payload = buffer.subarray(start + maskLen, start + maskLen + length);
    if (masked) {
      const mask = buffer.subarray(start, start + 4);
      payload = Buffer.from(payload.map((byte, i) => byte ^ mask[i % 4]));
    }
    frames.push({ opcode, payload });
    offset = start + maskLen + length;
  }
  return { frames, rest: buffer.subarray(offset) };
}

export function bridgeTurn(state, message, asrConfigured) {
  if (message.type === 'audio') {
    state.audioBytes += message.bytes || 0;
    if (!asrConfigured) {
      return { type: 'notice', code: 'ASR_NOT_CONFIGURED', text: '已收到语音字节，但语音识别未配置，不能把声音猜成文字。', audioBytes: state.audioBytes };
    }
    return { type: 'notice', code: 'ASR_FORWARD_ONLY', text: '识别地址已配置。本桥不在测试里上传语音。', audioBytes: state.audioBytes };
  }
  if (message.type === 'start') {
    state.dialogue = createDialogue(message.product || '票务系统');
    state.transcript = [{ role: 'agent', text: state.dialogue.opening() }];
    return { type: 'say', text: state.dialogue.opening(), grade: null };
  }
  if (message.type === 'transcript') {
    if (!state.dialogue) state.dialogue = createDialogue(message.product || '票务系统');
    state.transcript.push({ role: 'customer', text: String(message.text || '') });
    const turn = state.dialogue.customer(String(message.text || ''));
    if (turn.say) state.transcript.push({ role: 'agent', text: turn.say });
    return { type: 'say', text: turn.say || '', grade: turn.done ? turn.grade : null, reason: turn.reason || '', done: Boolean(turn.done) };
  }
  return { type: 'error', text: '无法识别的桥消息' };
}

export function startAudioBridge({ port = 0, host = '127.0.0.1', asrConfigured = false } = {}) {
  const sessions = new Map();
  const server = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('趣获客音频桥。FreeSWITCH 使用 WebSocket /audio。');
  });
  server.on('upgrade', (req, socket) => {
    if (!req.url.startsWith('/audio')) {
      socket.destroy();
      return;
    }
    const key = req.headers['sec-websocket-key'];
    if (!key) {
      socket.destroy();
      return;
    }
    socket.write(
      'HTTP/1.1 101 Switching Protocols\r\n' +
      'Upgrade: websocket\r\n' +
      'Connection: Upgrade\r\n' +
      `Sec-WebSocket-Accept: ${acceptKey(key)}\r\n\r\n`
    );
    const state = { dialogue: null, transcript: [], audioBytes: 0 };
    let buf = Buffer.alloc(0);
    sessions.set(socket, state);
    socket.on('data', (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      const parsed = decodeClientFrames(buf);
      buf = Buffer.from(parsed.rest);
      for (const frame of parsed.frames) {
        if (frame.opcode === 0x8) {
          socket.end(encodeServerFrame(0x8, Buffer.alloc(0)));
          return;
        }
        let message;
        if (frame.opcode === 0x1) {
          try { message = JSON.parse(frame.payload.toString('utf8')); }
          catch { message = { type: 'error' }; }
        } else if (frame.opcode === 0x2) {
          message = { type: 'audio', bytes: frame.payload.length };
        } else continue;
        const reply = bridgeTurn(state, message, asrConfigured);
        socket.write(encodeServerFrame(0x1, JSON.stringify(reply)));
      }
    });
    socket.on('close', () => sessions.delete(socket));
    socket.on('error', () => sessions.delete(socket));
  });
  return new Promise((resolve) => {
    server.listen(port, host, () => {
      const address = server.address();
      resolve({
        server,
        port: address.port,
        url: `ws://${host}:${address.port}/audio`,
        close: () => new Promise((done) => server.close(done))
      });
    });
  });
}
