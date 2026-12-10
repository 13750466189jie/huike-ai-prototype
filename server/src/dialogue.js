/** 四条产品线的脚本。价格只说「按规模和模块出说明」，不写死金额。 */

export const PRODUCTS = ['票务系统', '电商商城', '多业态系统', '软件定制开发'];

const COMMON = {
  price: '价格按规模和要开通的模块来出说明，电话里不报一个固定数字。',
  wechatAsk: '我把案例和报价说明发到企业微信，您点开链接就能加上顾问。可以吗？',
  wechatYes: '好的，通话结束后会按您刚才的同意，准备企业微信获客链接。感谢接听。',
  reject: '明白，这个号码记入拒呼，后续不再拨打。祝您生意顺利。',
  busy: '好的，那今天不打扰。有需要再联系。',
  unclear: '没听清。您可以说：需要、不需要、多少钱、加微信，或者说别打了。',
  wrong: '抱歉打打扰了。如果您不是负责人，我这边就先挂断。'
};

const SCRIPTS = {
  票务系统: {
    open: '您好，我是广东趣买票科技的语音机器人小趣。打扰您一分钟，想了解景区售票是否要做成线上核销。您是负责人吗？不需要可以直接说。',
    discover: '好的。您现在主要是窗口纸质票、美团抖音，还是已经有自己的售票系统？',
    pitch: '我们的票务系统把线上售票、闸机核销和渠道对账放在一起。'
  },
  电商商城: {
    open: '您好，我是广东趣买票科技的语音机器人小趣。打扰您一分钟，想了解您有没有自己的线上商城需求。您是负责人吗？不需要可以直接说。',
    discover: '好的。您现在是在公域平台卖，还是已经有自己的小程序或独立商城？',
    pitch: '我们的电商商城支持商品、订单和分销。具体模块看您的销售方式。'
  },
  多业态系统: {
    open: '您好，我是广东趣买票科技的语音机器人小趣。打扰您一分钟，想了解门店收银和多种业态要不要放在一套系统里。您是负责人吗？不需要可以直接说。',
    discover: '好的。您现在几种业态是分开收银，还是已经有统一的后台？',
    pitch: '多业态系统可以把收银、核销和报表放在一起看。'
  },
  软件定制开发: {
    open: '您好，我是广东趣买票科技的语音机器人小趣。打扰您一分钟，想了解有没有小程序或业务系统要定制。您是负责人吗？不需要可以直接说。',
    discover: '好的。您更接近要做一个新系统，还是在现有系统上改？',
    pitch: '软件定制按您的业务流程来做，范围需要单独确认。'
  }
};

export function intents(raw) {
  const t = String(raw || '').replace(/\s+/g, '');
  const hits = [];
  if (!t) return hits;
  if (/别打了|不要再打|别再打|别联系|骚扰|投诉/.test(t)) hits.push('stop');
  if (/多少钱|什么价|价格|报价|费用|怎么收费|贵不贵|收费标准/.test(t)) hits.push('price');
  if (/加微信|加个微|加你微信|发微信|微信上|加微/.test(t)) hits.push('wechat');
  if (/不需要|不用了|没兴趣|不感兴趣|不想了解|不要了|暂时不用|先不用|不可以/.test(t)) hits.push('no');
  if (/不方便|在忙|很忙|开会|开车|稍后联系|回头再说/.test(t)) hits.push('busy');
  if (/打错|找错人|不是我|离职了/.test(t)) hits.push('wrong');
  const negated = /不需要|不想|没兴趣|不感兴趣/.test(t);
  if (!negated && (/想了解|有兴趣|感兴趣|想看看|介绍一下|有需求|想做|想上/.test(t) || /需要/.test(t))) hits.push('need');
  if (!/不可以|不方便/.test(t) && /是的|我是|负责人|对的|你说|方便|好的|行吧|嗯|加吧|发我|纸质|美团|抖音|可以/.test(t)) hits.push('ok');
  return hits;
}

function finish(grade, reason, say, hits) {
  return { done: true, grade, reason, say, hits };
}

export function scriptSeed() {
  return PRODUCTS.map((product) => {
    const row = SCRIPTS[product];
    return {
      product,
      opening: row.open,
      discover: row.discover,
      pitch: row.pitch,
      price: COMMON.price,
      wechatAsk: COMMON.wechatAsk,
      wechatYes: COMMON.wechatYes,
      reject: COMMON.reject,
      busy: COMMON.busy
    };
  });
}

export function createDialogue(product, override) {
  if (!SCRIPTS[product]) {
    const err = new Error('产品必须是：' + PRODUCTS.join('、'));
    err.status = 400;
    err.code = 'BAD_PRODUCT';
    throw err;
  }
  const script = { ...COMMON, ...SCRIPTS[product] };
  if (override) {
    for (const [key, value] of Object.entries(override)) {
      if (typeof value === 'string' && value.trim()) script[key] = value.trim();
    }
  }
  const signals = { need: false, price: false, wechat: false, reject: false, stop: false, identity: false };
  let state = 'greet';
  let clarify = 0;
  let customerTurns = 0;

  function agreed(hits) {
    signals.wechat = true;
    const grade = signals.need || signals.price ? 'A' : 'B';
    const reason = grade === 'A' ? '同意加微信，并且出现了需求或询价' : '同意加微信，还没有询价或明确需求';
    return finish(grade, reason, script.wechatYes, hits);
  }

  function customer(text) {
    const hits = intents(text);
    const has = (name) => hits.includes(name);
    customerTurns += 1;
    if (has('stop')) {
      signals.stop = true;
      return finish('D', '客户要求停止呼叫', script.reject, hits);
    }
    if (has('price')) signals.price = true;
    if (has('need')) signals.need = true;
    if (has('ok') && state === 'greet') signals.identity = true;

    if (has('no') && !has('wechat') && !has('price') && !has('need')) {
      signals.reject = true;
      const warm = signals.need || signals.price || signals.wechat;
      return finish(warm ? 'C' : 'D', warm ? '之前有兴趣，随后表示不需要' : '明确表示不需要', script.reject, hits);
    }
    if (has('busy') && !has('need') && !has('price') && !has('wechat') && !has('ok')) {
      return finish('C', '当前不方便，未形成意向', script.busy, hits);
    }
    if (state === 'wechat' && !has('no') && (has('ok') || has('need') || has('wechat'))) {
      return agreed(hits);
    }
    if (has('wechat') && !has('no')) {
      if (has('ok') || has('need') || has('price')) return agreed(hits);
      state = 'wechat';
      clarify = 0;
      return { done: false, say: script.wechatAsk, hits };
    }
    if (has('price')) {
      state = 'wechat';
      clarify = 0;
      return { done: false, say: `${script.price}${script.wechatAsk}`, hits };
    }
    if (has('wrong') && state === 'greet') {
      state = 'redirect';
      clarify = 0;
      return { done: false, say: script.wrong, hits };
    }
    if (state === 'greet' && (has('ok') || has('need'))) {
      state = 'discover';
      clarify = 0;
      return { done: false, say: script.discover, hits };
    }
    if (state === 'discover' && (has('ok') || has('need'))) {
      signals.need = true;
      state = 'wechat';
      clarify = 0;
      return { done: false, say: `${script.pitch}${script.wechatAsk}`, hits };
    }
    if (state === 'redirect') {
      return finish(has('no') || has('stop') ? 'D' : 'C', '未找到负责人', has('no') ? script.reject : script.busy, hits);
    }
    clarify += 1;
    if (clarify >= 2) return finish('C', '连续没有识别到明确意图', script.busy, hits);
    return { done: false, say: script.unclear, hits };
  }

  function provisional() {
    if (customerTurns === 0) return { grade: null, reason: '没有客户说话，不能判 A/B/C/D', disposition: 'no_speech' };
    if (signals.stop || (signals.reject && !signals.wechat)) return { grade: 'D', reason: '拒绝或要求停止', disposition: 'completed' };
    if (signals.wechat && (signals.need || signals.price)) return { grade: 'A', reason: '同意加微信，并且出现了需求或询价', disposition: 'completed' };
    if (signals.wechat) return { grade: 'B', reason: '同意加微信，还没有询价或明确需求', disposition: 'completed' };
    if (signals.need || signals.price) return { grade: 'C', reason: '有兴趣但未同意加微信', disposition: 'completed' };
    return { grade: 'C', reason: '已接通，没有形成加微意向', disposition: 'completed' };
  }

  return {
    product,
    opening: () => script.open,
    customer,
    provisional,
    get signals() { return { ...signals }; },
    get customerTurns() { return customerTurns; }
  };
}

export function gradeCustomerLines(product, lines) {
  const customer = lines.filter((line) => line.role === 'customer').map((line) => line.text);
  if (!customer.length) {
    return { grade: null, reason: '没有客户原话，不能打分', disposition: 'no_transcript', recommendWecom: false, suppression: null };
  }
  const dialogue = createDialogue(product);
  let last = null;
  for (const text of customer) last = dialogue.customer(text);
  const outcome = outcomeFromTurn(last && last.done ? last : null, dialogue);
  const grade = outcome.grade;
  return {
    grade,
    reason: outcome.reason,
    disposition: outcome.disposition || 'completed',
    recommendWecom: grade === 'A' || grade === 'B',
    suppression: grade === 'D' ? { list: '拒呼', reason: outcome.reason } : null
  };
}

export function outcomeFromTurn(turn, dialogue) {
  if (turn && turn.done) {
    return {
      grade: turn.grade,
      reason: turn.reason,
      disposition: turn.grade === 'D' && dialogue.signals.stop ? 'do_not_call' : 'completed'
    };
  }
  const provisional = dialogue.provisional();
  return provisional;
}

/** 云蝠旧版通话详情。字段来自公开示例：question 为客户句，answer_content 为机器人句。 */
export function linesFromClassicDetail(payload) {
  const records = payload?.data?.records || payload?.records || [];
  const lines = [];
  if (!Array.isArray(records)) return lines;
  for (const rec of records) {
    if (rec && rec.question) lines.push({ role: 'customer', text: String(rec.question) });
    if (rec && rec.answer_content) lines.push({ role: 'agent', text: String(rec.answer_content) });
  }
  return lines;
}

/**
 * 通话完成回调只原样保存供应商意向数字。
 * 公开示例有 intention_results，但没有写明 1/2/3 对应 A/B/C/D，这里不换算。
 */
export function readClassicCallbackItem(item) {
  return {
    providerCallId: item.callid || null,
    phone: item.number_data?.number || null,
    durationSec: Number.isFinite(item.bill) ? item.bill : null,
    recordingUrl: item.voice_url || null,
    providerIntention: item.intention_results ?? null,
    extra: item.customer_data?.extra || null,
    grade: null,
    gradeNote: '回调里的 intention_results 没有公开的 A/B/C/D 对照表，只原样保存，不换算等级。'
  };
}
