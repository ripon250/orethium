import {advancedGuides} from '../web/advanced-guides.js';
import { fieldGuides } from '../web/field-guides.js';
import { upgradeGuides } from '../web/upgrade-guides.js';
import { chromium } from 'playwright-core';
import { start } from '../server.mjs';
import { mkdtempDisposableSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import assert from 'node:assert/strict';
import { guides } from '../web/guides.js';
import { labGuides } from '../web/lab-guides.js';
import { protocolGuides } from '../web/protocol-guides.js';
const dir = mkdtempDisposableSync(join(tmpdir(), 'oth-guides-'));
const app = await start({ dir: dir.path, port: 0 });
/** @type {Array<{title:string,slug:string,sections:{title:string,code?:string}[]}>} */
const articles:Array<{title:string,slug:string,sections:{title:string,code?:string}[]}> = [...guides,...advancedGuides, ...protocolGuides, ...labGuides, ...upgradeGuides, ...fieldGuides],
  errors: Array<string|object> = [];
let browser;
try {
  browser = await chromium.launch({ headless: true, channel: 'chrome' });
  const p = await browser.newPage();
  p.setDefaultTimeout(4000);
  p.on('pageerror', (e) => errors.push(e.message));
  p.on('response', (r) => {
    if (r.status() >= 400) errors.push(r.url());
  });
  const widths = [390, 1280],
    samples = articles.flatMap((x) => x.sections).filter((s) => s.code);
  assert.equal(new Set(articles.map((x) => x.slug)).size, articles.length);
  for (const width of widths) {
    await p.setViewportSize({ width, height: 850 });
    await p.goto(app.url + '/developers');
    if (width < 800) await p.locator('.docToggle').click();
    await p.locator('#findguide').fill('staking and validator elections');
    await p.locator('#results a[href="/developers/staking-lab"]').click();
    await p.locator('.article h2').waitFor();
    assert.equal(
      await p.locator('.article h2').textContent(),
      labGuides.find((g) => g.slug === 'staking-lab')!.title,
    );
    for (const article of articles) {
      await p.goto(app.url + '/developers/' + article.slug);
      await p.locator('.article h2').waitFor();
      assert.equal(await p.locator('.article h2').textContent(), article.title);
      assert.equal(await p.locator('.chapter').count(), article.sections.length);
      assert.deepEqual(
        await p.locator('.example code').allTextContents(),
        article.sections.filter((s) => s.code).map((s) => s.code),
      );
      await p.evaluate(() => document.fonts.ready);
      const over = await p.evaluate(() =>
        [
          ...document.querySelectorAll(
            '.top,body,.article,.chapter,.example,.docmenu,.docindex,.panel,.ex-header',
          ),
        ]
          .filter((x) => x.clientWidth && x.scrollWidth > x.clientWidth + 2)
          .map((x) => [x.className, x.scrollWidth - x.clientWidth]),
      );
      if (over.length) errors.push({ width, slug: article.slug, over });
    }
  }
  await p.goto(app.url + '/developers');
  await p.locator('.tryit form button').click();
  const nodeStatus = JSON.parse((await p.locator('.response pre code').textContent())!);
  assert.equal(nodeStatus.supply, 1e15);
  assert.equal(nodeStatus.validators.length, 4);
  await p.locator('[data-do=jump]').last().click();
  assert.ok(await p.evaluate(() => window.scrollY > 100));
  await p.locator('button[data-do=copycode]').first().click();
  await p.getByText('Copied', { exact: true }).first().waitFor();
  await p.goto(app.url);
  await p.locator('[data-tab=accounts]').click();
  assert.equal(await p.locator('.feedlisting a[href*="/explorer/account/"]').count(), 1);
  await p.locator('[data-do=search]').click();
  await p.locator('dialog input').fill('#0');
  await p.locator('dialog input').press('Enter');
  await p.waitForURL(app.url + '/explorer/block/0');
  await p.setViewportSize({ width: 390, height: 844 });
  await p.locator('button[data-do=menu]').click();
  await p.locator('.mobile [href="/learn"]').click();
  await p.locator('.faq details').last().locator('summary').click();
  assert.equal(await p.locator('.faq details').last().getAttribute('open'), '');
  await p.locator('.dock [href="/developers"]').click();
  await p.locator('.docToggle').waitFor();
  assert.deepEqual(errors, []);
  console.log(
    JSON.stringify(
      {
        guides: articles.length,
        sections: articles.flatMap((a) => a.sections).length,
        snippets: samples.length,
        widths,
        flows:
          'all article URLs, search filter, original snippet bytes, section jump, copy button, live read, network search, activity tabs, mobile menu, FAQ and dock',
        errors,
      },
      null,
      2,
    ),
  );
} finally {
  await browser?.close();
  await app.close();
  dir.remove();
}
