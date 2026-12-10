import test from 'node:test';
import assert from 'node:assert/strict';
import { startAudioBridge, bridgeTurn } from '../src/audioBridge.js';

test('音频桥对二进制语音不编造转写，文本帧能走话术', async () => {
  const state = { dialogue: null, transcript: [], audioBytes: 0 };
  const audio = bridgeTurn(state, { type: 'audio', bytes: 320 }, false);
  assert.equal(audio.code, 'ASR_NOT_CONFIGURED');
  const bridge = await startAudioBridge();
  try {
    const messages = [];
    const ws = new WebSocket(bridge.url);
    await new Promise((resolve, reject) => {
      ws.onopen = resolve;
      ws.onerror = () => reject(new Error('音频桥连接失败'));
    });
    ws.onmessage = (event) => messages.push(JSON.parse(event.data));
    ws.send(JSON.stringify({ type: 'start', product: '票务系统' }));
    ws.send(JSON.stringify({ type: 'transcript', text: '别打了' }));
    await new Promise((resolve) => setTimeout(resolve, 200));
    ws.close();
    assert.match(messages[0].text, /语音机器人/);
    assert.equal(messages[1].grade, 'D');
  } finally {
    await bridge.close();
  }
});
