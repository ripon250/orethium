import {fixtureValue} from './fixture.mjs';
// A disposable, local-only founder shutdown exercise. No keys are exported.
import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {mkdtempDisposableSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {runCommitteePilot} from './committee-pilot.mjs';
import {startGateway} from './gateway.mjs';
import {startMirror,openMirror} from '../services/mirror.mjs';
import {Orethium,generateFastWallet,signTx,UNIT} from '../sdk/index.mjs';
import {initialize,coordinator} from '../pool/coordinator.mjs';
import {solve,workerClient} from '../pool/worker.mjs';
import {serve} from '../pool/http.mjs';
import {verifyTip} from '../client/browser.js';

async function poolCheck(dir: string,node:Orethium){
  const pass=randomBytes(32).toString('hex');
  await initialize(dir,node,pass);
  const pool=coordinator(dir,node);
  let service;
  try{
    const miner=generateFastWallet().address;
    service=await serve(pool,0);
    const worker=workerClient(pool.enroll('worker1',miner),service.url);
    let attempts=0;
    while(++attempts<=128){
      const job=await worker.job();
      const result=await worker.submit(await solve(job));
      if(result.solution===null)continue;
      const claim=(await pool.settle(job.round,pass)).latest;
      assert.equal(fixtureValue(claim).phase,'claimed');
      assert(fixtureValue(claim).actualReward>0);
      const paid=(await pool.settle(job.round,pass,fixtureValue(claim).approval)).latest;
      const balance=(await node.account(miner)).balance;
      assert.equal(fixtureValue(paid).phase,'paid');
      assert.equal(balance,fixtureValue(claim).actualReward);
      return {attempts,rewardMicroOTH:balance,verified:true};
    }
    throw Error('No accepted solution within the local test budget');
  }finally{await service?.close();pool.close()}
}

async function exercise({origins,planPin,genesisHash:pin,network,wallet,converge}:import("./committee-pilot.mjs").OfflineContext){
  using temp=mkdtempDisposableSync(join(tmpdir(),'oth-continuity-'));
  const dir=temp.path,config={origins,planPin,pin,profile:'testnet',dir,port:0};
  let gateway,mirror,clone;
  try{
    gateway=await startGateway(config);
    const node=new Orethium(gateway.url);
    const info=await node.status();
    assert.equal(info.profile,'testnet');
    assert.equal(info.quorum,5);
    assert(fixtureValue(info.sourceIndex)>0);
    assert.equal(info.network,network);
    assert.equal((await node.request<{ready:boolean}[]>('providers'))[0].ready,false);
    await assert.rejects(node.faucet(wallet.address));
    const sources=origins.map(origin=>({origin,planPin}));
    mirror=await startMirror({dir:join(dir,'archive'),pin,sources,mode:'archive',port:0});
    const group=Array.from({length:8},()=>generateFastWallet());
    const fund=signTx(wallet,1,{type:'multiTransfer',network,payments:group.map(w=>({to:w.address,amount:UNIT}))});
    await assert.rejects(node.submit([{...fund,action:{...fund.action,network:'0'.repeat(64)}}]));
    await node.submit([fund]);
    const targets=group.map(()=>generateFastWallet().address);
    const payments=group.map((w,i)=>signTx(w,1,{type:'transfer',network,to:targets[i],amount:123}));
    const receipts=await Promise.all(payments.map(t=>node.submit([t])));
    for(const [i,tx] of payments.entries()){
      assert.equal((await node.account(targets[i])).balance,123);
      assert.equal((await node.receipt(tx.id)).blockHash,receipts[i].hash);
    }
    const batched=new Set(receipts.map(r=>r.hash)).size;
    assert(batched<payments.length);
    const payouts=Array.from({length:64},()=>({to:generateFastWallet().address,amount:1000}));
    const tx=signTx(wallet,2,{type:'multiTransfer',network,payments:payouts});
    const b=await node.submit([tx]);
    const check=verifyTip(await node.request('committee'),await node.block(b.height),pin,b.hash);
    assert(check.hybrid&&check.votes>=5);
    assert.equal((await node.credits(b.height,{limit:100})).items.length,64);
    await assert.rejects(node.submit([tx]));
    const pool=await poolCheck(join(dir,'pool'),node);
    const tip=await node.status();
    await converge(tip.height);
    await mirror.sync();
    assert.equal(mirror.tipHash(),tip.tip);
    for(const p of payouts)assert.equal(mirror.account(p.to).balance,p.amount);
    assert.equal((await fetch(mirror.url+'/explorer')).status,200);
    const saved=mirror.snapshot();
    clone=await openMirror({dir:join(dir,'clone'),pin,mode:'full',sources:[]});
    clone.importSnapshot(saved);
    assert.equal(clone.tipHash(),tip.tip);
    assert.deepEqual(clone.state(),mirror.state());
    await gateway.close();gateway=null;
    const fresh=await startGateway({...config,origins:origins.slice(1).reverse()});
    gateway=fresh;
    assert.equal(fresh.status().tip,tip.tip);
    assert.equal((await new Orethium(fresh.url).account(wallet.address)).nonce,2);
    return {providers:origins.length,founderOffline:true,activeReadSource:fixtureValue(tip.sourceIndex)+1,
      activeWriteSource:fixtureValue(fixtureValue(tip.dispatch).lastWriter)+1,wrongNetworkRejected:true,duplicateRejected:true,
      independentTransfers:payments.length,transferBlocks:batched,batchRecipients:payouts.length,
      walletHybridChecks:check.signatures,pool,mirrorReplayed:true,snapshotRestored:true,restartedWithoutFounder:true};
  }finally{await clone?.close();await mirror?.close();await gateway?.close()}
}
export const continuity=()=>runCommitteePilot({onFounderOffline:exercise});
if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href)
  console.log(JSON.stringify(await continuity(),null,2));
