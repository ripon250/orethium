import type * as Records from '../records.mjs';
// A fixed OTH amount, one beneficiary and two signed, disjoint settlement
// windows. All times come from the validator-approved block, never a host clock.
import {validAddress} from './signatures.mjs';
const horizon = 365 * 86_400_000;
const txId = (x:unknown) => typeof x === 'string' && /^[A-F0-9]{64}$/.test(x);
const time = Number.isSafeInteger as (value:unknown)=>value is number;
const check: Records.Assert = (ok, message) => { if (!ok) throw Error(message); };

function validWindow(start:number, unlock:number, end:number) {
  return time(start) && start >= 0 && time(unlock) && time(end) &&
    start < unlock && unlock < end && end - start <= horizon;
}

// Called only after the ordinary authorization, balance and daily debit checks.
export function openEscrow(state:Records.LedgerState, from:string, id:string, {to, amount, unlockAt, expiresAt}:Records.Instruction<'createEscrow'>) {
  check(validAddress(to) && to !== from, 'Choose a different valid OTH recipient for escrow');
  check(validWindow(state.timestamp, unlockAt, expiresAt),
    'Escrow must unlock in the future and expire later within 365 days of creation');
  const records = state.escrows ??= {};
  check(!Object.hasOwn(records, id), 'Escrow already exists');
  records[id] = {
    id, from, to, amount, createdAt:state.timestamp, unlockAt, expiresAt,
    status:'locked', settledAt:null, settlement:null,
  };
}

// The caller credits the authenticated account. There is no supplied payout
// target, partial release, early cancellation or automatic refund.
export function settleEscrow(state:Records.LedgerState, from:string, settlement:string, {type, id}:Records.Instruction<'claimEscrow'|'refundEscrow'>) {
  check(txId(id) && Object.hasOwn(state.escrows ?? {}, id), 'Unknown escrow');
  const e = state.escrows![id];
  check(e.status === 'locked', 'Escrow is already settled');
  if (type === 'claimEscrow') {
    check(from === e.to, 'Only the escrow recipient can claim');
    check(state.timestamp >= e.unlockAt, 'Escrow is still locked');
    check(state.timestamp < e.expiresAt, 'Escrow claim window has expired');
    e.status = 'claimed';
  } else {
    check(type === 'refundEscrow' && from === e.from, 'Only the escrow sender can request a refund');
    check(state.timestamp >= e.expiresAt, 'Escrow refund requires expiry');
    e.status = 'refunded';
  }
  e.settledAt = state.timestamp;
  e.settlement = settlement;
  return e.amount;
}

// Expiry changes eligibility, never balances. Keep expired locks in the
// supply reconciliation until a refund transaction is actually committed.
export function checkEscrows(state:Records.LedgerState) {
  if (state.escrows === undefined) return 0;
  check(state.escrows && Object.getPrototypeOf(state.escrows) === Object.prototype, 'Invalid escrow map');
  let held = 0;
  for (const [id,e] of Object.entries<Records.Escrow>(state.escrows)) {
    check(txId(id) && e?.id === id && validAddress(e.from) && validAddress(e.to) &&
      e.from !== e.to && Object.hasOwn(state.accounts, e.from) &&
      Number.isSafeInteger(e.amount) && e.amount > 0 && e.amount <= state.issued &&
      e.createdAt <= state.timestamp && validWindow(e.createdAt, e.unlockAt, e.expiresAt),
      'Escrow record invariant failed');
    if (e.status === 'locked') {
      check(e.settlement === null && e.settledAt === null, 'Escrow lock invariant failed');
      held += e.amount;
      check(Number.isSafeInteger(held) && held <= state.issued, 'Escrow supply invariant failed');
    } else {
      check(txId(e.settlement) && e.settlement !== id && time(e.settledAt) &&
        e.settledAt <= state.timestamp && (e.status === 'claimed'
          ? e.unlockAt <= e.settledAt && e.settledAt < e.expiresAt && Object.hasOwn(state.accounts, e.to)
          : e.status === 'refunded' && e.settledAt >= e.expiresAt), 'Escrow settlement invariant failed');
    }
  }
  return held;
}
