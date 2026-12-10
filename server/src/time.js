function httpError(message) {
  const err = new Error(message);
  err.status = 400;
  err.code = 'NO_CONSENT';
  return err;
}

const HAS_ZONE = /(?:[zZ]|[+-]\d{2}:?\d{2})$/;
const WALL = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})(?::(\d{2}))?(?:\.\d+)?$/;

/** 同意时间：ISO 按绝对时间，没有时区的「YYYY-MM-DD HH:mm」按北京时间。结果是 UTC ISO。 */
export function parseConsentTime(input, now = Date.now()) {
  const text = String(input ?? '').trim();
  if (!text) throw httpError('同意时间不能为空');
  let ms;
  const wall = text.match(WALL);
  if (wall && !HAS_ZONE.test(text)) {
    ms = Date.UTC(Number(wall[1]), Number(wall[2]) - 1, Number(wall[3]), Number(wall[4]) - 8, Number(wall[5]), Number(wall[6] || 0));
  } else {
    ms = Date.parse(text);
  }
  if (!Number.isFinite(ms)) throw httpError('同意时间不正确');
  if (ms > now) throw httpError('同意时间不能晚于当前时间');
  return new Date(ms).toISOString();
}

export function formatBeijing(iso) {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '';
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'Asia/Shanghai',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23'
  }).formatToParts(date);
  const get = (type) => parts.find((part) => part.type === type).value;
  return `${get('year')}-${get('month')}-${get('day')} ${get('hour')}:${get('minute')}`;
}
