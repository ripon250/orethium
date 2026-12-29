import {fixtureValue} from './fixture.mjs';
// Performance is measured over real RPC, signed blocks and durable SQLite commits.
// Each session has its own four encrypted validators and distinct temporary keys.
import {start} from '../server.mjs';
import {Orethium, generateFastWallet} from '../sdk/index.mjs';
import {verifySnapshot} from '../services/snapshot.mjs';
import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {mkdtempDisposableSync, readFileSync,writeFileSync} from 'node:fs';
import {cpus,tmpdir} from 'node:os';
import {join} from 'node:path';

const rounds=3;
const baseline=JSON.parse(readFileSync(new URL('../evidence/hybrid-benchmark.json',import.meta.url),'utf8'));
const median=(values:number[])=>[...values].sort((a,b)=>a-b)[Math.floor(values.length/2)];
const rate=(count: number,ms: number)=>Math.round(count*1e6/ms)/1000;
const elapsed=(begin: number)=>performance.now()-begin;
const makeTargets=(n: number)=>Array.from({length:n},()=>generateFastWallet().address);
const payees=makeTargets(4096);
assert.equal(new Set(payees).size,4096);
const cases=[
  {mode:'matched',batch:8,blocks:4,recipients:1},
  {mode:'pipeline',batch:24,blocks:6,recipients:1},
  {mode:'payout',batch:1,blocks:4,recipients:2048},
  {mode:'pinnedPayout',batch:2,blocks:4,recipients:2048}
];
async function trial({mode,batch,blocks,recipients}:{mode:string,batch:number,blocks:number,recipients:number}){
  const dir=mkdtempDisposableSync(join(tmpdir(),'oth-speed06-'));
  let app;
  try {
    app=await start({hybridValidators:4,dir:dir.path,port:0,password:randomBytes(24).toString('hex')});
    const rpc=new Orethium(app.url);
    const wallet=generateFastWallet(), genesis=(await rpc.block(0)).hash;
    await rpc.faucet(wallet.address);
    const count=batch*blocks;
    const transfers=Array.from({length:count},()=>({type:/** @type {const} */ ('transfer') as const,to:payees[0],amount:1000}));
    const pinned=mode==='pinnedPayout';
    const payout={type:'multiTransfer',payments:payees.slice(0,pinned?4096:2048).map(to=>({to,amount:1000})),memo:'Local payout'};
    const split=[];
    let previous=performance.now();
    const begin=previous;
    if(mode==='pipeline'){
      await rpc.streamTransfers(wallet,transfers,{batchSize:batch,onBlock(){
        const now=performance.now();split.push({receiptIntervalMs:now-previous});previous=now;
      }});
    }else if(pinned){
      for(let i=0;i<blocks;i++){
        await rpc.streamPayouts(wallet,payout.payments,{pin:genesis,memo:payout.memo});
        const now=performance.now();split.push({receiptIntervalMs:now-previous});previous=now;
      }
    }else{
      for(let i=0;i<blocks;i++){
        const before=performance.now();
        const signed=await rpc.prepare(wallet,...(mode==='payout'?[payout]:transfers.slice(i*batch,(i+1)*batch)));
        const ready=performance.now();
        await rpc.submit(signed);
        split.push({signAndReadMs:ready-before,submitToCommitMs:elapsed(ready),receiptIntervalMs:elapsed(before)});
      }
    }
    const elapsedMs=elapsed(begin);
    const snapshot=await rpc.request('snapshot');
    const proof=verifySnapshot(snapshot,genesis);
    assert.equal(proof.votes,4*(blocks+1));
    assert.equal(proof.transactions,count+1);
    const ids=new Set();
    let bodyBytes=0;
    for(const b of snapshot.blocks.slice(2)){
      assert.equal(b.votes.length,4);assert.equal(b.txs.length,batch);
      bodyBytes+=Buffer.byteLength(JSON.stringify(b));
      for(const vote of b.votes)assert.equal(Buffer.from(vote.signature,'base64')[0],4);
      for(const tx of b.txs){
        assert.equal(Buffer.from(tx.publicKey,'base64')[0],4);
        assert.equal(Buffer.from(tx.signature,'base64')[0],4);
        assert.equal(tx.nonce,ids.size+1);
        assert.equal(tx.action.type,pinned?'atomicPayout':mode==='pipeline'?'atomicTransfer':mode==='payout'?'multiTransfer':'transfer');
        if(pinned)assert.deepEqual(tx.action.payments,payout.payments.slice((ids.size%2)*2048,(ids.size%2+1)*2048));
        ids.add(tx.id);
      }
    }
    assert.equal(ids.size,count);
    const acc=snapshot.state.accounts[wallet.address];
    assert.equal(fixtureValue(acc).nonce,count);assert.equal(fixtureValue(acc).balance,1000e6-count*recipients*1000);
    for(const address of payees.slice(0,pinned?4096:recipients))
      assert.equal(fixtureValue(snapshot.state.accounts[address]).balance,(pinned?blocks:count)*1000);
    const status=await rpc.status();
    assert.ok(status.validators.every(v=>v.height===blocks+1&&v.online&&v.links.length===3));
    return {elapsedMs,tps:rate(count,elapsedMs),creditsPerSecond:rate(count*recipients,elapsedMs),bodyBytes,split};
  } finally {await app?.close();dir.remove()}
}
const reports:Record<string,typeof cases[number] & {transactions:number;credits:number;medianTPS:number;medianCreditsPerSecond:number;p95ReceiptIntervalMs:number;runs:Awaited<ReturnType<typeof trial>>[]}>={};
for(const scenario of cases){
  const runs=[];
  for(let i=0;i<rounds;i++)runs.push(await trial(scenario));
  const times=runs.flatMap(run=>run.split.map(s=>s.receiptIntervalMs)).sort((a,b)=>a-b);
  reports[scenario.mode]={...scenario,transactions:scenario.blocks*scenario.batch,
    credits:scenario.blocks*scenario.batch*scenario.recipients,
    medianTPS:median(runs.map(x=>x.tps)),medianCreditsPerSecond:median(runs.map(x=>x.creditsPerSecond)),
    p95ReceiptIntervalMs:times[Math.ceil(times.length*.95)-1],runs};
}
const report={version:'0.11.0',capturedAt:new Date().toISOString(),node:process.version,
  cpu:cpus()[0].model.trim(),logicalCores:cpus().length,signingThreads:process.env.UV_THREADPOOL_SIZE||'Node default',
  rounds,physicalHosts:1,validators:4,suite:4,keyBytes:2001,signatureBytes:38974,verified:true,
  scope:'First wallet read through last HTTP commit, including signing. Streams include certified archive checks and settle all recipients at the final part. Excludes network creation, faucet, recipient key generation and final replay. Each payout instruction is one transaction. Votes excluded.',
  baselineTPS:baseline.transactionsPerSecond, ...reports};
const json=JSON.stringify(report,null,2)+'\n';
if(process.argv.includes('--save'))writeFileSync(new URL('../evidence/performance11.json',import.meta.url),json);
console.log(json);
