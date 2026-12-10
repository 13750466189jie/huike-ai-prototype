import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDatabase, ensureSeeds } from '../src/db.js';
import { deriveKey } from '../src/secrets.js';
import { importContacts, parseContactCsv, exportContactsCsv } from '../src/adminService.js';
import { parseConsentTime, formatBeijing } from '../src/time.js';

const consent = { granted: true, source: '表单留资', evidence: '表单勾选同意电话联系' };

test('同意时间按北京时间理解，空的和未来的都拒绝', () => {
  assert.equal(parseConsentTime('2026-12-01 10:00'), '2026-12-01T02:00:00.000Z');
  assert.equal(parseConsentTime('2026-12-01 10:00:00'), '2026-12-01T02:00:00.000Z');
  assert.equal(parseConsentTime('2026-12-01 10:00:00.123'), '2026-12-01T02:00:00.123Z');
  assert.equal(parseConsentTime('2026-12-01T02:00:00.000Z'), '2026-12-01T02:00:00.000Z');
  assert.equal(parseConsentTime('2026-12-01T02:00:00.123Z'), '2026-12-01T02:00:00.123Z');
  assert.equal(parseConsentTime('2026-12-01T10:00:00.123+08:00'), '2026-12-01T02:00:00.123Z');
  assert.equal(parseConsentTime('2026-12-01T02:00:00.123456Z'), '2026-12-01T02:00:00.123Z');
  assert.equal(formatBeijing('2026-12-01T02:00:00.000Z'), '2026-12-01 10:00');
  assert.equal(formatBeijing('2026-12-01T02:00:00.000Z').includes('T'), false);
  assert.equal(parseConsentTime('2026-12-01T10:00:00+08:00'), '2026-12-01T02:00:00.000Z');
  assert.throws(() => parseConsentTime(''), /不能为空/);
  assert.throws(() => parseConsentTime('   '), /不能为空/);
  assert.throws(() => parseConsentTime('2099-01-01 08:00'), /不能晚于当前时间/);
  for (const bad of ['2026-02-30 10:00', '2026-12-01 25:00', '2026-12-01', '2026/12/01 10:00', '2026-12-01T10:00']) {
    assert.throws(() => parseConsentTime(bad), /不正确|不能为空/, bad);
  }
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
  assert.match(empty.rejected[0].reason, /第 1 行：同意时间不能为空/);
  const bad = importContacts(db, [{
    name: '非法',
    phone: '13800138011',
    product: '票务系统',
    consent: { ...consent, grantedAt: '2026-02-30 10:00' }
  }], key);
  assert.equal(bad.accepted.length, 0);
  assert.match(bad.rejected[0].reason, /第 1 行：同意时间不正确/);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM contacts').get().n, 1);
});

test('CSV 导入报出行号，导出的文件能再导入', () => {
  const db = openDatabase(join(mkdtempSync(join(tmpdir(), 'huike-')), 't.sqlite'));
  const key = deriveKey('test-key-material');
  ensureSeeds(db);
  const csv = [
    '姓名,公司,手机号,产品,同意来源,同意依据,同意时间',
    '甲,甲公司,13800138111,票务系统,表单留资,表单勾选同意电话联系,2026-02-30 10:00',
    '乙,乙公司,13800138112,票务系统,表单留资,表单勾选同意电话联系,2026-12-01 25:00',
    '丙,丙公司,13800138113,票务系统,表单留资,表单勾选同意电话联系,2026-12-01',
    '丁,丁公司,13800138114,票务系统,表单留资,表单勾选同意电话联系,2026/12/01 10:00',
    '戊,戊公司,13800138115,票务系统,活动报名,活动页面勾选同意,2026-12-01 10:00'
  ].join('\n');
  const parsed = parseContactCsv(csv);
  assert.deepEqual(parsed.map((row) => row.line), [2, 3, 4, 5, 6]);
  const result = importContacts(db, parsed, key);
  assert.equal(result.accepted.length, 1);
  assert.equal(result.rejected.length, 4);
  assert.match(result.rejected[0].reason, /第 2 行/);
  assert.match(result.rejected[1].reason, /第 3 行/);
  assert.match(result.rejected[2].reason, /第 4 行/);
  assert.match(result.rejected[3].reason, /第 5 行/);
  const exported = exportContactsCsv(db, key);
  assert.match(exported, /同意依据/);
  assert.match(exported, /活动页面勾选同意/);
  assert.match(exported, /2026-12-01 10:00:00\.000/);
  const other = openDatabase(join(mkdtempSync(join(tmpdir(), 'huike-')), 't.sqlite'));
  ensureSeeds(other);
  const again = importContacts(other, parseContactCsv(exported), key);
  assert.equal(again.accepted.length, 1);
  assert.equal(again.rejected.length, 0);
  assert.equal(other.prepare('SELECT consent_at, consent_evidence FROM contacts').get().consent_evidence, '活动页面勾选同意');
  const tricky = openDatabase(join(mkdtempSync(join(tmpdir(), 'huike-')), 't.sqlite'));
  ensureSeeds(tricky);
  importContacts(tricky, [{
    name: '=HYPERLINK("http://evil")',
    company: '+公司',
    phone: '13800138116',
    product: '票务系统',
    consent: { ...consent, grantedAt: '2026-12-01 10:00:30' }
  }], key);
  const shielded = exportContactsCsv(tricky, key);
  assert.match(shielded, /'=HYPERLINK/);
  assert.match(shielded, /'\+公司/);
  assert.match(shielded, /2026-12-01 10:00:30\.000/);
  importContacts(tricky, [{
    name: '毫秒',
    company: '毫秒公司',
    phone: '13800138118',
    product: '票务系统',
    consent: { ...consent, grantedAt: '2026-12-01T02:00:00.123Z' }
  }], key);
  const withMs = exportContactsCsv(tricky, key);
  assert.match(withMs, /2026-12-01 10:00:00\.123/);
  const msDb = openDatabase(join(mkdtempSync(join(tmpdir(), 'huike-')), 't.sqlite'));
  ensureSeeds(msDb);
  assert.equal(importContacts(msDb, parseContactCsv(withMs), key).rejected.length, 0);
  assert.equal(msDb.prepare(`SELECT consent_at FROM contacts WHERE name = '毫秒'`).get().consent_at, '2026-12-01T02:00:00.123Z');
  const restored = importContacts(other, parseContactCsv(shielded), key);
  assert.equal(restored.rejected.length, 0);
  const names = other.prepare('SELECT name, company FROM contacts ORDER BY created_at').all();
  assert.equal(names.some((row) => row.name.startsWith('=HYPERLINK')), true);
  assert.equal(names.some((row) => row.company === '+公司'), true);
  importContacts(tricky, [{
    name: "'=引号+等号",
    company: '\r回车开头',
    phone: '13800138117',
    product: '票务系统',
    consent: { ...consent, grantedAt: '2026-12-01 10:18:00' }
  }], key);
  const quoted = exportContactsCsv(tricky, key);
  const fresh = openDatabase(join(mkdtempSync(join(tmpdir(), 'huike-')), 't.sqlite'));
  ensureSeeds(fresh);
  const round = importContacts(fresh, parseContactCsv(quoted), key);
  assert.equal(round.rejected.length, 0, JSON.stringify(round.rejected));
  const kept = fresh.prepare('SELECT name, company FROM contacts ORDER BY created_at').all();
  assert.equal(kept.some((row) => row.name === "'=引号+等号"), true);
  assert.equal(kept.some((row) => row.company === '\r回车开头'), true);
});
