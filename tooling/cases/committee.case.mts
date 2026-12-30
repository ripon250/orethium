import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import test from 'node:test';
import {applyBlock,applyBlockAsync,checkSupply,createDevGenesis,generateFastWallet,generateWallet,signTx,UNIT} from '../ledger/index.mjs';
import {planDigest} from '../ledger/atomic.mjs';
import {FAST,envelopeSigner} from '../ledger/envelope.mjs';
import {ECONOMY_DOMAIN} from '../ledger/emission.mjs';
import {BOOTSTRAP_BOND,REWARD_RESERVE,leaderOrder,reportDoubleVote} from '../ledger/economy.mjs';
import {buildBlock,committee,committeeIds,genesisBlock,quorumFor,validatorSignature,voteBytes} from '../network/protocol.mjs';
import {runCommitteePilot} from '../tools/committee-pilot.mjs';

const members=committeeIds(7).map(()=>generateFastWallet());
const keys=members.map(m=>m.publicKey),bank=generateFastWallet();

test('roster size and suite determine the network profile, enrollment and bonds',()=>{
  assert.equal(quorumFor(4),3);
  assert.equal(quorumFor(7),5);
  for(const invalid of [0,1,3,5,6,8,7.1,'7',null]) assert.throws(()=>quorumFor(invalid));
  const legacy=createDevGenesis(bank.address,keys.slice(0,4));
  const genesis=createDevGenesis(bank.address,keys);
  const hash=(prefix: string,keys: string[])=>createHash('sha3-256').update(JSON.stringify([prefix,bank.address,...keys])).digest('hex');
  assert.equal(legacy.network,hash(ECONOMY_DOMAIN,keys.slice(0,4)));
  assert.equal(Object.hasOwn(legacy,'profile'),false);
  assert.equal(genesis.profile,'testnet');
  assert.equal(genesis.network,hash(ECONOMY_DOMAIN+'/testnet/7/v1',keys));
  assert.notEqual(genesis.network,hash(ECONOMY_DOMAIN,keys));
  assert.equal(genesis.accounts[bank.address].balance+REWARD_RESERVE+7*BOOTSTRAP_BOND,genesis.issued);
  assert(checkSupply(genesis));
  assert.throws(()=>checkSupply({...genesis,profile:'mainnet'}),/profile/);
  assert.throws(()=>createDevGenesis(members[6].address,keys),/Treasury/);
  assert.throws(()=>committee([...keys.slice(0,6),keys[0]]),/distinct/);
  const sparse=keys.slice();
  delete sparse[6];
  assert.throws(()=>committee(sparse),/public key/);
  assert.throws(()=>committee(keys.map(()=>generateWallet().publicKey)),/suite 04/);
  for(const [start,end] of [[1,1953],[1953,2001]]){
    const copy=Buffer.from(keys[6],'base64');
    Buffer.from(keys[0],'base64').copy(copy,start,start,end);
    assert.throws(()=>committee([...keys.slice(0,6),copy.toString('base64')]),/reused/);
  }
  const stake={type:'stake',validator:7,amount:UNIT};
  const tx=signTx(bank,1,{...stake,network:genesis.network});
  assert.throws(()=>applyBlock(legacy,[tx],1,1),/network/);
  assert.throws(()=>applyBlock(legacy,[signTx(bank,1,{...stake,network:legacy.network})],1,1),/validator/);
  assert.throws(()=>applyBlock(genesis,[signTx(bank,1,{...stake,validator:8,network:genesis.network})],1,1),/validator/);
});

test('a two-thirds stake vote lifts the 512-recipient testnet limit in the block after execution',async()=>{
  let state=createDevGenesis(bank.address,keys);
  const voter=generateFastWallet();
  const send=(wallet:{address:string,publicKey:string,privateKey:string},nonce: number,action:import('../backend/records.mjs').Action)=>signTx(wallet,nonce,{network:state.network,...action});
  const step=(txs:import('../backend/records.mjs').Transaction[],time=state.timestamp+1)=>applyBlock(state,txs,state.height+1,time);
  const proposal={type:'upgradePayouts',title:'Raise the payout limit',summary:'Allow 2048 recipients per instruction'};
  assert.throws(()=>step([send(bank,1,proposal)]),/active delegators/);
  const dev=createDevGenesis(bank.address,keys.slice(0,4));
  assert.throws(()=>applyBlock(dev,[signTx(bank,1,{network:dev.network,...proposal})],1,1),/unavailable/);
  state=step([
    send(bank,1,{type:'transfer',to:voter.address,amount:5*UNIT}),
    send(bank,2,{type:'stake',validator:7,amount:2*UNIT}),
    send(voter,1,{type:'stake',validator:6,amount:UNIT})
  ]);
  while(state.height<10)state=step([]);
  const passed=send(bank,3,proposal),declined=send(bank,4,proposal);
  state=step([passed,declined]);
  state=step([
    send(bank,5,{type:'voteChange',id:passed.id,yes:true}),
    send(voter,2,{type:'voteChange',id:declined.id,yes:true})
  ]);
  assert.equal(state.changes[passed.id].yes*3,state.changes[passed.id].total*2);
  const at=state.changes[passed.id].reviewAt;
  const execute=(nonce: number,id:string)=>send(bank,nonce,{type:'executeChange',id});
  assert.throws(()=>step([execute(6,passed.id)],at-1),/in review/);
  state=step([execute(6,declined.id)],at);
  assert.equal(state.changes[declined.id].settled.outcome,'declined');
  assert.equal(state.payoutUpgrade,undefined);

  const payments=Array.from({length:2048},()=>({to:generateFastWallet().address,amount:1}));
  const payout=(n: number|undefined)=>({type:'multiTransfer',payments:payments.slice(0,n)});
  const chunks=[payout(513),{type:'multiTransfer',payments:payments.slice(513,514)}];
  const atomic=(i: number)=>({type:'atomicPayout',payments:chunks[i].payments,plan:planDigest(chunks),
    part:i,parts:2,until:at+100,prevHeight:0});
  for(const action of [payout(513),atomic(0)])assert.throws(()=>step([send(bank,7,action)]),/512/);
  state=step([send(bank,7,payout(512))]);
  const schedule=execute(8,passed.id);
  const ordinary=send(bank,9,payout(2048)),prefix=send(bank,9,atomic(0));
  for(const tx of [ordinary,prefix]){
    assert.throws(()=>step([schedule,tx]),/512/);
    await assert.rejects(applyBlockAsync(state,[schedule,tx],state.height+1,state.timestamp+1),/512/);
  }
  assert.equal(state.payoutUpgrade,undefined);
  state=step([schedule]);
  assert.deepEqual(state.payoutUpgrade,{height:state.height+1,id:passed.id});
  assert.throws(()=>step([send(bank,9,proposal)]),/unavailable/);
  const upgraded=step([ordinary]);
  assert.deepEqual(upgraded,await applyBlockAsync(state,[ordinary],state.height+1,state.timestamp+1));
  assert(payments.every(({to},i)=>upgraded.accounts[to].balance===(i<512?2:1)));
  const settled=step([prefix,send(bank,10,atomic(1))]);
  assert.equal(settled.accounts[payments[513].to].balance,1);
  assert(checkSupply(settled)&&checkSupply(upgraded));
  assert.throws(()=>send(bank,9,{type:'multiTransfer',payments:[...payments,{to:voter.address,amount:1}]}),
    /Unsupported signing value|payout count/);
});

test('seat seven earns its bond share, accepts delegations, rotates and can be penalized',()=>{
  const genesis=createDevGenesis(bank.address,keys),first=genesisBlock(genesis,keys);
  const tx=signTx(bank,1,{type:'stake',network:genesis.network,amount:1000*UNIT,validator:7});
  const order=[];
  let state=genesis;
  for(let h=1;h<=20;h++){
    order.push(leaderOrder(state)[0]);
    state=applyBlock(state,h===1?[tx]:[],h,h);
  }
  assert.deepEqual(order.slice(0,7),committeeIds(7));
  assert.equal(state.economy.validators[6].active,1000*UNIT);
  assert(state.accounts[bank.address].rewards>0);
  const signer=envelopeSigner(FAST,keys[6],members[6].privateKey);
  const record=(timestamp: number)=>{
    const {block}=buildBlock(first,genesis,[],timestamp,applyBlock);
    return JSON.stringify({...block,votes:[{id:7,signature:validatorSignature(signer,voteBytes(7,block.hash))}]});
  };
  const proof={first:record(1),second:record(2),validator:7};
  reportDoubleVote(state,bank.address,proof);
  assert.equal(state.economy.validators[6].slashed,BOOTSTRAP_BOND/10);
  assert.throws(()=>reportDoubleVote(state,bank.address,proof),/already penalized/);
  assert(checkSupply(state));
});

test('independent testnet servers keep finalizing after founder loss and stop below five', {timeout:180000}, async()=>{
  const report=await runCommitteePilot({nativeReplica:process.env.OTH_RUST_VALIDATOR==='1'});
  assert.equal(report.enrollment.authenticatedLinks,21);
  assert.equal(report.outage.founderRecovered,3);
  assert.deepEqual(report.votes.map(block=>block.signers.length),[7,6,5,5,7]);
  assert(report.votes.slice(1,-1).every(block=>!block.signers.includes(1)));
  assert.equal(report.verification.matchingTips,7);
  assert(!/privateKey|password"|secrets"/i.test(JSON.stringify(report)));
});
