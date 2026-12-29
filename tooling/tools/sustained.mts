import {fixtureValue} from './fixture.mjs';
// One minute or more of independent HTTP transfers. Replay each block separately
// after the timed interval to bound the memory needed by the verifier.
import {start} from '../server.mjs';
import {Orethium,generateFastWallet} from '../sdk/index.mjs';
import {committee,execute,verifyCertificate,genesisBlock,stateRoot} from '../network/protocol.mjs';
import {applyBlock,createDevGenesis,checkSupply} from '../ledger/index.mjs';
import {mkdtempDisposableSync,writeFileSync} from 'node:fs';
import {randomBytes} from 'node:crypto';
import {tmpdir,cpus} from 'node:os';
import {join} from 'node:path';
import {fork} from 'node:child_process';
import {once} from 'node:events';
import assert from 'node:assert/strict';

// Model the real SDK and RPC service running as separate processes without
// sharing the client's native signing queue with the read-only projection.
if (process.argv[2]==='--temporary-server' && process.send) {
  using home=mkdtempDisposableSync(join(tmpdir(),'oth-test-rpc-'));
  const disconnected=once(process,'disconnect');
  const service=await start({dir:home.path,port:0,hybridValidators:4,password:randomBytes(32).toString('hex')});
  try {
    if(process.connected)process.send({url:service.url});
    await disconnected;
  } finally {await service.close();}
} else await measure();

async function spawnServer(){
  const env:NodeJS.ProcessEnv={UV_THREADPOOL_SIZE:'3'};
  for(const name of ['PATH','SystemRoot','TEMP','TMP','TMPDIR','HOME','USERPROFILE','LOCALAPPDATA']){
    if(process.env[name])env[name]=process.env[name];
  }
  const child=fork(new URL(import.meta.url),['--temporary-server'],{execArgv:[],env,windowsHide:true});
  const exit=once(child,'exit');
  async function close(){
    if(child.connected)child.disconnect();
    const [code]=await exit;
    assert.equal(code,0,'Disposable server stopped unexpectedly');
  }
  try {
    const [{url}]=await Promise.race([
      once(child,'message',{signal:AbortSignal.timeout(30000)}),
      exit.then(()=>{throw Error('Temporary RPC server exited during startup')}),
    ]);
    return {url,close};
  } catch(error){await close();throw error;}
}

async function measure(){
const dir=mkdtempDisposableSync(join(tmpdir(),'oth-duration-'));
const targets=Array.from({length:256},()=>generateFastWallet().address);
assert.equal(new Set(targets).size,256);
const dedicated=process.argv.includes('--dedicated');
let app;
try {
  app=dedicated?await spawnServer():await start({dir:dir.path,port:0,hybridValidators:4,password:randomBytes(32).toString('hex')});
  const rpc=new Orethium(app.url), sender=generateFastWallet();
  const {keys,genesis}=await rpc.request('snapshot');
  const trusted=committee(keys);
  assert.deepEqual(genesis,createDevGenesis(genesis.treasury,keys));
  assert.ok(keys.every(k=>Buffer.from(k,'base64')[0]===4));
  let parent:import('../../backend/network/protocol.mjs').Block=genesisBlock(genesis,keys);
  assert.deepEqual(parent,await rpc.block(0));
  await rpc.faucet(sender.address);
  const wide=dedicated||process.argv.includes('--wide');
  const batchSize=wide?48:process.argv.includes('--large')?40:24,amount=1000,hashes:string[]=[],intervals:number[]=[];
  const blocksPerStream=wide?32:8;
  let previous=performance.now(),n=0;
  const begin=previous;
  do {
    const group=Array.from({length:batchSize*blocksPerStream},(_,i)=>({
      type:/** @type {const} */ ('transfer') as const,to:targets[(n+i)%targets.length],amount
    }));
    await rpc.streamTransfers(sender,group,{batchSize,onBlock(b){
      const now=performance.now();
      intervals.push(now-previous);
      hashes.push(b.hash);
      previous=now;
      n+=b.txs.length;
    }});
  }while(performance.now()-begin<60000);
  const elapsedMs=performance.now()-begin;
  const status=await rpc.status();
  assert.equal(status.height,1+hashes.length);
  assert.ok(status.validators.every(v=>v.online&&v.height===status.height&&v.links.length===3));
  const compactDrafts=status.validators.reduce((sum,v)=>sum+v.traffic.compactDrafts,0);
  const compactBytes=status.validators.reduce((sum,v)=>sum+v.traffic.compactBytes,0);
  assert.equal(compactDrafts,3*hashes.length);
  let state=genesis,payments=0,votes=0,bytes=0,jsonDraftBytes=0;
  const ids=new Set();
  for(let h=1;h<=status.height;h++){
    const b=await rpc.block(h);
    verifyCertificate(trusted,b);
    assert.equal(b.votes.length,4);
    state=execute(parent,state,b,applyBlock);
    parent=b;
    if(h===1)continue;
    assert.equal(b.hash,hashes[h-2]);
    assert.equal(b.txs.length,batchSize);
    bytes+=Buffer.byteLength(JSON.stringify(b));
    jsonDraftBytes+=3*Buffer.byteLength(JSON.stringify({txs:b.txs,timestamp:b.timestamp,prevHash:b.prevHash}));
    votes+=b.votes.length;
    for(const tx of b.txs){
      assert.equal(tx.from,sender.address);
      assert.equal(Buffer.from(tx.signature,'base64')[0],4);
      assert.equal(tx.action.to,targets[payments%targets.length]);
      assert.equal(tx.action.amount,amount);
      assert.equal(tx.nonce,++payments);
      ids.add(tx.id);
    }
  }
  assert.equal(status.tip,parent.hash);
  assert.equal(stateRoot(state),parent.stateRoot);
  checkSupply(state);
  assert.equal(payments,n);
  assert.equal(ids.size,n);
  assert.equal(fixtureValue(state.accounts[sender.address]).balance,1e9-n*amount);
  for(const [i,a] of targets.entries())assert.equal(fixtureValue(state.accounts[a]).balance,Math.ceil((n-i)/targets.length)*amount);
  intervals.sort((a,b)=>a-b);
  assert(compactBytes>0&&compactBytes<jsonDraftBytes);
  const json=JSON.stringify({version:'0.11.0',capturedAt:new Date().toISOString(),cpu:cpus()[0].model.trim(),
    node:process.version,signingThreads:process.env.UV_THREADPOOL_SIZE||'Node default',
    dedicatedRPC:dedicated,rpcThreads:dedicated?'3':process.env.UV_THREADPOOL_SIZE||'Node default',
    scope:'One sender, 256 rotating recipients, four local validators. Includes signing, HTTP and commit. Excludes setup, faucet and final replay. Draft sizes count proposal payloads to three peers before framing and TLS.',
    suite:4,physicalHosts:1,validators:4,batchSize,blocksPerStream,blocks:hashes.length,payments,votes,elapsedMs,
    tps:payments*1000/elapsedMs,p95ReceiptIntervalMs:intervals[Math.ceil(.95*intervals.length)-1],
    blockJsonBytes:bytes,compactDrafts,compactBytes,jsonDraftBytes,verified:true},null,2)+'\n';
  const target=dedicated?'sustained11-dedicated':wide?'sustained11':batchSize===40?'sustained11-40':'sustained11-24';
  if(process.argv.includes('--save'))writeFileSync(new URL('../evidence/'+target+'.json',import.meta.url),json);
  console.log(json);
}finally{await app?.close();dir.remove()}
}
