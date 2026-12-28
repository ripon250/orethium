import test from 'node:test';
import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {
  addressFromPublicKey, validAddress, generateWallet, upgradeAddress, legacyAddress, verifyTx,
} from './signatures.mjs';
import {createGenesis, applyBlock} from './index.mjs';
import * as browser from '../client/browser.js';

test('mixed Base32 addresses alternate letters, skip digits and restart case at the checksum', () => {
  // Fixed encoding fixtures only. No signing keys are associated with these byte strings.
  const prefix = Buffer.from('308207b2300b0609608648016503040312038207a100', 'hex');
  for (const [byte, expected, legacy] of /** @type {const} */ ([
    [0, 'OTHHbLt3DaLsDmQlAnJbCqMeScNqPkP25hTrFiXxBuFwFfGqVkEvAhA7CkDfN',
      'OTHHBLT3DALSDMQLANJBCQMESCNQPKP25HTRFIXXBUFWFFGQVKEVAHAWDFSUD'],
    [3, 'OTH752AkS6eNjDiZl46M46mDxMe6M5a5FbC55uKrTg2FbXe6MjTyK3qGrLlQg',
      'OTH752AKS6ENJDIZL46M46MDXME6M5A5FBC55UKRTG2FBXE6MJTYK3Q3AD7KX'],
  ])) {
    const key = Buffer.concat([prefix, Buffer.alloc(1952, byte)]).toString('base64');
    assert.equal(addressFromPublicKey(key), expected);
    assert.equal(legacyAddress(key), legacy);
    assert.equal(browser.legacyAddress(key), legacy);
    for (const api of [{validAddress, upgradeAddress}, browser]) {
      assert.equal(api.validAddress(expected), true);
      assert.equal(api.validAddress(legacy), false);
      assert.equal(api.upgradeAddress(legacy), expected);
      assert.equal(api.upgradeAddress(expected), expected);
      assert.throws(() => api.upgradeAddress(legacy.slice(0, -1) + 'Z'));
      assert.equal(api.validAddress(expected.toUpperCase()), false);
      assert.equal(api.validAddress(expected.toLowerCase()), false);
      for (let i = 0; i < expected.length; i++) {
        const c = expected[i];
        if (!/[A-Za-z]/.test(c)) continue;
        const flip = c === c.toUpperCase() ? c.toLowerCase() : c.toUpperCase();
        assert.equal(api.validAddress(expected.slice(0, i) + flip + expected.slice(i + 1)), false);
      }
    }
    assert.throws(() => createGenesis(legacy), /checksum/);
  }
});

test('browser restores both vault labels to the same mixed address and signs for the new ledger', async () => {
  const password = randomBytes(24).toString('base64');
  const {wallet, vault} = await browser.createWallet(password);
  const address = addressFromPublicKey(wallet.publicKey);
  assert.equal(wallet.address, address);
  assert.ok(validAddress(address));
  assert.ok(browser.validAddress(address));
  const oldVault = {...vault, address: legacyAddress(wallet.publicKey)};
  const restored = await browser.unlock(oldVault, password);
  const current = await browser.unlock(vault, password);
  assert.equal(restored.address, address);
  assert.equal(current.address, address);
  assert.notEqual(oldVault.address, address);
  assert.equal(restored.publicKey, wallet.publicKey);
  const recipient = generateWallet();
  const payment = browser.sign(restored, 1, {type:'transfer', to:recipient.address, amount:5});
  assert.ok(verifyTx(payment));
  const next = applyBlock(createGenesis(address), [payment], 1, 1);
  assert.equal(next.accounts[recipient.address].balance, 5);
  await assert.rejects(browser.unlock({...vault,address:legacyAddress(recipient.publicKey)},password), /damaged/);
  const wrongCase = browser.sign(current, 2, {type:'transfer', to:recipient.address.toUpperCase(), amount:5});
  assert.throws(() => applyBlock(next, [wrongCase], 2, 2), /checksum/);
});
