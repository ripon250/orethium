import {fixtureValue} from '../tools/fixture.mjs';
// Self-contained operator check. No preview ports, persistent data or wallets.
import assert from 'node:assert/strict';
import {mkdtempDisposableSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {applyBlock,createDevGenesis,generateWallet,checkSupply,signTx,UNIT} from '../ledger/index.mjs';
import {committee,execute,verifyCertificate} from './protocol.mjs';
import {openMesh} from './mesh.mjs';

const directory=mkdtempDisposableSync(join(process.env.OTH_TEST_TMP||tmpdir(),'oth-mesh-check-'));
let net:Awaited<ReturnType<typeof openMesh>>|undefined;
let report;
try {
  const treasury=generateWallet(),alice=generateWallet(),bob=generateWallet();
  const settings={dir:directory.path,genesis:(keys:string[])=>createDevGenesis(treasury.address,keys)};
  net=await openMesh(settings);
  const leader=()=>fixtureValue(net).status().find(v=>v.leader)?.id;
  const ready=()=>fixtureValue(net).status().every(v=>v.online && v.links.length===3 && v.height===fixtureValue(net).tip().height);
  const topology=()=>fixtureValue(net).status().map(v=>v.links);
  const initial=net.genesis();
  assert('network' in initial);
  const launch=net.status();
  assert.equal(new Set(launch.map(v=>v.pid)).size,4);
  assert(ready());
  const transfer=(wallet:{address:string,publicKey:string,privateKey:string},to:{address:string},n: number)=>signTx(wallet,1,{type:'transfer',to:to.address,amount:n*UNIT,network:initial.network});
  const firstLeader=leader();
  const first=await net.propose([transfer(treasury,alice,50)]);
  const scheduled=leader();
  assert.notEqual(firstLeader,scheduled);
  const beforeRestart=net.status()[scheduled-1].traffic;
  await net.stop(scheduled);
  const fallback=leader();
  assert.notEqual(fallback,scheduled);
  const second=await net.propose([transfer(alice,bob,7)]);
  assert.equal(second.votes.length,3);
  assert(!second.votes.some((v: {id:number})=>v.id===scheduled));
  await net.start(scheduled);
  assert(ready());
  const pulled=net.status()[scheduled-1].traffic.pulled;
  assert.equal(pulled,1);

  await net.partition([[1,2],[3,4]]);
  const split=topology();
  await assert.rejects(net.propose([]),/quorum/);
  assert.equal(net.tip().hash,second.hash);
  await net.heal();
  assert(ready());
  const third=await net.propose([]);
  const fourth=await net.propose([]);
  const stats=net.status().map(({id,traffic})=>{
    if (id===scheduled) for (const field of Object.keys(traffic)) traffic[field]+=beforeRestart[field];
    return {id,...traffic};
  });
  assert.equal(stats.reduce((sum,v)=>sum+v.forwarded,0),4);
  assert.equal(stats.reduce((sum,v)=>sum+v.commits,0),11);
  const saved=net.tip();
  await net.close();

  net=await openMesh(settings);
  assert(ready());
  assert.deepEqual(net.tip(),saved);
  const keys=committee(net.publicKeys());
  let state=net.genesis();
  assert("network" in state);
  const blocks=net.blocks();
  for (const block of blocks.slice(1)) {
    verifyCertificate(keys,block);
    state=execute(blocks[block.height-1],state,block,applyBlock);
  }
  assert.deepEqual(state,net.state());
  checkSupply(state);
  assert("network" in state);
  assert.equal(state.accounts[alice.address].balance,43*UNIT);
  assert.equal(state.accounts[bob.address].balance,7*UNIT);
  report={
    capturedAt:new Date().toISOString(),
    scope:'Four validator processes, one host, temporary loopback network',
    crypto:{tls:launch[0].transport,group:launch[0].group,cipher:launch[0].cipher,identities:'ML-DSA-65'},
    physicalLinks:launch.reduce((n,v)=>n+v.links.length,0)/2,
    topology:topology(),proposerAtStart:firstLeader,stoppedNextProposer:scheduled,
    fallbackProposer:fallback,missingBlocksFetchedViaPeer:pulled,
    partition:{split,blocked:true,healed:ready()},
    signedCommitVoteCounts:[first,second,third,fourth].map(b=>b.votes.length),
    peerCountersBeforeFullRestart:stats,
    restart:{height:state.height,tip:net.tip().hash,certificatesAndReplayVerified:true},
    balancesOTH:{sender:state.accounts[alice.address].balance/UNIT,recipient:state.accounts[bob.address].balance/UNIT},
    supplyOTH:state.supply/UNIT
  };
} finally {
  await net?.close();
  directory.remove();
}
console.log(JSON.stringify(report,null,2));
