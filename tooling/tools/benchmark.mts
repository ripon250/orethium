// Isolated synthetic payment benchmark. No HTTP calls or preview data access.
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir,cpus,totalmem,release,platform} from 'node:os';
import {performance} from 'node:perf_hooks';
import {basename,dirname,join,resolve} from 'node:path';
import {parseArgs} from 'node:util';
import assert from 'node:assert/strict';
import {openMesh} from '../network/mesh.mjs';
import {committee,verifyCertificate} from '../network/protocol.mjs';
import {generateWallet,createDevGenesis,signTx,signBatch,SUPPLY,UNIT,checkSupply} from '../ledger/index.mjs';

const {values} = parseArgs({options:{
  pipeline:{type:'boolean',default:false},
  batches:{type:'string',default:'24'},
  size:{type:'string',default:'32'}
}});
const batches = Number(values.batches);
const size = Number(values.size);
assert(Number.isInteger(batches) && batches>=1 && batches<=200,'--batches must be 1 to 200');
assert(Number.isInteger(size) && size>=4 && size<=256 && size%4===0,'--size must be 4 to 256, a multiple of 4');
assert(batches*size<=8192,'Limit this local benchmark to 8192 measured transfers');
const round = (n: number) => Math.round(n*1000)/1000;
function timing(series:number[]) {
  const sorted = [...series].sort((a,b)=>a-b);
  const total = series.reduce((sum,value)=>sum+value,0);
  return {
    total:round(total),mean:round(total/series.length),
    median:round(sorted[Math.ceil(series.length*.5)-1]),p95:round(sorted[Math.ceil(series.length*.95)-1]),
    max:round(sorted[sorted.length-1])
  };
}

async function run(dir: string) {
  const treasury = generateWallet();
  const wallets = Array.from({length:4},()=>generateWallet());
  const network = await openMesh({dir,genesis:keys=>createDevGenesis(treasury.address,keys)});
  try {
    const genesis = network.genesis();
    assert('network' in genesis && 'validatorKeys' in genesis);
    const binding = genesis.network;
    assert(typeof binding==='string');
    assert.match(binding,/^[a-f0-9]{64}$/);
    assert.deepEqual(genesis.validatorKeys,network.publicKeys());
    const keys = committee(network.publicKeys());
    const validators = network.status();
    assert.equal(new Set(validators.map(v=>v.pid)).size,4);
    assert.equal(new Set(validators.map(v=>v.port)).size,4);
    assert(validators.every(v=>v.group==='X25519MLKEM768' && v.transport==='TLSv1.3' && v.links.length===3));
    assert.equal(new Set(wallets.map(w=>w.address)).size,4);
    const grant = 100_000 * UNIT;
    const funded = await network.propose(wallets.map((w,i)=>signTx(treasury,i+1,{
      type:'transfer',amount:grant,to:w.address,network:binding
    })));
    verifyCertificate(keys,funded);
    const nonces = [0,0,0,0];
    const build = () => signBatch(Array.from({length:size},(_,i)=>{
      const sender = i%4;
      return {wallet:wallets[sender],nonce:++nonces[sender],action:{
        type:'transfer',amount:UNIT,to:wallets[(sender+1)%4].address,network:binding
      }};
    }));
    // Warm all four independent ML-DSA keys and replicated journal paths.
    const warm = await network.propose(await build());
    verifyCertificate(keys,warm);
    const signing=[],commit=[],total=[];
    const began = performance.now();
    // Pipelining overlaps wallet preparation with consensus for the preceding block.
    // Every signature and every final commit remains inside the measured interval.
    const prepare = async () => {
      const start = performance.now();
      const transactions = await build();
      return {transactions,start,signed:performance.now()};
    };
    let next=prepare();
    for (let i=0;i<batches;i++) {
      const {transactions,start,signed}=await next;
      const sent=performance.now();
      const block=network.propose(transactions);
      if(values.pipeline && i+1<batches) next=prepare();
      await block;
      const end=performance.now();
      signing.push(signed-start);
      commit.push(end-sent);
      total.push(end-start);
      if(!values.pipeline && i+1<batches)next=prepare();
    }
    const elapsed = performance.now()-began;
    const ledger = network.state();
    assert.equal(ledger.supply,SUPPLY);
    assert.equal(ledger.accounts[treasury.address].balance,genesis.accounts[treasury.address].balance-4*grant);
    assert.equal(checkSupply(ledger),true);
    wallets.forEach((w,i)=>{
      assert.equal(ledger.accounts[w.address].balance,grant);
      assert.equal(ledger.accounts[w.address].nonce,nonces[i]);
    });
    const blocks = network.blocks().slice(warm.height+1);
    assert.equal(blocks.length,batches);
    const peers=network.status();
    assert(peers.every(v=>v.online && v.height===batches+2 && v.links.length===3));
    assert.equal(peers.reduce((n,v)=>n+v.traffic.forwarded,0),size>=128 ? 1 : batches+2);
    assert.equal(peers.reduce((n,v)=>n+v.traffic.commits,0),3*(batches+2));
    const proposals=[0,0,0,0];
    const ids = new Set();
    for (const block of blocks) {
      assert.equal(block.txs.length,size);
      assert.equal(block.votes.length,4);
      verifyCertificate(keys,block);
      proposals[block.votes[0].id-1]++;
      block.txs.forEach((tx:{action:{network?:string};id:string})=>{assert.equal(tx.action.network,binding);ids.add(tx.id);});
    }
    if (batches>=4) assert(proposals.every(n=>n>0));
    assert.equal(ids.size,batches*size);
    const commitMs = commit.reduce((sum,ms)=>sum+ms,0);
    return {
      capturedAt:new Date().toISOString(),
      environment:{platform:platform()+' '+release(),node:process.version,cpu:cpus()[0].model,
        logicalCores:cpus().length,memoryGiB:round(totalmem()/1024**3)},
      workload:{mode:'Single host, direct TLS validator mesh, one batch in flight, concurrent ML-DSA-65 signing, 4-wallet ring transfers',
        pipeline:values.pipeline,ingress:size>=128?'Current proposer':'Follower relay',
        validators:4,quorum:3,signers:4,batches,paymentsPerBatch:size,excludedWarmupTransfers:4+size,
        excludes:'Process startup, key generation, TLS setup, warm-up, HTTP, UI, wide-area transport, post-run assertions'},
      mesh:{links:peers.reduce((total,v)=>total+v.links.length,0)/2,
        protocol:peers[0].transport,group:peers[0].group,cipher:peers[0].cipher,
        measuredBlocksByProposer:proposals,epochLength:ledger.economy.epochLength,epochsCompleted:ledger.economy.epoch},
      measurements:{
        finalizedDistinctPayments:ids.size,elapsedMs:round(elapsed),
        endToEndTps:round(ids.size*1000/elapsed),commitOnlyTps:round(ids.size*1000/commitMs),
        batchLatencyMs:{signing:timing(signing),quorumCommit:timing(commit),signingThroughCommit:timing(total)}
      },
      verified:{allFourValidatorsAtTip:true,fourValidVotesPerMeasuredBlock:true,
        networkBinding:true,ingressPolicyChecked:true,directCommitDelivery:true,
        supplyOth:ledger.supply/UNIT,allBalancesAndNoncesMatch:true,allMeasuredTransactionIdsUnique:true}
    };
  } finally {
    await network.close();
  }
}

const root = resolve(process.env.OTH_TEST_TMP || tmpdir());
const dir = mkdtempSync(join(root,'oth-benchmark-'));
let report;
try { report = await run(dir); }
finally {
  assert.equal(dirname(resolve(dir)),root);
  assert.match(basename(dir),/^oth-benchmark-[a-zA-Z0-9]+$/);
  rmSync(dir,{recursive:true,maxRetries:5});
}
console.log(JSON.stringify(report,null,2));
