import {fixtureValue} from './fixture.mjs';
import { start } from '../server.mjs';
import { validAddress, Orethium, generateWallet } from '../sdk/index.mjs';
import { verifySnapshot } from '../services/snapshot.mjs';
import { chromium } from 'playwright-core';
import { mkdtempDisposableSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import assert from 'node:assert/strict';
const dir = mkdtempDisposableSync(join(tmpdir(), 'upgrade-ui-')),
  app = await start({ dir: dir.path, port: 0, testnetPort: 0 });
let browser;
try {
  const rpc = new Orethium(app.url),
    errors: string[] = [];
  browser = await chromium.launch({ channel: 'chrome', headless: true });
  const p = await browser.newPage({ viewport: { width: 1366, height: 850 }, reducedMotion: 'reduce' });
  p.on('pageerror', (e) => errors.push(e.message));
  p.setDefaultTimeout(4500);
  const visible = async (sel: string) => p.locator(sel).first().waitFor();
  const act = async (op: string) => p.locator(`[data-do="${op}"]`).first().click();
  const visit = async (route: string) => {
    await p.evaluate((link) => {
      history.pushState({}, '', link);
      window.dispatchEvent(new PopStateEvent('popstate'));
    }, route);
    await visible('h1');
  };
  const fill = async (op: string, values:Record<string,string> = {}) => {
    const f = p.locator(`form[data-op="${op}"]`).first();
    for (const [name, v] of Object.entries(values)) {
      const input = f.locator(`[name="${name}"]`);
      if (await input.evaluate((el) => el.tagName === 'SELECT')) await input.selectOption(v);
      else await input.fill(v);
    }
    await f.locator('button:not([type="button"])').first().click();
  };
  const done = async () => {
    await visible('dialog[open] .done');
    await act('close');
  };
  const confirm = async () => {
    await act('confirm');
    await done();
  };
  const send = async (op: string, d:Record<string,string>) => {
    await fill(op, d);
    await confirm();
  };
  const password = randomBytes(16).toString('hex');
  async function create() {
    await visit('/wallet');
    await act('create');
    await fill('create', { password, repeat: password });
    await p.locator('dialog[open]').waitFor({ state: 'hidden' });
    await visible('[data-do=send]');
    const address = fixtureValue(await p.locator('.balancecard [title]').getAttribute('title'));
    await act('claimFaucet');
    await done();
    assert(validAddress(address),'Expected a valid mixed-case OTH address');
    return address;
  }
  async function pick(address: string) {
    await visit('/wallet');
    await p.locator('select[name=wallet]').selectOption(address);
    await fill('unlock', { password });
    await visible('[data-do=send]');
  }
  try {
    await p.goto(app.url);
    await visible('.meshmap');
    assert.equal(await p.locator('.wireon').count(), 6);
    const a = await create(),
      b = await create(),
      c = generateWallet().address;
    await visit('/staking');
    await send('stake', { validator: '3', amount: '250' });
    for (const i of [1, 2]) {
      await act('epoch');
      await act('mineEpoch');
      await p.locator('dialog[open]').waitFor({ state: 'hidden', timeout: 20000 });
      assert.equal((await rpc.status()).epoch, i);
    }
    const due = (await rpc.account(b)).rewards;
    assert.ok(fixtureValue(due) > 0);
    await act('claimRewards');
    await confirm();
    assert.equal((await rpc.account(b)).balance, 750e6 + fixtureValue(due));
    await visit('/launchpad');
    await send('launch', { name: 'Ocean', symbol: 'sea', supply: '1200', token: '300', oth: '15' });
    const s = await rpc.state();
    assert.equal(fixtureValue(s.tokens.SEA).balances[b], 900e6);
    assert.equal(fixtureValue(s.pools.SEA).oth, 15e6);
    assert.equal(fixtureValue(s.blocks.at(-1)).txs.length, 2);
    await visit('/multisig');
    await send('createMultisig', { members: a, threshold: '2', amount: '30' });
    await send('proposePayment', { to: c, amount: '12.5' });
    assert.equal((await rpc.account(c)).balance, 0);
    await visit('/sponsors');
    await send('sponsor', { beneficiary: a, amount: '0.01' });
    await visit('/merchant');
    await fill('checkout', { recipient: b, reference: 'Store-7', amount: '8' });
    await visible('dialog .qr');
    const link = fixtureValue(await p.locator('dialog .pair [title]').getAttribute('title'));
    await act('close');
    await pick(a);
    await visit('/multisig');
    await act('approvePayment');
    await confirm();
    assert.equal((await rpc.account(c)).balance, 12_500_000);
    await visit('/sponsors');
    const old = (await rpc.account(b)).balance;
    await send('relay', { to: c, amount: '1' });
    assert.equal((await rpc.account(b)).balance, old - 1000);
    await visit(link);
    await act('payrequest');
    await confirm();
    assert.equal((await rpc.request(`gateway?recipient=${b}`))[0].status, 'paid');
    await visit('/contracts');
    await send('deploy', { name: 'First counter' });
    await p.locator('.inspect summary').click();
    await fill('verifyWasm', { input: '37' });
    await visible('dialog[open]');
    assert.match(fixtureValue(await p.locator('dialog').textContent()), /program verified/i);
    assert.match(fixtureValue(await p.locator('dialog').textContent()), /37/);
    await act('close');
    await visit('/keys');
    await send('rotate', { newKey: b });
    await pick(b);
    await visit('/keys');
    await send('acceptRotation', {});
    assert.equal((await rpc.account(a)).controller, b);
    await visit('/wallet');
    await p.locator('[name=controlled]').selectOption(a);
    await act('send');
    await send('transfer', { to: c, amount: '0.5' });
    assert.equal((await rpc.account(c)).balance, 14e6);
    await visit('/roadmap');
    assert.equal(await p.locator('.roadrows a').count(), 80);
    const targets = await p
      .locator('.roadrows a')
      .evaluateAll((nodes) => [...new Set(nodes.map((x) => x instanceof HTMLAnchorElement ? x.pathname : null))]);
    for (const url of targets) {
      assert(url);
      await visit(url);
      assert.doesNotMatch(await p.locator('main').innerText(), /article not found|page not found/i);
    }
    let layouts = 0;
    for (const width of [320, 390, 768, 1024, 1440]) {
      await p.setViewportSize({ width, height: 850 });
      for (const url of [
        '/network',
        '/staking',
        '/launchpad',
        '/sponsors',
        '/keys',
        '/multisig',
        '/merchant',
        '/handoff',
        '/roadmap',
        '/roadmap/6',
        '/contracts',
        '/wallet',
        '/developers/peers',
      ]) {
        await visit(url);
        if (url === '/roadmap')
          await p.evaluate(() =>
            document.querySelectorAll('details.phase').forEach((node) => { if (node instanceof HTMLDetailsElement) node.open = true }),
          );
        const overflow = await p.evaluate(async () => {
          await document.fonts.ready;
          return document.documentElement.scrollWidth - innerWidth;
        });
        assert.ok(overflow <= 1, url + ' overflow at ' + width + 'px by ' + overflow + 'px');
        layouts++;
      }
    }
    const proof = verifySnapshot(await rpc.request('snapshot'), (await rpc.block(0)).hash);
    assert.deepEqual(errors, []);
    console.log(
      JSON.stringify(
        {
          success: true,
          checks: [
            'peer topology',
            'on-chain bond and activation',
            'earned rewards claimed',
            'atomic launch and pool',
            'two-key payment',
            'sponsored fee',
            'merchant checkout and exact reconciliation',
            'read-only WASM verification',
            'key rotation and controlled spend',
            'roadmap links',
            'full signed replay',
          ],
          layouts,
          roadmapItems: 80,
          distinctRoutes: targets.length,
          earnedAtomic: due,
          proof,
          errors,
        },
        null,
        2,
      ),
    );
  } catch (e) {
    console.error(
      p.url().split('?')[0],
      errors,
      await p.locator('dialog .dialogerror,#toast').allTextContents(),
    );
    throw e;
  }
} finally {
  await browser?.close();
  await app.close();
  dir.remove();
}
