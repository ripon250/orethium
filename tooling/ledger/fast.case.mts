import {fixtureValue} from '../tools/fixture.mjs';
import type {Action} from '../backend/records.mjs';
type FixtureWallet = {address:string,publicKey:string,privateKey:string,algorithm?:number};
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtempDisposableSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FAST, HYBRID, packEnvelope, parseEnvelope } from './envelope.mjs';
import { authenticatedSigners } from './signatures.mjs';
import {
  addressFromPublicKey, applyBlock, applyBlockAsync, checkSupply, createDevGenesis,
  generateEnvelopeWallet, generateFastWallet, generateWallet, keyVersion, signTx, verifyTx,
  DAY, SUPPLY, UNIT,
} from './index.mjs';
import { committee, verifyCertificate } from '../network/protocol.mjs';
import { start } from '../server.mjs';
import { Orethium } from '../sdk/index.mjs';
import { verifySnapshot } from '../services/snapshot.mjs';

const decode = (encoded: string) => Buffer.from(encoded, 'base64');
const encode = (bytes:Uint8Array) => Buffer.from(bytes).toString('base64');
function changed(encoded: string, index: number) {
  const bytes = decode(encoded);
  bytes[index] ^= 1;
  return encode(bytes);
}
const validators = Array.from({ length: 4 }, () => generateFastWallet().publicKey);
const bank = generateFastWallet();
const owner = generateFastWallet();
const alternate = generateEnvelopeWallet(HYBRID);
const oldSuiteRecipient = generateEnvelopeWallet(HYBRID);
const first = generateFastWallet().address;
const second = generateFastWallet().address;
const initial = createDevGenesis(bank.address, validators);
const transfer = (to: `OTH${string}`, amount: number) => ({ type: /** @type {const} */ ('transfer') as const, to, amount });
const list = (payments:{to:string,amount:number}[]) => ({ type: 'multiTransfer', payments, memo: 'Test payouts' });
const signAt = (state:import('../backend/records.mjs').DevState, wallet: FixtureWallet, action: Action, offset = 1) =>
  signTx(wallet, (state.accounts[wallet.address]?.nonce ?? 0) + offset, { ...action, network: state.network });
const step = (state:import('../backend/records.mjs').DevState, ...txs:import('../backend/records.mjs').Transaction[]) => applyBlock(state, txs, state.height + 1, state.timestamp + 1);
const send = (state:import('../backend/records.mjs').DevState, wallet: FixtureWallet, action: Action) => step(state, signAt(state, wallet, action));
const funded = send(initial, bank, transfer(owner.address, 10_000));

test('suite 04 signs both components and strictly checks wire tags, widths and Base64', async () => {
  const tx = signAt(funded, owner, transfer(first, 1));
  assert.equal(FAST, 4);
  assert.equal(keyVersion(tx.publicKey), FAST);
  assert.equal(addressFromPublicKey(tx.publicKey), owner.address);
  assert.equal(verifyTx(tx), true);
  assert.deepEqual(await authenticatedSigners([tx]), [owner.address]);
  for (const [kind, widths] of /** @type {const} */ ([['publicKey', [1952, 48]], ['signature', [3309, 35664]]]) as const) {
    const bytes = decode(tx[kind]);
    assert.equal(bytes[0], 4);
    assert.equal(bytes.length, kind === 'publicKey' ? 2001 : 38974);
    const { parts } = parseEnvelope(bytes, kind, FAST);
    assert.deepEqual(parts.map(p => p.length), widths);
    assert.deepEqual(Buffer.from(packEnvelope(FAST, kind, parts)), bytes);
    assert.throws(() => packEnvelope(FAST, kind, parts.slice(0, 1)));
    assert.throws(() => packEnvelope(FAST, kind, parts.toReversed()));
    assert.throws(() => parseEnvelope(bytes, kind, HYBRID));
    const malformed = [bytes.subarray(0, -1), Buffer.concat([bytes, Buffer.of(0)])];
    for (const tag of [0, 1, 2, 3, 5, 255]) {
      const wrong = Buffer.from(bytes);
      wrong[0] = tag;
      malformed.push(wrong);
    }
    for (const raw of malformed) assert.throws(() => parseEnvelope(raw, kind));
    for (const value of [...malformed.map(encode), tx[kind] + '=', tx[kind] + ' ']) {
      assert.equal(verifyTx({ ...tx, [kind]: value }), false);
      if (kind === 'publicKey') assert.throws(() => keyVersion(value));
    }
  }
  for (const index of [1, 3309, 3310, 38973]) {
    const altered = { ...tx, signature: changed(tx.signature, index) };
    assert.equal(verifyTx(altered), false);
    await assert.rejects(authenticatedSigners([tx, altered]), /signature/);
  }
  assert.throws(() => signAt(funded, { ...owner, privateKey: bank.privateKey }, tx.action));
});

test('suite 04 committees require four homogeneous, independent validator identities', () => {
  assert.deepEqual(committee(validators).map((v:{tag:number}) => v.tag), [4, 4, 4, 4]);
  for (const different of [alternate, generateWallet(), generateEnvelopeWallet(1)]) {
    assert.throws(() => committee([different.publicKey, ...validators.slice(1)]));
    assert.throws(() => committee([...validators.slice(0, 3), different.publicKey]));
    assert.throws(() => createDevGenesis(bank.address, [different.publicKey, ...validators.slice(1)]));
    assert.throws(() => createDevGenesis(bank.address, [...validators.slice(0, 3), different.publicKey]));
  }
  for (const [start, end] of [[1, 1953], [1953, 2001]]) {
    const copy = decode(validators[0]);
    decode(validators[1]).copy(copy, start, start, end);
    assert.throws(() => committee([encode(copy), ...validators.slice(1)]), /reused/);
    assert.throws(() => createDevGenesis(bank.address, [encode(copy), ...validators.slice(1)]), /reused/);
  }
});

test('suite 04 accepts a suite 03 account but rejects single signatures and controller downgrades', () => {
  for (const single of [generateWallet(), generateEnvelopeWallet(1), generateEnvelopeWallet(2)]) {
    const tx = signAt(funded, single, { type: 'limit', amount: 50 });
    assert.equal(verifyTx(tx), true);
    assert.throws(() => step(funded, tx), /Hybrid transactions required/);
  }
  const upgraded = send(funded, alternate, { type: 'rotate', newKey: owner.address });
  const active = send(upgraded, owner, { type: 'acceptRotation', owner: alternate.address });
  assert.equal(active.accounts[alternate.address].requireFast, true);
  const controlled = { ...owner, address: alternate.address };
  const downgrade = send(active, controlled, { type: 'rotate', newKey: oldSuiteRecipient.address });
  assert.throws(() => send(downgrade, oldSuiteRecipient, {
    type: 'acceptRotation', owner: alternate.address,
  }), /Hybrid replacement/);
  const proposed = send(funded, owner, { type: 'rotate', newKey: alternate.address });
  assert.throws(() => send(proposed, alternate, {
    type: 'acceptRotation', owner: owner.address,
  }), /Hybrid replacement/);
  const replacement = generateFastWallet();
  const next = send(funded, owner, { type: 'rotate', newKey: replacement.address });
  const rotated = send(next, replacement, { type: 'acceptRotation', owner: owner.address });
  assert.equal(rotated.accounts[owner.address].controller, replacement.address);
  assert.equal(rotated.accounts[owner.address].requireFast, true);
});

test('suite 04 account policy also applies to guardians, recovery, agents and sponsored relays', () => {
  const guardian = generateFastWallet();
  const guarded = send(funded, owner, {
    type: 'guardians', guardians: [bank.address, guardian.address, alternate.address], threshold: 2,
  });
  const approval = { type: 'recover', owner: owner.address, newKey: first };
  assert.throws(() => send(guarded, alternate, approval), /Hybrid guardian/);
  const replacement = { ...approval, newKey: oldSuiteRecipient.address };
  const pending = send(send(guarded, bank, replacement), guardian, replacement);
  const claim = signAt(pending, oldSuiteRecipient, { type: 'claim', owner: owner.address });
  assert.throws(() => applyBlock(pending, [claim], pending.height + 1, pending.timestamp + DAY),
    /Hybrid replacement/);
  const grant = signAt(funded, owner, {
    type: 'grant', agent: alternate.address, to: first, amount: 10, expiresAt: DAY,
  });
  assert.throws(() => send(step(funded, grant), alternate, {
    type: 'spend', id: grant.id, amount: 1,
  }), /Hybrid grant agent/);
  const sponsor = signAt(funded, owner, {
    type: 'sponsor', beneficiary: alternate.address, amount: 1000, expiresAt: DAY,
  });
  assert.throws(() => send(step(funded, sponsor), alternate, {
    type: 'relay', id: sponsor.id, to: first, amount: 1,
  }), /Hybrid beneficiary/);
});

test('multiTransfer uses one nonce and cumulative daily debit and rolls back a failing batch', async () => {
  const limited = send(funded, owner, { type: 'limit', amount: 100 });
  const previous = send(limited, owner, transfer(first, 20));
  const payments = [{ to: first, amount: 30 }, { to: second, amount: 50 }];
  const tx = signAt(previous, owner, list(payments));
  const after = step(previous, tx);
  const source = after.accounts[owner.address];
  assert.equal(source.nonce, 3);
  assert.equal(source.spentToday, 100);
  assert.equal(source.balance, 9900);
  assert.equal(after.accounts[first].balance, 50);
  assert.equal(after.accounts[second].balance, 50);
  assert(checkSupply(after));
  assert.throws(() => step(after, tx), /nonce/);
  assert.throws(() => send(after, owner, transfer(first, 1)), /Daily spending limit/);
  const extra = signAt(after, owner, list([{ to: first, amount: 1 }]));
  const before = structuredClone(previous);
  assert.throws(() => step(previous, tx, extra), /Daily spending limit/);
  await assert.rejects(applyBlockAsync(previous, [tx, extra], previous.height + 1, previous.timestamp + 1),
    /Daily spending limit/);
  assert.deepEqual(previous, before);
  const tomorrow = applyBlock(after, [extra], after.height + 1, DAY);
  assert.equal(tomorrow.accounts[owner.address].spentToday, 1);
  const tooMuch = (amount: number) => list([{ to: first, amount: 1 }, { to: second, amount }]);
  assert.throws(() => send(previous, owner, tooMuch(80)), /Daily spending limit/);
  assert.throws(() => send(funded, owner, tooMuch(10_000)), /Insufficient OTH balance/);
  assert.throws(() => send(funded, owner, tooMuch(SUPPLY)), /Combined payout/);
  for (const items of [[], [payments[0], payments[0]], [{ to: owner.address, amount: 1 }],
    [{ to: first, amount: 0 }], [{ to: first, amount: 1, extra: true }]]) {
    assert.throws(() => send(previous, owner, list(items)), /payout|amount/);
  }
  assert.deepEqual(previous, before);
});

test('multiTransfer accepts 2048 recipients and caps aggregate payouts and signed block bytes', async () => {
  const payments = Array.from({ length: 2048 }, () => ({ to: generateFastWallet().address, amount: 1 }));
  const one = signAt(funded, owner, list(payments));
  const two = signAt(funded, owner, list(payments), 2);
  const three = signAt(funded, owner, list([payments[0]]), 3);
  const after = step(funded, one, two);
  assert.deepEqual(await applyBlockAsync(funded, [one, two], 2, 2), after);
  assert.equal(after.accounts[owner.address].balance, 10_000 - 4096);
  assert.equal(after.accounts[owner.address].nonce, 2);
  assert(payments.every(({ to }) => after.accounts[to].balance === 2));
  assert.throws(() => signAt(funded, owner, list([...payments, { to: first, amount: 1 }])),
    /Unsupported signing value|payout count/);
  assert.throws(() => step(funded, one, two, three), /Too many recipients/);
  await assert.rejects(applyBlockAsync(funded, [one, two, three], 2, 2), /Too many recipients/);
  const single = signAt(funded, owner, transfer(first, 1));
  assert.throws(() => step(funded, ...Array(60).fill(single)), /3 MiB/);
  assert.equal(funded.accounts[owner.address].balance, 10_000);
  assert.equal(funded.accounts[payments[0].to], undefined);
});

test('suite 04 HTTP streams, payouts and recent performance count transactions separately from votes', async () => {
  using dir = mkdtempDisposableSync(join(process.env.OTH_TEST_TMP || tmpdir(), 'oth-fast-'));
  const opts = { dir: dir.path, port: 0, password: randomBytes(24).toString('hex'), hybridValidators: 4 };
  let app;
  try {
    app = await start(opts);
    const rpc = new Orethium(app.url);
    const pin = (await rpc.block(0)).hash;
    const status = await rpc.status();
    assert.equal(status.validatorSuite, FAST);
    assert.equal(status.recentPerformance.transactions, 0);
    assert.equal(status.recentPerformance.tps, 0);
    await rpc.request('checkpoint', {});
    const empty = await rpc.request('performance');
    assert.equal(empty.blocks, 1);
    assert.equal(empty.votes, 4);
    assert.equal(empty.transactions, 0);
    assert.equal(empty.tps, 0);
    await rpc.faucet(owner.address);
    const payments = Array.from({ length: 5 }, (_, i) => transfer(first, i + 1));
    await assert.rejects(rpc.streamTransfers(owner, payments, { batchSize: 49 }), /batch size/);
    await assert.rejects(rpc.streamTransfers(generateWallet(), payments), /hybrid signer/);
    await assert.rejects(rpc.streamTransfers(owner, [...payments, transfer(owner.address, 1)],
      { batchSize: 2 }), /Invalid transfer/);
    assert.equal((await rpc.status()).height, 2);
    const seen:number[] = [];
    const streaming = rpc.streamTransfers(owner, payments, {
      batchSize: 2, onBlock: block => { seen.push(block.height); },
    });
    payments[4].amount = 999;
    const receipts = await streaming;
    assert.deepEqual(seen, [3, 4, 5]);
    assert.deepEqual(receipts.map(r=>r.paymentStatus),['staged','staged','settled']);
    assert.deepEqual(receipts.map(b => b.txs.length), [2, 2, 1]);
    assert.deepEqual(receipts.flatMap(b => b.txs.map(tx => tx.nonce)), [1, 2, 3, 4, 5]);
    assert.equal((await rpc.account(first)).balance, 15);
    const controller = new AbortController();
    await assert.rejects(rpc.streamTransfers(owner, payments, {
      batchSize: 2, signal: controller.signal, onBlock: () => controller.abort(),
    }), { name: 'AbortError' });
    assert.equal((await rpc.account(owner.address)).nonce, 7);
    assert.equal((await rpc.account(first)).balance, 15);
    const payout = await rpc.payMany(owner, [{ to: first, amount: 7 }, { to: second, amount: 11 },
      { to: alternate.address, amount: 13 }]);
    assert.equal(payout.txs.length, 1);
    assert.equal((await rpc.account(first)).balance, 22);
    assert.equal((await rpc.account(owner.address)).balance, 1000 * UNIT - 46);
    const snapshot = await rpc.request('snapshot');
    const replay = verifySnapshot(snapshot, pin);
    assert.equal(replay.transactions, 9);
    assert.equal(replay.votes, 28);
    assert.equal(replay.height, 7);
    assert(snapshot.blocks.every(block => block.txs.every(tx => keyVersion(tx.publicKey) === FAST)));
    const trusted = committee(snapshot.keys);
    for (const index of [1, 3310]) {
      const bad = structuredClone(snapshot.blocks.at(-1));
      const vote = fixtureValue(bad).votes[0];
      vote.signature = changed(vote.signature, index);
      assert.throws(() => verifyCertificate(trusted, bad), /Invalid hybrid vote/);
    }
    for (const sample of [
      (await rpc.status()).recentPerformance, (await rpc.state()).recentPerformance,
      await rpc.request('performance'), await rpc.rpc('oth_recentPerformance'),
    ]) {
      assert.equal(sample.periodSeconds, 60);
      assert.equal(sample.transactions, replay.transactions);
      assert.equal(sample.credits, 9);
      assert.equal(sample.blocks, replay.height);
      assert.equal(sample.votes, replay.votes);
      assert.equal(sample.tps, replay.transactions / 60);
    }
    await app.close();
    app = null;
    await assert.rejects(start({ ...opts, hybridValidators: 3 }), /different validator suite/);
    app = await start(opts);
    assert.equal((await new Orethium(app.url).status()).tip, replay.tip);
  } finally {
    await app?.close();
  }
});
