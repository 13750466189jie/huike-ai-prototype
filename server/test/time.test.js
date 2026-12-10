import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDatabase, ensureSeeds } from '../src/db.js';
import { deriveKey } from '../src/secrets.js';
import { importContacts } from '../src/adminService.js';
import { parseConsentTime, formatBeijing } from '../src/time.js';

const consent = { granted: true, source: '表单留资', evidence: '表单勾选同意电话联系' };

test('同意时间按北京时间理解，空的和未来的都拒绝', () => {
  assert.equal(parseConsentTime('2026-12-01 10:00'), '2026-12-01T02:00:00.000Z');
  assert.equal(parseConsentTime('2026-12-01T02:00:00.000Z'), '2026-12-01T02:00:00.000Z');
  assert.equal(formatBeijing('2026-12-01T02:00:00.000Z'), '2026-12-01 10:00');
  assert.equal(formatBeijing('2026-12-01T02:00:00.000Z').includes('T'), false);
  assert.throws(() => parseConsentTime(''), /不能为空/);
  assert.throws(() => parseConsentTime('   '), /不能为空/);
  assert.throws(() => parseConsentTime('2099-01-01 08:00'), /不能晚于当前时间/);
});

test('导入名单把北京时间写成 UTC，页面用的格式不含 T 和 Z', () => {
  const db = openDatabase(join(mkdtempSync(join(tmpdir(), 'huike-')), 't.sqlite'));
  const key = deriveKey('test-key-material');
  ensureSeeds(db);
  const result = importContacts(db, [{
    name: '陈总',
    company: '趣买票',
    phone: '13800138008',
    product: '票务系统',
    consent: { ...consent, grantedAt: '2026-12-01 10:00' }
  }], key);
  assert.equal(result.accepted.length, 1);
  const row = db.prepare('SELECT consent_at FROM contacts').get();
  assert.equal(row.consent_at, '2026-12-01T02:00:00.000Z');
  const shown = `${formatBeijing(row.consent_at)} 北京时间`;
  assert.equal(shown, '2026-12-01 10:00 北京时间');
  assert.equal(/[TZ]/.test(shown), false);
  const future = importContacts(db, [{
    name: '未来',
    phone: '13800138009',
    product: '票务系统',
    consent: { ...consent, grantedAt: '2099-06-01 09:30' }
  }], key);
  assert.equal(future.accepted.length, 0);
  assert.match(future.rejected[0].reason, /不能晚于当前时间/);
  const empty = importContacts(db, [{
    name: '空时间',
    phone: '13800138010',
    product: '票务系统',
    consent: { ...consent, grantedAt: '' }
  }], key);
  assert.match(empty.rejected[0].reason, /不能为空/);
});
