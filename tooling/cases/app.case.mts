import { start } from '../server.mjs';
import { Orethium, generateFastWallet, signTx, amount, UNIT, validAddress } from '../sdk/index.mjs';
import { legacyAddress } from '../ledger/signatures.mjs';
import { createWallet, unlock, sign } from '../web/crypto.js';
import { qr } from '../client/browser.js';
import qrReader from 'jsqr';
const jsQR = 'default' in qrReader ? qrReader.default : qrReader;
import { PNG } from 'pngjs';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import assert from 'node:assert/strict';
test('Browser vault interop, capped supply, atomic batches, RPC and restart', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'oth-session-'));
  let app = await start({ dir, port: 0 });
  t.after(async () => {
    await app.close();
    rmSync(dir, { force: true, recursive: true });
  });
  const rpc = new Orethium(app.url);
  const pass = 'isolated-test-only!';
  const { vault, wallet } = await createWallet(pass,4);
  await assert.rejects(() => unlock(vault, 'wrong-password'));
  const opened = await unlock(vault, pass);
  assert(typeof opened === 'object' && opened !== null && validAddress(opened.address));
  assert.equal(opened.address, wallet.address);
  assert.match(opened.address, /^OTH[A-Za-z2-7]{58}$/);
  assert.match(opened.address.slice(3), /[A-Z]/);
  assert.match(opened.address.slice(3), /[a-z]/);
  assert.ok(validAddress(opened.address));
  const original = await createWallet(pass);
  const legacy = { ...original.vault, address: legacyAddress(original.wallet.publicKey) };
  const restored = await unlock(legacy, pass);
  assert(typeof restored === 'object' && restored !== null);
  assert.equal(restored.address, original.wallet.address);
  assert.ok(!validAddress(legacy.address));
  const wrong = opened.address.toUpperCase();
  assert.ok(!validAddress(wrong));
  assert.equal((await fetch(app.url + '/api/account/' + wrong)).status, 400);
  await assert.rejects(() => Reflect.apply(rpc.faucet,rpc,[wrong]), /valid OTH address/i);
  const source = await qr(opened.address);
  assert.ok(source.startsWith('data:image/png;base64,'));
  const png = PNG.sync.read(Buffer.from(source.split(',')[1], 'base64'));
  assert.equal(jsQR(new Uint8ClampedArray(png.data), png.width, png.height)?.data, opened.address);
  assert.ok(!JSON.stringify(vault).includes('secretKey'));
  const { supply, treasury, network, emission } = await rpc.status();
  assert.equal(supply, 1e9 * UNIT);
  assert.ok(validAddress(treasury));
  assert.equal(emission.premine, 200_000_000*UNIT);
  assert.equal(emission.mineable, 800_000_000*UNIT);
  assert.equal(emission.mined, 0);
  assert.equal(emission.issued, emission.premine);
  assert.equal(emission.eras.length, 25);
  assert.equal(emission.reward, 3_802_570_652);
  assert.equal((await rpc.account(treasury)).balance, emission.issued - 50_040_000*UNIT);
  const { address } = generateFastWallet();
  const paid = await rpc.faucet(opened.address);
  assert.equal(paid.votes.length, 4);
  assert.equal(paid.txs[0].action.to, opened.address);
  assert.equal((await rpc.account(opened.address)).address, opened.address);
  /** @type {import('../sdk/index.mjs').Tx} */
  const tx:import('../sdk/index.mjs').Tx = sign(opened, 1, {
    network,
    type: 'transfer',
    amount: amount('1.002005'),
    to: address,
    memo: 'invoice 9',
  });
  const simulation = await rpc.request('simulate', { txs: [tx] });
  assert.equal(simulation.available, 1000 * UNIT - 1002005);
  assert.equal(simulation.from, opened.address);
  assert.equal((await rpc.account(address)).balance, 0);
  await rpc.submit([tx]);
  await assert.rejects(() => rpc.submit([tx]));
  assert.equal((await rpc.account(address)).balance, 1002005);
  const x = generateFastWallet();
  await rpc.faucet(x.address);
  await assert.rejects(() =>
    rpc.submit([
      signTx(x, 1, {network, type: 'stake', amount: 100 }),
      signTx(x, 2, {network, type: 'transfer', amount: 1001 * UNIT, to: address }),
    ]),
  );
  assert.equal((await rpc.account(x.address)).staked, 0);
  await rpc.send(
    x,
    { type: 'stake', amount: UNIT },
    { type: 'createToken', symbol: 'LOCAL', name: 'Local', supply: 20 * UNIT },
  );
  assert.equal((await rpc.account(x.address)).staked, UNIT);
  assert.equal((await rpc.account(treasury)).balance, emission.issued - 50_042_000 * UNIT);
  const before = await rpc.status();
  assert.equal(
    (await fetch(app.url + '/api/status', { headers: { origin: 'https://example.com' } })).status,
    403,
  );
  assert.equal(
    (
      await fetch(app.url + '/api/validator', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{}',
      })
    ).status,
    403,
  );
  assert.equal((await fetch(app.url + '/faucet.wallet.json')).status, 404);
  await app.close();
  app = await start({ dir, port: 0 });
  const restarted = new Orethium(app.url);
  assert.equal((await restarted.status()).tip, before.tip);
  assert.equal((await restarted.status()).emission.startedAt, before.emission.startedAt);
  assert.equal((await restarted.account(opened.address)).address, opened.address);
  assert.equal((await restarted.account(address)).balance, 1002005);
});
