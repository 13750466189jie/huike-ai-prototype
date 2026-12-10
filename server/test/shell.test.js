import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApp } from '../src/app.js';
import { openDatabase, ensureAdmin, ensureSeeds } from '../src/db.js';
import { deriveKey } from '../src/secrets.js';

const chrome = ['/usr/bin/google-chrome', '/usr/bin/google-chrome-stable', '/usr/bin/chromium'].find((path) => existsSync(path));
let chromium = null;
try {
  ({ chromium } = await import('playwright-core'));
} catch {
  chromium = null;
}

test('390、760、768 打开菜单后侧栏可见，点菜单切页并收起，点遮罩关闭', { skip: !chromium || !chrome && '没有浏览器驱动' }, async () => {
  const db = openDatabase(join(mkdtempSync(join(tmpdir(), 'huike-')), 't.sqlite'));
  ensureAdmin(db, 'admin', 'test-pass-123');
  ensureSeeds(db);
  db.prepare(`INSERT INTO leads (id, name, company, phone, product, grade, stage, created_at, assignee_id, note)
    VALUES ('lead-1', '宽表客户', '公司', '13800138000', '票务系统', 'A', '新线索', '2026-12-01T00:00:00.000Z', '', '这是一段很长的跟进备注，应该单行省略，不能竖着排下来挡住后面的按钮')`).run();
  db.prepare(`INSERT INTO leads (id, name, company, phone, product, grade, stage, created_at, assignee_id, note)
    VALUES ('lead-2', '下一行', '公司', '13800138001', '票务系统', 'B', '新线索', '2026-12-01T00:00:00.000Z', '', '')`).run();
  const app = createApp({
    outboundLive: false,
    apiToken: '',
    fetchImpl: async () => { throw new Error('no'); },
    admin: { db, key: deriveKey('test-key-material'), fetchImpl: async () => { throw new Error('no'); }, outboundLive: false },
    yunfu: { baseUrl: '', apiKey: '', channelId: '' },
    yunfuTask: { baseUrl: '', authorization: '', userId: '', taskId: '', webhookToken: '' },
    freeswitch: { host: '', password: '', gateway: '' }
  });
  await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${app.server.address().port}`;
  const browser = await chromium.launch({ executablePath: chrome, headless: true, args: ['--no-sandbox'] });
  try {
    for (const width of [390, 760, 768]) {
      const page = await browser.newPage({ viewport: { width, height: 800 } });
      await page.goto(`${base}/admin/`, { waitUntil: 'networkidle' });
      await page.fill('#user', 'admin');
      await page.fill('#pass', 'test-pass-123');
      await page.click('#login-form button');
      await page.waitForSelector('#shell:not([hidden])');
      await page.waitForSelector('#nav a[href="#/calls"]');
      await page.click('#nav-toggle');
      const opened = await page.evaluate(() => {
        const el = document.querySelector('#shell .side');
        const box = el.getBoundingClientRect();
        return { display: getComputedStyle(el).display, width: box.width };
      });
      assert.notEqual(opened.display, 'none', `${width} 侧栏仍是 display:none`);
      assert.ok(opened.width > 0, `${width} 打开后侧栏宽度应大于 0`);
      if (width === 390) {
        const crumb = await page.locator('.crumb-wide').evaluate((el) => getComputedStyle(el).display);
        assert.equal(crumb, 'none');
        const shotDir = process.env.HUIKE_SCREENSHOT_DIR || tmpdir();
        mkdirSync(shotDir, { recursive: true });
        const shot = join(shotDir, 'layout-390-nav-open.png');
        await page.screenshot({ path: shot });
        assert.equal(existsSync(shot), true);
      }
      await page.click('#nav a[href="#/calls"]');
      await page.waitForFunction(() => location.hash === '#/calls');
      await page.waitForFunction(() => !document.querySelector('#shell').classList.contains('nav-open'));
      assert.match(await page.locator('#view h1').innerText(), /通话/);
      await page.click('#nav-toggle');
      await page.click('#nav-mask');
      await page.waitForFunction(() => !document.querySelector('#shell').classList.contains('nav-open'));
      await page.close();
    }
    const wide = await browser.newPage({ viewport: { width: 1280, height: 800 } });
    await wide.goto(`${base}/admin/#/leads`, { waitUntil: 'networkidle' });
    await wide.fill('#user', 'admin');
    await wide.fill('#pass', 'test-pass-123');
    await wide.click('#login-form button');
    await wide.waitForSelector('#view table.fit');
    const fits = await wide.locator('#view .card').first().evaluate((el) => el.scrollWidth <= el.clientWidth + 1);
    assert.equal(fits, true);
    const noteStyle = await wide.locator('.lead-table [data-open-note="lead-1"]').evaluate((el) => ({
      whiteSpace: getComputedStyle(el).whiteSpace,
      singleLine: el.scrollHeight <= el.clientHeight + 2
    }));
    assert.equal(noteStyle.whiteSpace, 'nowrap');
    assert.equal(noteStyle.singleLine, true);
    assert.equal(await wide.locator('.lead-table tr').nth(1).locator('.lead-time').evaluate((el) => getComputedStyle(el).whiteSpace), 'nowrap');
    await wide.locator('.lead-table [data-open-note="lead-1"]').click();
    const overlap = await wide.evaluate(() => {
      const editor = document.querySelector('.lead-table .note-editor').getBoundingClientRect();
      const hits = (selector) => {
        const node = document.querySelector(selector);
        if (!node) return false;
        const box = node.getBoundingClientRect();
        return editor.left < box.right - 1 && editor.right > box.left + 1 && editor.top < box.bottom - 1 && editor.bottom > box.top + 1;
      };
      return hits('[data-stage]') || hits('[data-assign]');
    });
    assert.equal(overlap, false);
    const scroll = await wide.evaluate(() => document.documentElement.scrollWidth);
    assert.ok(scroll <= 1280 + 2);
    await wide.locator('.lead-table [data-note="lead-1"]').fill('还没保存的草稿');
    await wide.locator('.lead-table [data-stage="lead-1"]').click();
    await wide.waitForFunction(() => {
      const area = document.querySelector('.lead-table [data-note="lead-1"]');
      const row = document.querySelector('.lead-table tr[data-note-row="lead-1"]');
      return area && area.value === '还没保存的草稿' && row && !row.hidden;
    });
    const navText = await wide.locator('#nav').innerText();
    assert.equal(navText.includes('产品方案'), false);
    assert.equal(navText.includes('文档'), false);
    const hrefs = await wide.locator('#nav a').evaluateAll((els) => els.map((el) => el.getAttribute('href')));
    assert.ok(hrefs.length >= 10);
    for (const href of hrefs) {
      assert.equal(href.startsWith('#/'), true, href);
      await wide.click(`#nav a[href="${href}"]`);
      await wide.waitForSelector('#view h1');
      const text = await wide.locator('#view').innerText();
      assert.equal(/404|NOT_FOUND|请求失败/.test(text), false, href);
    }
    assert.equal((await wide.request.get(`${base}/prototype/`)).status(), 404);
    await wide.evaluate(async () => {
      const headers = { 'Content-Type': 'application/json', 'X-Huike-Request': '1' };
      await fetch('/api/admin/contacts', { method: 'POST', headers, body: JSON.stringify({ rows: [{ name: '陈总', company: '趣买票', phone: '13800138008', product: '票务系统', consent: { granted: true, source: '表单留资', evidence: '表单勾选同意电话联系', grantedAt: '2026-12-01 10:00' } }] }) });
      const task = await (await fetch('/api/admin/tasks', { method: 'POST', headers, body: JSON.stringify({ name: '截图', product: '票务系统', provider: 'drill', concurrency: 1, windowStart: '00:00', windowEnd: '23:59' }) })).json();
      await fetch(`/api/admin/tasks/${task.task.id}/start`, { method: 'POST', headers });
    });
    await wide.goto(`${base}/admin/#/contacts`, { waitUntil: 'networkidle' });
    await wide.waitForSelector('#c-at');
    const form = await wide.evaluate(() => ({
      name: document.querySelector('#c-name').value,
      company: document.querySelector('#c-co').value,
      evidence: document.querySelector('#c-ev').value,
      type: document.querySelector('#c-at').type,
      source: document.querySelector('#c-src').tagName
    }));
    assert.equal(form.name, '');
    assert.equal(form.company, '');
    assert.equal(form.evidence, '');
    assert.equal(form.type, 'datetime-local');
    assert.equal(form.source, 'SELECT');
    await wide.fill('#c-name', '李总');
    await wide.fill('#c-phone', '13900139001');
    await wide.selectOption('#c-src', '表单留资');
    await wide.fill('#c-ev', '表单勾选同意电话联系');
    await wide.click('#c-add');
    await wide.waitForFunction(() => (document.querySelector('#c-msg')?.textContent || '').includes('写入 1 条'));
    await wide.waitForTimeout(1000);
    await wide.click('#nav a[href="#/tasks"]');
    await wide.waitForSelector('#view h1');
    await wide.click('#nav a[href="#/contacts"]');
    await wide.waitForFunction(() => (document.querySelector('#c-msg')?.textContent || '').includes('写入 1 条'));
    await wide.waitForFunction(() => document.body.innerText.includes('2026-12-01 10:00 北京时间'));
    assert.equal(/\d{4}-\d{2}-\d{2}T|\d{2}:\d{2}:\d{2}Z/.test(await wide.locator('#view table').innerText()), false);
    const shotDir = process.env.HUIKE_SCREENSHOT_DIR || tmpdir();
    mkdirSync(shotDir, { recursive: true });
    await wide.locator('#view table').scrollIntoViewIfNeeded();
    await wide.screenshot({ path: join(shotDir, 'contacts-import.png'), fullPage: true });
    await wide.goto(`${base}/admin/#/calls`, { waitUntil: 'networkidle' });
    await wide.waitForSelector('#view h1');
    assert.match(await wide.locator('#view').innerText(), /\d{4}-\d{2}-\d{2} \d{2}:\d{2} 北京时间/);
    await wide.screenshot({ path: join(shotDir, 'calls-list.png'), fullPage: true });
    await wide.goto(`${base}/admin/#/contacts`, { waitUntil: 'networkidle' });
    await wide.setInputFiles('#c-file', { name: 'bad.csv', mimeType: 'text/csv', buffer: Buffer.from('姓名,公司\n') });
    await wide.click('#c-csv');
    await wide.waitForFunction(() => (document.querySelector('#c-msg')?.textContent || '').includes('表头'));
    await wide.setInputFiles('#c-file', { name: 'row.csv', mimeType: 'text/csv', buffer: Buffer.from('姓名,公司,手机号,产品,同意来源,同意依据,同意时间\n甲,甲公司,13800139999,票务系统,表单留资,表单勾选同意电话联系,2026-02-30 10:00\n乙,乙公司,13800139998,票务系统,表单留资,表单勾选同意电话联系,2026-12-01 25:00\n') });
    await wide.click('#c-csv');
    await wide.waitForFunction(() => {
      const bad = document.querySelector('#c-msg .import-msg.bad');
      if (!bad) return false;
      const text = bad.textContent || '';
      return text.includes('第 2 行') && text.includes('第 3 行') && getComputedStyle(bad).whiteSpace === 'pre-line';
    });
    await wide.setInputFiles('#c-file', { name: 'mix.csv', mimeType: 'text/csv', buffer: Buffer.from('姓名,公司,手机号,产品,同意来源,同意依据,同意时间\n成,成公司,13800139997,票务系统,表单留资,表单勾选同意电话联系,2026-12-01 10:00\n甲,甲公司,13800139996,票务系统,表单留资,表单勾选同意电话联系,2026-02-30 10:00\n') });
    await wide.click('#c-csv');
    await wide.waitForFunction(() => {
      const ok = document.querySelector('#c-msg .import-msg.ok');
      const bad = document.querySelector('#c-msg .import-msg.bad');
      return ok && bad && ok.textContent.includes('写入 1 条') && bad.textContent.includes('第 3 行') && !ok.classList.contains('bad');
    });
    await wide.setViewportSize({ width: 390, height: 800 });
    await wide.goto(`${base}/admin/#/leads`, { waitUntil: 'networkidle' });
    await wide.waitForSelector('.lead-card');
    assert.equal(await wide.locator('.lead-table').evaluate((el) => getComputedStyle(el).display), 'none');
    await wide.locator('.lead-card [data-open-note="lead-1"]').click();
    assert.equal(await wide.locator('.lead-card').first().locator('.note-editor').count(), 1);
    await wide.setViewportSize({ width: 768, height: 800 });
    await wide.waitForSelector('.lead-table');
    const noteFits = async (width) => {
      await wide.setViewportSize({ width, height: 800 });
      const row = wide.locator('.lead-table tr[data-note-row="lead-1"]');
      if (await row.getAttribute('hidden') !== null) await wide.locator('.lead-table [data-open-note="lead-1"]').click();
      await wide.waitForSelector('.lead-table tr[data-note-row="lead-1"]:not([hidden])');
      const fit = await wide.evaluate(() => {
        const area = document.querySelector('.lead-table [data-note="lead-1"]');
        const editor = area.closest('.note-editor').getBoundingClientRect();
        const box = area.getBoundingClientRect();
        const hits = (node) => {
          if (!node) return false;
          const other = node.getBoundingClientRect();
          return editor.left < other.right - 1 && editor.right > other.left + 1 && editor.top < other.bottom - 1 && editor.bottom > other.top + 1;
        };
        const root = document.documentElement;
        return {
          inside: box.left >= editor.left - 1 && box.right <= editor.right + 1 && box.width <= editor.width + 1,
          stage: hits(document.querySelector('.lead-table [data-stage]')),
          assign: hits(document.querySelector('.lead-table [data-assign]')),
          next: hits(document.querySelector('.lead-table [data-open-note="lead-2"]')),
          scroll: root.scrollWidth - root.clientWidth
        };
      });
      assert.equal(fit.inside, true, `${width} 备注框伸出容器`);
      assert.equal(fit.stage, false, `${width} 备注框盖住推进阶段`);
      assert.equal(fit.assign, false, `${width} 备注框盖住分配`);
      assert.equal(fit.next, false, `${width} 备注框盖住下一行写备注`);
      assert.ok(fit.scroll <= 1, `${width} 出现横向滚动 ${fit.scroll}px`);
    };
    for (const width of [768, 1280, 1440, 1920]) await noteFits(width);
    for (const width of [1440, 390]) {
      await wide.setViewportSize({ width, height: 800 });
      await wide.goto(`${base}/admin/#/settings`, { waitUntil: 'networkidle' });
      await wide.click('#card-yunfu-saas-mcp [data-load]');
      await wide.waitForFunction(() => {
        const banner = document.querySelector('#settings-banner');
        return banner && !banner.hidden && banner.textContent.includes('密钥');
      });
      const visible = await wide.evaluate(() => {
        const banner = document.querySelector('#settings-banner').getBoundingClientRect();
        return banner.top < window.innerHeight && banner.bottom > 0 && banner.height > 8;
      });
      assert.equal(visible, true, `${width} 宽时接入提示不在首屏`);
    }
    await wide.close();
  } finally {
    await browser.close();
    await new Promise((resolve) => app.server.close(resolve));
  }
});
