import {fixtureValue} from '../tools/fixture.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash, verify} from 'node:crypto';
import {
  generateWallet, signTx, signBatch, verifyTx, applyBlock, applyBlockAsync,
  createDevGenesis, checkSupply, UNIT,
} from './index.mjs';
import {openTransferExecutor} from './parallel.mjs';

const treasury = generateWallet();
const wallets = Array.from({length:4}, generateWallet);
const genesis = createDevGenesis(treasury.address, Array.from({length:4}, () => generateWallet().publicKey));
const {network} = genesis;
const payment = (recipient:typeof treasury, amount = UNIT):{type:string, to:string, amount:number, network:string, memo?:string} => ({type:'transfer', to:recipient.address, amount, network});
const prior = applyBlock(genesis, wallets.map((w,i) => signTx(treasury,i+1,payment(w,5*UNIT))),1,1);
const ring = (count:number) => Array.from({length:count}, (_,i) => ({
  wallet:wallets[i%4], nonce:1+Math.floor(i/4), action:payment(wallets[(i+1)%4]),
}));

test('native batch signing preserves v1 bytes, IDs, exact key ownership and request order', async () => {
  const jobs = ring(8);
  jobs[0].action.memo = 'test Δ 01';
  const signed = await signBatch(jobs);
  assert.equal(signed.length,jobs.length);
  for (let i=0;i<signed.length;i++) {
    const tx = signed[i];
    const {wallet, nonce, action} = jobs[i];
    const regular = signTx(wallet, nonce, action);
    // Independently construct canonical bytes from ordered fixture keys.
    const bytes = Buffer.from('OTH/v1/transaction\0'+JSON.stringify({
      action:{amount:UNIT, memo:action.memo, network, to:action.to, type:'transfer'},
      chainId:'orethium-local-1', from:wallet.address, nonce, publicKey:wallet.publicKey,
    }));
    const id = createHash('sha3-256').update('OTH/v1/id\0').update(bytes).digest('hex').toUpperCase();
    assert.equal(tx.id,id);
    assert.equal(tx.id,regular.id);
    assert.ok(verify(null,bytes,{
      key:Buffer.from(wallet.publicKey,'base64'),format:'der',type:'spki',
    },Buffer.from(tx.signature,'base64')));
    assert.ok(verifyTx(tx));
  }
  assert.deepEqual(await signBatch([]),[]);
  await assert.rejects(signBatch(new Array(4097)), /size/);
  await assert.rejects(signBatch([{...jobs[0],wallet:{...wallets[0],privateKey:''}}]), /private key/);
});

test('concurrent checks preserve single-lane debits, rollback and signature verification on cache hits', async t => {
  const executor = openTransferExecutor({workers:2});
  t.after(()=>executor.close());
  const txs = await signBatch(ring(32));
  const saved = structuredClone(prior);
  const reference = applyBlock(prior,txs,2,2);
  const connected = await executor.run(prior,txs,2,2);
  assert.equal(connected.lanes,1);
  assert.deepEqual(connected.state,reference);
  assert.ok(checkSupply(reference));
  for (const w of wallets) {
    assert.equal(reference.accounts[w.address].balance,5*UNIT);
    assert.equal(reference.accounts[w.address].nonce,8);
  }
  const last = txs.at(-1);
  const badSig = Buffer.from(fixtureValue(last).signature,'base64');
  badSig[100] ^= 1;
  const invalid = [
    {...last,signature:badSig.toString('base64')},
    {...last,id:txs[0].id},
    {...last,publicKey:wallets[0].publicKey},
    {...last,action:{...fixtureValue(last).action,amount:1}},
    {...last,chainId:'other'},
    {...last,other:0},
    signTx(wallets[3],8,{...fixtureValue(last).action,network:'0'.repeat(64)}),
    signTx(wallets[3],8,{...fixtureValue(last).action,to:String(fixtureValue(last).action.to).toUpperCase()}),
    signTx(wallets[3],8,{...fixtureValue(last).action,amount:7*UNIT}),
    signTx(wallets[3],9,fixtureValue(last).action),
  ];
  for (const replacement of invalid) {
    const mutated = [...txs.slice(0,-1),replacement];
    assert.throws(()=>applyBlock(prior,mutated,2,2));
    await assert.rejects(applyBlockAsync(prior,mutated,2,2));
    assert.deepEqual(prior,saved);
  }
  await assert.rejects(executor.run(prior,[...txs.slice(0,-1),invalid[0]],2,2),/signature/);
  assert.deepEqual((await executor.run(prior,txs,2,2)).state,reference);
  await assert.rejects(applyBlockAsync(reference,txs,3,3),/nonce/);
});

test('large signing and verification batches isolate caller edits across native job groups', async () => {
  const jobs = ring(132);
  const signing = signBatch(jobs);
  jobs[131].action.amount = 0;
  jobs[131].nonce++;
  jobs.length = 0;
  const txs = await signing;
  assert.equal(txs.length,132);
  assert.equal(txs[131].action.amount,UNIT);
  assert.equal(txs[131].nonce,33);
  const reference = applyBlock(prior,txs,2,2);
  const state = structuredClone(prior);
  const verifying = applyBlockAsync(state,txs,2,2);
  state.accounts[wallets[0].address].balance = 0;
  txs[131].action.amount = 0;
  txs[131].signature = '';
  assert.deepEqual(await verifying,reference);
  await assert.rejects(applyBlockAsync(prior,txs,2,2));
});

test('independent worker lanes reject a late signature failure and recover on retry', async t => {
  const executor = openTransferExecutor({workers:2});
  t.after(()=>executor.close());
  const requests = Array.from({length:32}, (_,i) => ({
    wallet:wallets[i%2], nonce:1+Math.floor(i/2), action:payment(wallets[2+i%2],1),
  }));
  const txs = await signBatch(requests);
  const invalid = structuredClone(txs);
  invalid[31].signature = txs[29].signature;
  await assert.rejects(executor.run(prior,invalid,2,2),/signature/);
  const result = await executor.run(prior,txs,2,2);
  assert.equal(result.mode,'parallel');
  assert.equal(result.lanes,2);
  assert.deepEqual(result.state,applyBlock(prior,txs,2,2));
});

test('an earlier rotation changes authority for later actions even in the same batch', async () => {
  const [owner,replacement,recipient] = wallets;
  const requests = [
    {wallet:owner,nonce:1,action:{type:'rotate',network,newKey:replacement.address}},
    {wallet:replacement,nonce:1,action:{type:'acceptRotation',network,owner:owner.address}},
    {wallet:{...replacement,address:owner.address},nonce:2,action:payment(recipient)},
  ];
  const txs = await signBatch(requests);
  const reference = applyBlock(prior,txs,2,2);
  assert.deepEqual(await applyBlockAsync(prior,txs,2,2),reference);
  assert.equal(reference.accounts[owner.address].controller,replacement.address);
  assert.equal(reference.accounts[owner.address].nonce,2);
  assert.equal(reference.accounts[replacement.address].nonce,1);
  const revoked = signTx(owner,2,payment(recipient));
  assert.ok(verifyTx(revoked));
  await assert.rejects(applyBlockAsync(prior,[txs[0],txs[1],revoked],2,2),/control/);
});
