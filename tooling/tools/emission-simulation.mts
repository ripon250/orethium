// Deterministic accounting model. No proof searches, wallet keys or node access.
import assert from 'node:assert/strict';
import {
  emissionStatus, emissionSchedule, PREMINE, SUPPLY, MINING_CAP, ERA_YEARS, HALVING_SLOTS, ECONOMY_DOMAIN,
} from '../ledger/emission.mjs';

const startedAt = Date.parse(process.argv[2] ?? '2026-12-28T00:00:00.000Z');
const iso = (value:number) => new Date(value).toISOString();
const eras = emissionSchedule(startedAt);
const endsAt = eras.at(-1).endsAt;
const report = [];
let paid = 0, slow = 0, proofs = 0, slots = 0, checks = 0, slowProofs = 0;
const at = (asOf: number, mined: number) => emissionStatus({
  issued:PREMINE+mined, economy:{startedAt,mined},
},asOf);

assert.equal(eras.length,25);
assert.equal(HALVING_SLOTS,105_192);
assert.equal(ERA_YEARS,2);
assert.equal(eras.length*ERA_YEARS,50);
const origin = new Date(startedAt);
function anniversary(years: number) {
  const year = origin.getUTCFullYear()+years;
  const month = origin.getUTCMonth();
  const days = new Date(Date.UTC(year,month+1,0)).getUTCDate();
  return Date.UTC(year,month,Math.min(origin.getUTCDate(),days),
    origin.getUTCHours(),origin.getUTCMinutes(),origin.getUTCSeconds(),origin.getUTCMilliseconds());
}
assert.equal(endsAt,anniversary(50));
for (const {era,startsAt,endsAt,budget,cumulative,reward} of eras) {
  assert.equal(startsAt,anniversary((era-1)*ERA_YEARS));
  assert.equal(endsAt,anniversary(era*ERA_YEARS));
  const count = HALVING_SLOTS;
  const duration = endsAt-startsAt;
  // Check the two rounded cumulative fractions independently. Increment
  // each accumulator from count-1 to round up without large products.
  const step = Math.floor(budget/count);
  const remainder = budget - step*count;
  const stepMs = Math.floor(duration/count);
  const remainderMs = duration - stepMs*count;
  let timestamp = startsAt, carryMs = count-1;
  let carry = count-1, accepted = 0, partial = 0;
  for (let slot = 0; slot < count; slot++) {
    let delta = step;
    carry += remainder;
    if (carry >= count) {
      carry -= count;
      delta++;
    }
    let slotMs = stepMs;
    carryMs += remainderMs;
    if (carryMs >= count) {
      carryMs -= count;
      slotMs++;
    }
    const current = at(timestamp,paid);
    assert.equal(current.slot,slots+slot+1);
    assert.equal(current.era,era);
    assert.equal(current.slotMs,slotMs);
    assert.equal(current.nextUnlockAt,paid+delta === MINING_CAP ? null : timestamp+slotMs);
    assert.equal(current.unlocked,paid+delta);
    assert.equal(current.available,delta);
    assert.equal(current.reward,delta);
    assert.equal(current.canMine,delta>0);
    assert(delta>0 && delta<=reward);
    checks++;
    // The first scenario claims every positive release in its own block.
    paid += delta;
    accepted++;
    if (delta < reward) partial++;
    const tail = at(timestamp+slotMs-1,paid);
    assert.equal(tail.slot,current.slot);
    assert.equal(tail.unlocked,paid);
    assert.equal(tail.canMine,false);
    // The second scenario tries once every two slots. Unclaimed budget
    // carries across halvings but payouts use the then-current era rate.
    if (slot%2 === 1) {
      const payout = Math.min(reward,paid-slow);
      assert.equal(at(timestamp,slow).reward,payout);
      slow += payout;
      if (payout > 0) slowProofs++;
    }
    timestamp += slotMs;
  }
  assert.equal(carry,count-1);
  assert.equal(carryMs,count-1);
  assert.equal(timestamp,endsAt);
  assert.equal(paid,cumulative);
  report.push({
    era, from:iso(startsAt), until:iso(endsAt), slots:count, reward, budget, cumulative,
    shortestSlotMs:stepMs, longestSlotMs:Math.ceil(duration/count),
    claims:accepted, partialClaims:partial, zeroReleaseSlots:count-accepted,
  });
  proofs += accepted;
  slots += count;
}
assert.equal(slots,2_629_800);
assert.equal(checks,slots);
assert.equal(paid,MINING_CAP);
assert.equal(PREMINE+paid,SUPPLY);
assert(slow > 0 && slow < MINING_CAP);
for (const amount of [0,slow,paid]) {
  const closed = at(endsAt,amount);
  assert(closed.closed && !closed.canMine);
  assert.equal(closed.reward,0);
  assert.equal(closed.remaining,MINING_CAP-amount);
  assert.equal(closed.issued,PREMINE+amount);
}
console.log(JSON.stringify({
  version:ECONOMY_DOMAIN,
  scope:'Synthetic reward slots with at most one valid claim per block. Tests issuance arithmetic only. Excludes hardware, signatures and validator performance.',
  units:'Integer micro-OTH. Divide by 1000000 for OTH.',
  start:iso(startedAt), endExclusive:iso(endsAt), years:50, eraYears:ERA_YEARS,
  slots, halvingSlots:HALVING_SLOTS, slotChecks:checks, finalMillisecondChecks:checks,
  cap:SUPPLY, premine:PREMINE, mineable:MINING_CAP,
  scenarios:{
    sufficientClaims:{acceptedClaims:proofs,zeroReleaseSlots:slots-proofs,mined:paid,issued:PREMINE+paid,unissued:0},
    everySecondSlot:{acceptedClaims:slowProofs,mined:slow,issued:PREMINE+slow,unissued:MINING_CAP-slow},
    idle:{mined:0,issued:PREMINE,unissued:MINING_CAP},
  },
  eras:report,
},null,2));
