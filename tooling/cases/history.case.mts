import {fixtureValue} from '../tools/fixture.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempDisposableSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {randomBytes} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import {createDevGenesis,generateFastWallet,signTx,signBatch,applyBlock} from '../ledger/index.mjs';
import {openVault} from '../services/vault.mjs';
import {recentPerformance} from '../services/settlements.mjs';
import {openMesh} from '../network/mesh.mjs';
import {Journal} from '../network/journal.mjs';
import {historyOptions} from '../network/history.mjs';
import {buildBlock,committee,verifyCertificate} from '../network/protocol.mjs';

const temp=()=>mkdtempDisposableSync(join(process.env.OTH_TEST_TMP||tmpdir(),'oth-history-'));
const pathFor=(dir: string,id: string|number)=>join(dir,'validator-'+id+'.sqlite');
function enrollment(dir:string) {
  const vault=openVault(dir,randomBytes(32).toString('hex'));
  return {vault,hybridValidators:4,[Symbol.dispose]:()=>vault.close()};
}
function inspect<R>(dir: string,id: number,fn:(db:DatabaseSync)=>R) {
  const db=new DatabaseSync(pathFor(dir,id));
  try {return fn(db);} finally {db.close();}
}

test('bounded block windows, cold receipts and incremental recovery across checkpoints and archive outages',async()=>{
  using tmp=temp();
  const dir=tmp.path,bank=generateFastWallet(),to=generateFastWallet().address;
  using setup=enrollment(dir);
  const opts={dir,...setup,genesis:(keys:string[])=>createDevGenesis(bank.address,keys),history:{hotBlocks:2,pruneEvery:3}};
  let net=await openMesh(opts);
  try {
    const list=Array.from({length:20},(_,i)=>signTx(bank,i+1,{type:'transfer',amount:1,to,network:net.state().network}));
    const all=[net.tip(),await net.propose(list)];
    const add=async (n: number)=>{for(let i=0;i<n;i++) all.push(await net.propose([]));};
    await add(2);
    assert.deepEqual(net.historyStats().validators.map(v=>v.checkpointHeight),[0,0,3,3]);
    await net.stop(1);
    await add(4);
    assert.deepEqual(net.historyStats().validators.map(v=>v.checkpointHeight),[0,0,3,3]);
    await net.start(1);
    assert.equal(net.status()[0].traffic.pulled,4);
    assert.deepEqual(net.historyStats().validators.map(v=>v.checkpointHeight),[0,0,7,7]);
    await net.stop(4);
    await add(4);
    await net.start(4);
    assert.equal(net.status()[3].traffic.pulled,4);
    await add(1);
    assert.deepEqual(net.historyStats().archives,[1,2]);
    assert.equal(net.historyStats().cachedBlocks,2);
    assert(net.historyStats().validators.every(v=>v.cachedBlocks<=2));
    assert.deepEqual(net.block(all[1].hash),all[1]);
    assert.deepEqual(net.block(1),all[1]);
    assert.equal(net.block(-1),undefined);
    assert.equal(net.block('a'.repeat(64)),undefined);
    assert.deepEqual([...net.iterateBlocks(1,4)],all.slice(1,5));
    assert.throws(()=>[...net.iterateBlocks(0,99)],/range/);
    const now=net.tip().timestamp;
    assert.deepEqual(net.performance(now),recentPerformance(all,now));
    const before=net.state();
    await net.close();
    inspect(dir,1,db=>{
      assert.equal(fixtureValue(db.prepare('SELECT count(*) AS n FROM commits').get()).n,12);
      assert.equal(fixtureValue(db.prepare('SELECT typeof(txs) AS kind FROM transaction_lists').get()).kind,'blob');
      // Mix a legacy inline JSON row into the disposable archive.
      db.prepare('UPDATE commits SET body=? WHERE height=2').run(JSON.stringify(all[2]));
    });
    inspect(dir,4,db=>{
      assert.equal(fixtureValue(db.prepare('SELECT count(*) AS n FROM commits').get()).n,2);
      assert.equal(fixtureValue(db.prepare('SELECT count(*) AS n FROM transaction_lists').get()).n,0);
      assert.equal(fixtureValue(db.prepare('SELECT height FROM checkpoint').get()).height,11);
      assert.equal(fixtureValue(db.prepare('PRAGMA auto_vacuum').get()).auto_vacuum,2);
      assert.equal(fixtureValue(db.prepare('SELECT count(*) AS n FROM pruned_hashes').get()).n,10);
    });
    if(process.env.OTH_RUST_VALIDATOR==='1') {
      // Changing a discarded interior hash leaves the immediate checkpoint
      // predecessor intact. Only reconstruction from genesis catches this.
      const patch=(hash:Buffer)=>inspect(dir,4,db=>
        db.prepare('UPDATE pruned_hashes SET hash=? WHERE height=1').run(hash));
      assert.equal(patch(Buffer.alloc(32)).changes,1);
      await assert.rejects(openMesh(opts),/divergent native replay archive/);
      assert.equal(patch(Buffer.from(all[1].hash,'hex')).changes,1);
    }
    // A checkpoint remains usable after turning off further pruning.
    net=await openMesh({...opts,history:{hotBlocks:1}});
    assert.deepEqual(net.state(),before);
    assert.deepEqual(net.blocks(),all);
    assert.deepEqual(net.historyStats().validators.map(v=>v.replayedBlocks),[12,12,2,1]);
    if(process.env.OTH_RUST_VALIDATOR==='1') {
      assert.deepEqual(net.status().map(v=>v.traffic.nativeReplayed),[12,12,12,12]);
    }
    assert(net.historyStats().validators.every(v=>v.cachedBlocks===1));
    const pending=buildBlock(net.tip(),net.state(),[],net.tip().timestamp+1,applyBlock).block;
    await net.close();
    const journal=new Journal(pathFor(dir,4));
    try {
      journal.reserve(pending);
      assert.throws(()=>journal.prune(all.at(-1),before,committee(before.validatorKeys)),/pending/);
      assert.deepEqual(journal.pending(),pending);
    } finally {journal.close();}
    net=await openMesh(opts);
    assert.equal(net.tip().hash,pending.hash);
  } finally {await net.close();}
});

test('archive changes abort pruning even if every cached head still matches',async()=>{
  using tmp=temp();
  const dir=tmp.path,bank=generateFastWallet();
  using setup=enrollment(dir);
  const opts={dir,...setup,genesis:(keys:string[])=>createDevGenesis(bank.address,keys),history:{hotBlocks:8,pruneEvery:2}};
  const net=await openMesh(opts);
  try {
    const first=await net.propose([]);
    inspect(dir,2,db=>db.exec('DELETE FROM commits WHERE height=1'));
    await assert.rejects(net.propose([]),/Pruning failed after certified height 2.*Incomplete archive/);
    assert.equal(net.tip().height,2);
    for (const id of [3,4]) inspect(dir,id,db=>{
      assert.equal(fixtureValue(db.prepare('SELECT count(*) AS n FROM commits').get()).n,2);
      assert.equal(fixtureValue(db.prepare('SELECT count(*) AS n FROM checkpoint').get()).n,0);
    });
    inspect(dir,2,db=>db.prepare('INSERT INTO commits VALUES(1,?)').run(JSON.stringify(first)));
    await net.heal();
    assert.equal(net.historyStats().validators[3].checkpointHeight,2);
  } finally {await net.close();}
});

test('corrupt checkpoints, missing anchors and altered cold certificates fail closed',async()=>{
  using tmp=temp();
  const dir=tmp.path,bank=generateFastWallet();
  using setup=enrollment(dir);
  const opts={dir,...setup,genesis:(keys:string[])=>createDevGenesis(bank.address,keys),history:{hotBlocks:1,pruneEvery:2}};
  const net=await openMesh(opts);
  try {
    const block=await net.propose([]);
    await net.propose([]);
    const changed=structuredClone(block);
    changed.votes.pop();
    inspect(dir,1,db=>db.prepare('UPDATE commits SET body=? WHERE height=1').run(JSON.stringify(changed)));
    assert.throws(()=>net.block(1),/changed/);
    inspect(dir,1,db=>db.prepare('UPDATE commits SET body=? WHERE height=1').run(JSON.stringify(block)));
  } finally {await net.close();}
  const saved=inspect(dir,3,db=>{
    const original=fixtureValue(db.prepare('SELECT state FROM checkpoint').get()).state;
    db.prepare("UPDATE checkpoint SET state=json_set(state,'$.issued',999)").run();
    return original;
  });
  await assert.rejects(openMesh(opts),/checkpoint state commitment/);
  inspect(dir,3,db=>{
    db.prepare('UPDATE checkpoint SET state=?').run(saved);
    db.exec('DELETE FROM commits');
  });
  await assert.rejects(openMesh(opts),/Missing checkpoint block/);
  assert.throws(()=>historyOptions({hotBlocks:0}),/limit/);
  assert.throws(()=>historyOptions({pruneEvery:-1}),/interval/);
});

test('seven suite-04 validators retain full hybrid proofs in compact records and reject four-seat progress',async()=>{
  using tmp=temp();
  const dir=tmp.path,bank=generateFastWallet(),to=generateFastWallet().address;
  const vault=openVault(dir,randomBytes(32).toString('hex'));
  const opts={dir,vault,genesis:(keys:string[])=>createDevGenesis(bank.address,keys),hybridValidators:4,validatorCount:7,
    history:{hotBlocks:1,pruneEvery:2}};
  let net;
  try {
    net=await openMesh(opts);
    const network=net.state().network;
    const list=await signBatch([1,2,3].map(nonce=>({
      wallet:bank,nonce,action:{type:'transfer',amount:1,to,network}
    })));
    const first=await net.propose(list);
    assert.equal(first.votes.length,7);
    await net.partition([[1,2,3,4],[5,6,7]]);
    await assert.rejects(net.propose([]),/quorum/);
    await net.partition([[1,2,3,4,5],[6,7]]);
    const second=await net.propose([]);
    assert.equal(second.votes.length,5);
    await net.heal();
    assert.deepEqual(net.historyStats().archives,[1,2,3]);
    assert.deepEqual(net.historyStats().validators.map(v=>v.checkpointHeight),[0,0,0,2,2,2,2]);
    const keys=committee(net.publicKeys());
    verifyCertificate(keys,net.block(1));
    assert.deepEqual(net.block(1),first);
    await net.close();
    inspect(dir,1,db=>{
      const record=fixtureValue(db.prepare('SELECT body FROM commits WHERE height=1').get()).body;
      const txs=fixtureValue(db.prepare('SELECT txs FROM transaction_lists').get()).txs;
      assert(record instanceof Uint8Array && txs instanceof Uint8Array);
      assert(record.length+txs.length<0.76*Buffer.byteLength(JSON.stringify(first)));
    });
    net=await openMesh(opts);
    assert.deepEqual(net.tip(),second);
    if(process.env.OTH_RUST_VALIDATOR==='1') {
      assert(net.status().every(v=>v.traffic.nativeReplayed===2));
    }
    assert.deepEqual(net.block(first.hash),first);
    assert.equal(net.account(to).balance,3);
  } finally {await net?.close();vault.close();}
});
