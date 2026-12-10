function httpError(message) {
  const err = new Error(message);
  err.status = 400;
  err.code = 'NO_CONSENT';
  return err;
}

const WALL = /^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,9}))?)?$/;
const ISO_Z = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,9}))?)?Z$/i;
const ISO_BEIJING = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,9}))?)?\+08:00$/;

function daysInMonth(year, month) {
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

function fieldsOk(year, month, day, hour, minute, second = 0) {
  if (month < 1 || month > 12) return false;
  if (day < 1 || day > daysInMonth(year, month)) return false;
  if (hour < 0 || hour > 23 || minute < 0 || minute > 59) return false;
  if (second < 0 || second > 59) return false;
  return true;
}

function pad(value) {
  return String(value).padStart(2, '0');
}

/** 只接受「YYYY-MM-DD HH:mm」「YYYY-MM-DD HH:mm:ss」或带毫秒的北京时间，以及带 Z 或 +08:00 的 ISO。非法日期不会被进位改写。小数保留到毫秒，超过三位的部分截掉。 */
export function parseConsentTime(input, now = Date.now()) {
  const text = String(input ?? '').trim();
  if (!text) throw httpError('同意时间不能为空');
  const wall = text.match(WALL);
  const zulu = text.match(ISO_Z);
  const beijing = text.match(ISO_BEIJING);
  const match = wall || zulu || beijing;
  if (!match) throw httpError('同意时间不正确');
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = match[6] == null || match[6] === '' ? null : Number(match[6]);
  const millis = match[7] ? Number(String(match[7]).slice(0, 3).padEnd(3, '0')) : 0;
  if (!fieldsOk(year, month, day, hour, minute, second || 0)) throw httpError('同意时间不正确');
  const offsetHours = zulu ? 0 : 8;
  const ms = Date.UTC(year, month - 1, day, hour - offsetHours, minute, second || 0) + millis;
  const stamp = `${match[1]}-${match[2]}-${match[3]} ${match[4]}:${match[5]}`;
  const fraction = match[7] ? String(match[7]).slice(0, 3).padEnd(3, '0') : '';
  const expected = second == null ? stamp : `${stamp}:${pad(second)}${fraction ? `.${fraction}` : ''}`;
  const back = zulu ? formatUtc(ms, second != null, Boolean(fraction)) : formatBeijing(new Date(ms).toISOString(), second != null, Boolean(fraction));
  if (back !== expected) throw httpError('同意时间不正确');
  if (ms > now) throw httpError('同意时间不能晚于当前时间');
  return new Date(ms).toISOString();
}

function formatUtc(ms, withSeconds, withMillis = false) {
  const date = new Date(ms);
  const base = `${date.getUTCFullYear()}-${pad(date.getUTCMonth() + 1)}-${pad(date.getUTCDate())} ${pad(date.getUTCHours())}:${pad(date.getUTCMinutes())}`;
  if (!withSeconds) return base;
  const seconds = `${base}:${pad(date.getUTCSeconds())}`;
  return withMillis ? `${seconds}.${String(date.getUTCMilliseconds()).padStart(3, '0')}` : seconds;
}

export function formatBeijing(iso, withSeconds = false, withMillis = false) {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '';
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'Asia/Shanghai',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23'
  }).formatToParts(date);
  const get = (type) => parts.find((part) => part.type === type).value;
  const base = `${get('year')}-${get('month')}-${get('day')} ${get('hour')}:${get('minute')}`;
  if (!withSeconds) return base;
  const seconds = `${base}:${get('second')}`;
  return withMillis ? `${seconds}.${String(date.getMilliseconds()).padStart(3, '0')}` : seconds;
}
