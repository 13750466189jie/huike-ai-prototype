import test from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { buildOriginate, buildAudioForkCommand, originateCall } from '../src/providers/freeswitch.js';

test('originate 命令使用官方 ESL 形式，不擅自加拨号前缀', () => {
  assert.equal(
    buildOriginate({ gateway: 'carrier', number: '13800138000', callerId: '02012345678', socketTarget: '127.0.0.1:9090' }),
    'bgapi originate {origination_caller_id_number=02012345678}sofia/gateway/carrier/13800138000 &socket(127.0.0.1:9090 async full)'
  );
  assert.match(buildOriginate({ gateway: 'carrier', number: '13800138000' }), / &park$/);
  assert.throws(() => buildOriginate({ gateway: 'bad gateway', number: '13800138000' }));
  assert.equal(
    buildAudioForkCommand('11111111-1111-4111-8111-111111111111', 'ws://127.0.0.1:9000/audio'),
    'api uuid_audio_fork 11111111-1111-4111-8111-111111111111 start ws://127.0.0.1:9000/audio mono 16000'
  );
});

test('对本地 ESL 桩完成鉴权和 originate，不连接真实交换机', async () => {
  const server = net.createServer((socket) => {
    socket.write('Content-Type: auth/request\n\n');
    let buf = '';
    socket.on('data', (chunk) => {
      buf += chunk.toString('utf8');
      if (buf.includes('auth ClueCon\n\n')) {
        buf = buf.replace('auth ClueCon\n\n', '');
        socket.write('Content-Type: command/reply\nReply-Text: +OK accepted\n\n');
      }
      if (buf.includes('bgapi originate')) {
        const body = 'Event-Name: BACKGROUND_JOB\nJob-UUID: job-1\n\n+OK 11111111-1111-4111-8111-111111111111\n';
        socket.write('Content-Type: command/reply\nReply-Text: +OK Job-UUID: job-1\nJob-UUID: job-1\n\n');
        socket.write(`Content-Type: text/event-plain\nContent-Length: ${Buffer.byteLength(body)}\n\n${body}`);
        buf = '';
      }
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const result = await originateCall({
      host: '127.0.0.1',
      port: server.address().port,
      password: 'ClueCon',
      gateway: 'carrier'
    }, '13800138000');
    assert.equal(result.ok, true);
    assert.equal(result.jobUuid, 'job-1');
    assert.equal(result.channelUuid, '11111111-1111-4111-8111-111111111111');
    assert.match(result.command, /sofia\/gateway\/carrier\/13800138000 &park/);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});
