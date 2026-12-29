import {fixtureValue} from '../../tools/fixture.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempDisposableSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {randomBytes} from 'node:crypto';
import {Journal} from '../journal.mjs';
import {buildBlock,genesisBlock,voteBytes} from '../protocol.mjs';
import {packCandidate,unpackCandidate,packBlock,unpackBlock} from '../candidate11.mjs';
import {generateFastWallet,generateWallet,createDevGenesis,signBatch,applyBlock} from '../../ledger/index.mjs';
import {FAST,envelopeSigner} from '../../ledger/envelope.mjs';
import {start} from '../../server.mjs';
import {Orethium} from '../../sdk/index.mjs';

const temp=()=>mkdtempDisposableSync(join(process.env.OTH_TEST_TMP||tmpdir(),'oth-perf11-'));
const bank=generateFastWallet();
const peers=Array.from({length:4},()=>generateFastWallet());
const keys:string[]=peers.map(w=>w.publicKey);
const genesis=createDevGenesis(bank.address,keys);
const parent=genesisBlock(genesis,keys);
const txs=await signBatch(peers.map((peer,i)=>({
  wallet:bank,nonce:i+1,action:{type:'transfer',network:genesis.network,to:peer.address,amount:i+1},
})));
const candidate={txs,timestamp:1,prevHash:parent.hash};
const {block:body,state:after}=buildBlock(parent,genesis,txs,1,applyBlock);
const block={...body,votes:peers.map(({publicKey,privateKey},i)=>({
  id:i+1,signature:envelopeSigner(FAST,publicKey,privateKey).sign(voteBytes(i+1,body.hash)),
}))};

test('OCP1 restores the exact proposal, keeps every signature and rejects block frames and oversized lists',()=>{
  const frame=packCandidate(candidate);
  assert.deepEqual(unpackCandidate(frame),candidate);
  assert(frame.length<.75*Buffer.byteLength(JSON.stringify(candidate)));
  assert.deepEqual(unpackBlock(packBlock(block)),block);
  assert.throws(()=>unpackBlock(frame),/frame/);
  assert.throws(()=>unpackCandidate(packBlock(block)),/frame/);
  assert.throws(()=>packCandidate({...candidate,votes:block.votes}),/proposal/);
  assert.throws(()=>packCandidate({...candidate,txs:Array(80).fill(txs[0])}),/limit/);
  for(const offset of [1,3310]){
    const damaged=Buffer.from(frame);
    damaged[damaged.length-38974+offset]^=1;
    const decoded=unpackCandidate(damaged);
    assert.throws(()=>applyBlock(genesis,decoded.txs,1,1),/signature/);
  }
  const badRef=Buffer.from(frame);
  const at=badRef.indexOf('"publicKey":-1');
  assert(at>0);
  badRef[at+13]=57;
  assert.throws(()=>unpackCandidate(badRef),/reference/);
  assert.throws(()=>unpackCandidate(frame.subarray(0,-1)),/segment/);
  assert.throws(()=>unpackCandidate(Buffer.concat([frame,Buffer.alloc(1)])),/Trailing/);
});

test('large payloads survive restart in a single durable list, reject damaged data and still replay inline history',()=>{
  using dir=temp();
  const file=join(dir.path,'v.sqlite');
  let j=new Journal(file);
  try {
    const replay=()=>j.replay(genesis,keys,applyBlock);
    assert.equal(fixtureValue(j.db.prepare('PRAGMA synchronous').get()).synchronous,2);
    replay();
    j.reserve(body);
    j.reserve(body);
    assert.throws(()=>j.reserve({...body,hash:'0'.repeat(64)}),/locked/);
    const {bytes}=fixtureValue(j.db.prepare('SELECT length(body) AS bytes FROM pending').get());
    assert(typeof bytes==='number'&&bytes<1024);
    j.close();
    j=new Journal(file);
    assert.deepEqual(j.pending(),body);
    assert.equal(replay().blocks.length,1);
    assert.throws(()=>j.commit({...block,height:2}),/conflicts/);
    assert.deepEqual(j.pending(),body);
    j.commit(block);
    assert.equal(j.pending(),null);
    assert.equal(fixtureValue(j.db.prepare('SELECT count(*) AS n FROM transaction_lists').get()).n,1);
    assert.deepEqual([...j.commits()],[block]);
    assert.deepEqual(replay().state,after);
    j.db.prepare('UPDATE transaction_lists SET txs=?').run(JSON.stringify(txs.slice(1)));
    assert.throws(replay,/nonce/);
    j.db.exec('DELETE FROM transaction_lists');
    assert.throws(replay,/Missing reserved/);
    j.db.prepare('UPDATE commits SET body=?').run(JSON.stringify(block));
    assert.deepEqual(replay().state,after);
    j.db.prepare('UPDATE commits SET height=2').run();
    assert.throws(replay,/height mismatch/);
  } finally { j.close(); }
});

test('payout streams pin the installation, reject bad lists before any submit, verify and stop at a block boundary',async()=>{
  const one={to:peers[0].address,amount:123};
  const list=[one,...Array.from({length:4096},()=>({to:generateFastWallet().address,amount:1}))];
  using dir=temp();
  const opts={hybridValidators:4,dir:dir.path,port:0,password:randomBytes(24).toString('hex')};
  let app;
  try {
    app=await start(opts);
    const rpc=new Orethium(app.url);
    const pin=(await rpc.block(0)).hash;
    await rpc.faucet(bank.address);
    await assert.rejects(rpc.streamPayouts(bank,[one],{pin:'0'.repeat(64)}),/pin/);
    await assert.rejects(rpc.streamPayouts(generateWallet(),[one],{pin}),/hybrid/);
    for(const invalid of [[],[one,one],[{...one,to:bank.address}],[{...one,amount:0}],[{...one,amount:1.5}],
      [{...one,amount:1e10}],[{...one,extra:true}]])
      await assert.rejects(rpc.streamPayouts(bank,invalid,{pin}));
    assert.equal((await rpc.status()).height,1);
    const ctrl=new AbortController(),seen:import('../../sdk/index.mjs').StreamReceipt[]=[];
    await assert.rejects(rpc.streamPayouts(bank,[...list,one],{pin}),/duplicate/);
    const stream=rpc.streamPayouts(bank,list,{pin,signal:ctrl.signal,onBlock:b=>{
      seen.push(b);
      ctrl.abort();
    }});
    one.amount=1;
    await assert.rejects(stream,{name:'AbortError'});
    assert.equal(seen.length,1);
    assert.equal(seen[0].txs.length,2);
    assert.deepEqual(seen[0].txs.map(tx=>{assert(Array.isArray(tx.action.payments));return tx.action.payments.length}),[2048,2048]);
    assert.equal(seen[0].paymentStatus,'staged');
    assert.equal((await rpc.account(one.to)).balance,0);
    assert.equal((await rpc.account(fixtureValue(list.at(-1)).to)).balance,0);
    assert.equal((await rpc.account(bank.address)).nonce,2);
    const status=await rpc.status();
    assert.equal(status.validators.reduce((sum,v)=>sum+v.traffic.compactDrafts,0),3);
    one.amount=123;
    const last=await rpc.streamPayouts(bank,list,{pin});
    assert.equal(last[0].txs[0].nonce,3);
    assert.deepEqual(last.map(r=>r.paymentStatus),['staged','settled']);
    assert.equal((await rpc.account(one.to)).balance,123);
    assert.equal((await rpc.account(fixtureValue(list.at(-1)).to)).balance,1);
    const tip=fixtureValue(last.at(-1)).hash;
    await app.close(); app=undefined;
    app=await start(opts);
    assert.equal((await new Orethium(app.url).status()).tip,tip);
  } finally {await app?.close();}
});
