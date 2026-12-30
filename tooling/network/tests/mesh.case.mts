import {fixtureValue} from '../../tools/fixture.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import {existsSync,mkdtempDisposableSync,copyFileSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {DatabaseSync} from 'node:sqlite';
import {randomBytes} from 'node:crypto';
import {openVault} from '../../services/vault.mjs';
import {createDevGenesis,createGenesis,generateFastWallet,generateWallet,signTx,applyBlock,UNIT,checkSupply} from '../../ledger/index.mjs';
import {leaderOrder,EPOCH_LENGTH} from '../../ledger/economy.mjs';
import {committee,verifyCertificate,buildBlock,execute,stateRoot} from '../protocol.mjs';
import {Journal} from '../journal.mjs';
import {openMesh} from '../mesh.mjs';

const native=process.env.OTH_RUST_VALIDATOR==='1';
const payer=native?generateFastWallet:generateWallet;

async function setup(t: import('node:test').TestContext,{base=false}={}) {
  const tmp=mkdtempDisposableSync(join(process.env.OTH_TEST_TMP||tmpdir(),'oth-mesh-'));
  const owner=payer();
  const vault=native?openVault(tmp.path,randomBytes(32).toString('hex')):undefined;
  const opts={dir:tmp.path,vault,hybridValidators:native?4:false,genesis:base && !native ? createGenesis(owner.address) : (keys:string[])=>createDevGenesis(owner.address,keys)};
  const result:{opts:typeof opts,owner:typeof owner,net?:Awaited<ReturnType<typeof openMesh>>}={opts,owner};
  t.after(async()=>{await result.net?.close();vault?.close();tmp.remove();});
  result.net=await openMesh(opts);
  return result as Required<typeof result>;
}
function complete(net:Awaited<ReturnType<typeof openMesh>>) {
  const status=net.status();
  assert.equal(status.filter(v=>v.leader).length,1);
  assert.equal(new Set(status.map(v=>v.pid)).size,4);
  assert.equal(new Set(status.map(v=>v.port)).size,4);
  assert.equal(new Set(status.map(v=>v.identity)).size,4);
  for (const v of status) {
    assert(v.online && v.height===net.tip().height);
    assert.deepEqual(v.links,[1,2,3,4].filter(id=>id!==v.id));
    assert.equal(v.transport,'TLSv1.3');
    assert.equal(v.group,'X25519MLKEM768');
    assert.equal(v.cipher,'TLS_CHACHA20_POLY1305_SHA256');
  }
}
const leader=(net:Awaited<ReturnType<typeof openMesh>>)=>net.status().find(v=>v.leader)?.id;

test('mesh • four independently signed voters, direct proposal forwarding, replay and leader rotation',async t=>{
  const ctx=await setup(t);
  const {opts,net,owner}=ctx;
  complete(net);
  const registered=net.genesis();
  assert('validatorKeys' in registered);
  assert.deepEqual(registered.validatorKeys,net.publicKeys());
  assert.equal(existsSync(join(opts.dir,'coordinator.sqlite')),false);
  await assert.rejects(openMesh(opts),/locked/);
  const destination=generateWallet();
  const installation=net.genesis();
  assert('network' in installation);
  const {network}=installation;
  const payment={type:'transfer',to:destination.address,amount:1000*UNIT,network};
  const signed=signTx(owner,1,payment);
  const bad={...signed,action:{...payment,amount:1}};
  await assert.rejects(net.propose([bad]),/mismatch/);
  const wrong=signTx(owner,1,{...payment,network:'0'.repeat(64)});
  await assert.rejects(net.propose([wrong]),/installation|network/i);
  assert.equal(net.tip().height,0);
  const first=await net.propose([signed]);
  assert.equal(first.votes.length,4);
  assert.equal(net.state().accounts[destination.address].balance,1000*UNIT);
  await assert.rejects(net.propose([signed]),/nonce|replayed/);
  assert.equal(net.tip().height,1);
  const batch=await Promise.all([net.propose([]),net.propose([]),net.propose([])]);
  assert.deepEqual([first,...batch].map(b=>b.votes[0].id),[1,2,3,4]);
  const stats=net.status().map(v=>v.traffic);
  // Includes the three rejected requests above. Only the four valid blocks
  // led to votes or persisted commits.
  // Suite 04 enters at the proposer directly. Other suites must relay every request.
  assert.equal(stats.reduce((sum,s)=>sum+s.forwarded,0),native?0:7);
  if(native)assert(stats.every(s=>s.nativeChecks===4));
  assert(stats.every(s=>s.proposals===1 && s.votes===4 && s.commits===3));
  let state=net.genesis();
  const keys=committee(net.publicKeys());
  const blocks=net.blocks();
  for (const block of blocks.slice(1)) {
    verifyCertificate(keys,block);
    state=execute(blocks[block.height-1],state,block,applyBlock);
  }
  assert.deepEqual(state,net.state());
  await net.close();
  ctx.net=await openMesh(opts);
  complete(ctx.net);
  assert.deepEqual(ctx.net.blocks(),blocks);
  assert.deepEqual(ctx.net.state(),state);
});

test('mesh • TLS split prevents a 2+2 commit, majority makes progress and heals the isolated peer',async t=>{
  const {net}=await setup(t);
  await net.partition([[1,2],[3,4]]);
  assert.deepEqual(net.status().map(v=>v.links),[[2],[1],[4],[3]]);
  assert.equal(leader(net),undefined);
  await assert.rejects(net.propose([]),/quorum/);
  assert.equal(net.tip().height,0);
  await net.partition([[1],[2,3,4]]);
  assert.equal(leader(net),2);
  const block=await net.propose([]);
  assert.deepEqual(block.votes.map((v: {id:number})=>v.id),[2,3,4]);
  assert.equal(net.status()[0].height,0);
  await net.heal();
  complete(net);
  assert.equal(net.status()[0].traffic.pulled,1);
  assert.equal(net.status()[0].lastLeader,2);
  await assert.rejects(net.partition([[1,2],[2,4]]),/exactly once/);
  complete(net);
});

test('mesh • failover and boot from the highest peer after a validator misses multiple blocks',async t=>{
  const ctx=await setup(t);
  const {net,opts}=ctx;
  await net.stop(1);
  assert.equal(leader(net),2);
  assert.equal((await net.propose([])).votes[0].id,2);
  await net.stop(3);
  await assert.rejects(net.propose([]),/quorum/);
  await net.start(3);
  for (let i=0;i<5;i++) assert.equal((await net.propose([])).votes.length,3);
  const tip=net.tip();
  await net.close();
  ctx.net=await openMesh(opts);
  complete(ctx.net);
  assert.deepEqual(ctx.net.tip(),tip);
  assert.equal(ctx.net.status()[0].traffic.pulled,6);
  await ctx.net.stop(4);
  await ctx.net.propose([]);
  await ctx.net.start(4);
  complete(ctx.net);
  assert.equal(ctx.net.status()[3].traffic.pulled,1);
});

test('mesh • real delegation changes proposer order at the epoch boundary while quorum stays three',async t=>{
  const {net,owner}=await setup(t);
  const {network}=net.state();
  await net.propose([signTx(owner,1,{type:'stake',validator:4,amount:200000*UNIT,network})]);
  while (net.tip().height<EPOCH_LENGTH) await net.propose([]);
  assert.equal(net.state().economy.validators[3].active,200000*UNIT);
  const seen=[];
  for (let i=0;i<8;i++) {
    const expected=leaderOrder(net.state())[0];
    assert.equal(leader(net),expected);
    const block=await net.propose([]);
    assert.equal(block.votes[0].id,expected);
    assert.equal(block.votes.length,4);
    seen.push(expected);
  }
  assert(seen.filter(v=>v===4).length>4);
  checkSupply(net.state());
});

test('mesh • disjoint transactions run on validator threads with identical serial state',async t=>{
  const {net,owner}=await setup(t);
  const fund=Array.from({length:8},()=>payer());
  const installation=net.genesis();
  assert('network' in installation);
  const {network}=installation;
  const transfer=(w:{address:string,publicKey:string,privateKey:string},n: number,to: string)=>signTx(w,n,{type:'transfer',to,amount:UNIT,network});
  await net.propose(fund.map((w,i)=>transfer(owner,i+1,w.address)));
  const before=net.state();
  const txs=fund.map(w=>transfer(w,1,generateWallet().address));
  const block=await net.propose(txs);
  const expected=applyBlock(before,txs,block.height,block.timestamp);
  assert.equal(block.stateRoot,stateRoot(expected));
  assert.deepEqual(net.state(),expected);
  if(native) {
    // Suite 04 distributes compact candidate batches and verifies both bodies in Rust.
    assert(net.status().every(p=>p.traffic.nativeChecks===2));
    assert.equal(net.status().reduce((n,p)=>n+(p.traffic.compactDrafts??0),0),6);
  } else assert.equal(net.status().filter(p=>p.traffic.parallel===1).length,3);
});

test('mesh • an enrolled follower supplies the locked proposal after restart',async t=>{
  const ctx=await setup(t,{base:true});
  const {opts,net}=ctx;
  // A proposal spanning an interruption longer than the live clock window
  // can be completed with two durable matching locks.
  const proposed=buildBlock(net.tip(),net.state(),[],Date.now()-90_000,applyBlock).block;
  await net.close();
  for (const id of [2,3]) {
    const journal=new Journal(join(opts.dir,'validator-'+id+'.sqlite'));
    try {
      journal.reserve(proposed);
      assert.throws(()=>journal.reserve({...proposed,hash:'0'.repeat(64)}),/locked/);
    } finally { journal.close(); }
  }
  ctx.net=await openMesh(opts);
  assert.equal(ctx.net.tip().hash,proposed.hash);
  assert.equal(ctx.net.tip().votes.length,4);
  assert.equal(ctx.net.status()[0].traffic.proposals,1);
  complete(ctx.net);
});

test('mesh • stale single locks and future proposals cannot choose the mining calendar',async t=>{
  const {opts,net}=await setup(t);
  const now=Date.now();
  const stale=buildBlock(net.tip(),net.state(),[],now-90_000,applyBlock).block;
  const future=buildBlock(net.tip(),net.state(),[],now+90_000,applyBlock).block;
  await net.close();
  const filename=join(opts.dir,'validator-2.sqlite');
  const journal=new Journal(filename);
  try {journal.reserve(stale);} finally {journal.close();}
  await assert.rejects(openMesh(opts),/Stale proposal/);
  const sqlite=new DatabaseSync(filename);
  try {sqlite.prepare('UPDATE pending SET body=? WHERE id=1').run(JSON.stringify(future));}
  finally {sqlite.close();}
  await assert.rejects(openMesh(opts),/live proposal/);
  for(const id of [1,2,3,4]) {
    const db=new Journal(join(opts.dir,'validator-'+id+'.sqlite'));
    try {
      assert.equal(fixtureValue(db.db.prepare('SELECT COUNT(*) AS n FROM commits').get()).n,0);
      assert.deepEqual(db.pending(),id===2?future:null);
    } finally {db.close();}
  }
});

test('mesh • a certified majority catches up a lone offline lock without signing a conflicting vote',async t=>{
  const {net,opts,owner}=await setup(t);
  await net.stop(4);
  const {network}=net.state(),to=generateWallet().address;
  const txs=Array.from({length:20},(_,i)=>signTx(owner,i+1,{type:'transfer',amount:1,to,network}));
  const proposal=buildBlock(net.tip(),net.state(),txs,Date.now()-1000,applyBlock).block;
  const file=join(opts.dir,'validator-4.sqlite');
  const journal=new Journal(file);
  try {
    journal.reserve(proposal);
    assert.equal(fixtureValue(journal.db.prepare('SELECT count(*) AS n FROM transaction_lists').get()).n,1);
  } finally {journal.close();}
  const block=await net.propose([]);
  assert.notEqual(block.hash,proposal.hash);
  assert.deepEqual(block.votes.map((v: {id:number})=>v.id),[1,2,3]);
  await net.start(4);
  complete(net);
  const db=new DatabaseSync(file,{readOnly:true});
  try {
    const body=fixtureValue(db.prepare('SELECT body FROM superseded').get()).body;
    assert(typeof body==='string');
    assert.deepEqual(JSON.parse(body),proposal);
    assert.equal(fixtureValue(db.prepare('SELECT count(*) AS n FROM transaction_lists').get()).n,0);
  } finally {db.close();}
  assert.equal(net.status()[3].traffic.votes,0);
});

test('mesh • different pending commitments at the same height prevent a silent replacement on restart',async t=>{
  const {net,opts}=await setup(t);
  const now=Date.now();
  const proposed=[1,2].map(delta=>buildBlock(net.tip(),net.state(),[],now-delta,applyBlock).block);
  await net.close();
  for (let i=0;i<2;i++) {
    const journal=new Journal(join(opts.dir,'validator-'+(i+1)+'.sqlite'));
    try {journal.reserve(proposed[i]);} finally {journal.close();}
  }
  await assert.rejects(openMesh(opts),/Conflicting pending locks/);
  for (let i=0;i<2;i++) {
    const journal=new Journal(join(opts.dir,'validator-'+(i+1)+'.sqlite'));
    try {assert.deepEqual(journal.pending(),proposed[i]);} finally {journal.close();}
  }
});

test('mesh • committee identity changes and tampered certificates fail closed',async t=>{
  const {net,opts}=await setup(t);
  const block=await net.propose([]);
  await net.close();
  await assert.rejects(openMesh({...opts,genesis:(keys:string[])=>createDevGenesis(generateWallet().address,keys)}),/Genesis mismatch/);
  const db=new DatabaseSync(join(opts.dir,'validator-1.sqlite'));
  try {
    block.votes=block.votes.slice(0,2);
    db.prepare('UPDATE commits SET body=? WHERE height=1').run(JSON.stringify(block));
  } finally {db.close();}
  await assert.rejects(openMesh(opts),/quorum/);
  const suffix=native?'.oth':'.pk8';
  copyFileSync(join(opts.dir,'validator-2'+suffix),join(opts.dir,'validator-1'+suffix));
  await assert.rejects(openMesh(opts),native?/authenticate sealed node key/:/distinct validator keys|key mismatch/);
});
