import {fixtureValue} from '../tools/fixture.mjs';
// Disposable independent-server drill. The client sees the same public
// committee, HTTP receipts and blocks as any other loopback client.
import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {copyFileSync,existsSync,readFileSync,readdirSync,writeFileSync} from 'node:fs';
import {cpus,platform,release,totalmem} from 'node:os';
import {join} from 'node:path';
import {performance} from 'node:perf_hooks';
import {setTimeout as delay} from 'node:timers/promises';
import {applyBlock,checkSupply,createDevGenesis,generateEnvelopeWallet,generateWallet,keyVersion,signBatch,signTx,UNIT} from '../ledger/index.mjs';
import {FAST,signatureSize} from '../ledger/envelope.mjs';
import {committee,execute,genesisBlock,ids,verifyCertificate} from './protocol.mjs';
import {standaloneDrill} from './server-drill.mjs';

const options=process.argv.slice(2);
const handoff=options.length===1 && options[0]==='--handoff';
const privateMode=handoff || (options.length===1 && options[0]==='--private-rehearsal');
assert(privateMode || !options.length,'Use --private-rehearsal, --handoff or no arguments');
const {peers,base,source,host,expectedScope,assertDual,command,start,stop,query,converge,enroll,close}=standaloneDrill({privateMode});
const read=(path: string)=>JSON.parse(readFileSync(path,'utf8'));
const round=(n: number)=>Math.round(n*1000)/1000;
const suiteName='ML-DSA-65 + SLH-DSA-SHA2-192f';
const wallet=()=>generateEnvelopeWallet(FAST);

// Stop the old signers at a certified epoch boundary. Every command below
// runs in a distinct process against exactly one private home or public data.
async function rollover(config:{pin:string,genesis:string,network:string},oldBlock:{height:number,hash:string},senders:ReturnType<typeof wallet>[],shops:ReturnType<typeof wallet>[],state:import('../backend/records.mjs').DevState) {
  const {startOperatorReader}=await import('./operator-reader.mjs');
  const {replayArchive}=await import('./operator-handoff.mjs');
  const output=(name: string)=>join(base,name+'.json');
  const exported=output('checkpoint');
  const old=peers.map(p=>({...p}));
  const height=oldBlock.height;
  await command(['snapshot',old[0].dir,exported],null,/Stop the operator/);
  await Promise.all(peers.map(stop));
  const envelope=await command(['snapshot',old[0].dir,exported]);
  assert.equal(envelope.hash,oldBlock.hash);
  assert.equal(envelope.pin,config.pin);
  await command(['audit',exported,'0'.repeat(64)],null,/configuration pin/i);
  assert.deepEqual(await command(['audit',exported,config.pin]),envelope);
  for (const p of peers) {
    p.dir=join(base,'next-'+p.id);
    p.password=randomBytes(32).toString('base64url');
  }
  await Promise.all(peers.map(p=>command(['init-private',p.dir,String(p.id),host,String(p.port),String(p.apiPort)],p.password)));
  const publicCopies=(name: string)=>peers.map(p=>{
    const copy=output(name+p.id);
    copyFileSync(join(p.dir,name+'.json'),copy);
    return copy;
  });
  const proposal=output('next');
  const cards=publicCopies('enrollment');
  const plan=await command(['successor',exported,config.pin,proposal,...cards]);
  assert.equal(new Set([...plan.incoming,...plan.identities]).size,8);
  await Promise.all(peers.map(p=>{
    p.pin=plan.successor;
    return command(['approve',p.dir,proposal,fixtureValue(p.pin)],p.password);
  }));
  const approvals=publicCopies('approval');
  await command(['install',peers[0].dir,...approvals],null,/certified adoption/);
  const retirement=old.map(p=>output('retirement'+p.id));
  const retireArgs=(p:typeof peers[number],path: string)=>['retire',p.dir,proposal,plan.successor,path,...approvals];
  await command(retireArgs(old[0],retirement[0]),peers[0].password,/Incorrect passphrase/);
  await Promise.all(old.map((p,i)=>command(retireArgs(p,retirement[i]),p.password)));
  await command(['serve-private',old[0].dir,config.pin],old[0].password,/Retired operator/);
  const repeat=await command(retireArgs(old[0],output('repeat')),old[0].password);
  assert.equal(repeat.target,read(retirement[0]).target);
  const adopt=(p:typeof peers[number],votes: string[])=>['adopt',p.dir,exported,...approvals,...votes];
  await command(adopt(peers[0],[retirement[0],retirement[0],retirement[1]]),null,/Duplicate/);
  for (const index of [1,3310]) {
    const item=read(retirement[2]),raw=Buffer.from(item.signature,'base64');
    raw[index]^=1;
    item.signature=raw.toString('base64');
    const bad=output('changed'+index);
    writeFileSync(bad,JSON.stringify(item),{flag:'wx'});
    await command(adopt(peers[0],[retirement[0],retirement[1],bad]),null,/Invalid hybrid retirement/);
  }
  await Promise.all(peers.map(async (p,i)=>{
    const result=await command(adopt(p,retirement.filter((_,j)=>j!==i)));
    assert.equal(result.height,height);
    assert.equal(result.hash,oldBlock.hash);
    assert.equal(result.sequence,1);
  }));
  await Promise.all(peers.map(start));
  const current=await converge(height);
  assert(current.every(p=>p.hash===oldBlock.hash && p.network===config.network && p.generation===1 &&
    p.identity===plan.incoming[p.id-1] && p.validatorSuite===FAST && p.scopedFiles));
  const source=peers[0],cfg={apiPort:source.apiPort,planPin:source.pin,pin:config.genesis,port:0,pollMs:60000};
  await assert.rejects(startOperatorReader({...cfg,planPin:config.pin}),/Operator pin/);
  const reader=await startOperatorReader(cfg);
  let delivered=0,rounds=0,tip=oldBlock.hash;
  const send=()=>signTx(senders[0],state.accounts[senders[0].address].nonce+delivered+1,
    {type:'transfer',network:config.network,to:shops[0].address,amount:1});
  const pay=async (from:typeof peers[number],tx:object)=>{
    const receipt=await query(from,'/submit',[tx]);
    delivered++;
    assert.equal(receipt.height,height+delivered);
    tip=receipt.hash;
  };
  const began=performance.now();
  const seconds=Number(process.env.OTH_SOAK_SECONDS??0);
  assert(Number.isInteger(seconds)&&seconds>=0&&seconds<=86400,'Use OTH_SOAK_SECONDS between 0 and 86400');
  let caughtUp=0;
  try {
    do {
      const order=ids.map((_,i)=>peers[(i+rounds)%4]);
      const [a,b,c,d]=order;
      await Promise.all([stop(a),stop(b)]);
      for(let i=0;i<100;i++){
        if((await query(c,'/status')).links.length===1)break;
        await delay(50);
      }
      assert.equal((await query(c,'/status')).ready,false);
      const tx=send();
      await assert.rejects(query(c,'/submit',[tx]),/No quorum/);
      assert.equal((await query(c,'/status')).hash,tip);
      await start(a);
      await converge(height+delivered);
      await pay(d,tx);
      await converge(height+delivered);
      await pay(c,send());
      await converge(height+delivered);
      await start(b);
      const reconciled=await converge(height+delivered);
      assert.equal(reconciled[b.id-1].traffic.pulled,2);
      caughtUp+=2;
      await pay(b,send());
      await converge(height+delivered);
      // A background poll may have been in progress during the restart.
      try {await reader.sync();} catch {await reader.sync();}
      if(reader.status().tip!==tip) await reader.sync();
      assert.equal(reader.status().tip,tip);
      rounds++;
      // Keep the repeated-outage drill within the local replay bound.
    } while(performance.now()-began<seconds*1000 && rounds<200);
    for(const h of [height,height+delivered]){
      const block=await query(source,'/block/'+h);
      const receipt=await fetch(reader.url+'/api/transaction/'+block.txs[0].id).then(r=>r.json());
      assert.equal(receipt.verified,true);
      const credits=await fetch(reader.url+'/api/credits/'+h).then(r=>r.json());
      assert.equal(credits.blockHash,block.hash);
    }
  } finally {await reader.close();}
  const elapsed=performance.now()-began;
  await Promise.all(peers.map(stop));
  const finalFile=output('rotated');
  const final=await command(['snapshot',source.dir,finalFile]);
  assert.equal(final.sequence,1);
  assert.equal(final.genesis,config.genesis);
  assert.equal(final.height,height+delivered);
  assert.equal(final.hash,tip);
  const snapshot=read(finalFile);
  const replayed=replayArchive(snapshot,source.pin);
  assert.equal(replayed.state.accounts[shops[0].address].balance,state.accounts[shops[0].address].balance+delivered);
  assert.equal(replayed.state.accounts[senders[0].address].nonce,state.accounts[senders[0].address].nonce+delivered);
  assert.equal(replayed.state.issued,state.issued);
  assert.deepEqual(replayed.state.validatorKeys,read(proposal).members.map((m:{publicKey:string})=>m.publicKey));
  assert.deepEqual(replayed.state.pastCommittees,[{lastHeight:height,keys:state.validatorKeys}]);
  assert.deepEqual(replayed.state.economy.validators.map((v: {address:string})=>v.address),state.economy.validators.map((v: {address:string})=>v.address));
  const voters=committee(state.validatorKeys);
  assert.throws(()=>verifyCertificate(voters,snapshot.blocks[height]),/Invalid hybrid/);
  assert.throws(()=>verifyCertificate(replayed.keys,oldBlock),/Invalid hybrid/);
  assert(checkSupply(replayed.state));
  return {
    height,originalPin:config.pin,successorPin:source.pin,originalGenesisPreserved:true,originalNetworkPreserved:true,
    outgoingRetired:4,retiredRestartBlocked:true,admitted:4,approvals:4,retirementVotesRequired:3,
    distinctIdentityAndKEM:true,quorum:3,identities:final.identities,hybridSignaturesRequired:true,
    duplicateVoteRejected:true,eachRetirementComponentRequired:true,unapprovedPinRejected:true,
    replayAndSupply:true,balancesAndNonces:true,bondBeneficiariesPreserved:true,
    staleSignaturesRejected:true,readerRecheckedPreAndPostRotationReceipts:true,
    afterActivation:{elapsedSeconds:round(elapsed/1000),rounds,doubleFailuresBlocked:rounds,
      blocksRecovered:caughtUp,payments:delivered,finalHeight:final.height,tip}
  };
}

async function experiment() {
  const treasury=wallet();
  const config=await enroll(treasury.address);
  assert(!existsSync(config.exchange));
  assert.equal(readdirSync(base).length,4);
  await Promise.all(peers.map(start));
  const initial=await converge(0);
  assert.equal(new Set(peers.map(p=>fixtureValue(p.job).child.pid)).size,4);
  assert.equal(new Set(initial.map(p=>p.identity)).size,4);
  for (const p of peers) {
    const view=initial[p.id-1];
    assert.equal(view.pin,config.pin);
    assert.equal(view.network,config.network);
    assert.equal(view.scopedFiles,true);
    assert.equal(view.validatorSuite,FAST);
    assert.equal(view.scope,expectedScope);
    assert.equal(view.peerHost,host);
    assert.equal(view.apiHost,host);
    assert.equal(view.qkd.required,false);
    assert.deepEqual(view.links,ids.filter(id=>id!==p.id));
    assert.equal((await query(p,'/health')).ready,true);
  }
  const forbidden=await fetch(peers[0].url+'/status',{headers:{Origin:'https://example.invalid'}});
  await forbidden.text();
  assert.equal(forbidden.status,403);
  const {keys,genesis,validatorSuite}=await query(peers[0],'/committee');
  assert.equal(validatorSuite,FAST);
  const voters=committee(keys);
  assert(voters.every((voter:{tag:number})=>voter.tag===FAST));
  assert.deepEqual(genesis,createDevGenesis(treasury.address,keys));
  const network=genesis.network;
  const senders=ids.map(wallet),shops=ids.map(wallet);
  const action=(to:{address:string},amount: number)=>({type:'transfer',network,to:to.address,amount:amount*UNIT});
  const submit=(peer:typeof peers[number],txs:object[])=>query(peer,'/submit',txs);
  const funding=await signBatch(senders.map((wallet,i)=>({
    wallet:treasury,nonce:i+1,action:action(wallet,10000)
  })));
  await assert.rejects(submit(peers[0],[{...funding[0],action:{...funding[0].action,network:'0'.repeat(64)}}]),
    /Incorrect transaction network/);
  const altered=structuredClone(funding[0]);
  assert(typeof altered.action.amount==='number');
  altered.action.amount--;
  await assert.rejects(submit(peers[1],[altered]),/signature|transaction id/i);
  const legacy=signTx(generateWallet(),1,action(shops[0],1));
  await assert.rejects(submit(peers[0],[legacy]),/dual-signature wallet/);
  for (const index of [1,3310]){
    const invalid=structuredClone(funding[0]);
    const signature=Buffer.from(invalid.signature,'base64');
    signature[index]^=1;
    invalid.signature=signature.toString('base64');
    await assert.rejects(submit(peers[1],[invalid]),/signature/i);
  }
  await submit(peers[1],funding);
  const first=await converge(1);
  const stoppedLeader=first[0].nextLeader;
  const failed=peers[stoppedLeader-1];
  await stop(failed);
  const reduced=await converge(1);
  const fallbackLeader=reduced[0].nextLeader;
  assert.notEqual(fallbackLeader,stoppedLeader);
  const nonces=ids.map(()=>0),spent=ids.map(()=>0);
  const transfer=(i: number,n: number)=>{
    spent[i]+=n;
    return {wallet:senders[i],nonce:++nonces[i],action:action(shops[i],n)};
  };
  const firstSale=transfer(0,7);
  const sale=signTx(firstSale.wallet,firstSale.nonce,firstSale.action);
  await submit(peers[reduced[0].id-1],[sale]);
  await converge(2);
  const outage=await query(peers[fallbackLeader-1],'/block/2');
  assert.equal(outage.votes.length,3);
  assert.equal(outage.votes[0].id,fallbackLeader);
  assert(outage.votes.every((v: {id:number})=>v.id!==stoppedLeader));
  await start(failed);
  const healed=await converge(2);
  const returned=healed[stoppedLeader-1];
  assert.equal(returned.identity,first[stoppedLeader-1].identity);
  assert.equal(returned.traffic.pulled,1);
  const batches=6,paymentsPerBatch=16,warmupBatches=2;
  const build=()=>signBatch(Array.from({length:paymentsPerBatch},(_,i)=>transfer(i%4,1+i%3)));
  for (const peer of peers.slice(0,warmupBatches)) await submit(peer,await build());
  const warmHeight=2+warmupBatches;
  await converge(warmHeight);
  const total=[],signing:number[]=[],commit:number[]=[],receipts=[];
  const began=performance.now();
  for(let batch=0;batch<batches;batch++) {
    const at=performance.now();
    const payments=await build();
    const signed=performance.now();
    const receipt=await submit(peers[batch%4],payments);
    const end=performance.now();
    receipts.push(receipt);
    total.push(end-at);
    signing.push(signed-at);
    commit.push(end-signed);
  }
  const elapsed=performance.now()-began;
  const final=await converge(warmHeight+batches);
  const measuredIds=new Set(),proposers=[0,0,0,0];
  let maximumRequestBytes=0,verifiedVotes=0,verifiedPayments=0;
  let state=genesis,block:import('../backend/network/protocol.mjs').Block=genesisBlock(state,keys);
  assert.equal(block.hash,config.genesis);
  for(let height=1;height<=warmHeight+batches;height++) {
    const next=await query(peers[height%4],'/block/'+height);
    verifyCertificate(voters,next);
    for (const vote of next.votes) {
      assertDual(vote.signature);
      verifiedVotes++;
    }
    for (const tx of next.txs) {
      assert.equal(keyVersion(tx.publicKey),FAST);
      assertDual(tx.signature);
      verifiedPayments++;
    }
    state=execute(block,state,next,applyBlock);
    block=next;
    if (height>warmHeight) {
      assert.deepEqual(receipts[height-warmHeight-1],{height,hash:block.hash});
      assert.equal(block.votes.length,4);
      assert.equal(block.txs.length,paymentsPerBatch);
      maximumRequestBytes=Math.max(maximumRequestBytes,Buffer.byteLength(JSON.stringify({txs:block.txs})));
      proposers[block.votes[0].id-1]++;
      for (const tx of block.txs) measuredIds.add(tx.id);
    }
  }
  assert.equal(measuredIds.size,batches*paymentsPerBatch);
  assert(maximumRequestBytes<=1024*1024);
  assert.equal(verifiedPayments,5+(warmupBatches+batches)*paymentsPerBatch);
  assert.equal(verifiedVotes,4*(warmHeight+batches)-1);
  assert(final.every(v=>v.hash===block.hash));
  assert(proposers.every(n=>n>0));
  for (let i=0;i<4;i++) {
    assert.equal(state.accounts[senders[i].address].nonce,nonces[i]);
    assert.equal(state.accounts[senders[i].address].balance,(10000-spent[i])*UNIT);
    assert.equal(state.accounts[shops[i].address].balance,spent[i]*UNIT);
  }
  assert(checkSupply(state));
  let operatorReader;
  if(privateMode) {
    const {startOperatorReader}=await import('./operator-reader.mjs');
    const observer=await startOperatorReader({
      apiPort:failed.apiPort,planPin:config.pin,pin:config.genesis,port:0
    });
    try {
      const view=observer.status();
      assert.equal(view.connected,true);
      assert('readOnly' in view);
      assert.equal(view.readOnly,true);
      assert.equal(view.tip,block.hash);
      assert.equal(view.height,block.height);
      const balance=await fetch(observer.url+'/api/portfolio/'+shops[0].address).then(res=>res.json());
      assert.equal(balance.native.liquid,spent[0]*UNIT);
      const blocked=await fetch(observer.url+'/api/submit',{method:'POST'});
      assert.equal(blocked.status,405);
      await blocked.text();
      operatorReader={recoveredSource:failed.id,replayed:view.height,matchingTip:true,portfolio:true,writesRejected:true};
    } finally {await observer.close();}
  }
  const sum=(values:number[])=>values.reduce((a,b)=>a+b,0);
  const p95=(values:number[])=>round(values.toSorted((a: number,b: number)=>a-b)[Math.ceil(values.length*.95)-1]);
  return {
    version:read(join(source,'package.json')).version,capturedAt:new Date().toISOString(),
    scope:privateMode?'Signed private endpoint rehearsal, four independent processes on IPv4 loopback on one machine':
      'Permissioned loopback, four separately initialized servers on one machine',
    environment:{node:process.version,openssl:process.versions.openssl,system:platform()+' '+release(),
      cpu:cpus()[0].model,logicalCores:cpus().length,memoryGiB:round(totalmem()/1024**3)},
    servers:peers.length,physicalHosts:1,links:sum(initial.map(p=>p.links.length))/2,quorum:3,
    ceremony:{validatorSuite:FAST,identity:suiteName,signedApprovals:4,encryptedKeys:4,encryptedKemKeys:4,passwordKdf:'scrypt',cipher:'AES-256-GCM',
      noSharedRuntimeDirectory:true,publicExchangeRemoved:true,staticLoopbackEndpoints:8,configurationPin:config.pin},
    endpointPolicy:{scope:expectedScope,apiHost:host,peerHost:host,wrongModeRejected:true,
      signedPeerAddresses:privateMode,explicitPrivatePinTested:privateMode,physicalNetworkTested:false},
    operatorReader,
    ...(handoff?{handoff:await rollover(config,block,senders,shops,state)}:{}),
    transport:{protocol:initial[0].protocol,group:initial[0].group,cipher:initial[0].cipher,
      authentication:suiteName,linkBootstrap:'ML-KEM-768',perConnectionPsk:'HKDF-SHA256',qkd:false},
    recovery:{stoppedLeader,fallbackLeader,abruptLoss:true,missingBlocksPulled:returned.traffic.pulled,
      votesDuringOutage:outage.votes.length,matchingTips:final.length},
    workload:{description:'Four payer/merchant pairs, both signatures per transfer and per vote, sequential HTTP batches with rotating ingress',
      paymentSuite:FAST,voteSuite:FAST,signatures:suiteName,signatureBytes:signatureSize(FAST),maximumRequestBytes,
      excludes:'Startup, enrollment, warm-up, failure drill, post-run verification, UI and wide-area transport',
      warmupBatches,measuredBlocksByProposer:proposers},
    measurements:{batches,paymentsPerBatch,finalizedDistinctPayments:measuredIds.size,elapsedMs:round(elapsed),
      endToEndTps:round(1000*measuredIds.size/elapsed),commitOnlyTps:round(1000*measuredIds.size/sum(commit)),
      p95BatchMs:p95(total),p95SigningMs:p95(signing),p95CommitMs:p95(commit),
      timedBatches:total.map((ms,i)=>({batch:i+1,signingMs:round(signing[i]),commitMs:round(commit[i]),totalMs:round(ms)}))},
    verified:{certificateReplay:true,supplyOth:state.supply/UNIT,issuedOth:state.issued/UNIT,independentKeys:true,wrongPasswordRejected:true,
      tamperedConfigRejected:true,tamperedApprovalRejected:true,scopedNodeFilesystemAccess:true,
      legacyTransactionRejected:true,eachSignatureRequired:true,dualSignedPayments:verifiedPayments,dualSignedVotes:verifiedVotes,
      crossOriginRejected:true,wrongNetworkRejected:true,alteredPaymentRejected:true,
      balancesAndNonces:true,distinctPayments:true,
      height:state.height,tip:block.hash}
  };
}

try { console.log(JSON.stringify(await experiment(),null,2)); }
finally {await close();}
