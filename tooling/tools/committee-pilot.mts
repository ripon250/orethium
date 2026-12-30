export interface OfflineContext {
  origins:string[]; apiPorts:number[]; genesis:import('../backend/records.mjs').DevState;
  network:string; genesisHash:string; planPin:string;
  wallet:ReturnType<typeof generateFastWallet>; treasury:ReturnType<typeof generateFastWallet>;
  submit:(txs:unknown[],id?:number)=>Promise<{height:number}>;
  converge:ReturnType<typeof standaloneDrill>['converge'];
}
import {fixtureValue} from './fixture.mjs';
// A disposable single-host rehearsal. Each vote and block is produced by
// network/server.mjs over its own signed TLS endpoint and persisted locally.
import assert from 'node:assert/strict';
import {existsSync} from 'node:fs';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {applyBlock,checkSupply,createDevGenesis,generateFastWallet,signTx,UNIT} from '../ledger/index.mjs';
import {FAST} from '../ledger/envelope.mjs';
import {committee,execute,genesisBlock,identity,verifyCertificate} from '../network/protocol.mjs';
import {standaloneDrill} from '../network/server-drill.mjs';
import {startOperatorReader} from '../network/operator-reader.mjs';
import {packBlock,unpackBlock} from '../network/candidate11.mjs';

function rejectInvalidCertificates(keys:unknown[],block:{votes:{id:number,signature:string}[]}) {
  const votes=block.votes;
  assert.equal(votes.length,5);
  assert.throws(()=>verifyCertificate(keys,{...block,votes:votes.slice(0,4)}),/quorum/);
  assert.throws(()=>verifyCertificate(keys,{...block,votes:[...votes.slice(0,4),votes[0]]}),/duplicate/);
  assert.throws(()=>verifyCertificate(keys,{...block,votes:[{...votes[0],id:8},...votes.slice(1)]}),/Invalid/);
  for(const index of [1,3310]){
    const edited=structuredClone(votes);
    const signature=Buffer.from(edited[0].signature,'base64');
    signature[index]^=1;
    edited[0].signature=signature.toString('base64');
    assert.throws(()=>verifyCertificate(keys,{...block,votes:edited}),/hybrid/);
  }
}

/** The callback receives test wallets and public endpoints only. No validator
 * password, signer, or filesystem access is passed to the application. */
export async function runCommitteePilot({onFounderOffline=undefined,nativeReplica=false}:{nativeReplica?:boolean;onFounderOffline?:(context:OfflineContext)=>Promise<object>}={}) {
  const {peers,base,host,command,enroll,start,stop,query,converge,close}=standaloneDrill({count:7,privateMode:true,nativeReplica});
  try {
    const treasury=generateFastWallet(),wallet=generateFastWallet(),payer=generateFastWallet();
    const recipient=generateFastWallet().address;
    const config=await enroll(treasury.address);
    assert.equal(config.quorum,5);
    assert(!existsSync(config.exchange));
    await Promise.all(peers.map(start));
    const initial=await converge(0);
    const {keys,genesis}=await query(peers[6],'/committee');
    const network=genesis.network,planPin=config.pin,genesisHash=config.genesis;
    const origins=peers.map(p=>fixtureValue(p.url)),apiPorts=peers.map(p=>fixtureValue(p.apiPort));
    const voters=committee(keys);
    assert.deepEqual(createDevGenesis(treasury.address,keys),genesis);
    assert.equal(genesis.profile,'testnet');
    assert.equal(network,config.network);
    assert.equal(new Set(peers.map(p=>fixtureValue(p.job).child.pid)).size,7);
    assert.equal(new Set(initial.map(p=>p.identity)).size,7);
    assert.equal(new Set(peers.flatMap(p=>[p.port,p.apiPort])).size,14);
    for(const [i,v] of initial.entries()){
      assert(v.scopedFiles && v.scope==='rehearsal' && v.peerHost===host && v.apiHost===host);
      assert(v.pin===planPin && v.network===network && v.hash===genesisHash && v.nextLeader===1);
      assert(v.validatorSuite===FAST && v.identity===identity(keys[i]));
      assert.deepEqual(v.links,peers.map(p=>p.id).filter(id=>id!==v.id));
    }
    const submit=(txs:unknown[],id=7)=>query(peers[id-1],'/submit',txs);
    const fund=signTx(treasury,1,{type:'multiTransfer',network,payments:[
      {to:wallet.address,amount:10_000*UNIT},{to:payer.address,amount:1_000*UNIT}
    ]});
    await assert.rejects(submit([{...fund,action:{...fund.action,network:'0'.repeat(64)}}]),/network/);
    const invalid=structuredClone(fund);
    assert(Array.isArray(invalid.action.payments));
    invalid.action.payments[0].amount--;
    await assert.rejects(submit([invalid]),/signature|transaction id/i);
    await submit([fund]);
    await converge(1);
    // Validator 1, the designated founder and first proposer, remains offline
    // through application work, loss of quorum and the next certified block.
    await stop(peers[0]);
    await converge(1);
    const application=await onFounderOffline?.({
      origins,apiPorts,genesis:structuredClone(genesis),genesisHash,planPin,network,treasury,wallet,submit,converge
    });
    let height=(await query(peers[6],'/status')).height;
    await converge(height);
    const payment=(nonce: number)=>signTx(payer,nonce,{type:'transfer',network,to:recipient,amount:UNIT});
    const pay=async (tx:unknown)=>{
      const result=await submit([tx]);
      assert.equal(result.height,++height);
      const views=await converge(height);
      assert.equal(views[0].hash,result.hash);
      return views;
    };
    const six=await pay(payment(1));
    // Take the currently selected leader down too. No administrator or
    // network-level API initiates a proposer change.
    const second=peers[six[0].nextLeader-1];
    await stop(second);
    const reduced=await converge(height);
    assert.notEqual(reduced[0].nextLeader,second.id);
    const ingress=fixtureValue(peers.findLast(p=>p.job));
    const fiveTx=payment(2);
    const result=await submit([fiveTx],fixtureValue(ingress).id);
    assert.equal(result.height,++height);
    const five=await converge(height);
    const smallest=await query(ingress,'/block/'+height);
    verifyCertificate(voters,smallest);
    assert.equal(smallest.votes[0].id,reduced[0].nextLeader);
    assert.deepEqual(smallest.votes.map((v:{id:number})=>v.id).sort(),five.map(v=>v.id));
    rejectInvalidCertificates(voters,smallest);
    const observer=await startOperatorReader({apiPort:fixtureValue(ingress).apiPort,planPin,pin:genesisHash,port:0,pollMs:60000});
    try {
      assert.equal(observer.status().tip,smallest.hash);
      const third=fixtureValue(peers.find(p=>p.job && p!==ingress));
      await stop(third);
      const four=await converge(height);
      assert(four.every(v=>!v.ready && v.nextLeader===null));
      const retry=payment(3);
      await assert.rejects(submit([retry],fixtureValue(ingress).id),/No quorum/i);
      await assert.rejects(observer.sync());
      assert.equal(observer.status().tip,smallest.hash);
      const blocked=await converge(height);
      assert(blocked.every(v=>v.hash===smallest.hash && !v.pending));
      await start(third);
      await converge(height);
      const resumed=await submit([retry],fixtureValue(ingress).id);
      assert.equal(resumed.height,++height);
      await converge(height);
      await observer.sync();
      assert.equal(observer.status().tip,resumed.hash);
    } finally {await observer.close();}
    await start(second);
    await converge(height);
    await start(peers[0]);
    const healed=await converge(height);
    assert.equal(healed[0].traffic.pulled,height-1);
    assert(healed.every((v,i)=>v.identity===initial[i].identity));
    const final=await pay(payment(4));
    let state=genesis,tip=genesisBlock(genesis,keys),signatures=0;
    const votes=[];
    for(let h=1;h<=height;h++){
      const next=await query(peers[0],'/block/'+h);
      verifyCertificate(voters,next);
      assert.deepEqual(unpackBlock(packBlock(next)),next);
      state=execute(tip,state,next,applyBlock);
      tip=next;
      const ids=next.votes.map((v:{id:number})=>v.id);
      if(h===1) assert.equal(ids[0],1);
      if(h===1 || h===height) assert.equal(ids.length,7);
      else assert(!ids.includes(1));
      votes.push({height:h,proposer:ids[0],signers:ids});
      signatures+=ids.length;
    }
    assert.equal(state.accounts[recipient].balance,4*UNIT);
    assert.equal(state.accounts[payer.address].nonce,4);
    assert(checkSupply(state));
    assert(final.every(v=>v.hash===tip.hash));
    await Promise.all(peers.map(stop));
    const archive=join(base,'recovered.json');
    const exported=await command(['snapshot',peers[0].dir,archive]);
    assert.equal(exported.hash,tip.hash);
    assert.equal(exported.quorum,5);
    assert.deepEqual(await command(['audit',archive,planPin]),exported);
    return {
      capturedAt:new Date().toISOString(),scope:'Disposable loopback testnet on one host',
      physicalHosts:1,validatorProcesses:7,quorum:5,validatorSuite:FAST,network,genesisHash,planPin,
      enrollment:{identities:initial.map(v=>v.identity),signedApprovals:7,distinctPorts:14,scopedHomes:7,
        authenticatedLinks:initial.reduce((sum,v)=>sum+v.links.length,0)/2,
        wrongPasswordRejected:true,profileDowngradeRejected:true,missingApprovalsRejected:true},
      outage:{founder:1,second:second.id,blocksWithoutFounder:height-2,founderRecovered:healed[0].traffic.pulled,
        fourCannotSubmit:true,fiveResume:true,readerRejectedMinority:true},
      verification:{networkMismatchRejected:true,alteredPaymentRejected:true,duplicateOrUnknownVoteRejected:true,
        bothSignatureComponentsChecked:true,shortCertificateRejected:true,verifiedVotes:signatures,
        supplyChecked:true,replayedArchive:true,matchingTips:final.length,height,tip:tip.hash},
      votes,application
    };
  } finally {await close();}
}

if(process.argv[1] && pathToFileURL(process.argv[1]).href===import.meta.url){
  assert.equal(process.argv.length,2,'This pilot always uses disposable homes and IPv4 loopback');
  console.log(JSON.stringify(await runCommitteePilot(),null,2));
}
