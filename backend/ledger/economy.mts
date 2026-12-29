import type * as Records from '../records.mjs';
// Local development economics. Only mining increases issued OTH. Staking
// rewards, bootstrap bonds and the faucet draw on the premine.
import {createHash} from 'node:crypto';
import {addressFromPublicKey, keyVersion, EVIDENCE_BYTES} from './signatures.mjs';
import {FAST} from './envelope.mjs';
import {ECONOMY_DOMAIN, MINING_CAP, UNIT} from './emission.mjs';
import {canonical, voteBytes, committee, committeeIds, ids as localIds, verifyValidator, quorumFor, stateRoot} from '../network/protocol.mjs';

export const EPOCH_LENGTH = 10;
export const BOOTSTRAP_BOND = 10_000 * UNIT;
export const REWARD_RESERVE = 50_000_000 * UNIT;
export const EPOCH_REWARD = 25 * UNIT;
export const RELAY_FEE = 1_000;
const expect: Records.Assert = (ok, message) => { if (!ok) throw new Error(message); };
const units = (n:number) => Number.isSafeInteger(n) && n >= 0;
const weight = (v:Records.Validator) => v.selfStake + v.active;

export function installEconomy(state:Records.InitialState, keys:string[] = []) {
  expect(Array.isArray(keys), 'Supply validator keys');
  // Offline genesis builders must apply the same suite and per-component
  // enrollment checks as a node. An empty roster is an isolated test fixture.
  if (keys.length) committee([...keys]);
  const ids = committeeIds(keys.length || localIds.length);
  const addresses = keys.map(k => addressFromPublicKey(k));
  expect(!addresses.includes(state.treasury), 'Treasury and validator keys must be distinct');
  const testnet = ids.length === 7;
  if (testnet) state.profile = 'testnet';
  const domain = testnet ? ECONOMY_DOMAIN + '/testnet/7/v1' : ECONOMY_DOMAIN;
  state.network = createHash('sha3-256').update(JSON.stringify([domain, state.treasury, ...keys])).digest('hex');
  state.validatorKeys = [...keys];
  state.accounts[state.treasury].balance -= REWARD_RESERVE + ids.length * BOOTSTRAP_BOND;
  state.economy = {
    mined: 0, startedAt: null,
    epochLength: EPOCH_LENGTH, epoch: 0, epochReward: EPOCH_REWARD, reserve: REWARD_RESERVE,
    distributed: 0, claimed: 0, fee: RELAY_FEE, fees: 0, evidence: {},
    validators: ids.map(id => ({
      id, address: addresses[id - 1] ?? '', selfStake: BOOTSTRAP_BOND,
      delegated: 0, active: 0, rewards: 0, score: 0, slashed: 0,
    })),
  };
  state.multisigs = {};
  state.payments = {};
  state.sponsorships = {};
  return state as Records.DevState;
}

// Smooth weighted round robin. Every block credits each validator its active
// weight and subtracts the full sum from the scheduled leader. Offline fallback
// does not change the ordering seen by different replicas.
export function leaderOrder(state:Records.LedgerState) {
  if (!state.economy) return localIds.map((_,i) => ((state.height + i) % localIds.length) + 1);
  const ranked = state.economy.validators.map(v => ({id:v.id, next:v.score + weight(v)}));
  ranked.sort((a,b) => b.next - a.next || a.id - b.id);
  return ranked.map(item => item.id);
}

// The ordered transaction body commits to each check-in. A certificate's vote
// subset or a node's local peer list must never determine balances on replay.
export function participationAction(state:Records.DevState, id:number) {
  const e = state.economy;
  return {type:'participate', policy:'checkin-v1', validator:id, epoch:e.epoch,
    anchor:e.participation?.anchor ?? state.network, network:state.network};
}

export function recordParticipation(state:Records.DevState, tx:Records.Transaction, action:Records.Instruction<'participate'>) {
  const e = state.economy;
  const id = validator(state, action.validator).id;
  expect(state.height % EPOCH_LENGTH !== 0, 'Check in after the epoch boundary');
  expect(state.validatorKeys[id - 1] === tx.publicKey && keyVersion(tx.publicKey) === FAST &&
    tx.from === addressFromPublicKey(tx.publicKey), 'Expected the enrolled suite 04 validator');
  const expected = participationAction(state, id);
  expect(action.policy === expected.policy && action.epoch === expected.epoch &&
    action.anchor === expected.anchor, 'Incorrect participation policy, epoch or anchor');
  const p = e.participation ??= {start:null, members:[], anchor:state.network};
  expect(!p.members.includes(id), 'Already checked in this epoch');
  p.members.push(id);
  if (p.start === null && p.members.length >= quorumFor(e.validators.length)) p.start = e.epoch + 1;
}

export function beginBlock(state:Records.DevState) {
  const e = state.economy;
  if (state.height === 1) e.startedAt = state.timestamp;
  const scheduled = leaderOrder(state)[0];
  const bonded = e.validators.reduce((total,v) => total + weight(v), 0);
  for (const v of e.validators) v.score += weight(v) - (v.id === scheduled ? bonded : 0);
  if (state.height % EPOCH_LENGTH !== 0) return;
  const p = e.participation;
  const enabled = p?.start != null && e.epoch >= p.start;
  const attended = enabled ? new Set(p.members) : null;
  const eligible = (id:number) => !attended || attended.has(id);
  if (p) {
    // Use the common boundary input before disjoint transfer lanes execute.
    // Preserve the closing epoch's membership for settlement and expire
    // partial approval rounds that did not reach the configured threshold.
    if (p.start === null) delete e.participation;
    else {
      p.anchor = stateRoot(state);
      p.members = [];
    }
  }
  e.epoch++;
  const budget = Math.min(EPOCH_REWARD, e.reserve);
  if (!budget || !bonded) return;
  // Only stake active throughout the preceding epoch earns a share. Unallocated
  // fractional units remain in the reserve. Integer arithmetic makes sharing
  // independent of object insertion order, replica and CPU architecture.
  const accrue = (target:{rewards?:number}, stake:number) => {
    const due = Number(BigInt(budget) * BigInt(stake) / BigInt(bonded));
    if (!due) return;
    target.rewards = (target.rewards ?? 0) + due;
    e.distributed += due;
    e.reserve -= due;
  };
  for (const v of e.validators) if (eligible(v.id)) accrue(v, v.selfStake);
  for (const account of Object.values<Records.Account>(state.accounts)) {
    for (const [id,d] of Object.entries<Records.Delegation>(account.delegations ?? {})) {
      if (eligible(Number(id))) accrue(account, d.active);
    }
  }
}

export function endBlock(state:Records.DevState) {
  if (state.height % EPOCH_LENGTH !== 0) return;
  for (const v of state.economy.validators) v.active = v.delegated;
  for (const account of Object.values<Records.Account>(state.accounts)) {
    for (const d of Object.values<Records.Delegation>(account.delegations ?? {})) d.active = d.amount;
  }
}

function validator(state:Records.DevState, id:number) {
  const ids = committeeIds(state.economy.validators.length);
  expect(ids.includes(id), 'Choose a validator from 1 to ' + ids.length);
  return state.economy.validators[id - 1];
}

export function delegate(state:Records.DevState, account:Records.Account, id:number, amount:number, release:boolean) {
  const v = validator(state, id);
  const entries = account.delegations ??= {};
  const d = entries[id] ??= {amount:0, active:0};
  if (release) {
    expect(d.amount >= amount, 'Insufficient delegation to this validator');
    d.amount -= amount;
    v.delegated -= amount;
    // Release pending units first. Re-adding withdrawn active units cannot
    // restore the current epoch's entitlement before its next boundary.
    const removed = Math.max(0, d.active - d.amount);
    d.active -= removed;
    v.active -= removed;
    if (!d.amount) delete entries[id];
  } else {
    d.amount += amount;
    v.delegated += amount;
  }
}

export function claimRewards(state:Records.DevState, owner:string) {
  const e = state.economy;
  const a = state.accounts[owner];
  const v = e.validators.find(item => item.address === owner);
  const due = (v?.rewards ?? 0) + (a.rewards ?? 0);
  expect(due > 0, 'No earned rewards to claim');
  if (v) v.rewards = 0;
  a.rewards = 0;
  a.balance += due;
  e.claimed += due;
}

// A vote signs the full block digest. Reconstruct the digest to bind each
// signature to its height. A lone hash plus an untrusted height is insufficient.
function checkedVote(record:string, id:number, key:ReturnType<typeof committee>[number], size:number) {
  expect(typeof record === 'string' && Buffer.byteLength(record) <= EVIDENCE_BYTES, 'Invalid evidence length');
  let block;
  try { block = JSON.parse(record); } catch { throw Error('Expected a signed block in JSON'); }
  const {height, prevHash, timestamp, stateRoot, txs, hash, votes} = block ?? {};
  const hex = (x:unknown) => typeof x === 'string' && /^[a-f0-9]{64}$/.test(x);
  expect(Number.isSafeInteger(height) && height > 0 && Number.isSafeInteger(timestamp) && timestamp > 0 &&
    hex(prevHash) && hex(stateRoot) && hex(hash) && Array.isArray(txs) && Array.isArray(votes) &&
    votes.length <= size, 'Malformed signed block');
  const body = {height, prevHash, timestamp, stateRoot, txs};
  const actual = createHash('sha3-256').update('ORETHIUM/LOCAL-QUORUM/1/BLOCK\0').update(canonical(body)).digest('hex');
  expect(actual === hash, 'Evidence hash does not match block');
  const matching = votes.filter(v => v?.id === id);
  expect(matching.length === 1 && typeof matching[0].signature === 'string', 'Missing or duplicate validator vote');
  expect(verifyValidator(key,voteBytes(id,hash),matching[0].signature), 'Evidence signature is invalid');
  return {hash,height};
}

export function reportDoubleVote(state:Records.DevState, reporter:string, action:Records.Instruction<'reportDoubleVote'>) {
  const v = validator(state, action.validator);
  // A seat retains its bond across an operator handoff. Require the key that
  // actually held that seat at the signed height for historical evidence.
  let keys=state.validatorKeys;
  if (state.pastCommittees) {
    expect(typeof action.first==='string' && Buffer.byteLength(action.first)<=EVIDENCE_BYTES,'Invalid evidence length');
    let height:number;
    try { height=JSON.parse(action.first)?.height; } catch { throw Error('Expected a signed block in JSON'); }
    expect(Number.isSafeInteger(height) && height>0,'Invalid evidence height');
    keys=state.pastCommittees.find(e=>height<=e.lastHeight)?.keys??keys;
  }
  expect(keys[v.id - 1], 'Missing genesis validator key');
  const key = committee(keys)[v.id-1];
  const a = checkedVote(action.first, v.id, key, keys.length);
  const b = checkedVote(action.second, v.id, key, keys.length);
  expect(a.height === b.height && a.height < state.height && a.hash !== b.hash,
    'Votes must cover distinct blocks at one past height');
  const ref = v.id + ':' + a.height;
  expect(!state.economy.evidence[ref], 'Double vote already penalized at this height');
  // Keep at least one atomic unit bonded to preserve an ordering for the fixed
  // development committee. Only the validator's own collateral is at risk.
  const penalty = Math.floor(v.selfStake / 10);
  expect(penalty > 0, 'Remaining bond is below the penalty increment');
  v.selfStake -= penalty;
  v.slashed += penalty;
  state.accounts[state.treasury].balance += penalty;
  state.economy.evidence[ref] = {validator:v.id, height:a.height, penalty, reporter, hashes:[a.hash,b.hash].sort()};
}

// Returns balances held outside the ordinary accounts and market pools.
export function checkEconomy(state:Records.DevState) {
  const e = state.economy;
  const mined = e.mined;
  expect(units(mined) && mined <= MINING_CAP, 'Mining reward cap invariant failed');
  expect(units(e.reserve) && units(e.distributed) && units(e.claimed) && units(e.fees) &&
    e.reserve + e.distributed === REWARD_RESERVE && e.claimed <= e.distributed,
    'Reward reserve invariant failed');
  const ids = committeeIds(state.validatorKeys.length || localIds.length);
  if (e.participation !== undefined) {
    const p = e.participation;
    expect(p && Array.isArray(p.members) && p.members.length <= ids.length &&
      new Set(p.members).size === p.members.length && p.members.every(id => ids.includes(id)) &&
      typeof p.anchor === 'string' && /^[a-f0-9]{64}$/.test(p.anchor) &&
      (p.start === null ? p.members.length < quorumFor(ids.length) :
        units(p.start) && p.start > 0 && (p.start <= e.epoch ||
          (p.start === e.epoch + 1 && p.members.length >= quorumFor(ids.length)))),
      'Invalid validator participation');
  }
  expect(ids.length === 7 ? state.profile === 'testnet' : state.profile === undefined,
    'Committee profile mismatch');
  const delegated = ids.map(() => 0);
  const active = ids.map(() => 0);
  let pending = 0, credited = 0;
  for (const a of Object.values<Records.Account>(state.accounts)) {
    if (a.mined !== undefined) {
      expect(a !== state.accounts[state.treasury] && units(a.mined) &&
        a.mined <= MINING_CAP, 'Invalid account mining total');
      credited += a.mined;
    }
    let bonded = 0;
    expect(units(a.rewards ?? 0), 'Invalid earned balance');
    pending += a.rewards ?? 0;
    for (const [key,d] of Object.entries(a.delegations ?? {})) {
      expect(key === String(Number(key)) && ids.includes(Number(key)) && units(d.amount) && units(d.active) && d.active <= d.amount,
        'Invalid delegation');
      bonded += d.amount;
      delegated[Number(key)-1] += d.amount;
      active[Number(key)-1] += d.active;
    }
    expect(a.staked === bonded, 'Bonded amount does not match delegations');
  }
  expect(credited === mined, 'Mining payout invariant failed');
  let held = e.reserve;
  expect(e.validators.length === ids.length, 'Invalid committee size');
  for (const [i,v] of e.validators.entries()) {
    expect(v.id === i+1 && units(v.selfStake) && units(v.rewards) && units(v.slashed) &&
      v.selfStake + v.slashed === BOOTSTRAP_BOND && v.delegated === delegated[i] &&
      v.active === active[i] && Number.isSafeInteger(v.score), 'Validator bond invariant failed');
    held += v.selfStake;
    pending += v.rewards;
  }
  expect(pending + e.claimed === e.distributed, 'Unclaimed reward invariant failed');
  for (const vault of Object.values<Records.Multisig>(state.multisigs)) {
    expect(units(vault.balance), 'Invalid multisig escrow balance');
    held += vault.balance;
  }
  return held + pending;
}
