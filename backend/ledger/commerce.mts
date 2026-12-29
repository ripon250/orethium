import type * as Records from '../records.mjs';
// All values are atomic integers. Only a validator-approved timestamp advances
// earned balances. Old snapshots with no commerce actions have no new keys.
import {validAddress} from './signatures.mjs';
import {collectFee, checkedRate} from './fee-policy.mjs';

const year = 365 * 86_400_000;
const safe = (n:number|null): n is number => Number.isSafeInteger(n) && n! >= 0;
const positive = (n:number) => safe(n) && n > 0;
const identifier = (id:unknown) => typeof id === 'string' && /^[A-F0-9]{64}$/.test(id);
const plain = (x:unknown) => x && Object.getPrototypeOf(x) === Object.prototype;
const check: Records.Assert = (ok, why) => { if (!ok) throw Error(why); };
const symbolExists = (state:Records.LedgerState, key:string) => typeof key === 'string' && Object.hasOwn(state.tokens,key);
const referenceOK = (s:unknown) => typeof s === 'string' && s.length > 0 && s.length <= 64 &&
  s.trim() === s && !/[<>\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Cs}]/u.test(s);
const validStages = (amount:number, count:number) => positive(count) && count <= 24 && count <= amount;
const fraction = (value:number, n:number, d:number) => Number(BigInt(value)*BigInt(n)/BigInt(d));

function validPeriod(created:number, start:number, cliff:number, end:number) {
  return safe(created) && safe(start) && safe(cliff) && safe(end) &&
    created <= start && start <= cliff && cliff <= end && start < end && end-created <= year;
}

// Cumulative floor avoids losing dust on repeated claims. A cliff defers
// eligibility while accrual continues. Claims never expire or redirect.
export function vestedAt(record:Records.Stream, now:number) {
  const {amount, startsAt, cliffAt, endsAt} = record;
  if (now < cliffAt) return 0;
  if (now >= endsAt) return amount;
  return fraction(amount,now-startsAt,endsAt-startsAt);
}

function load<V>(table:Record<string,V>|undefined, id:string) {
  check(identifier(id) && Object.hasOwn(table ?? {},id),'Unknown agreement');
  return table![id];
}

function newFunding(state:Records.LedgerState, from:string, id:string, a:Records.Instruction<'fundStream'|'fundMilestone'>) {
  check(validAddress(a.to) && a.to !== from,'Choose another valid OTH address');
  check(positive(a.amount),'Invalid funding amount');
  check(referenceOK(a.reference),'Use a plain public reference of 1 to 64 characters');
  check(!Object.hasOwn(state.streams ?? {},id) && !Object.hasOwn(state.milestones ?? {},id),
    'Duplicate agreement');
  return {id,from,to:a.to,amount:a.amount,reference:a.reference,createdAt:state.timestamp};
}

function checkRate(pool:Records.Pool, cap:number) {
  const rate = checkedRate(pool, pool.tiered ? {maxCreatorFeeMilliPct:cap} : {});
  check(safe(cap) && cap <= 5000 && cap >= rate, 'Fee exceeds the signed maximum or invalid fee ceiling');
  return rate;
}

// Equivalent to selling into one pool, then buying from another within a
// single signed action. Both quotes use the pre-route reserves. No external
// callback, pooled custody or user-controlled intermediate recipient.
function route(state:Records.LedgerState, from:string, id:string, a:Records.Instruction<'swapRoute'>, {fields,account,debit,debitToken,creditToken,quoteDetails}:Records.CommerceOps) {
  fields(a,['symbol','outputSymbol','amount','minBridge','minOut','expiresAt','sellFeeCap','buyFeeCap']);
  const {symbol,outputSymbol,expiresAt} = a;
  check(symbol !== outputSymbol && [symbol, outputSymbol].every(k =>
    symbolExists(state,k) && Object.hasOwn(state.pools,k)), 'Choose two distinct issued-token markets');
  check(positive(a.amount) && positive(a.minBridge) && positive(a.minOut),'Invalid route amount or minimum');
  check(positive(expiresAt) && expiresAt > state.timestamp && expiresAt-state.timestamp <= 3_600_000,
    'Swap expired or deadline exceeds one hour');
  const left = state.pools[symbol], right = state.pools[outputSymbol];
  const first = state.tokens[symbol], second = state.tokens[outputSymbol];
  const sellRate = checkRate(left,a.sellFeeCap), buyRate = checkRate(right,a.buyFeeCap);
  const sold = quoteDetails(left,'sell',a.amount);
  check(sold.out >= a.minBridge,'Intermediate OTH below signed minimum');
  const bought = quoteDetails(right,'buy',sold.out);
  check(bought.out >= a.minOut,'Destination tokens below signed minimum');

  const sender = account(state,from);
  const pay = (addr:string, n:number) => { account(state,addr).balance += n; };
  debitToken(first,from,a.amount);
  left.token += a.amount;
  left.oth -= sold.poolOut;
  sender.balance += sold.out;
  collectFee(first,sold.creatorFee,sellRate,state.height,id,pay);
  // Count the full buy leg against the sender's existing OTH spending cap.
  debit(sender,sold.out);
  right.oth += bought.poolIn;
  right.token -= bought.poolOut;
  creditToken(second,from,bought.out);
  collectFee(second,bought.creatorFee,buyRate,state.height,id,pay);
}

// Called by execute only after controller, nonce, signature suite and chain checks.
export function applyCommerce(state:Records.LedgerState,from:string,id:string,a:Records.CommerceRule,ops:Records.CommerceOps) {
  const {fields,account,debit,debitToken,creditToken} = ops;
  const now = state.timestamp;
  switch (a.type) {
    case 'fundStream': {
      fields(a,['reference','to','symbol','amount','startsAt','cliffAt','endsAt']);
      const funding = newFunding(state,from,id,a);
      const {symbol,startsAt,cliffAt,endsAt} = a;
      check(validPeriod(now,startsAt,cliffAt,endsAt),'Invalid stream period or cliff. End within 365 days');
      if (symbol === 'OTH') debit(account(state,from),a.amount);
      else {
        check(symbolExists(state,symbol),'Unknown vesting asset');
        debitToken(state.tokens[symbol],from,a.amount);
      }
      (state.streams ??= {})[id] = {...funding,symbol,startsAt,cliffAt,endsAt,
        claimed:0,lastClaimAt:null,lastClaim:null};
      break;
    }
    case 'claimStream': {
      fields(a,['id']);
      const record = load(state.streams,a.id);
      check(from === record.to,'Only the named beneficiary may claim');
      const earned = vestedAt(record,now);
      const due = earned-record.claimed;
      check(positive(due),'No newly vested units available');
      if (record.symbol === 'OTH') account(state,from).balance += due;
      else creditToken(state.tokens[record.symbol],from,due);
      record.claimed = earned;
      record.lastClaimAt = now;
      record.lastClaim = id;
      break;
    }
    case 'fundMilestone': {
      fields(a,['reference','to','amount','stages','expiresAt']);
      const funding = newFunding(state,from,id,a);
      check(validStages(a.amount,a.stages),'Use 1 to 24 stages with at least one atomic unit per stage');
      check(positive(a.expiresAt) && a.expiresAt > now && a.expiresAt-now <= year,
        'Choose a future deadline within 365 days');
      debit(account(state,from),a.amount);
      (state.milestones ??= {})[id] = {...funding,stages:a.stages,expiresAt:a.expiresAt,
        releases:[],refund:null};
      break;
    }
    case 'releaseMilestone': {
      fields(a,['id','stage']);
      const m = load(state.milestones,a.id);
      check(from === m.from,'Only the funder may release a stage');
      check(now < m.expiresAt && !m.refund,'Milestone release deadline passed');
      check(a.stage === m.releases.length+1 && a.stage <= m.stages,'Stage already paid or out of order');
      const amount = fraction(m.amount,a.stage,m.stages)-fraction(m.amount,a.stage-1,m.stages);
      account(state,m.to).balance += amount;
      m.releases.push({id,at:now,amount});
      break;
    }
    case 'refundMilestone': {
      fields(a,['id']);
      const m = load(state.milestones,a.id);
      check(from === m.from && now >= m.expiresAt,'Only the funder may refund after expiry');
      check(!m.refund && m.releases.length < m.stages,'Milestone already settled');
      const amount = m.amount-fraction(m.amount,m.releases.length,m.stages);
      account(state,from).balance += amount;
      m.refund = {id,at:now,amount};
      break;
    }
    case 'swapRoute': return route(state,from,id,a,ops);
    default: throw Error('Unknown commerce action');
  }
}

export function checkCommerce(state:Records.LedgerState) {
  const held:Records.Held = {oth:0,tokens:{}};
  const invariant = (ok:unknown) => check(ok,'Commerce custody invariant failed');
  const ids = new Set();
  const accept = (id:unknown) => {
    invariant(identifier(id) && !ids.has(id));
    ids.add(id);
  };
  function funding(id:string, record:Records.Funding) {
    accept(id);
    invariant(plain(record) && record.id === id && positive(record.amount) && validAddress(record.from) &&
      validAddress(record.to) && record.from !== record.to && Object.hasOwn(state.accounts,record.from) &&
      referenceOK(record.reference) && safe(record.createdAt) && record.createdAt <= state.timestamp);
  }
  function add(symbol:string, units:number) {
    invariant(safe(units));
    if (symbol === 'OTH') {
      held.oth += units;
      invariant(safe(held.oth) && held.oth <= state.issued);
    } else {
      invariant(symbolExists(state,symbol));
      const total = (held.tokens[symbol] ?? 0) + units;
      invariant(safe(total) && total <= state.tokens[symbol].supply);
      held.tokens[symbol] = total;
    }
  }
  if (state.streams !== undefined) {
    invariant(plain(state.streams));
    for (const [id,s] of Object.entries<Records.Stream>(state.streams)) {
      funding(id,s);
      invariant(Object.keys(s).length === 13 && validPeriod(s.createdAt,s.startsAt,s.cliffAt,s.endsAt));
      invariant(safe(s.claimed) && (s.symbol === 'OTH' ? s.amount <= state.issued :
        symbolExists(state,s.symbol) && s.amount <= (state.tokens[s.symbol].initialSupply ?? state.tokens[s.symbol].supply)));
      if (s.claimed === 0) invariant(s.lastClaim === null && s.lastClaimAt === null);
      else {
        accept(s.lastClaim);
        invariant(safe(s.lastClaimAt) && s.lastClaimAt <= state.timestamp &&
          s.claimed === vestedAt(s,s.lastClaimAt) && Object.hasOwn(state.accounts,s.to));
      }
      add(s.symbol,s.amount-s.claimed);
    }
  }
  if (state.milestones !== undefined) {
    invariant(plain(state.milestones));
    for (const [id,m] of Object.entries<Records.Milestone>(state.milestones)) {
      funding(id,m);
      invariant(Object.keys(m).length === 10 && validStages(m.amount,m.stages) &&
        m.amount <= state.issued && positive(m.expiresAt) && m.expiresAt > m.createdAt &&
        m.expiresAt-m.createdAt <= year && Array.isArray(m.releases) && m.releases.length <= m.stages);
      let paid = 0, last = m.createdAt;
      for (const [i,r] of m.releases.entries()) {
        invariant(plain(r) && Object.keys(r).length === 3);
        accept(r.id);
        const accrued = fraction(m.amount,i+1,m.stages);
        invariant(positive(r.amount) && r.amount === accrued-paid && safe(r.at) && r.at >= last &&
          r.at < m.expiresAt && r.at <= state.timestamp && Object.hasOwn(state.accounts,m.to));
        last = r.at;
        paid = accrued;
      }
      if (m.refund !== null) {
        const r = m.refund;
        invariant(plain(r) && Object.keys(r).length === 3);
        accept(r.id);
        invariant(positive(r.amount) && r.amount === m.amount-paid && safe(r.at) &&
          r.at >= m.expiresAt && r.at <= state.timestamp);
        paid += r.amount;
      }
      add('OTH',m.amount-paid);
    }
  }
  return held;
}
