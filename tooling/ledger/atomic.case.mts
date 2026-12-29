import type {Action, LedgerState} from '../backend/records.mjs';
type FixtureWallet = {address:string,publicKey:string,privateKey:string,algorithm?:number};
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {applyBlock,applyBlockAsync,createDevGenesis,generateFastWallet,signTx,checkSupply} from './index.mjs';
import {planDigest} from './atomic.mjs';

const [bank,owner,alice,bob,newKey]=Array.from({length:5},()=>generateFastWallet());
const initial=createDevGenesis(bank.address,Array.from({length:4},()=>generateFastWallet().publicKey));
const send=(s: LedgerState,w: FixtureWallet,a: Action,nonce=(s.accounts[w.address]?.nonce??0)+1)=>signTx(w,nonce,{...a,network:s.network});
const next=(s: LedgerState,...txs:import('../backend/records.mjs').Transaction[])=>applyBlock(s,txs,s.height+1,s.timestamp+1);
const payments=[{type:'transfer',to:alice.address,amount:21},{type:'transfer',to:bob.address,amount:28,memo:'second'}];
const funded=next(initial,send(initial,bank,{type:'transfer',to:owner.address,amount:50}));
/** @param {Array<{type:string,to?:string,amount?:number,memo?:string,payments?:{to:string,amount:number}[]}>} [actions] */
function part(i:number,prevHeight=0,actions:Array<{type:string,to?:string,amount?:number,memo?:string,payments?:{to:string,amount:number}[]}>=payments){
  return {...actions[i],type:actions[i].type==='transfer'?'atomicTransfer':'atomicPayout',
    part:i,parts:actions.length,plan:planDigest(actions),until:100,prevHeight};
}
const a=send(funded,owner,part(0)),staged=next(funded,a);
const b=send(staged,owner,part(1,staged.height));
test('one debit and all credits at the final authenticated part, with no mutation of earlier states',async()=>{
  const before=structuredClone(staged);
  assert.equal(staged.accounts[owner.address].spentToday,0);
  assert.equal(staged.accounts[owner.address].balance,50);
  assert.equal(staged.accounts[alice.address],undefined);
  const after=next(staged,b);
  assert.equal(after.accounts[alice.address].balance,21);
  assert.equal(after.accounts[bob.address].balance,28);
  assert.equal(after.accounts[owner.address].balance,1);
  assert.equal(after.accounts[owner.address].spentToday,49);
  assert.equal(after.accounts[owner.address].pendingBatch,undefined);
  assert.throws(()=>next(after,b),/nonce/);
  assert.deepEqual(staged,before);
  const inline=await applyBlockAsync(funded,[a,send(funded,owner,part(1),2)],staged.height,staged.timestamp);
  assert.equal(inline.accounts[bob.address].balance,28);
  assert(checkSupply(after)&&checkSupply(inline));
});

test('expiry, substitution, changed link, missing prefix and either damaged signature fail closed',()=>{
  const before=structuredClone(staged);
  for(const change of [{amount:27},{plan:'a'.repeat(64)},{prevHeight:0},{part:2},{parts:3},{until:101},{to:alice.address}]){
    const bad=send(staged,owner,{...part(1,staged.height),...change});
    assert.throws(()=>next(staged,bad),/atomic/i);
  }
  assert.throws(()=>next(funded,send(funded,owner,part(1))),/sequence/);
  for(const at of [1,3310]){
    const sig=Buffer.from(b.signature,'base64');
    sig[at]^=1;
    assert.throws(()=>next(staged,{...b,signature:sig.toString('base64')}),/signature/i);
  }
  assert.throws(()=>applyBlock(staged,[b],staged.height+1,100),/expired/);
  const expired=applyBlock(staged,[],staged.height+1,100);
  assert.equal(expired.accounts[owner.address].pendingBatch,undefined);
  assert.equal(expired.accounts[owner.address].balance,50);
  assert.deepEqual(staged,before);
});

test('another owner transaction or controller handoff abandons the prefix without releasing funds',()=>{
  const replaced=next(staged,send(staged,owner,{type:'limit',amount:33}));
  assert.equal(replaced.accounts[owner.address].pendingBatch,undefined);
  assert.throws(()=>next(replaced,send(replaced,owner,part(1,staged.height))),/sequence/);
  const nomination=next(funded,send(funded,owner,{type:'rotate',newKey:newKey.address}));
  const partial=next(nomination,send(nomination,owner,part(0)));
  const rotated=next(partial,send(partial,newKey,{type:'acceptRotation',owner:owner.address}));
  assert.equal(rotated.accounts[owner.address].pendingBatch,undefined);
  assert.equal(rotated.accounts[owner.address].balance,50);
  assert.throws(()=>next(rotated,send(rotated,owner,part(1,partial.height))),/control/);
  assert.equal(rotated.accounts[alice.address],undefined);
});

test('daily limits and cross-group duplicate destinations are checked at final settlement',()=>{
  const restricted=next(funded,send(funded,owner,{type:'limit',amount:45}));
  const prefix=next(restricted,send(restricted,owner,part(0)));
  assert.throws(()=>next(prefix,send(prefix,owner,part(1,prefix.height))),/Daily spending/);
  assert.equal(prefix.accounts[owner.address].balance,50);
  const repeated=[1,2].map(amount=>({type:'multiTransfer',payments:[{to:alice.address,amount}]}));
  const partial=next(funded,send(funded,owner,part(0,0,repeated)));
  assert.throws(()=>next(partial,send(partial,owner,part(1,partial.height,repeated))),/Duplicate/);
  assert.equal(partial.accounts[alice.address],undefined);
});
