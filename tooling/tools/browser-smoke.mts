import {fixtureValue} from './fixture.mjs';
import { start } from '../server.mjs';
import { generateWallet, validAddress } from '../ledger/index.mjs';
import { legacyAddress } from '../ledger/signatures.mjs';
import { createWallet } from '../client/browser.js';
import { chromium } from 'playwright-core';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import qrReader from 'jsqr';
const jsQR = 'default' in qrReader ? qrReader.default : qrReader;
import { PNG } from 'pngjs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
const dir = mkdtempSync(join(tmpdir(), 'oth-browser-')),
  app = await start({ dir, port: 0 });
let browser;
try {
  browser = await chromium.launch({ channel: 'chrome', headless: true });
  const p = await browser.newPage({ viewport: { width: 1366, height: 850 } }),
    errors: Array<string|object> = [];
  p.setDefaultTimeout(4000);
  p.on('pageerror', (e) => errors.push(e.message));
  // Capture writes in this disposable page. Never touch the host clipboard.
  await p.addInitScript(() => {
    const writes:string[] = [];
    Object.defineProperty(navigator, 'clipboard', {
      value: {
        writeText: async (value:string) => {
          writes.push(value);
        },
      },
    });
    Object.defineProperty(window, 'othTestCopies', {value:writes});
  });
  const pass = randomBytes(20).toString('base64');
  const act = (name: string) => p.locator(`[data-do="${name}"]`).first().click();
  const filled = async (op: string, body:Record<string,string> = {}) => {
    const form = p.locator(`form[data-op="${op}"]`).first();
    for (const [name, value] of Object.entries(body)) {
      const el = form.locator(`[name="${name}"]`);
      if (await el.evaluate((x) => x.tagName === 'SELECT')) await el.selectOption(value);
      else await el.fill(value);
    }
    await form.locator('button:not([type="button"])').first().click();
  };
  const nav = async (route: string) => {
    await p
      .locator('a[href="' + route + '"]')
      .first()
      .click();
    await p.waitForURL(app.url + route);
  };
  const visit = async (route: string) => {
    await p.evaluate((v) => {
      window.history.pushState({}, '', v);
      window.dispatchEvent(new PopStateEvent('popstate'));
    }, route);
    await p.waitForURL(app.url + route);
  };
  const done = async () => {
    await p.locator('dialog[open] .done').waitFor();
    await act('close');
  };
  const confirm = async () => {
    await act('confirm');
    await done();
  };
  const send = async (op: string, body:Record<string,string>) => {
    await filled(op, body);
    await confirm();
  };
  const snapshot = async () => fetch(app.url + '/api/state').then((r) => r.json());
  const assertQr = async (expected:string) => {
    const img = p.locator('dialog[open] img.qr');
    await img.waitFor();
    const src = fixtureValue(await img.getAttribute('src'));
    assert.ok(src.startsWith('data:image/png;base64,'));
    const png = PNG.sync.read(Buffer.from(src.split(',')[1], 'base64'));
    const result = jsQR(new Uint8ClampedArray(png.data), png.width, png.height);
    assert.equal(result?.data, expected);
  };
  const assertCopy = async (selector: string, address: string, displayed = address) => {
    const pair = p.locator(selector).first();
    const text = pair.locator('[title]').first();
    assert.equal(await text.getAttribute('title'), address);
    assert.equal(await text.textContent(), displayed);
    assert.equal(await text.innerText(), displayed);
    const button = pair.locator('[data-do="copy"]');
    assert.equal(await button.getAttribute('data-value'), address);
    assert.equal(await button.getAttribute('aria-label'), 'Copy');
    assert.ok(await p.evaluate(() => 'othTestCopies' in window && Array.isArray(window.othTestCopies)));
    const count = await p.evaluate(() => 'othTestCopies' in window && Array.isArray(window.othTestCopies) ? window.othTestCopies.length : -1);
    await button.click();
    assert.deepEqual(await p.evaluate((n) => 'othTestCopies' in window && Array.isArray(window.othTestCopies) ? window.othTestCopies.slice(n) : null, count), [address]);
  };
  const make = async () => {
    await act('create');
    await filled('create', { algorithm:'1', password: pass, repeat: pass });
    await p.locator('dialog[open]').waitFor({ state: 'hidden' });
    await p.locator('[data-do=backup]').waitFor();
    const a = fixtureValue(await p.locator('.balancecard [title]').first().getAttribute('title'));
    assert.match(a, /^OTH[A-Za-z2-7]{58}$/);
    assert.match(a.slice(3), /[A-Z]/);
    assert.match(a.slice(3), /[a-z]/);
    assert.ok(validAddress(a));
    await assertCopy('.balancecard .pair', a, a.slice(0, 13) + '…' + a.slice(-5));
    return a;
  };
  try {
    await p.goto(app.url);
    await nav('/wallet');
    const a = await make();
    await act('claimFaucet');
    await done();
    await act('receive');
    await assertQr(a);
    await assertCopy('dialog[open] .kv .pair', a);
    await act('close');
    const download = p.waitForEvent('download');
    await act('backup');
    const saved = await download;
    const backup = await saved.path();
    const vault = JSON.parse(readFileSync(backup, 'utf8'));
    assert.equal(vault.address, a);
    assert.equal(saved.suggestedFilename(), a + '.wallet.json');
    const b = await make();
    assert.notEqual(a, b);
    await act('claimFaucet');
    await done();
    const pick = async (address: string) => {
      await visit('/wallet');
      await p.locator('select[name=wallet]').selectOption(address);
      await filled('unlock', { password: pass });
      await p.locator('[data-do=send]').waitFor();
    };
    await act('send');
    await send('transfer', { to: a, amount: '27.000001', memo: 'test' });
    assert.equal((await snapshot()).accounts[a].balance, 1027000001);
    await visit('/staking');
    await send('stake', { amount: '100' });
    await send('unstake', { amount: '50' });
    await visit('/tokens');
    await send('createToken', { symbol: 'ROCK', name: 'Rock', supply: '5000' });
    await send('sendToken', { to: a, amount: '10' });
    await visit('/tokens/collectibles');
    await send('issueNft', { name: 'Edition' });
    await send('transferNft', { to: a });
    await visit('/swap');
    await send('createPool', { oth: '20', token: '400' });
    await send('swap', { amount: '1' });
    await visit('/contracts');
    await send('deploy', { name: 'Counter 7' });
    await send('call', { input: '42' });
    assert.equal(Object.values<{value:number}>((await snapshot()).contracts)[0].value, 42);
    await visit('/governance');
    await send('propose', { title: 'Keep testnet open' });
    await act('vote');
    await confirm();
    await visit('/agents');
    const c = generateWallet().address;
    await send('grant', { agent: a, to: c, amount: '7', periodMs: '86400000' });
    await visit('/security');
    await send('limit', { amount: '200' });
    await send('guardians', { guardians: a + '\n' + c, threshold: '2' });
    await visit('/payments');
    await filled('invoice', { amount: '2', memo: 'INV' });
    await p.locator('.qr').waitFor();
    const payLink = fixtureValue(await p.locator('dialog .kv .pair [title]').getAttribute('title'));
    assert.equal(new URL(payLink).searchParams.get('to'), b);
    await assertQr(payLink);
    await act('close');
    await pick(a);
    await visit('/agents');
    await send('spend', { amount: '3' });
    assert.equal((await snapshot()).accounts[c].balance, 3000000);
    await visit(new URL(payLink).pathname + new URL(payLink).search);
    await act('payrequest');
    await confirm();
    await pick(b);
    await visit('/payments');
    await p.getByText('Paid', { exact: true }).waitFor();
    await visit('/agents');
    await act('revoke');
    await confirm();
    await visit('/network');
    await act('validator');
    await p.locator('[data-mode="start"]').waitFor();
    await act('checkpoint');
    await done();
    assert.equal((await snapshot()).blocks.at(-1).votes.length, 3);
    await act('validator');
    await p.locator('[data-mode="start"]').waitFor({ state: 'detached' });
    await visit('/explorer');
    await filled('search', { value: a.toUpperCase() });
    await p.locator('#toast.show.err').waitFor();
    assert.equal(p.url(), app.url + '/explorer');
    await filled('search', { value: a });
    await p.waitForURL(app.url + '/explorer/account/' + a);
    await assertCopy('.panel .kv .pair', a);
    const st = await snapshot();
    assert.equal(st.validators.filter((v:import('../sdk/index.mjs').Validator) => v.online && v.height === st.height).length, 4);
    assert.equal(st.supply, 1e15);
    await p.setViewportSize({ width: 375, height: 820 });
    await visit('/wallet');
    await act('lock');
    await act('restore');
    await p.locator('[name=file]').setInputFiles(backup);
    await filled('restore', { password: pass });
    await p.locator('[data-do=send]').waitFor();
    assert.equal(await p.locator('.balancecard [title]').getAttribute('title'), a);
    await act('receive');
    await assertQr(a);
    await assertCopy('dialog[open] .kv .pair', a);
    await act('close');
    // Emulate an encrypted backup created before the address format changed.
    const {wallet:restored,vault:original} = await createWallet(pass);
    const previous = { ...original, address: legacyAddress(restored.publicKey) };
    restored.secretKey.fill(0);
    await act('lock');
    await act('restore');
    await p.locator('[name=file]').setInputFiles({
      name: 'original.wallet.json',
      mimeType: 'application/json',
      buffer: Buffer.from(JSON.stringify(previous)),
    });
    await filled('restore', { password: pass });
    await p.locator('[data-do=send]').waitFor();
    assert.equal(await p.locator('.balancecard [title]').getAttribute('title'), restored.address);
    assert.equal(await p.locator('select[name=wallet]').inputValue(), restored.address);
    assert.equal(await p.locator('select[name=wallet] option').count(), 3);
    const routes = [
      '',
      'learn',
      'wallet',
      'network',
      'lab',
      'lab/progress',
      'explorer',
      'explorer/accounts',
      'explorer/account/' + a,
      'explorer/transactions',
      'explorer/blocks',
      'explorer/block/1',
      'explorer/tx/' + st.blocks.at(-1 - 1).txs[0].id,
      'ecosystem',
      'developers',
      'contracts',
      'payments',
      'agents',
      'tokens',
      'tokens/collectibles',
      'governance',
      'faucet',
      'swap',
      'security',
      'staking','launchpad','roadmap','merchant','handoff','multisig','keys','sponsors',
    ];
    for (const width of [360, 390, 768, 1024, 1440]) {
      await p.setViewportSize({ width, height: 900 });
      for (const path of routes) {
        await visit('/' + path);
        const overflow = await p.evaluate(() =>
          [
            ...document.querySelectorAll(
              '.panel,.top,.metric,.lineitem,.notice,.appcard,.record,body,.btn,.kv',
            ),
          ]
            .filter((x) => x.clientWidth > 0 && x.scrollWidth > x.clientWidth + 3)
            .map((x) => [x.className, x.scrollWidth - x.clientWidth]),
        );
        if (overflow.length) errors.push([width, path, overflow]);
      }
    }
    assert.deepEqual(errors, []);
    console.log(
      JSON.stringify(
        {
          success: true,
          servedLocally: true,
          screenChecks: routes.length * 5,
          errors,
          blocks: st.height,
          transactions: st.blocks.flatMap((b:{txs:unknown[]}) => b.txs).length,
          validatorCount: st.validators.length,
          supplyOTH: st.supply / 1e6,
          flows:
            'vault, current and legacy backup restore, second wallet, case-sensitive copy and explorer search, decoded receive and invoice QR, faucet, transfer, stake/release, token and NFT issue/transfer, swap, WASM deploy/call, vote, agent allowance/spend/revoke, daily limit, guardians, invoice reconciliation, validator stop/catchup',
        },
        null,
        2,
      ),
    );
  } catch (e) {
    console.error(
      'Browser step failed:',
      p.url().split('?')[0],
      errors,
      await p.locator('dialog[open],#toast').allTextContents(),
      await p.evaluate(() =>
        Array.from(document.querySelectorAll('dialog[open] input')).filter(f => f instanceof HTMLInputElement).map((f) => [
          f.name,
          f.validity.valid,
          f.validationMessage,
          f.value.length,
        ]),
      ),
    );
    throw e;
  }
} finally {
  await browser?.close();
  await app.close();
  rmSync(dir, { recursive: true, force: true });
}
