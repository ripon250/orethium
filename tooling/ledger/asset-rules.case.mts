import {fixtureValue} from '../tools/fixture.mjs';
type MutatedToken = Required<Omit<import('../backend/records.mjs').Token,'initialSupply'>> & {initialSupply?:number};
import type {Action, LedgerState} from '../backend/records.mjs';
type FixtureWallet = {address:string,publicKey:string,privateKey:string,algorithm?:number};
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  applyBlock, applyBlockAsync, checkSupply, createDevGenesis, generateEnvelopeWallet, generateFastWallet, generateWallet,
  signTx, verifyTx, PREMINE, UNIT, DAY,
} from './index.mjs';
import {creatorFeeMilliPct} from '../web/tiers.js';

const [bank, alice, bob, carol, dave] = Array.from({length:5},generateFastWallet);
const committee = Array.from({length:4},() => generateFastWallet().publicKey);
const symbol = 'TIDE';
const issue = {type:'createToken',symbol,name:'Tide',supply:1000 * UNIT};
const base = () => createDevGenesis(bank.address,committee);
const sign = (s: LedgerState,w: FixtureWallet,action: Action) => signTx(w,(s.accounts[w.address]?.nonce ?? 0)+1,{network:s.network,...action});
const commit = (s: LedgerState,w: FixtureWallet,a: Action,at=s.timestamp+1) => applyBlock(s,[sign(s,w,a)],s.height+1,at);
const token = (s:LedgerState) => s.tokens[symbol];
const launched = () => commit(base(),alice,issue);
const balance = (s: LedgerState,w: FixtureWallet) => token(s).balances[w.address] ?? 0;
const approve = (expected=0, amount=300*UNIT, spender=bob) =>
  ({type:'approveToken',symbol,spender:spender.address,expected,amount,expiresAt:500});
const revoke = (expected: number) => ({type:'revokeToken',symbol,spender:bob.address,expected});
const spend = (expected=1,amount=50*UNIT,to=carol) =>
  ({type:'transferFromToken',symbol,owner:alice.address,to:to.address,expected,amount});
const burn = (amount: number) => ({type:'burnToken',symbol,amount});
const lock = (amount: number,unlockAt=300) => ({type:'lockToken',symbol,amount,unlockAt});
const release = (id: string) => ({type:'unlockToken',symbol,id});
const grant = (s: LedgerState,w=bob) => fixtureValue(token(s).allowances)[alice.address][w.address];
const move = (w: FixtureWallet,amount: number) => ({type:'sendToken',symbol,to:w.address,amount});

test('each token spender has a signed independent revision, cap and owner, with explicit revocation', () => {
  const before = launched();
  const s = commit(commit(before,alice,approve()),alice,approve(0,UNIT,dave));
  assert.equal(balance(s,alice),1000*UNIT);
  assert.throws(()=>commit(s,carol,spend(0)),/missing/);
  assert.throws(()=>commit(s,bob,spend(1,301*UNIT)),/remaining/);
  assert.throws(()=>commit(s,bob,spend(1,UNIT,alice)),/destination/);
  const partial = commit(s,bob,spend());
  assert.equal(balance(partial,alice),950*UNIT);
  assert.equal(balance(partial,carol),50*UNIT);
  assert.equal(grant(partial).remaining,250*UNIT);
  assert.equal(grant(partial).revision,2);
  assert.deepEqual(grant(partial,dave),grant(s,dave));
  for (const op of [approve(1), revoke(1)]) assert.throws(()=>commit(partial,alice,op),/revision/);
  assert.throws(()=>commit(partial,bob,spend(1)),/revision/);
  const replaced = commit(partial,alice,approve(2,100*UNIT));
  assert.equal(grant(replaced).remaining,100*UNIT);
  const cleared = commit(replaced,alice,revoke(3));
  assert.equal(grant(cleared).remaining,0);
  assert.equal(grant(cleared).revoked,true);
  assert.throws(()=>commit(cleared,bob,spend(4)),/revoked/);
  assert.throws(()=>commit(cleared,alice,approve()),/revision/);
  const renewed = commit(cleared,alice,approve(4));
  const paid = commit(renewed,bob,spend(5,300*UNIT,bob));
  assert.equal(balance(paid,bob),300*UNIT);
  assert.equal(grant(paid).remaining,0);
  assert.throws(()=>commit(paid,bob,spend(6,1)),/remaining/);
  assert.equal(paid.issued,PREMINE);
});

test('allowance compares the signed revision on execution and never reserves owner funds', async () => {
  const s = commit(launched(),alice,approve());
  const original = structuredClone(s);
  const txs = [sign(s,bob,spend()),sign(s,alice,approve(1))];
  assert.throws(()=>applyBlock(s,txs,3,3),/revision/);
  await assert.rejects(applyBlockAsync(s,txs,3,3),/revision/);
  assert.deepEqual(s,original);
  const valid = [txs[0],sign(s,alice,approve(2))];
  assert.deepEqual(await applyBlockAsync(s,valid,3,3),applyBlock(s,valid,3,3));
  assert(typeof txs[0].action.expected==='number');
  txs[0].action.expected++;
  assert.equal(verifyTx(txs[0]),false);
  const moved = commit(s,alice,move(carol,975*UNIT));
  assert.throws(()=>commit(moved,bob,spend()),/Insufficient token/);
  const accepted = commit(moved,bob,spend(1,25*UNIT),499);
  assert.equal(balance(accepted,alice),0);
  assert.throws(()=>commit(s,bob,spend(),500),/expired/);
  assert.throws(()=>commit(s,bob,spend(),501),/expired/);
  assert.equal(grant(commit(s,alice,{...approve(1),expiresAt:550},501)).revision,2);
});

test('allowance and lock times use the block clock with a positive 365-day maximum', () => {
  const s = launched();
  for (const end of [0,1,2,3+365*DAY]) {
    assert.throws(()=>commit(s,alice,lock(1,end),2),/365 days/);
    assert.throws(()=>commit(s,alice,{...approve(),expiresAt:end},2),/365 days/);
  }
  assert.ok(commit(s,alice,lock(1,2+365*DAY),2));
  assert.ok(commit(s,alice,{...approve(),expiresAt:2+365*DAY},2));
  for (const a of [approve(0,0),approve(0,-1),approve(0,1000*UNIT+1),approve(0,1,alice),
    {...approve(),spender:'OTH'},approve(-1),{...approve(),expected:'0'},lock(0),burn(0),burn(-1)]) {
    assert.throws(()=>commit(s,alice,a));
  }
});

test('an owner lock excludes all debits until a single full release to its original account', () => {
  const s = commit(launched(),alice,approve());
  const pending = commit(s,alice,lock(900*UNIT));
  const [id] = Object.keys(fixtureValue(token(pending).locks));
  assert.equal(balance(pending,alice),100*UNIT);
  assert.equal(token(pending).supply,1000*UNIT);
  assert.throws(()=>commit(pending,bob,spend(1,101*UNIT)),/Insufficient token/);
  for (const a of [move(bob,101*UNIT),burn(101*UNIT),lock(101*UNIT)]) {
    assert.throws(()=>commit(pending,alice,a),/Insufficient token/);
  }
  assert.throws(()=>commit(pending,bob,release(id),300),/Only the lock owner/);
  assert.throws(()=>commit(pending,alice,release(id),299),/not matured/);
  assert.throws(()=>commit(pending,alice,{...release(id),to:bob.address},300),/fields/);
  const mature = applyBlock(pending,[],pending.height+1,300);
  assert.equal(balance(mature,alice),100*UNIT);
  assert.ok(checkSupply(mature));
  const released = commit(pending,alice,release(id),300);
  assert.equal(balance(released,alice),1000*UNIT);
  assert.deepEqual(token(released).locks,{});
  assert.throws(()=>commit(released,alice,release(id)),/released/);
  assert.throws(()=>commit(released,alice,release('constructor')),/Unknown/);
});

test('delegated token transfers respect the signing policy of an owner without a Shield profile', async () => {
  const compatible=generateEnvelopeWallet(3), legacy=generateWallet();
  for(const [owner,spender,genesis] of [
    [alice,compatible,base()],
    [compatible,legacy,createDevGenesis(bank.address,Array.from({length:4},()=>generateWallet().publicKey))],
  ]){
    const s=commit(commit(genesis,owner,issue),owner,approve(0,UNIT,spender));
    assert.equal(s.accounts[owner.address].shield,undefined);
    const action={...spend(1,UNIT),owner:owner.address};
    const signed=sign(s,spender,action);
    const all=[signed,sign(s,bank,{type:'transfer',to:dave.address,amount:1})];
    assert.throws(()=>applyBlock(s,all,3,3),/owner signature policy/);
    await assert.rejects(applyBlockAsync(s,all,3,3),/owner signature policy/);
    assert.equal(fixtureValue(token(s).allowances)[owner.address][spender.address].remaining,UNIT);
    assert.equal(balance(s,carol),0);
    const replacement=commit(s,owner,approve(0,UNIT,bob));
    const paid=commit(replacement,bob,action);
    assert.equal(balance(paid,carol),UNIT);
    assert.ok(checkSupply(paid));
  }
});

test('controller rotation and guardian recovery cancel outstanding grants and retain owner locks', () => {
  const s = commit(commit(launched(),alice,approve()),alice,lock(10*UNIT));
  let changed = commit(s,alice,{type:'rotate',newKey:dave.address});
  changed = commit(changed,dave,{type:'acceptRotation',owner:alice.address});
  assert.equal(grant(changed).revoked,true);
  assert.equal(grant(changed).revision,2);
  assert.deepEqual(token(changed).locks,token(s).locks);
  assert.throws(()=>commit(changed,bob,spend(2)),/revoked/);
  assert.throws(()=>commit(changed,alice,burn(1)),/control/);
  const action = {type:'recover',owner:alice.address,newKey:dave.address};
  let recovered = commit(s,alice,{type:'guardians',guardians:[bob.address,carol.address],threshold:2});
  recovered = commit(commit(recovered,bob,action),carol,action);
  recovered = commit(recovered,dave,{type:'claim',owner:alice.address},recovered.timestamp+DAY);
  assert.equal(grant(recovered).revoked,true);
  assert.deepEqual(token(recovered).locks,token(s).locks);
});

test('burn retires only the signer’s liquid units, preserves OTH and cannot free a ticker', () => {
  let s = commit(launched(),alice,move(carol,UNIT));
  assert.throws(()=>commit(s,bob,burn(1)),/Insufficient token/);
  assert.throws(()=>commit(s,alice,{...burn(1),owner:carol.address}),/fields/);
  s = commit(s,carol,burn(UNIT));
  assert.equal(token(s).supply,999*UNIT);
  assert.equal(token(s).burned,UNIT);
  assert.equal(balance(s,carol),0);
  s = commit(s,alice,burn(999*UNIT));
  assert.equal(token(s).initialSupply,1000*UNIT);
  assert.equal(token(s).burned,1000*UNIT);
  assert.equal(token(s).supply,0);
  assert.equal(s.issued,PREMINE);
  assert.throws(()=>commit(s,alice,issue),/already issued/);
  assert.ok(checkSupply(s));
});

test('tiered reserves and holder fees account for a smaller supply after a burn and open locks', () => {
  let s = commit(base(),bank,{type:'transfer',to:alice.address,amount:100*UNIT});
  s = commit(s,alice,{...issue,tiered:true,feePolicy:{mode:'holders'}});
  s = commit(s,alice,{type:'createPool',symbol,oth:50*UNIT,token:100*UNIT});
  while (s.height < 10) s = applyBlock(s,[],s.height+1,s.timestamp+1);
  const pool = s.pools[symbol];
  assert.equal(creatorFeeMilliPct(pool),950);
  assert.equal(token(s).holderSnapshot[alice.address],900*UNIT);
  s = commit(s,alice,burn(300*UNIT));
  assert.equal(token(s).holderSnapshot[alice.address],900*UNIT);
  assert.equal(token(s).supply,700*UNIT);
  assert.deepEqual(s.pools[symbol],{...pool,supply:700*UNIT});
  assert.equal(creatorFeeMilliPct(s.pools[symbol]),300);
  s = commit(s,alice,lock(100*UNIT));
  s = commit(s,alice,move(carol,200*UNIT));
  s = commit(s,bank,{type:'swap',symbol,side:'buy',amount:10*UNIT,minOut:1,expiresAt:500,maxCreatorFeeMilliPct:300});
  assert.equal(token(s).feeVault,30000);
  while (s.height < 20) s = applyBlock(s,[],s.height+1,s.timestamp+1);
  assert.deepEqual(token(s).feePaid,{[alice.address]:30000});
  assert.equal(token(s).holderSnapshot[alice.address],300*UNIT);
  assert.equal(token(s).holderSnapshot[carol.address],200*UNIT);
  assert.equal(token(s).feeVault,0);
  assert.equal(s.issued,PREMINE);
  assert.ok(checkSupply(s));
});

test('native coin, malformed fields, legacy signatures and cross-network transactions fail closed', () => {
  const s = launched();
  for (const a of [approve(),revoke(1),spend(),lock(1),release('A'.repeat(64)),burn(1)]) {
    for (const symbol of ['OTH','BAD','constructor']) assert.throws(()=>commit(s,bank,{...a,symbol}),/issued token/);
    assert.throws(()=>commit(s,alice,{...a,other:true}),/fields/);
    assert.throws(()=>commit(s,alice,{...a,network:'0'.repeat(64)}),/installation/);
  }
  assert.throws(()=>commit(s,generateWallet(),approve()),/Hybrid/);
  assert.equal(s.accounts[bank.address].balance,base().accounts[bank.address].balance);
});

test('invariant checks detect malformed allowance, lock, burn and balance records', () => {
  const s = commit(commit(commit(launched(),alice,approve()),alice,lock(20)),alice,burn(1));
  const [id] = Object.keys(fixtureValue(token(s).locks));
  for (const mutate of [
    (t:MutatedToken)=>t.burned++,(t:MutatedToken)=>delete t.initialSupply,(t:MutatedToken)=>t.balances[alice.address]++,
    (t:MutatedToken)=>{ t.locks[id].owner='OTH'; },(t:MutatedToken)=>t.locks[id].amount++,(t:MutatedToken)=>{ t.locks[id].unlockAt=1; },
    (t:MutatedToken)=>{ t.allowances[alice.address][bob.address].revision=-1; },
    (t:MutatedToken)=>t.allowances[alice.address][bob.address].remaining++,
    (t:MutatedToken)=>{ t.allowances[alice.address][bob.address].revoked=true; },
  ]) {
    const broken = structuredClone(s);
    const target=token(broken);
    assert(target.locks && target.allowances && typeof target.burned==='number');
    mutate(target as MutatedToken);
    assert.throws(()=>checkSupply(broken),/invariant/);
  }
});
