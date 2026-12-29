import type {Action, LedgerState} from '../backend/records.mjs';
type FixtureWallet = {address:string,publicKey:string,privateKey:string,algorithm?:number};
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {generateKeyPairSync, sign, verify} from 'node:crypto';
import {applyBlock,applyBlockAsync,checkSupply,createDevGenesis,createGenesis,generateWallet,signTx,UNIT,DAY} from './index.mjs';
import {makeSafeKey,safeIntent,safePublicKey,signSafe} from '../web/safe-crypto.js';
import {safeIntent as nativeIntent} from '../web/safe-intent.js';

const [treasury,owner,receiver,other,g1,g2,replacement]=Array.from({length:7},generateWallet);
const pair=makeSafeKey();
const amount=20*UNIT;
function next(s: LedgerState,w: FixtureWallet) {return (s.accounts[w.address]?.nonce??0)+1}
function tx(s: LedgerState,w: FixtureWallet,action: Action,alias=w.address,nonce=(s.accounts[alias]?.nonce??0)+1) {
  return signTx({...w,address:alias},nonce,{...action,network:s.network});
}
function apply(s: LedgerState,...txs:import('../backend/records.mjs').Transaction[]) {return applyBlock(s,txs,s.height+1,s.timestamp+1)}
function send(s: LedgerState,w: FixtureWallet,action: Action) {return apply(s,tx(s,w,action))}
function fund() {
  const s=createDevGenesis(treasury.address);
  return send(s,treasury,{type:'transfer',to:owner.address,amount:100*UNIT});
}
function approved(s: LedgerState,action: Action,signer=owner.address) {
  const args=[s.network,owner.address,next(s,owner),action,signer];
  assert.equal(safeIntent(...args),nativeIntent(...args));
  return {...action,proof:signSafe(pair.secret,...args)};
}
const funded=fund();
const opening=approved(funded,{type:'createSafe',key:pair.key,amount});
const creation=tx(funded,owner,opening);
const id=creation.id;
const locked=apply(funded,creation);
const release={type:'withdrawSafe',id,to:receiver.address,amount:7*UNIT};
const approval=approved(locked,release);
const withdrawal=tx(locked,owner,approval);
const changed=(x: string|string[])=>(x[0]==='a'?'b':'a')+x.slice(1);

test('browser SLH proofs match native verification and both balances conserve supply',async()=>{
  assert.equal(pair.key,safePublicKey(pair.secret));
  assert.equal(pair.secret.length,128);
  assert.equal(opening.proof.length,15712);
  assert.equal(Object.hasOwn(funded,'safes'),false);
  assert.equal(locked.safes[id].balance,amount);
  assert.equal(locked.accounts[owner.address].balance,80*UNIT);
  assert.ok(checkSupply(locked));
  const signed=apply(locked,withdrawal);
  assert.equal(signed.safes[id].balance,13*UNIT);
  assert.equal(signed.accounts[receiver.address].balance,7*UNIT);
  assert.equal(signed.accounts[owner.address].spentToday,27*UNIT);
  assert.equal(signed.issued,funded.issued);
  const ordered=apply(funded,creation,withdrawal);
  assert.deepEqual(await applyBlockAsync(funded,[creation,withdrawal],2,funded.timestamp+1),ordered);
  const final=approved(signed,{...release,to:owner.address,amount:13*UNIT});
  const emptied=send(signed,owner,final);
  assert.equal(emptied.accounts[owner.address].balance,93*UNIT);
  assert.equal(emptied.safes[id].balance,0);
  assert.throws(()=>send(emptied,owner,approval),/Insufficient locked/);
  assert.ok(checkSupply(emptied));
});

test('strict receipt encoding, registration proof, account ownership and exact withdrawal intent',()=>{
  for(const action of [
    {...opening,key:changed(pair.key)}, {...opening,amount:amount-1},
    {...opening,proof:changed(opening.proof)}, {...opening,proof:opening.proof.toUpperCase()},
    {...opening,proof:opening.proof.slice(0,-2)}, {...opening,proof:null},
    {...opening,role:'admin'},
  ]) assert.throws(()=>send(funded,owner,action),/SLH-DSA|Unexpected/);
  assert.throws(()=>send(funded,owner,{type:'createSafe',amount,key:pair.key}),/missing/);
  assert.throws(()=>send(funded,owner,{...opening,proof:opening.proof+'00'}),/Unsupported/);
  assert.throws(()=>tx(funded,owner,{type:'transfer',to:other.address,amount:1,memo:opening.proof}),/Unsupported/);
  assert.throws(()=>send(locked,other,approval),/owner/);
  assert.throws(()=>apply(locked,tx(locked,other,approval,owner.address)),/control/);
  assert.throws(()=>send(locked,owner,{...approval,id:'A'.repeat(64)}),/Unknown safe/);
  assert.throws(()=>send(locked,owner,{...approval,amount:1}),/SLH-DSA/);
  assert.throws(()=>send(locked,owner,{...approval,to:other.address}),/SLH-DSA/);
  assert.throws(()=>send(locked,owner,{...approval,proof:opening.proof}),/SLH-DSA/);
  assert.throws(()=>send(locked,owner,{...approval,key:pair.key}),/Unexpected/);
  assert.throws(()=>send(locked,owner,{...approval,amount:amount+1}),/Insufficient locked/);
  const edited=structuredClone(withdrawal);
  edited.signature=edited.signature.replace(/^./,(c: string)=>c==='A'?'B':'A');
  assert.throws(()=>apply(locked,edited),/ML-DSA/);
  assert.equal(locked.safes[id].balance,amount);
  assert.equal(locked.accounts[receiver.address],undefined);
});

test('the same proof cannot cross networks, nonces or vault IDs',()=>{
  const s=createDevGenesis(other.address);
  const otherNet=send(s,other,{type:'transfer',to:owner.address,amount:100*UNIT});
  assert.throws(()=>send(otherNet,owner,opening),/SLH-DSA/);
  const paid=apply(locked,withdrawal);
  assert.throws(()=>apply(paid,withdrawal),/nonce/);
  assert.throws(()=>send(paid,owner,approval),/SLH-DSA/);
  const second=tx(locked,owner,approved(locked,{type:'createSafe',amount,key:pair.key}));
  const both=apply(locked,second);
  const first=approved(both,release);
  assert.throws(()=>send(both,owner,{...first,id:second.id}),/SLH-DSA/);
  assert.equal(both.safes[second.id].balance,amount);
  assert.throws(()=>applyBlock(createGenesis(owner.address),[signTx(owner,1,opening)],1,1),/Development/);
});

test('daily controls charge each deposit and release and preserve atomic failure',()=>{
  const limit=send(funded,owner,{type:'limit',amount:18*UNIT});
  assert.throws(()=>send(limit,owner,opening),/Daily spending/);
  const capped=send(locked,owner,{type:'limit',amount:25*UNIT});
  const good=tx(capped,owner,approved(capped,release));
  assert.throws(()=>apply(capped,good),/Daily spending/);
  const tomorrow=applyBlock(capped,[good],capped.height+1,DAY+1);
  assert.equal(tomorrow.accounts[owner.address].spentToday,7*UNIT);
  assert.throws(()=>apply(locked,withdrawal,withdrawal),/nonce/);
  assert.equal(locked.safes[id].balance,amount);
  const corrupt=structuredClone(locked);
  corrupt.safes[id].balance++;
  assert.throws(()=>checkSupply(corrupt),/Safe record/);
  const missing=structuredClone(locked);
  delete missing.safes[id];
  assert.throws(()=>checkSupply(missing),/OTH supply/);
});

test('guardian recovery replaces only the ML-DSA controller and cannot authorize a safe',()=>{
  let s=send(locked,owner,{type:'guardians',guardians:[g1.address,g2.address],threshold:2});
  const recover={type:'recover',owner:owner.address,newKey:replacement.address};
  s=send(s,g1,recover);
  s=send(s,g2,recover);
  const oldApproval=approved(s,release);
  const claim=tx(s,replacement,{type:'claim',owner:owner.address});
  s=applyBlock(s,[claim],s.height+1,s.timestamp+DAY);
  assert.equal(s.accounts[owner.address].controller,replacement.address);
  assert.throws(()=>send(s,owner,oldApproval),/control/);
  assert.throws(()=>apply(s,tx(s,replacement,oldApproval,owner.address)),/SLH-DSA/);
  assert.throws(()=>apply(s,tx(s,replacement,release,owner.address)),/missing/);
  const proof=approved(s,release,replacement.address);
  s=apply(s,tx(s,replacement,proof,owner.address));
  assert.equal(s.accounts[receiver.address].balance,7*UNIT);
  assert.equal(s.safes[id].key,pair.key);
});

test('a native SLH-DSA-SHA2-128s registration also verifies on the ledger',()=>{
  const native=generateKeyPairSync('slh-dsa-sha2-128s');
  const key=native.publicKey.export({format:'raw-public'}).toString('hex');
  const action={type:'createSafe',key,amount:1};
  const msg=Buffer.from(nativeIntent(funded.network,owner.address,1,action));
  const bytes=sign(null,msg,native.privateKey);
  assert.equal(verify(null,msg,native.publicKey,bytes),true);
  assert.equal(bytes.length,7856);
  const signed=tx(funded,owner,{...action,proof:bytes.toString('hex')});
  assert.equal(apply(funded,signed).safes[signed.id].balance,1);
});
