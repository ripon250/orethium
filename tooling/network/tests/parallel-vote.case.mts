import test from 'node:test';
import assert from 'node:assert/strict';
import {channel} from 'node:diagnostics_channel';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve,dirname,basename} from 'node:path';
import {applyBlock,createGenesis,generateWallet,signTx} from '../../ledger/index.mjs';
import {openNetwork} from '../index.mjs';
import {committee,verifyCertificate,stateRoot} from '../protocol.mjs';

function scratch(t: import('node:test').TestContext) {
  const root = resolve(process.env.OTH_TEST_TMP || tmpdir());
  const dir = mkdtempSync(join(root, 'oth-vote-test-'));
  const entries:{id:number,mode:string,lanes:number}[] = [];
  const diagnostics = channel('orethium.validator.execution');
  function validateEvent(event:unknown): asserts event is typeof entries[number] {
    assert(event && typeof event==='object');
    assert('id' in event && typeof event.id==='number');
    assert('mode' in event && typeof event.mode==='string');
    assert('lanes' in event && typeof event.lanes==='number');
  }
  const onEvent = (event:unknown) => {
    validateEvent(event);
    entries.push(event);
  };
  diagnostics.subscribe(onEvent);
  t.after(() => {
    diagnostics.unsubscribe(onEvent);
    assert.equal(dirname(resolve(dir)), root);
    assert.match(basename(dir), /^oth-vote-test-[A-Za-z0-9]+$/);
    rmSync(dir, {recursive:true, maxRetries:5});
  });
  return {dir,entries};
}

test('live vote uses disjoint transfer workers, serial fallback, catch-up and serial replay', async t => {
  const {dir,entries} = scratch(t);
  const treasury = generateWallet();
  const senders = Array.from({length:8}, generateWallet);
  const recipients = Array.from({length:8}, generateWallet);
  const genesis = createGenesis(treasury.address);
  let net = await openNetwork({dir,genesis});
  let reference = genesis;
  const transfer = (from:{address:string,publicKey:string,privateKey:string}, nonce: number, to:{address:string}, amount=1) => signTx(from,nonce,{type:'transfer',to:to.address,amount});
  async function propose(txs:object[],mode: string,voters=[1,2,3,4]) {
    entries.length = 0;
    const block = await net.propose(txs);
    verifyCertificate(committee(net.publicKeys()), block);
    assert.deepEqual(entries.sort((a,b)=>a.id-b.id),
      voters.map(id => ({id,mode,lanes:mode === 'parallel' ? 2 : 1})));
    reference = applyBlock(reference,txs,reference.height+1,block.timestamp);
    assert.equal(block.stateRoot,stateRoot(reference));
    assert.deepEqual(net.state(),reference);
    assert.ok(block.votes.every((v:object)=>Object.keys(v).sort().join(',')==='id,signature'));
  }
  try {
    // Eight transfers, but all write the same source account.
    await propose(senders.map((s,i)=>transfer(treasury,i+1,s,25)), 'serial');
    await propose(senders.map((s,i)=>transfer(s,1,recipients[i])), 'parallel');
    await propose(senders.slice(0,7).map((s,i)=>transfer(s,2,recipients[i])), 'serial');
    await propose([...senders.slice(0,7).map((s,i)=>transfer(s,3,recipients[i])),
      signTx(senders[7],2,{type:'stake',amount:1})], 'serial');
    await net.stop(4);
    await propose(senders.map((s,i)=>transfer(s,i===7?3:4,recipients[i])), 'parallel', [1,2,3]);
    entries.length = 0;
    await net.start(4);
    assert.equal(net.status()[3].height, reference.height);
    await net.close();
    net = await openNetwork({dir,genesis});
    assert.deepEqual(entries, []);
    assert.deepEqual(net.state(),reference);
    assert.ok(net.status().every(peer => peer.height === reference.height));
  } finally {await net.close();}
});

test('custom transition stays serial and a dissenting commitment stops a three-vote majority', async t => {
  const {dir,entries} = scratch(t);
  const options = {dir,genesis:{height:0,timestamp:1,balance:100},
    ledgerModule:new URL('./disagreement.mjs',import.meta.url)};
  const net = await openNetwork(options);
  try {
    const batch = Array.from({length:8}, (_,i) => ({
      from:'source'+i, action:{type:'transfer',to:'target'+i}, value:1,
    }));
    await net.propose(batch);
    assert.equal(entries.length,4);
    assert.ok(entries.every(row=>row.mode==='serial' && row.lanes===1));
    const stable = net.state();
    const tip = net.tip();
    entries.length = 0;
    await assert.rejects(net.propose([{value:1,disagreePid:net.status()[3].pid}]), /commitment/);
    assert.deepEqual(entries.map(e=>e.id).sort(), [1,2,3]);
    assert.deepEqual(net.state(),stable);
    assert.deepEqual(net.tip(),tip);
    await net.stop(4);
    await assert.rejects(net.propose([]), /dissenting/);
    assert.deepEqual(net.tip(),tip);
  } finally {await net.close();}
});
