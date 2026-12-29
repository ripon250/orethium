import {fixtureValue} from '../tools/fixture.mjs';
import type {Action, LedgerState} from '../backend/records.mjs';
type FixtureWallet = {address:string,publicKey:string,privateKey:string,algorithm?:number};
import test from 'node:test';
import assert from 'node:assert/strict';
import {randomBytes, randomUUID} from 'node:crypto';
import {mkdtempDisposableSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {applyBlock, applyBlockAsync, createDevGenesis, generateFastWallet, signTx, UNIT} from './index.mjs';
import {openTransferExecutor} from './parallel.mjs';
import {planDigest} from './atomic.mjs';
import {Orethium} from '../sdk/index.mjs';
import {verifySnapshot} from '../services/snapshot.mjs';

const [bank, alice, bob, shop, other] = Array.from({length: 5}, () => generateFastWallet());
const genesis = createDevGenesis(bank.address, Array.from({length: 4}, () => generateFastWallet().publicKey));
const payment = (memo: string, amount = UNIT, to = shop.address) => ({type: 'transfer', memo, amount, to});
const sign = (s: LedgerState, wallet: FixtureWallet, action: Action, offset = 1) => signTx(wallet, (s.accounts[wallet.address]?.nonce ?? 0) + offset,
  {...action, network: s.network});
const step = (s: LedgerState, ...txs:import('../backend/records.mjs').Transaction[]) => applyBlock(s, txs, s.height + 1, s.timestamp + 1);
const funded = step(genesis, ...[alice, bob].map((wallet, i) =>
  sign(genesis, bank, payment('fund', 100 * UNIT, wallet.address), i + 1)));
const memo = 'OTH-' + randomUUID();
const payout = {type: 'multiTransfer', memo,
  payments: [{to: other.address, amount: 1}, {to: shop.address, amount: UNIT}]};
const request = {type: 'requestPay', reference: memo, expiresAt: 100, to: shop.address, amount: UNIT};

test('Invoice claims span payment rails and only count exact amounts and destinations', () => {
  const prior = step(funded, sign(funded, alice, {...request, amount: 1}),
    sign(funded, bob, payment(memo, UNIT, other.address)));
  const offer = sign(prior, alice, {type: 'sponsor', beneficiary: bob.address, amount: 2000, expiresAt: 100});
  const sponsored = step(prior, offer);
  const relay = {...payment(memo), type: 'relay', id: offer.id};
  const all = [payment(memo), request, payout, relay];
  for (const first of all) {
    const payer = first === relay ? bob : alice;
    const confirmed = step(sponsored, sign(sponsored, payer, first));
    const snapshot = structuredClone(confirmed);
    assert.equal(confirmed.accounts[shop.address].balance, UNIT + 1);
    for (const again of all) {
      const second = again === relay || payer === alice ? bob : alice;
      assert.throws(() => step(confirmed, sign(confirmed, second, again)), /Already paid/);
      assert.deepEqual(confirmed, snapshot);
    }
  }
});

test('Wallet and portable requests settle once across payers while ordinary memos stay reusable', () => {
  const uuid = randomUUID();
  for (const action of [payment('INV-' + uuid), payment('Shipping-INV-' + uuid),
    payment('Original-' + uuid.slice(0, 8)), {...request, reference: 'order-plain'}]) {
    const paid = step(funded, sign(funded, alice, action));
    assert.throws(() => step(paid, sign(paid, bob, action)), /Already paid/);
  }
  const repeated = step(funded, sign(funded, alice, payment('rent')), sign(funded, bob, payment('rent')));
  assert.equal(repeated.accounts[shop.address].balance, 2 * UNIT);
  assert.equal(repeated.accounts[shop.address].settledInvoices, undefined);
});

test('Duplicate settlement rolls back a full proposal in serial, async and parallel validation', async t => {
  const executor = openTransferExecutor({workers: 2});
  t.after(() => executor.close());
  const snapshot = structuredClone(funded);
  const separate = sign(funded, bank, payment(memo, UNIT, other.address));
  const first = sign(funded, alice, payment(memo)), second = sign(funded, bob, payment(memo));
  for (const txs of [[first, second, separate], [second, first, separate], [first, sign(funded, bob, payout)]]) {
    assert.throws(() => step(funded, ...txs), /Already paid/);
    await assert.rejects(applyBlockAsync(funded, txs, 2, 2), /Already paid/);
    await assert.rejects(executor.run(funded, txs, 2, 2), /Already paid/);
  }
  assert.deepEqual(funded, snapshot);
  const result = await executor.run(funded, [first, separate], 2, 2);
  assert.equal(result.mode, 'parallel');
  assert.deepEqual(result.state, step(funded, first, separate));
  assert.throws(() => step(result.state, second), /Already paid/);
});

test('Two simulated payments race through raw submit, one settles and the other stays rejected after restart', async () => {
  const {start} = await import('../server.mjs');
  using dir = mkdtempDisposableSync(join(tmpdir(), 'oth-invoices-'));
  const options = {dir: dir.path, port: 0, hybridValidators: 4, password: randomBytes(32).toString('hex')};
  let app = await start(options);
  try {
    const rpc = new Orethium(app.url), pin = (await rpc.block(0)).hash;
    for (const wallet of [alice, bob]) await rpc.faucet(wallet.address);
    const invoice = await rpc.request('gateway', {recipient: shop.address, units: UNIT, reference: 'race-01'});
    const before = await rpc.status();
    const txs = await Promise.all([rpc.prepare(alice, payment(invoice.memo)),
      rpc.prepare(bob, {...request, reference: invoice.memo, expiresAt: Date.now() + 60000})]);
    await Promise.all(txs.map(batch => rpc.request('simulate', {txs: batch})));
    const results = await Promise.allSettled(txs.map(batch => rpc.submit(batch)));
    const lost = results.findIndex(result => result.status === 'rejected');
    assert.equal(results.filter(result => result.status === 'fulfilled').length, 1);
    const rejected = results[lost];
    assert(rejected?.status === 'rejected');
    assert.match(rejected.reason.message, /Already paid/);
    const winning = txs[1 - lost][0], losing = txs[lost][0];
    const verify = async (node: Orethium) => {
      const [receipt] = await node.request<{status:string,payments:{id:string,height:number}[]}[]>('gateway?id=' + invoice.id);
      assert.equal(receipt.status, 'paid');
      assert.deepEqual(receipt.payments.map(x => x.id), [winning.id]);
      assert.equal((await node.account(shop.address)).balance, UNIT);
      assert.equal((await node.account(losing.from)).nonce, 0);
      assert.equal((await node.account(losing.from)).balance, 1000 * UNIT);
      assert.equal((await node.status()).height, before.height + 1);
    };
    await verify(rpc);
    const snapshot = await rpc.request('snapshot');
    assert.equal(verifySnapshot(snapshot, pin).verified, true);
    assert.equal(fixtureValue(snapshot.blocks.at(-1)).votes.length, 4);
    await app.close();
    app = await start(options);
    const restarted = new Orethium(app.url);
    await assert.rejects(restarted.submit([losing]), /Already paid/);
    await verify(restarted);
  } finally {
    await app.close();
  }
});

test('Settlement of a staged invoice is all-or-nothing if another payer wins during staging', async () => {
  const {start} = await import('../server.mjs');
  using dir = mkdtempDisposableSync(join(tmpdir(), 'oth-atomic-invoices-'));
  const app = await start({dir: dir.path, port: 0, hybridValidators: 4, password: randomBytes(32).toString('hex')});
  try {
    const rpc = new Orethium(app.url);
    for (const wallet of [alice, bob]) await rpc.faucet(wallet.address);
    for (const competing of [true, false]) {
      const inv = await rpc.request('gateway', {recipient: shop.address, units: UNIT,
        reference: competing ? 'race' : 'second'});
      const query = async () => (await rpc.request<{status:string,payments:{id:string,height:number}[]}[]>('gateway?id=' + inv.id))[0];
      const actions = [payment(inv.memo), payment('ordinary', 5, other.address)];
      const plan = planDigest(actions), until = Date.now() + 60000;
      const part = (i: number, prevHeight: number) => ({...actions[i], type: 'atomicTransfer', plan,
        part: i, parts: actions.length, until, prevHeight});
      const staged = await rpc.send(alice, part(0, 0));
      assert.equal((await query()).status, 'open');
      assert.equal((await rpc.account(alice.address)).balance, 1000 * UNIT);
      if (competing) {
        const won = await rpc.send(bob, actions[0]);
        await assert.rejects(rpc.send(alice, part(1, staged.height)), /Already paid/);
        assert.equal((await rpc.account(alice.address)).balance, 1000 * UNIT);
        assert.equal((await rpc.account(other.address)).balance, 0);
        assert.equal((await query()).payments[0].id, won.txs[0].id);
      } else {
        await rpc.request('checkpoint', {});
        const final = await rpc.send(alice, part(1, staged.height));
        assert.equal((await rpc.account(alice.address)).balance, 999 * UNIT - 5);
        assert.equal((await rpc.account(other.address)).balance, 5);
        const [receipt] = (await query()).payments;
        assert.equal(receipt.height, final.height);
        assert.equal(receipt.id, staged.txs[0].id);
        await assert.rejects(rpc.send(bob, actions[0]), /Already paid/);
      }
      assert.equal((await query()).status, 'paid');
    }
  } finally {
    await app.close();
  }
});
