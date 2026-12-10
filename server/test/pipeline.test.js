import test from 'node:test';
import assert from 'node:assert/strict';
import { runMediaConversation, createMockSession, createScriptAsr, createMockTts, spokenText } from '../src/pipeline.js';
import { gradeCustomerLines, linesFromClassicDetail, readClassicCallbackItem, intents } from '../src/dialogue.js';

async function talk(product, turns) {
  const session = createMockSession(turns.length);
  const result = await runMediaConversation({
    product,
    session,
    asr: createScriptAsr(turns),
    tts: createMockTts()
  });
  await session.hangup();
  return { result, session };
}

test('关键词不会把「不需要」认成「需要」', () => {
  assert.deepEqual(intents('不需要'), ['no']);
  assert.ok(intents('别打了').includes('stop'));
  assert.ok(intents('多少钱').includes('price'));
  assert.ok(intents('可以，加微信').includes('wechat'));
  assert.ok(intents('需要').includes('need'));
});

test('模拟线路按 ASR → 话术 → TTS 的顺序打出 A 级', async () => {
  const { result, session } = await talk('票务系统', ['是的，我是负责人', '多少钱', '可以，加微信']);
  assert.deepEqual(result.trace, [
    'tts', 'play',
    'asr', 'logic', 'tts', 'play',
    'asr', 'logic', 'tts', 'play',
    'asr', 'logic', 'tts', 'play'
  ]);
  assert.equal(result.grade, 'A');
  assert.equal(result.recommendWecom, true);
  assert.equal(result.suppression, null);
  assert.equal(session.hungup, true);
  const spoken = session.played.map(spokenText).join('\n');
  assert.match(spoken, /语音机器人/);
  assert.match(spoken, /不报一个固定数字/);
  assert.match(spoken, /企业微信/);
  assert.equal(result.recording.type, 'none');
});

test('只同意加微信是 B，明确拒绝是 D，忙是 C', async () => {
  const b = await talk('电商商城', ['加微信', '好的']);
  assert.equal(b.result.grade, 'B');
  assert.equal(b.result.recommendWecom, true);

  const d = await talk('多业态系统', ['别打了']);
  assert.equal(d.result.grade, 'D');
  assert.equal(d.result.recommendWecom, false);
  assert.equal(d.result.suppression.list, '拒呼');
  assert.match(d.session.played.map(spokenText).join('\n'), /拒呼/);

  const no = await talk('软件定制开发', ['不需要']);
  assert.equal(no.result.grade, 'D');

  const c = await talk('票务系统', ['在开会']);
  assert.equal(c.result.grade, 'C');
  assert.equal(c.result.recommendWecom, false);
});

test('询价之后再说不需要，记为 C 而不是 D', async () => {
  const { result } = await talk('票务系统', ['是的，我是负责人', '多少钱', '先不用']);
  assert.equal(result.grade, 'C');
});

test('没有客户说话时不编造等级', async () => {
  const { result } = await talk('票务系统', []);
  assert.equal(result.grade, null);
  assert.equal(result.recommendWecom, false);
});

test('云蝠旧版话单按客户原话打分，回调里的意向数字不换算', () => {
  const lines = linesFromClassicDetail({
    code: 200,
    data: {
      records: [
        { question: '', answer_content: '您好，我是语音机器人。' },
        { question: '是的，我是负责人', answer_content: '您现在怎么售票？' },
        { question: '多少钱', answer_content: '按模块说明。' },
        { question: '可以，加微信', answer_content: '好的。' }
      ]
    }
  });
  const graded = gradeCustomerLines('票务系统', lines);
  assert.equal(graded.grade, 'A');
  assert.equal(lines.filter((l) => l.role === 'agent').length, 4);

  const callback = readClassicCallbackItem({
    callid: '93993948-a71c-4d86-a5fb-2474ee99c1b1',
    bill: 13,
    intention_results: 1,
    voice_url: 'https://ai.telrobot.top/api/agent-api/download-voice?key=example',
    number_data: { number: '13667679151' },
    customer_data: { extra: 'our-call-id' }
  });
  assert.equal(callback.grade, null);
  assert.equal(callback.providerIntention, 1);
  assert.match(callback.gradeNote, /不换算/);
  assert.equal(callback.extra, 'our-call-id');
});
