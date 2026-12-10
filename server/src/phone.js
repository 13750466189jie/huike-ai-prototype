/** 中国大陆手机号。不接受座机、不接受没写明区号的国际号码。 */
export function nationalMobile(input) {
  const raw = String(input || '').trim().replace(/[\s-]/g, '');
  const digits = raw.startsWith('+86') ? raw.slice(3) : raw.startsWith('86') && raw.length === 13 ? raw.slice(2) : raw;
  if (!/^1[3-9]\d{9}$/.test(digits)) {
    const err = new Error('被叫必须是中国大陆 11 位手机号');
    err.status = 400;
    err.code = 'BAD_NUMBER';
    throw err;
  }
  return digits;
}

export function toE164(national) {
  return `+86${national}`;
}

export function maskPhone(national) {
  return `${national.slice(0, 3)}****${national.slice(-4)}`;
}
