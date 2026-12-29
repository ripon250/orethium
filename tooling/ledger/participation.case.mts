import {fixtureValue} from '../tools/fixture.mjs';
import type {Action, LedgerState} from '../backend/records.mjs';
type FixtureWallet = {address:string,publicKey:string,privateKey:string,algorithm?:number};
import test from 'node:test';
import assert from 'node:assert/strict';
import {createDevGenesis,generateFastWallet,applyBlock,applyBlockAsync,signTx,checkSupply,UNIT} from './index.mjs';
import {EPOCH_REWARD,REWARD_RESERVE,participationAction} from './economy.mjs';
import {EVIDENCE_BYTES} from './signatures.mjs';
import {openTransferExecutor} from './parallel.mjs';
import {FAST,envelopeSigner} from './envelope.mjs';
import {genesisBlock,buildBlock,committee,verifyCertificate,voteBytes,stateRoot} from '../network/protocol.mjs';
import {stakingRewards,evidenceReport} from '../web/routing.js';

const bank=generateFastWallet(), owner=generateFastWallet();
const seats=Array.from({length:7},generateFastWallet);
const genesis=(n: number|undefined)=>createDevGenesis(bank.address,seats.slice(0,n).map(v=>v.publicKey));
const tx=(s: LedgerState,w: FixtureWallet,a: Action)=>signTx(w,(s.accounts[w.address]?.nonce??0)+1,{...a,network:s.network});
const signIn=(s: LedgerState,id: number)=>tx(s,seats[id-1],participationAction(s,id));
const block=(s: LedgerState,...txs:import('../backend/records.mjs').Transaction[])=>applyBlock(s,txs,s.height+1,s.timestamp+1);
const until=(s: LedgerState,h: number)=>{while(s.height<h)s=block(s);return s;};
const send=(s: LedgerState,w: FixtureWallet,a: Action)=>block(s,tx(s,w,a));

test('self-bond alone and combined rewards are visible and claimable for the beneficiary',()=>{
  let s=until(genesis(4),10);
  const v=seats[0];
  assert(!Object.hasOwn(fixtureValue(s.economy),'participation'));
  assert.deepEqual(stakingRewards(s,v.address),{self:6_250_000,delegated:0,total:6_250_000});
  assert.equal(stakingRewards(s,null).total,0);
  s=send(s,v,{type:'claimRewards'});
  assert.equal(s.accounts[v.address].balance,6_250_000);
  assert.equal(stakingRewards(s,v.address).total,0);
  assert.throws(()=>send(s,v,{type:'claimRewards'}),/No earned/);
  s=until(send(s,v,{type:'stake',validator:2,amount:UNIT}),30);
  const due=stakingRewards(s,v.address), balance=s.accounts[v.address].balance;
  assert(due.self>0 && due.delegated>0);
  s=send(s,v,{type:'claimRewards'});
  assert.equal(s.accounts[v.address].balance,balance+due.total);
  assert.deepEqual(stakingRewards(s,v.address),{self:0,delegated:0,total:0});
  assert(checkSupply(s));
});

test('quorum is per epoch, check-ins bind the enrolled signer, epoch and boundary state',async()=>{
  let s=genesis(4);
  const action=participationAction(s,1);
  assert.throws(()=>send(s,owner,action),/enrolled/);
  assert.throws(()=>send(s,seats[0],{...action,policy:'other'}),/policy/);
  s=block(s,signIn(s,1),signIn(s,2));
  assert.throws(()=>block(s,signIn(s,1)),/Already checked/);
  s=until(s,9);
  assert.throws(()=>block(s,signIn(s,3)),/boundary/);
  s=block(s);
  assert.equal(s.economy.participation,undefined);
  assert.throws(()=>send(s,seats[0],action),/epoch/);
  const batch=[1,2,3].map(i=>signIn(s,i));
  const parallel=await applyBlockAsync(s,batch,11,s.timestamp+1);
  s=block(s,...batch);
  assert.equal(s.economy.participation.start,2);
  assert.equal(stateRoot(until(s,20)),stateRoot(until(parallel,20)));
  s=until(s,20);
  assert.equal(s.economy.distributed,2*EPOCH_REWARD);
  assert.throws(()=>send(s,seats[0],{...participationAction(s,1),anchor:s.network}),/anchor/);
  const broken=structuredClone(s);
  broken.economy.participation.members=[1,1];
  assert.throws(()=>checkSupply(broken),/participation/);
  s=until(s,30);
  assert.equal(s.economy.distributed,2*EPOCH_REWARD);
  assert(checkSupply(s));
});

test('the check-in anchor is identical on disjoint parallel transfer lanes and serial replay',async()=>{
  let s=genesis(4);
  s=block(s,...[1,2,3].map(i=>signIn(s,i)));
  s=until(send(s,bank,{type:'transfer',to:owner.address,amount:100}),9);
  const batch=[bank,owner].map((sender,i)=>tx(s,sender,{type:'transfer',to:seats[i].address,amount:5}));
  const executor=openTransferExecutor({workers:2});
  try {
    const result=await executor.run(s,batch,10,s.timestamp+1);
    assert.equal(result.mode,'parallel');
    assert.equal(stateRoot(result.state),stateRoot(block(s,...batch)));
  } finally {await executor.close();}
});

test('seven seats require five approvals and missed self-bond and delegation shares stay in reserve',()=>{
  let s=genesis(7);
  s=block(s,...[3,4,5,6].map(i=>signIn(s,i)));
  assert.equal(s.economy.participation.start,null);
  s=block(s,signIn(s,7));
  s=send(s,bank,{type:'transfer',to:owner.address,amount:20_000*UNIT});
  for (const validator of [1,3]) s=send(s,owner,{type:'stake',validator,amount:10_000*UNIT});
  s=until(s,10);
  const before=s.economy.distributed;
  const prior=seats.map(v=>stakingRewards(s,v.address).total);
  s=until(block(s,...[3,4,5,6,7].map(i=>signIn(s,i))),20);
  const share=Math.floor(EPOCH_REWARD/9);
  assert.equal(s.economy.distributed,before+6*share);
  assert.equal(s.economy.reserve,REWARD_RESERVE-before-6*share);
  assert.equal(stakingRewards(s,owner.address).total,share);
  assert.deepEqual(seats.map((v,i)=>stakingRewards(s,v.address).total-prior[i]),[0,0,share,share,share,share,share]);
  s=until(block(s,signIn(s,1)),30);
  assert.equal(stakingRewards(s,owner.address).total,2*share);
  assert.equal(stakingRewards(s,seats[0].address).total,prior[0]+share);
  assert(checkSupply(s));
});

test('full seven-vote blocks with four signed transactions retain the body and complete chosen vote',async()=>{
  const s=genesis(7), parent=genesisBlock(s,s.validatorKeys);
  const txs=Array.from({length:4},(_,i)=>signTx(bank,i+1,{type:'transfer',to:owner.address,amount:1,network:s.network}));
  function signed(time: number){
    const {block:body}=buildBlock(parent,s,txs,time,applyBlock);
    const votes=seats.map((seat,i)=>({id:i+1,signature:envelopeSigner(FAST,seat.publicKey,seat.privateKey).sign(voteBytes(i+1,body.hash))}));
    const certified={...body,votes};
    verifyCertificate(committee(s.validatorKeys),certified);
    return certified;
  }
  const file=(b:unknown)=>new Blob([JSON.stringify(b)]);
  const a=signed(1),b=signed(2);
  assert(file(a).size>EVIDENCE_BYTES);
  const report=await evidenceReport(7,file(a),file(b));
  assert.deepEqual(JSON.parse(report.first),{...a,votes:[a.votes[6]]});
  assert(Buffer.byteLength(report.first)>256*1024);
  const after=block(s,...txs);
  const accepted=send(after,owner,report);
  assert(accepted.economy.evidence['7:1']);
  assert(checkSupply(accepted));
  assert.throws(()=>send(after,owner,{...report,first:JSON.stringify({...JSON.parse(report.first),txs:[]})}),/hash/);
  assert.throws(()=>send(after,owner,{...report,first:JSON.stringify({...JSON.parse(report.first),votes:[b.votes[6]]})}),/signature/);
  await assert.rejects(evidenceReport(7,file({...a,votes:a.votes.slice(0,6)}),file(b)),/exactly one/);
  await assert.rejects(evidenceReport(7,file({...a,votes:[a.votes[6],a.votes[6]]}),file(b)),/exactly one/);
  await assert.rejects(evidenceReport(7,file({...a,txs:[...txs,...txs]}),file(b)),/384 KiB/);
  await assert.rejects(evidenceReport(7,file(a),file(a)),/different blocks/);
  await assert.rejects(evidenceReport(7,{size:4*1024*1024+1},file(b)),/4 MiB/);
});
