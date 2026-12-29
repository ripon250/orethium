type FixtureWallet = {address:string,publicKey:string,privateKey:string,algorithm?:number};
import test from 'node:test';
import assert from 'node:assert/strict';
import {generateWallet, generateFastWallet, signTx, signBatch, createGenesis, createDevGenesis, applyBlock, DAY} from './index.mjs';
import {openTransferExecutor} from './parallel.mjs';

const [bank, a, b, c, d, e, f, shop] = Array.from({length: 8}, generateWallet);
const pay = (w: FixtureWallet, n: number, dest:{address:string}, amount = 5) => signTx(w, n, {type: 'transfer', to: dest.address, amount});
const funded = applyBlock(createGenesis(bank.address), [a,b,c,d,e,f].map((w,i) => pay(bank, i+1, w, 100)), 1, 1);

test('suite 04 checks the full proposal byte budget before splitting disjoint transfers', async t => {
  const executor = openTransferExecutor({workers: 2});
  t.after(() => executor.close());
  const [treasury, other] = [generateFastWallet(), generateFastWallet()];
  const genesis = createDevGenesis(treasury.address, Array.from({length:4}, () => generateFastWallet().publicKey));
  const transfer = (to: string, amount: number) => ({type:'transfer', network:genesis.network, to, amount});
  const prior = applyBlock(genesis, [signTx(treasury, 1, transfer(other.address, 100))], 1, 1);
  const batch = await signBatch(Array.from({length:30}, (_, i) => [
    {wallet:treasury, nonce:i+2, action:transfer(a.address, 1)},
    {wallet:other, nonce:i+1, action:transfer(b.address, 1)},
  ]).flat());
  assert.throws(() => applyBlock(prior, batch, 2, 2), /3 MiB/);
  await assert.rejects(executor.run(prior, batch, 2, 2), /3 MiB/);
  const smaller = batch.slice(0, 8);
  const result = await executor.run(prior, smaller, 2, 2);
  assert.equal(result.mode, 'parallel');
  assert.deepEqual(result.state, applyBlock(prior, smaller, 2, 2));
});

test('parallel worker partitions preserve nonce dependencies, account creation order and timer effects', async t => {
  const executor = openTransferExecutor({workers: 3});
  t.after(() => executor.close());
  const prior = applyBlock(funded, [
    signTx(bank, 7, {type: 'grant', agent: a.address, to: shop.address, amount: 20, periodMs: DAY, expiresAt: 5 * DAY}),
  ], 2, 2);
  // The final transfer joins two initially disjoint components.
  const txs = [pay(a,1,b), pay(c,1,d), pay(e,1,shop), pay(f,1,bank), pay(b,1,c), pay(a,2,d), pay(shop,1,e)];
  const result = await executor.run(prior, txs, 3, DAY + 2);
  assert('components' in result);
    assert.deepEqual([result.mode, result.lanes, result.components], ['parallel', 3, 3]);
  const serial = applyBlock(prior, txs, 3, DAY + 2);
  assert.equal(JSON.stringify(result.state), JSON.stringify(serial));
  assert.equal(Object.values<{period:number}>(result.state.grants)[0].period, 1);
  assert.equal(prior.accounts[shop.address], undefined);
});

test('any invalid partition rejects the entire block and workers remain reusable', async t => {
  const executor = openTransferExecutor({workers: 2});
  t.after(() => executor.close());
  const saved = structuredClone(funded);
  const valid = [pay(a,1,b), pay(c,1,d)];
  for (const invalid of [
    [valid[0], pay(c,1,d,101)],
    [valid[0], {...valid[1], signature: ''}],
    [...valid, valid[0]],
    [valid[0], pay(c,1,d,70), pay(c,2,e,40)],
  ]) {
    assert.throws(() => applyBlock(funded, invalid, 2, 2));
    await assert.rejects(executor.run(funded, invalid, 2, 2));
    assert.deepEqual(funded, saved);
  }
  const retried = await executor.run(funded, valid, 2, 2);
  assert.deepEqual(retried.state, applyBlock(funded, valid, 2, 2));
});

test('single merchant, shared source and mixed blocks use the serial reference', async t => {
  const executor = openTransferExecutor({workers: 2});
  t.after(() => executor.close());
  for (const txs of [
    [pay(a,1,shop), pay(b,1,shop)],
    [pay(a,1,b), pay(a,2,c)],
    [pay(a,1,b), signTx(c,1,{type: 'stake', amount: 1})],
    [],
  ]) {
    const result = await executor.run(funded, txs, 2, 2);
    assert.equal(result.mode, 'serial');
    assert.deepEqual(result.state, applyBlock(funded, txs, 2, 2));
  }
});
