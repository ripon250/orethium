import { start } from '../server.mjs';
import { Orethium } from '../sdk/index.mjs';
import { education } from '../web/education.js';
import { chromium } from 'playwright-core';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
const dir = mkdtempSync(join(tmpdir(), 'orethium-interactions-'));
const app = await start({ dir, port: 0 });
let browser;
try {
  const node = new Orethium(app.url);
  const initial = await node.status();
  const errors: Array<string|object> = [];
  browser = await chromium.launch({ channel: 'chrome', headless: true });
  const p = await browser.newPage({
    viewport: { width: 1440, height: 870 },
    reducedMotion: 'no-preference',
  });
  p.on('pageerror', (e) => errors.push(e.message));
  p.setDefaultTimeout(4500);
  const go = async (path: string) => {
    await p.goto(app.url + '/' + path);
    await p.locator('h1').waitFor();
    await p.evaluate(() => document.fonts.ready);
  };
  await go('');
  const count = async (selector: string) => p.locator(selector).count();
  assert.equal(await count('.connected'), 4);
  assert.equal(await count('.committed'), 4);
  const animations = await p.evaluate(() =>
    [...new Set(document.getAnimations().map((a) => a instanceof CSSAnimation ? a.animationName : null))].filter(Boolean),
  );
  for (const name of ['twinkle', 'tracer', 'meteor', 'relay', 'meter', 'spin'])
    assert.ok(animations.includes(name));
  const before = await p.locator('.hero .inner-edge').evaluate(el => getComputedStyle(el).strokeDashoffset);
  await p.waitForFunction(initial => {
    const edge = document.querySelector('.hero .inner-edge');
    return edge && getComputedStyle(edge).strokeDashoffset !== initial;
  }, before);
  await p.getByRole('button', { name: 'Pause animations' }).click();
  const running = () =>
    p.evaluate(() => document.getAnimations().filter((a) => a.playState === 'running').length);
  assert.equal(await running(), 0);
  await go('');
  assert.equal(await running(), 0);
  for (const i of [1, 2, 0]) {
    await p.locator('[data-phase="' + i + '"]').click();
    assert.equal(await count('[data-info]:visible'), 1);
    assert.equal(await count('[data-info="' + i + '"]:visible'), 1);
  }
  await p.locator('[data-next-phase]').click();
  assert.equal(await count('[data-info="1"]:visible'), 1);
  await p.getByRole('button', { name: 'Play animations' }).click();
  await p.evaluate(() => localStorage.removeItem('orethium.motion'));
  await p.emulateMedia({ reducedMotion: 'reduce' });
  await go('');
  assert.equal(await running(), 0);
  const widths = [
    320, 345, 360, 375, 390, 406, 430, 520, 640, 641, 720, 768, 850, 851, 900, 951, 1010, 1021, 1100,
    1151, 1200, 1265, 1366, 1440, 1920,
  ];
  const layout = async (path: string) => {
    const bad = await p.evaluate(() =>
      [
        ...document.querySelectorAll(
          'body, .top, .right, .heroText, .hero .actions, .ex-header, .ex-header .actions, .btn, .fact, .getready, .fieldnotes, .phasebuttons, .journey, .walkfoot, .maplegend, .docpromo',
        ),
      ]
        .filter((el) => el.clientWidth > 0 && el.scrollWidth > el.clientWidth + 2)
        .map((el) => [el.className, el.scrollWidth - el.clientWidth]),
    );
    if (bad.length) errors.push([p.viewportSize()!.width, path, bad]);
  };
  for (const width of widths) {
    await p.setViewportSize({ width, height: 810 });
    await layout('home');
  }
  let questions = 0;
  for (const [route, info] of Object.entries(education)) {
    await go(route);
    assert.equal(await p.locator('.fieldnotes h2').textContent(), info.title);
    for (const width of [320, 390, 1280]) {
      await p.setViewportSize({ width, height: 810 });
      await layout(route);
    }
    for (const [i, { answer }] of info.items.entries()) {
      const details = p.locator('.fieldnotes details').nth(i);
      await details.locator('summary').click();
      assert.equal(await details.locator('p').isVisible(), true);
      assert.equal(await details.locator('p').textContent(), answer);
      questions++;
    }
  }
  await node.request('validator', { id: 4, mode: 'stop' });
  await go('');
  assert.equal(await count('.connected'), 3);
  assert.equal(await count('.committed'), 3);
  await node.request('validator', { id: 3, mode: 'stop' });
  await go('learn');
  assert.equal(await count('.connected'), 2);
  assert.equal(await count('.committed'), 0);
  assert.equal(await count('.pendingblock'), 1);
  for (const id of [3, 4]) await node.request('validator', { id, mode: 'start' });
  await go('');
  assert.equal(await count('.committed'), 4);
  assert.equal(initial.tip, (await node.status()).tip);
  assert.deepEqual(errors, []);
  console.log(
    JSON.stringify(
      {
        animations,
        widths,
        appPages: Object.keys(education).length,
        questions,
        layoutChecks: widths.length + 3 * Object.keys(education).length,
        paused: true,
        reducedMotion: true,
        quorumTest: [4, 3, 2, 4],
        blockTipUnchanged: true,
        errors,
      },
      null,
      2,
    ),
  );
} finally {
  await browser?.close();
  await app.close();
  rmSync(dir, { recursive: true, force: true });
}
