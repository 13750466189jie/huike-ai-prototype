import { createDialogue, outcomeFromTurn } from './dialogue.js';

/**
 * 媒体线路上的一轮对话：客户音频 -> ASR -> 脚本 -> TTS -> 播放。
 * provider 只负责收发音频，不负责打分。
 */
export async function runMediaConversation({ product, session, asr, tts, script }) {
  const dialogue = createDialogue(product, script);
  const transcript = [];
  const trace = [];

  async function speak(text, role = 'agent') {
    transcript.push({ role, text });
    trace.push('tts');
    const audio = await tts.synthesize(text);
    trace.push('play');
    await session.play(audio);
  }

  await speak(dialogue.opening());

  let last = null;
  while (true) {
    const audio = await session.nextCustomerAudio();
    if (!audio) break;
    trace.push('asr');
    const text = await asr.transcribe(audio);
    transcript.push({ role: 'customer', text });
    trace.push('logic');
    last = dialogue.customer(text);
    if (last.say) await speak(last.say);
    if (last.done) break;
  }

  const outcome = outcomeFromTurn(last && last.done ? last : null, dialogue);
  const grade = outcome.grade;
  return {
    transcript,
    trace,
    grade,
    reason: outcome.reason,
    disposition: outcome.disposition || (grade === 'D' ? 'do_not_call' : 'completed'),
    recommendWecom: grade === 'A' || grade === 'B',
    suppression: grade === 'D' ? { list: '拒呼', reason: outcome.reason } : null,
    recording: session.recording(),
    signals: dialogue.signals
  };
}

export function createMockSession(turnCount) {
  const played = [];
  let index = 0;
  return {
    played,
    hungup: false,
    async play(audio) { played.push(audio); },
    async nextCustomerAudio() {
      if (index >= turnCount) return null;
      const buf = Buffer.from([index]);
      index += 1;
      return buf;
    },
    async hangup() { this.hungup = true; },
    recording() {
      return { type: 'none', note: '模拟线路没有运营商录音' };
    }
  };
}

export function createScriptAsr(lines) {
  return {
    async transcribe(audio) {
      const index = audio[0];
      const text = lines[index];
      if (typeof text !== 'string') {
        const err = new Error('模拟 ASR 缺少第 ' + index + ' 句');
        err.code = 'ASR_MISS';
        throw err;
      }
      return text;
    }
  };
}

export function createMockTts() {
  return {
    async synthesize(text) {
      return Buffer.from('TTS1' + text, 'utf8');
    }
  };
}

export function spokenText(audio) {
  const raw = Buffer.isBuffer(audio) ? audio.toString('utf8') : String(audio);
  return raw.startsWith('TTS1') ? raw.slice(4) : raw;
}
