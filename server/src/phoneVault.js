import { createHmac } from 'node:crypto';
import { encryptJson, decryptJson } from './secrets.js';

/** 拒呼和名单去重按手机号，不按产品。同一号码只保留一条名单。 */

export function phoneHmac(phone, key) {
  return createHmac('sha256', key).update(String(phone)).digest('hex');
}

export function keyFingerprint(key) {
  return createHmac('sha256', key).update('huike-phone-key-v1').digest('hex');
}

export function sealPhone(phone, key) {
  return encryptJson(String(phone), key);
}

export function openPhone(stored, key) {
  if (stored == null || stored === '') return '';
  if (/^1[3-9]\d{9}$/.test(stored)) return stored;
  try {
    const value = decryptJson(stored, key);
    return typeof value === 'string' ? value : '';
  } catch {
    return '';
  }
}

export function isPlainPhone(stored) {
  return /^1[3-9]\d{9}$/.test(stored || '');
}
