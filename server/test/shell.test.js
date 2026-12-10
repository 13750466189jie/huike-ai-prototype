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
    VALUES ('lead-1', '宽表客户', '公司', '13800138000', '票务系统', 'A', '新线索', '2026-12-01T00:00:00.000Z', '', '跟进备注')`).run();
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
    await wide.click('[data-open-note]');
    const note = await wide.locator('.note-editor textarea').boundingBox();
    assert.ok(note.width >= 240);
    const scroll = await wide.evaluate(() => document.documentElement.scrollWidth);
    assert.ok(scroll <= 1280 + 2);
    await wide.close();
  } finally {
    await browser.close();
    await new Promise((resolve) => app.server.close(resolve));
  }
});
