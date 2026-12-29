import {fixtureValue} from '../tools/fixture.mjs';
import type {LedgerState} from '../backend/records.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import {createPrivateKey, createPublicKey, createHash} from 'node:crypto';
import {
  addressFromPublicKey, createDevGenesis, createGenesis, signTx,
  applyBlock, applyBlockAsync, checkSupply, UNIT, SUPPLY,
} from './index.mjs';
import {miningChallenge, validProof, MINING_BITS, MINING_CAP, MINING_REWARD} from './mining.mjs';
import {PREMINE, emissionSchedule, emissionStatus, slotBoundary, ERA_YEARS, HALVING_SLOTS} from './emission.mjs';
import {EPOCH_REWARD, REWARD_RESERVE} from './economy.mjs';

// Public test identities only. The fixed ML-DSA-65 seeds and proof vectors
// let this suite exercise authentic signatures without running a miner.
function fixture(byte:number) {
  const der = Buffer.concat([
    Buffer.from('3034020100300b060960864801650304031204228020','hex'), Buffer.alloc(32,byte),
  ]);
  const key = createPrivateKey({format:'der',type:'pkcs8',key:der});
  const publicKey = createPublicKey(key).export({format:'der',type:'spki'}).toString('base64');
  return {address:addressFromPublicKey(publicKey),publicKey,privateKey:der.toString('base64')};
}
const treasury = fixture(0);
const keys = [1,2,3,4].map(i=>fixture(i).publicKey);
const miner = fixture(5);
const recipient = fixture(6);
const fresh = () => createDevGenesis(treasury.address,keys);
const {network} = fresh();
const first = {type:'mine', network, epoch:0, solution:99248};
const second = {...first, solution:71470};
const later = {...first, epoch:1, solution:232280};
const tx = (a:import('../backend/records.mjs').Action,n=1) => signTx(miner,n,a);
const apply = (s: LedgerState, ...txs:import('../backend/records.mjs').Transaction[]) => applyBlock(s,txs,s.height+1,s.timestamp+1);
function until(s: LedgerState,height: number) {
  while (s.height < height) s = apply(s);
  return s;
}

test('mining challenge and big-endian work hash match the fixed 18-bit test vector', () => {
  assert.equal(MINING_BITS,18);
  assert.equal(MINING_REWARD,3_802_570_652);
  assert.equal(MINING_CAP,800_000_000 * UNIT);
  const challenge = miningChallenge(network,miner.address,1,0);
  assert.equal(challenge,'3cd4d6efd197a37e4d3477b8310edcf9502be6f7d5ef10adac482573f9eb296c');
  const packed = Buffer.from(challenge+'000183b0','hex');
  assert.equal(packed.readUInt32BE(32),first.solution);
  assert.equal(createHash('sha256').update(packed).digest('hex'),
    '000023a47cc66a037c43d32138f5f522b00306ca8d73546bea812944902eeadd');
  assert.ok(validProof(challenge,first.solution));
  assert.ok(validProof(miningChallenge(network,miner.address,2,0),second.solution));
  assert.ok(validProof(miningChallenge(network,miner.address,1,1),later.solution));
  for (const v of [-1, -0, 1.5, null, String(first.solution), 0x100000000, 0x100000000+first.solution]) {
    assert.equal(validProof(challenge,v),false);
  }
  for (const malformed of [challenge.slice(1),challenge.toUpperCase(),challenge+'00',null]) {
    assert.equal(validProof(malformed,first.solution),false);
  }
  assert.throws(()=>miningChallenge(network,miner.address,0,0));
  assert.throws(()=>miningChallenge(network,miner.address,1,-1));
  assert.throws(()=>miningChallenge(network,miner.address.toUpperCase(),1,0));
});

test('a fresh account mints spendable OTH without spending staking reserves or paying fees', async () => {
  const initial = fresh();
  const earned = apply(initial,tx(first));
  const a = earned.accounts[miner.address];
  assert.equal(a.balance,MINING_REWARD);
  assert.equal(a.mined,MINING_REWARD);
  assert.equal(a.nonce,1);
  assert.equal(earned.economy.reserve,REWARD_RESERVE);
  assert.equal(earned.economy.mined,MINING_REWARD);
  assert.equal(earned.economy.distributed,0);
  assert.equal(earned.economy.claimed,0);
  assert.equal(earned.economy.fees,0);
  assert.equal(earned.supply,SUPPLY);
  assert.equal(earned.issued, PREMINE + MINING_REWARD);
  assert.ok(checkSupply(earned));
  assert.throws(()=>apply(earned,tx({type:'claimRewards',network},2)), /No earned/);
  assert.equal(initial.economy.mined, 0);
  assert.ok(!Object.hasOwn(initial.accounts,miner.address));
  const payment = {type:'transfer',network,to:recipient.address,amount:MINING_REWARD};
  const block = [tx(first),tx(payment,2)];
  const result = await applyBlockAsync(initial,block,1,1);
  assert.deepEqual(result,apply(initial,...JSON.parse(JSON.stringify(block))));
  assert.equal(result.accounts[miner.address].balance,0);
  assert.equal(result.accounts[miner.address].mined,MINING_REWARD);
  assert.equal(result.accounts[recipient.address].balance,MINING_REWARD);
  assert.ok(checkSupply(result));
  await assert.rejects(applyBlockAsync(initial,[block[0],tx({...payment,amount:MINING_REWARD+1},2)],1,1),/balance/);
  assert.deepEqual(initial,fresh());
});

test('signed work is bound to the installation, account, nonce and epoch', () => {
  const initial = fresh();
  const signed = tx(first);
  const earned = apply(initial,signed);
  assert.throws(()=>apply(earned,signed),/nonce/);
  assert.throws(()=>apply(earned,tx(first,2)),/proof/);
  assert.throws(()=>apply(initial,signTx(recipient,1,first)),/proof/);
  assert.throws(()=>apply(initial,signTx(treasury,1,first)),/Treasury/);
  assert.throws(()=>apply(initial,tx({...first,solution:first.solution+1})),/proof/);
  assert.throws(()=>apply(initial,tx({...first,solution:0x100000000+first.solution})),/proof/);
  assert.throws(()=>apply(initial,tx({...first,reward:UNIT})),/fields/);
  assert.throws(()=>apply(initial,{...signed,action:{...first,solution:1}}),/ID mismatch/);
  assert.throws(()=>apply(initial,{...signed,signature:tx(later).signature}),/signature/);
  const alternate = createDevGenesis(treasury.address,[...keys].reverse());
  assert.throws(()=>apply(alternate,signed), /network binding/);
  assert.throws(()=>apply(alternate,tx({...first,network:alternate.network})), /proof/);
  assert.throws(()=>apply(createGenesis(treasury.address),signed),/economy/);
  assert.deepEqual(initial,fresh());
});

test('the boundary block accepts its parent epoch and settles staking first', async () => {
  const before = until(fresh(),9);
  assert.throws(()=>apply(before,tx(later)), /epoch/);
  const batch = [tx(first)];
  const boundary = await applyBlockAsync(before,batch,10,10);
  assert.deepEqual(boundary,apply(before,...batch));
  assert.equal(boundary.economy.epoch,1);
  assert.equal(boundary.economy.distributed,EPOCH_REWARD);
  assert.equal(boundary.economy.mined,MINING_REWARD);
  assert.equal(boundary.economy.reserve,REWARD_RESERVE-EPOCH_REWARD);
  assert.ok(checkSupply(boundary));
  const after = apply(before);
  assert.throws(()=>apply(after,tx(first)), /epoch/);
  assert.equal(apply(after,tx(later)).accounts[miner.address].mined,MINING_REWARD);
  const staked = apply(fresh(),tx(first),tx({type:'stake',network,validator:2,amount:MINING_REWARD},2));
  const accrued = until(staked,20);
  const due = accrued.accounts[miner.address].rewards;
  assert.ok(fixtureValue(due)>0);
  const paid = apply(accrued,tx({type:'claimRewards',network},3));
  assert.equal(paid.accounts[miner.address].balance,due);
  assert.equal(paid.economy.claimed,due);
  assert.equal(paid.economy.mined,MINING_REWARD);
  assert.ok(checkSupply(paid));
});

// Model a reconciled ledger with historical work credited to a separate
// miner. The active test wallet must still provide a valid proof.
function withPriorWork(startedAt: number, timestamp: number, prior: number) {
  const s = applyBlock(applyBlock(fresh(),[],1,startedAt),[],2,timestamp);
  s.economy.mined = prior;
  s.issued += prior;
  s.accounts[recipient.address] = {...s.accounts[treasury.address],
    balance:prior,mined:prior,nonce:Math.ceil(prior / MINING_REWARD)};
  assert.ok(checkSupply(s));
  return s;
}

const anchor = Date.UTC(2028,1,29,14,25,3,700);
test('25 two-year eras span exactly 50 UTC years with 105,192 slots each', () => {
  const s = applyBlock(fresh(),[],1,anchor);
  const schedule = emissionSchedule(anchor);
  assert.equal(ERA_YEARS,2);
  assert.equal(HALVING_SLOTS,105_192);
  assert.equal(schedule.length,25);
  assert.equal(schedule[0].endsAt,Date.UTC(2030,1,28,14,25,3,700));
  assert.equal(schedule[1].endsAt,Date.UTC(2032,1,29,14,25,3,700));
  assert.equal(schedule.at(-1).endsAt,Date.UTC(2078,1,28,14,25,3,700));
  assert.equal(schedule.at(-1).lastSlot,2_629_800);
  const century = emissionSchedule(Date.UTC(2096,1,29,14,25,3,700));
  assert.equal(century[1].endsAt,Date.UTC(2100,1,28,14,25,3,700));
  assert.equal(century[3].endsAt,Date.UTC(2104,1,29,14,25,3,700));
  for(const badIndex of [-1,0.5,NaN,HALVING_SLOTS+1]) {
    assert.throws(()=>slotBoundary(schedule[0],badIndex),/slot/);
  }
  let sum = 0;
  for (const [k, period] of schedule.entries()) {
    const {startsAt, endsAt, budget, reward, cumulative} = period;
    assert.equal(startsAt,k ? schedule[k-1].endsAt : anchor);
    assert.equal(period.era,k+1);
    assert.ok([730,731].includes((endsAt-startsAt)/86_400_000));
    assert.equal(slotBoundary(period,0),startsAt);
    assert.equal(slotBoundary(period,HALVING_SLOTS),endsAt);
    assert.equal(period.firstSlot,k*HALVING_SLOTS+1);
    assert.equal(period.lastSlot,(k+1)*HALVING_SLOTS);
    assert.equal(reward,Math.ceil(budget/HALVING_SLOTS));
    assert.equal(Number.isSafeInteger(budget),true);
    if (k) assert.ok(Math.abs(schedule[k-1].budget-2*budget) <= 2);
    assert.equal(cumulative,sum+budget);
    const start = emissionStatus(s,startsAt);
    assert.equal(start.era,k+1);
    assert.equal(start.reward,reward);
    assert.equal(start.slot,period.firstSlot);
    assert.equal(start.slotMs,Math.ceil((endsAt-startsAt)/HALVING_SLOTS));
    assert.equal(start.nextUnlockAt,startsAt+start.slotMs);
    assert.equal(start.nextHalvingAt,k===24 ? null : endsAt);
    assert.equal(start.unlocked,sum+reward);
    const last = slotBoundary(period,HALVING_SLOTS-1);
    assert.equal(endsAt-last,Math.floor((endsAt-startsAt)/HALVING_SLOTS));
    assert.equal(emissionStatus(s,last-1).slot,period.lastSlot-1);
    assert.equal(emissionStatus(s,last).unlocked,cumulative);
    assert.equal(emissionStatus(s,last).slotMs,endsAt-last);
    assert.equal(emissionStatus(s,endsAt-1).slot,period.lastSlot);
    assert.equal(emissionStatus(s,endsAt-1).reward,reward);
    sum = cumulative;
  }
  assert.equal(sum,MINING_CAP);
  assert.equal(PREMINE+sum,SUPPLY);
  assert.throws(()=>{ schedule[0].reward = SUPPLY; });
  assert.throws(()=>emissionSchedule(Number.MAX_SAFE_INTEGER), /calendar/);
  assert.throws(()=>emissionStatus(s,anchor-1), /timestamp/);
});

test('a partial slot clamps its final claim and the next release uses the exact calendar boundary', () => {
  const initial = applyBlock(fresh(),[],1,anchor);
  const unlocked = emissionStatus(initial).unlocked;
  const state = withPriorWork(anchor,anchor+1,unlocked-17);
  const paid = apply(state,tx(first));
  assert.equal(paid.accounts[miner.address].balance,17);
  assert.equal(paid.issued,PREMINE+unlocked);
  assert.equal(emissionStatus(paid).canMine,false);
  const release = emissionStatus(paid).nextUnlockAt;
  assert.equal(release,anchor+599_590);
  assert.throws(()=>applyBlock(paid,[tx(second,2)],4,release-1),/budget exhausted/);
  assert.equal(state.issued,PREMINE+unlocked-17);
  const next = applyBlock(paid,[tx(second,2)],4,release);
  assert.equal(next.accounts[miner.address].mined,17+MINING_REWARD-1);
  assert.equal(next.economy.reserve,REWARD_RESERVE);
  assert.ok(checkSupply(next));
  const premature = structuredClone(paid);
  premature.accounts[miner.address].mined++;
  premature.accounts[miner.address].balance++;
  premature.economy.mined++;
  premature.issued++;
  assert.throws(()=>checkSupply(premature),/schedule/);
});

test('unclaimed slot budget carries over but two valid proofs cannot settle in the same block', async () => {
  const initial = applyBlock(fresh(),[],1,anchor);
  const timestamp = slotBoundary(emissionSchedule(anchor)[0],1);
  const batch = [tx(first),tx(second,2)];
  const twoSlots = 7_605_141_303;
  assert.equal(emissionStatus(initial,timestamp).available,twoSlots);
  assert.throws(()=>applyBlock(initial,batch,2,timestamp),/one mining reward per block/);
  await assert.rejects(applyBlockAsync(initial,batch,2,timestamp),/one mining reward per block/);
  assert.equal(initial.issued,PREMINE);
  assert.equal(initial.accounts[miner.address],undefined);
  const one = await applyBlockAsync(initial,[batch[0]],2,timestamp);
  const two = apply(one,batch[1]);
  assert.equal(two.accounts[miner.address].mined,twoSlots);
  assert.equal(two.issued,PREMINE+twoSlots);
  assert.equal(emissionStatus(two).canMine,false);
  assert.ok(checkSupply(two));
});

test('replay at each halving boundary pays the current rate and never creates unattended rewards', () => {
  const initial = applyBlock(fresh(),[],1,anchor);
  const {eras,endsAt} = emissionStatus(initial);
  const signed = tx(first);
  for (const row of eras) {
    const timestamp = Math.max(anchor+1,row.startsAt);
    const state = applyBlock(initial,[signed],2,timestamp);
    const repeated = applyBlock(JSON.parse(JSON.stringify(initial)),[signed],2,timestamp);
    assert.deepEqual(repeated,state);
    assert.equal(state.accounts[miner.address].balance,row.reward);
    assert.equal(state.issued,PREMINE+row.reward);
  }
  const empty = applyBlock(initial,[],2,endsAt);
  const closed = emissionStatus(empty);
  assert.equal(empty.issued,PREMINE);
  assert.equal(closed.closed,true);
  assert.equal(closed.remaining,MINING_CAP);
  assert.equal(closed.canMine,false);
  assert.equal(closed.reward,0);
  assert.equal(closed.nextUnlockAt,null);
  assert.equal(closed.available,0);
  assert.throws(()=>applyBlock(initial,[signed],2,endsAt), /ended/);
  assert.throws(()=>apply(empty,signed), /ended/);
});

test('the last atomic unit is claimable before the hard stop, with every account reconciled', () => {
  const lastEra = emissionSchedule(anchor).at(-1);
  const {endsAt} = lastEra;
  const s = withPriorWork(anchor,slotBoundary(lastEra,HALVING_SLOTS-1),MINING_CAP-1);
  const capped = apply(s,tx(first));
  assert.equal(capped.economy.mined,MINING_CAP);
  assert.equal(capped.accounts[miner.address].balance,1);
  assert.equal(capped.issued,SUPPLY);
  assert.equal(emissionStatus(capped).canMine,false);
  assert.throws(()=>apply(capped,tx(second,2)),/cap reached/);
  for (const corrupt of [
    (t:import('../backend/records.mjs').DevState)=>t.economy.mined++,
    (t:import('../backend/records.mjs').DevState)=>t.economy.reserve++,
    (t:import('../backend/records.mjs').DevState)=>t.issued--,
    (t:import('../backend/records.mjs').DevState)=>{ t.economy.startedAt = endsAt; },
    (t:import('../backend/records.mjs').DevState)=>{const a=t.accounts[miner.address];assert(typeof a.mined==='number');a.mined++;},
    (t:import('../backend/records.mjs').DevState)=>delete t.accounts[miner.address].mined,
    (t:import('../backend/records.mjs').DevState)=>{ t.accounts[treasury.address].mined=MINING_REWARD; },
  ]) {
    const copy = structuredClone(capped);
    corrupt(copy);
    assert.throws(()=>checkSupply(copy), /[Mm]ining|reserve|supply/);
  }
});

test('exhausting premine staking rewards cannot prevent eligible proof payouts', () => {
  const last = fresh();
  last.economy.reserve = 0;
  last.economy.distributed = REWARD_RESERVE;
  last.economy.validators[0].rewards = REWARD_RESERVE;
  assert.ok(checkSupply(last));
  const paid = apply(until(last,9),tx(first));
  assert.equal(paid.economy.reserve,0);
  assert.equal(paid.economy.distributed,REWARD_RESERVE);
  assert.equal(paid.accounts[miner.address].balance,MINING_REWARD);
  assert.equal(paid.issued,PREMINE+MINING_REWARD);
});
