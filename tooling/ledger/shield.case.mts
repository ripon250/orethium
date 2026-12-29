import {fixtureValue} from '../tools/fixture.mjs';
import type {Action, LedgerState} from '../backend/records.mjs';
type FixtureWallet = {address:string,publicKey:string,privateKey:string,algorithm?:number};
import test from 'node:test';
import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {createWallet, sign, verifyTip} from '../client/browser.js';
import {envelopeSigner} from './envelope.mjs';
import {buildBlock, genesisBlock, voteBytes} from '../network/protocol.mjs';
import {verifySnapshot} from '../services/snapshot.mjs';
import {
  createDevGenesis, generateFastWallet, generateWallet, applyBlock, applyBlockAsync, checkSupply, signTx, DAY,
} from './index.mjs';
import {openTransferExecutor} from './parallel.mjs';

const [bank, owner, recipient, backup, agent, stranger] = Array.from({length:6},generateFastWallet);
const genesis = createDevGenesis(bank.address, Array.from({length:4},generateFastWallet).map(k=>k.publicKey));
/** @param {{address:string}} [key] */
const acc = (s: LedgerState,key:{address:string}=owner) => s.accounts[key.address];
const tx = (s: LedgerState,w: FixtureWallet,a: Action) => signTx(w, (acc(s,w)?.nonce ?? 0)+1, {...a,network:s.network});
const send = (s: LedgerState,w: FixtureWallet,a: Action,time=s.timestamp+1) => applyBlock(s,[tx(s,w,a)],s.height+1,time);
const pay = (w: {address:string},n=20) => ({type:'transfer', to:w.address, amount:n});
const funded = send(genesis,bank,pay(owner,10_000));
const reserve = {type:'shieldSend',to:recipient.address,amount:200,delayMs:30_000};
const first = (map:Record<string,{id:string,releaseAt?:number,status?:string,amount?:number,revoked?:boolean}>) => Object.values(map)[0];
const contact = {type:'shieldAdd',to:recipient.address};
const trust = {type:'shieldTrusted',mode:'enable'};
const getRole = (s: LedgerState) => fixtureValue(acc(s).shield).standby;
const roleAction = (s: LedgerState,type: string) => ({type,owner:owner.address,id:
  type==='shieldRecover'?fixtureValue(fixtureValue(acc(s).shield).incident).id:fixtureValue(getRole(s)).id});
const nominate = {type:'shieldNominate',backup:backup.address};
const setup = send(funded,owner,nominate);
const enroll = send(setup,backup,roleAction(setup,'shieldEnroll'));
const freeze = (s: LedgerState) => send(s,backup,roleAction(s,'shieldFreeze'),fixtureValue(fixtureValue(getRole(s)).readyAt));
const guardSet = (...keys:FixtureWallet[]) => ({type:'guardians',guardians:keys.map(k=>k.address),threshold:2});
const vote = (target:FixtureWallet, key: FixtureWallet) => ({type:'recover',owner:target.address,newKey:key.address});
const handoff = (s: LedgerState, from: FixtureWallet, key: FixtureWallet, accepting=key) => send(send(s,from,{type:'rotate',newKey:key.address}),accepting,
  {type:'acceptRotation',owner:from.address});

test('guardian enrollment and replacements require independent active keys across all recovery roles',()=>{
  const alias = handoff(funded,recipient,agent);
  assert.throws(()=>send(alias,owner,guardSet(recipient,agent)),/independent guardian/);
  assert.throws(()=>send(alias,agent,guardSet(recipient,owner)),/independent guardian/);
  const guarded=send(alias,owner,guardSet(recipient,bank));
  assert.throws(()=>send(guarded,bank,vote(owner,agent)),/distinct recovery/);
  assert.throws(()=>send(guarded,owner,{type:'rotate',newKey:agent.address}),/guardian/);
  assert.throws(()=>send(guarded,owner,{...nominate,backup:agent.address}),/independent standby/);
  const pending=send(alias,owner,{type:'rotate',newKey:agent.address});
  const joined=send(pending,owner,guardSet(recipient,bank));
  assert.throws(()=>send(joined,agent,{type:'acceptRotation',owner:owner.address}),/guardian/);
  const nominated=send(alias,owner,{...nominate,backup:agent.address});
  assert.throws(()=>send(nominated,owner,guardSet(recipient,bank)),/independent guardian/);
  assert.throws(()=>send(enroll,owner,guardSet(backup,bank)),/independent guardian/);
  assert.throws(()=>send(send(guarded,owner,nominate),bank,vote(owner,backup)),/distinct recovery/);
  assert.throws(()=>send(send(guarded,bank,vote(owner,backup)),owner,nominate),/independent standby/);
});

test('guardian rotation revokes only the changed seat and vote, resets a lost quorum and preserves the 24 hour delay',async()=>{
  const cast=vote(owner,stranger);
  const claim={type:'claim',owner:owner.address};
  let s=send(funded,owner,guardSet(recipient,agent,bank));
  s=send(send(s,recipient,cast),agent,cast);
  const before=fixtureValue(fixtureValue(acc(s).recovery).readyAt);
  const list=[tx(s,recipient,{type:'rotate',newKey:agent.address}),
    tx(s,agent,{type:'acceptRotation',owner:recipient.address})];
  const changed=await applyBlockAsync(s,list,s.height+1,s.timestamp+1);
  assert.deepEqual(changed,applyBlock(s,list,s.height+1,s.timestamp+1));
  assert.deepEqual(acc(changed).guardians,[agent.address,bank.address]);
  assert.equal(acc(changed).threshold,2);
  assert.deepEqual(fixtureValue(acc(changed).recovery).ballots,{[agent.address]:stranger.address});
  assert.equal(fixtureValue(acc(changed).recovery).readyAt,null);
  assert.throws(()=>send(changed,{...agent,address:recipient.address},cast),/authorized guardian/);
  assert.throws(()=>send(changed,stranger,claim,before),/waiting/);
  const rebuilt=send(changed,bank,cast);
  assert.throws(()=>send(rebuilt,stranger,claim,before),/waiting/);
  const recovered=send(rebuilt,stranger,claim,fixtureValue(fixtureValue(acc(rebuilt).recovery).readyAt));
  assert.equal(acc(recovered).controller,stranger.address);
  assert.equal(acc(recovered).requireFast,true);
  assert.equal(acc(recovered).requireHybrid,true);
  const unaffected=handoff(s,bank,backup);
  assert.equal(fixtureValue(acc(unaffected).recovery).readyAt,before);
  assert.equal(acc(send(unaffected,stranger,claim,before)).controller,stranger.address);
});

test('a handed-off seat never revives after rotation back, and losing a seat never reduces the quorum',()=>{
  const guarded=send(handoff(funded,bank,recipient),owner,guardSet(recipient,agent));
  const changed=handoff(send(guarded,recipient,vote(owner,stranger)),recipient,backup);
  assert.equal(acc(changed).threshold,2);
  assert.equal(acc(changed).recovery,null);
  assert.throws(()=>send(changed,agent,vote(owner,stranger)),/Insufficient active guardians/);
  const restored=handoff(changed,{...backup,address:recipient.address},recipient,{...recipient,address:bank.address});
  assert.throws(()=>send(restored,recipient,vote(owner,stranger)),/authorized guardian/);
  const reenrolled=send(restored,owner,guardSet(recipient,agent));
  assert.equal(fixtureValue(acc(send(reenrolled,recipient,vote(owner,stranger))).recovery).readyAt,null);
});

test('guardian and standby claims retire affected guardian seats and pending ballots in other accounts',()=>{
  const voteForBank=vote(bank,agent);
  const protectBank=(s: LedgerState)=>send(send(s,bank,guardSet(owner,recipient)),owner,voteForBank);
  const approve=vote(owner,backup);
  const guarded=send(protectBank(funded),owner,guardSet(stranger,agent));
  const ready=send(send(guarded,stranger,approve),agent,approve);
  const claimed=send(ready,backup,{type:'claim',owner:owner.address},fixtureValue(fixtureValue(acc(ready).recovery).readyAt));
  const locked=freeze(protectBank(enroll));
  const emergency=send(locked,backup,roleAction(locked,'shieldRecover'),fixtureValue(fixtureValue(acc(locked).shield).incident).claimAt);
  for(const s of [claimed,emergency]){
    assert.equal(acc(s).controller,backup.address);
    assert.deepEqual(acc(s,bank).guardians,[recipient.address]);
    assert.equal(acc(s,bank).threshold,2);
    assert.equal(acc(s,bank).recovery,null);
  }
});

test('standby key handoff cancels nomination and vetoes an active claim without ending its freeze',()=>{
  assert.equal(getRole(handoff(enroll,backup,agent)),null);
  const suspended=freeze(handoff(enroll,bank,backup));
  const {claimAt,endsAt}=fixtureValue(fixtureValue(acc(suspended).shield).incident);
  const changed=handoff(suspended,backup,agent);
  const restored=handoff(changed,{...agent,address:backup.address},backup,{...backup,address:bank.address});
  assert.throws(()=>send(restored,backup,roleAction(restored,'shieldRecover'),claimAt),/unopposed/);
  assert.throws(()=>send(restored,owner,pay(recipient),endsAt-1),/suspension/);
  assert.ok(checkSupply(send(restored,owner,pay(recipient),endsAt)));
});

test('Shield keeps legacy state unchanged and requires both signatures and a network binding',()=>{
  assert.equal(Object.hasOwn(funded,'shieldSends'),false);
  assert.equal(Object.hasOwn(acc(funded),'shield'),false);
  const legacyBank = generateWallet();
  const legacy=createDevGenesis(legacyBank.address,Array.from({length:4},generateWallet).map(k=>k.publicKey));
  assert.throws(()=>send(legacy,legacyBank,contact),/hybrid wallet/);
  assert.throws(()=>send(funded,owner,contact, -1),/timestamp/);
  const packet=tx(funded,owner,contact);
  for (const offset of [10,4000]) {
    const signature=Buffer.from(packet.signature,'base64');
    signature[offset]^=1;
    assert.throws(()=>applyBlock(funded,[{...packet,signature:signature.toString('base64')}],2,2),/signature/i);
  }
  assert.throws(()=>send(funded,owner,{...reserve,delayMs:29_999}),/delay/);
  assert.throws(()=>send(funded,owner,{...reserve,delayMs:30*DAY+1}),/delay/);
  assert.throws(()=>send(funded,owner,{...reserve,expiresAt:90_000}),/fields/);
  assert.throws(()=>send(funded,owner,{...reserve,to:owner.address}),/different|another/);
  assert.throws(()=>send(funded,owner,{...reserve,amount:11_000}),/Insufficient/);
});

test('reservation debits once, cancellation returns principal only before maturity and preserves the daily budget',()=>{
  let s=send(funded,owner,{type:'limit',amount:200});
  s=send(s,owner,reserve);
  const {id,releaseAt}=first(s.shieldSends);
  assert.equal(acc(s).balance,9_800);
  assert.equal(acc(s).spentToday,200);
  assert.ok(checkSupply(s));
  const cancel={type:'shieldCancel',id};
  assert.throws(()=>send(s,recipient,cancel),/sender/);
  assert.throws(()=>send(s,owner,cancel,releaseAt),/before/);
  const c=send(s,owner,cancel,fixtureValue(releaseAt)-1);
  assert.equal(acc(c).balance,10_000);
  assert.equal(acc(c).spentToday,200);
  assert.equal(first(c.shieldSends).status,'cancelled');
  assert.throws(()=>send(c,owner,pay(recipient)),/limit/);
  assert.throws(()=>send(c,recipient,{type:'shieldRelease',id}),/settled/);
  assert.ok(checkSupply(c));
});

test('release at maturity is bound to the original target, reconciles supply and cannot repeat',()=>{
  const s=send(funded,owner,reserve);
  const {id,releaseAt}=first(s.shieldSends);
  const action={type:'shieldRelease',id};
  assert.throws(()=>send(s,recipient,action,fixtureValue(releaseAt)-1),/Waiting/);
  assert.throws(()=>send(s,stranger,action,releaseAt),/recipient/);
  assert.throws(()=>send(s,recipient,{...action,to:stranger.address},releaseAt),/fields/);
  for (const w of [owner,recipient]) {
    const final=send(s,w,action,releaseAt);
    assert.equal(acc(final,recipient).balance,200);
    assert.equal(acc(final).balance,9_800);
    assert.throws(()=>send(final,owner,action),/settled/);
    assert.ok(checkSupply(final));
    final.shieldSends[id].settledAt--;
    assert.throws(()=>checkSupply(final),/settlement/);
  }
  const corrupt=structuredClone(s);
  const sendRecord=first(corrupt.shieldSends);
  assert(typeof sendRecord.amount==='number');
  sendRecord.amount++;
  assert.throws(()=>checkSupply(corrupt),/supply/);
});

test('trusted mode honors exact activation and exit boundaries and forbids indirect untrusted payouts',async()=>{
  let s=send(funded,owner,{type:'grant',agent:agent.address,to:stranger.address,amount:100,expiresAt:40*DAY});
  s=send(s,owner,contact);
  assert.throws(()=>send(s,owner,trust,s.timestamp+DAY-1),/activate/);
  s=send(s,owner,trust,s.timestamp+DAY);
  s=send(s,owner,pay(recipient));
  assert.throws(()=>send(s,owner,pay(stranger)),/trusted recipient/);
  assert.throws(()=>send(s,owner,{...reserve,to:stranger.address}),/trusted recipient/);
  assert.throws(()=>send(s,owner,{type:'multiTransfer',payments:[
    {to:recipient.address,amount:1},{to:stranger.address,amount:2}
  ]}),/trusted recipient/);
  assert.throws(()=>send(s,owner,{type:'requestPay',to:stranger.address,amount:1,
    reference:'abcd',expiresAt:s.timestamp+100}),/trusted recipient/);
  assert.throws(()=>send(s,owner,{type:'swapRoute'}),/contact-only/);
  assert.throws(()=>send(s,agent,{type:'spend',id:first(s.grants).id,amount:1}),/trusted recipient/);
  const pool=openTransferExecutor({workers:2});
  try {
    const batch=[tx(s,owner,pay(stranger)),tx(s,bank,pay(backup))];
    await assert.rejects(pool.run(s,batch,s.height+1,s.timestamp+1),/trusted recipient/);
  } finally {await pool.close();}
  s=send(s,owner,{type:'shieldTrusted',mode:'schedule'});
  const {readyAt,id}=fixtureValue(fixtureValue(acc(s).shield).exit);
  const disable={type:'shieldTrusted',mode:'disable',id};
  assert.throws(()=>send(s,owner,disable,readyAt-1),/24 hours/);
  const cancelled=send(s,owner,{...disable,mode:'cancel'});
  const again=send(cancelled,owner,{type:'shieldTrusted',mode:'schedule'});
  assert.throws(()=>send(again,owner,disable,readyAt+100),/stale/);
  const unrestricted=send(s,owner,disable,readyAt);
  assert.ok(checkSupply(send(unrestricted,owner,pay(stranger))));
  const removed=send(s,owner,{type:'shieldRemove',to:recipient.address});
  assert.throws(()=>send(removed,owner,pay(recipient)),/trusted recipient/);
});

test('an older committee cannot authorize a single-signature delegated token debit from a Shield account',()=>{
  const legacy=generateWallet();
  let s=createDevGenesis(bank.address,Array.from({length:4},generateWallet).map(k=>k.publicKey));
  s=send(s,owner,contact);
  s=send(s,owner,{type:'createToken',name:'Test',symbol:'SW',supply:10});
  s=send(s,owner,{type:'approveToken',symbol:'SW',spender:legacy.address,amount:2,expiresAt:DAY,expected:0});
  assert.throws(()=>send(s,legacy,{type:'transferFromToken',symbol:'SW',owner:owner.address,
    to:recipient.address,amount:2,expected:1}),/Delegated Shield/);
});

test('standby enrollment and freeze require independent approval, active nomination and cooling period',()=>{
  assert.throws(()=>send(funded,owner,{...nominate,backup:owner.address}),/independent/);
  const accept=roleAction(setup,'shieldEnroll');
  assert.throws(()=>send(setup,agent,accept),/nominated/);
  assert.throws(()=>send(setup,backup,accept,setup.timestamp+DAY),/within/);
  assert.throws(()=>send(setup,backup,roleAction(setup,'shieldFreeze')),/24 hours/);
  assert.throws(()=>send(enroll,backup,roleAction(enroll,'shieldFreeze'),fixtureValue(fixtureValue(getRole(enroll)).readyAt)-1),/24 hours/);
  const confirmed=freeze(enroll);
  assert.throws(()=>send(confirmed,owner,pay(recipient)),/suspension/);
  assert.throws(()=>send(confirmed,owner,{type:'shieldRetire',id:accept.id}),/suspension/);
  assert.throws(()=>send(confirmed,backup,roleAction(confirmed,'shieldFreeze')),/once/);
  const {endsAt,id}=fixtureValue(fixtureValue(acc(confirmed).shield).incident);
  const veto=send(confirmed,owner,{type:'shieldVeto',id});
  assert.throws(()=>send(veto,backup,roleAction(veto,'shieldRecover'),endsAt-1),/unopposed/);
  assert.throws(()=>send(veto,owner,pay(recipient),endsAt-1),/suspension/);
  const released=send(veto,owner,pay(recipient),endsAt);
  assert.throws(()=>send(released,backup,roleAction(released,'shieldFreeze')),/once/);
  const retired=send(released,owner,{type:'shieldRetire',id:accept.id});
  assert.equal(getRole(retired),null);
});

test('emergency freeze blocks third-party debits, takeover requires the second day and retires old permissions',()=>{
  let s=send(enroll,owner,{type:'grant',agent:agent.address,to:recipient.address,amount:200,expiresAt:40*DAY});
  s=send(s,owner,{type:'sponsor',beneficiary:agent.address,amount:2_000,expiresAt:40*DAY});
  s=send(s,owner,{type:'createToken',name:'Test',symbol:'XW',supply:40});
  s=send(s,owner,{type:'approveToken',symbol:'XW',spender:agent.address,amount:20,expiresAt:40*DAY,expected:0});
  s=freeze(s);
  const {claimAt,endsAt}=fixtureValue(fixtureValue(acc(s).shield).incident);
  assert.throws(()=>send(s,agent,{type:'spend',id:first(s.grants).id,amount:10}),/suspended/);
  assert.throws(()=>send(s,agent,{type:'relay',id:first(s.sponsorships).id,to:recipient.address,amount:10}),/suspended/);
  assert.throws(()=>send(s,agent,{type:'transferFromToken',owner:owner.address,to:recipient.address,symbol:'XW',amount:10,expected:1}),/suspended/);
  const action=roleAction(s,'shieldRecover');
  assert.throws(()=>send(s,agent,action,claimAt),/nominated/);
  assert.throws(()=>send(s,backup,action,claimAt-1),/unopposed/);
  assert.throws(()=>send(s,backup,action,endsAt),/unopposed/);
  const recovered=send(s,backup,action,claimAt);
  assert.equal(acc(recovered).controller,backup.address);
  assert.equal(getRole(recovered),null);
  assert.ok(first(recovered.grants).revoked);
  assert.ok(first(recovered.sponsorships).revoked);
  assert.ok(recovered.tokens.XW.allowances[owner.address][agent.address].revoked);
  assert.throws(()=>send(recovered,owner,pay(recipient)),/control/);
  assert.ok(checkSupply(send(recovered,{...backup,address:owner.address},pay(recipient))));
});

test('rotating controllers preserves contact-only restrictions and invalidates all existing standby requests',()=>{
  let s=send(enroll,owner,contact);
  s=send(s,owner,trust,s.timestamp+DAY);
  s=send(s,owner,{type:'rotate',newKey:stranger.address});
  s=send(s,stranger,{type:'acceptRotation',owner:owner.address});
  assert.equal(getRole(s),null);
  assert.deepEqual(fixtureValue(acc(s).shield).contacts,{});
  assert.equal(fixtureValue(acc(s).shield).restricted,true);
  assert.throws(()=>send(s,{...stranger,address:owner.address},pay(recipient)),/trusted recipient/);
});

test('completed guardian and standby recovery retire old multisig proposals before the other member can approve',()=>{
  let s=send(enroll,owner,{type:'createMultisig',members:[owner.address,agent.address],threshold:2,amount:500});
  const vault=first(s.multisigs).id;
  s=send(s,owner,{type:'proposePayment',vault,to:recipient.address,amount:100});
  const id=first(s.payments).id;
  const frozen=freeze(s);
  const standby=send(frozen,backup,roleAction(frozen,'shieldRecover'),fixtureValue(fixtureValue(acc(frozen).shield).incident).claimAt);
  let guarded=send(s,owner,guardSet(bank,recipient));
  guarded=send(guarded,bank,vote(owner,stranger));
  guarded=send(guarded,recipient,vote(owner,stranger));
  const recovered=send(guarded,stranger,{type:'claim',owner:owner.address},fixtureValue(fixtureValue(acc(guarded).recovery).readyAt));
  for(const state of [standby,recovered]){
    assert.equal(state.payments[id].status,'cancelled');
    assert.throws(()=>send(state,agent,{type:'approvePayment',id}),/closed/);
    assert.equal(state.multisigs[vault].balance,500);
    assert.ok(checkSupply(state));
  }
});

test('browser suite 03 reservations verify against an independently pinned native suite 04 committee',async()=>{
  const validators=Array.from({length:4},generateFastWallet);
  const keys=validators.map(v=>v.publicKey);
  const genesis=createDevGenesis(bank.address,keys);
  const origin=genesisBlock(genesis,keys);
  // Pin the genesis before building the payment. Neither a remote RPC's
  // account balances nor an embedded replacement pin is trusted.
  const pin=origin.hash;
  const {wallet}=await createWallet(randomBytes(24).toString('hex'),3);
  try {
    const blocks:import('../backend/network/protocol.mjs').Block[]=[origin];
    let state=genesis;
    function append(transaction:import('../backend/records.mjs').Transaction,at: number){
      const step=buildBlock(blocks.at(-1),state,[transaction],at,applyBlock);
      const votes=validators.map(({publicKey,privateKey},i)=>({
        id:i+1,signature:envelopeSigner(4,publicKey,privateKey).sign(voteBytes(i+1,step.block.hash)),
      }));
      state=step.state;
      blocks.push({...step.block,votes});
    }
    append(tx(state,bank,pay(wallet,500)),1);
    const instruction=sign(wallet,1,{...reserve,network:genesis.network});
    assert.equal(Buffer.from(instruction.publicKey,'base64')[0],3);
    for (const offset of [1,3310]) {
      const bytes=Buffer.from(instruction.signature,'base64');
      bytes[offset]^=1;
      assert.throws(()=>append({...instruction,signature:bytes.toString('base64')},2),/signature/);
    }
    append(instruction,2);
    append(tx(state,recipient,{type:'shieldRelease',id:instruction.id}),30_002);
    assert.equal(acc(state,wallet).balance,300);
    assert.equal(acc(state,recipient).balance,200);
    const tip=fixtureValue(blocks.at(-1)).hash;
    const snapshot={format:'OTH-SNAPSHOT-3',keys,genesis,blocks,state,tip};
    assert.equal(verifySnapshot(snapshot,pin).transactions,3);
    assert.deepEqual(verifyTip(snapshot,blocks.at(-1),pin,tip),{votes:4,signatures:8,hybrid:true});
    assert.throws(()=>verifySnapshot(snapshot,'0'.repeat(64)),/pin/);
    const altered=structuredClone(snapshot);
    altered.state.shieldSends[instruction.id].amount++;
    assert.throws(()=>verifySnapshot(altered,pin),/state mismatch/);
    const stale=structuredClone(blocks.at(-1));
    fixtureValue(stale).votes.splice(2);
    assert.throws(()=>verifyTip(snapshot,stale,pin,tip),/certificate/);
  } finally {wallet.secretKey.fill(0);}
});
