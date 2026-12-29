import type * as Records from '../records.mjs';
// Issued fungible assets only. Authorization, nonce, network and signature
// policy have already been checked by execute(). No wall-clock reads here.
import {validAddress} from './signatures.mjs';

const horizon = 365 * 86_400_000;
const natural = (x:number) => Number.isSafeInteger(x) && x >= 0;
const positive = (x:number|undefined): x is number => natural(x!) && x! > 0;
const id = (x:unknown) => typeof x === 'string' && /^[A-F0-9]{64}$/.test(x);
const plain = (value:unknown) => !!value && Object.getPrototypeOf(value) === Object.prototype;
const validWindow = (start:number, end:number) => natural(start) && positive(end) && end > start && end - start <= horizon;
const check: Records.Assert = (ok, message) => { if (!ok) throw Error(message); };

function compare(token:Records.Token, owner:string, spender:string, expected:number) {
  check(validAddress(owner) && validAddress(spender) && owner !== spender,
    'Token owner and spender must be different valid OTH addresses');
  const current = token.allowances?.[owner]?.[spender];
  check(natural(expected) && expected === (current?.revision ?? 0),
    'Allowance revision changed. Refresh and review the latest amount');
  return current;
}

function revoke(record:Records.Allowance) {
  record.remaining = 0;
  record.revoked = true;
  record.revision++;
}

// Preserve each revision after cancel, expiry or exhaustion. A previous signed
// operation must never match a subsequent grant with the same numeric limit.
export function revokeAssetAllowances(state:Records.LedgerState, owner:string) {
  for (const token of Object.values<Records.Token>(state.tokens)) {
    for (const record of Object.values(token.allowances?.[owner] ?? {})) {
      if (!record.revoked) revoke(record);
    }
  }
}

export function applyAssetRule(state:Records.LedgerState, from:string, txId:string, a:Records.AssetRule, {fields, debitToken, creditToken}:Records.AssetOps) {
  const {symbol, amount} = a;
  check(typeof symbol === 'string' && symbol !== 'OTH' && Object.hasOwn(state.tokens,symbol),
    'Choose an existing issued token. These controls cannot move OTH');
  const token = state.tokens[symbol];
  const now = state.timestamp;
  switch (a.type) {
    case 'approveToken': {
      fields(a, ['symbol','spender','amount','expiresAt','expected']);
      compare(token, from, a.spender, a.expected);
      check(positive(amount) && amount <= (token.balances[from] ?? 0),
        'Approval must be positive and within your available token balance');
      check(validWindow(now, a.expiresAt), 'Allowance must expire in the future within 365 days');
      const allowances = token.allowances ??= {};
      const panel = allowances[from] ??= {};
      panel[a.spender] = {
        revision:a.expected + 1, limit:amount, remaining:amount, startsAt:now, expiresAt:a.expiresAt, revoked:false,
      };
      break;
    }
    case 'revokeToken': {
      fields(a, ['symbol','spender','expected']);
      const record = compare(token, from, a.spender, a.expected);
      check(record && !record.revoked, 'No matching allowance to revoke');
      revoke(record);
      break;
    }
    case 'transferFromToken': {
      fields(a, ['symbol','owner','to','amount','expected']);
      const record = compare(token, a.owner, from, a.expected);
      check(record && !record.revoked && now < record.expiresAt, 'Allowance missing, revoked or expired');
      check(validAddress(a.to) && a.to !== a.owner, 'Choose a valid destination different from the token owner');
      check(positive(amount) && amount <= record.remaining, 'Amount exceeds remaining allowance or is invalid');
      debitToken(token, a.owner, amount);
      creditToken(token, a.to, amount);
      record.remaining -= amount;
      record.revision++;
      break;
    }
    case 'burnToken': {
      fields(a, ['symbol','amount']);
      debitToken(token, from, amount!);
      // A pool holds actual units. Only the supply used for fee tiers moves.
      token.initialSupply ??= token.supply;
      token.burned = (token.burned ?? 0) + amount!;
      token.supply -= amount!;
      if (state.pools[symbol]) state.pools[symbol].supply = token.supply;
      break;
    }
    case 'lockToken': {
      fields(a, ['symbol','amount','unlockAt']);
      check(validWindow(now, a.unlockAt), 'Unlock time must be in the future within 365 days');
      const locks = token.locks ??= {};
      check(!Object.hasOwn(locks, txId), 'Duplicate lock identifier');
      debitToken(token, from, amount!);
      locks[txId] = {owner:from, amount:amount!, createdAt:now, unlockAt:a.unlockAt};
      break;
    }
    case 'unlockToken': {
      fields(a, ['symbol','id']);
      check(id(a.id) && Object.hasOwn(token.locks ?? {},a.id), 'Unknown or already released token lock');
      const lock = token.locks![a.id];
      check(lock.owner === from, 'Only the lock owner may release these tokens');
      check(now >= lock.unlockAt, 'Token lock has not matured');
      creditToken(token, from, lock.amount);
      delete token.locks![a.id];
      break;
    }
    default: throw Error('Unknown token action');
  }
}

// Return the units that are still in custody. Allowances authorize future
// debits. They never count as a balance, including after approval or expiry.
export function checkAssetRules(state:Records.LedgerState, token:Records.Token) {
  const original = token.initialSupply ?? token.supply;
  check(positive(original) && natural(token.supply) &&
    ((token.initialSupply === undefined && token.burned === undefined) ||
      (positive(token.initialSupply) && positive(token.burned) && token.supply + token.burned === original)),
    'Burned token supply invariant failed');
  const ownerExists = (x:string) => validAddress(x) && Object.hasOwn(state.accounts,x);
  if (token.allowances !== undefined) {
    check(plain(token.allowances), 'Invalid token allowances');
    for (const [owner,panel] of Object.entries(token.allowances)) {
      check(ownerExists(owner) && plain(panel), 'Invalid allowance owner');
      for (const [spender,r] of Object.entries(panel)) {
        check(validAddress(spender) && spender !== owner && plain(r) && Object.keys(r).length === 6 &&
          positive(r.revision) && positive(r.limit) && r.limit <= original &&
          natural(r.remaining) && r.remaining <= r.limit && typeof r.revoked === 'boolean' &&
          (!r.revoked || r.remaining === 0) && r.startsAt <= state.timestamp &&
          validWindow(r.startsAt, r.expiresAt), 'Token allowance invariant failed');
      }
    }
  }
  let locked = 0;
  if (token.locks !== undefined) {
    check(plain(token.locks), 'Invalid token locks');
    for (const [key,lock] of Object.entries<Records.Lock>(token.locks)) {
      check(id(key) && plain(lock) && Object.keys(lock).length === 4 && ownerExists(lock.owner) &&
        positive(lock.amount) && lock.createdAt <= state.timestamp && validWindow(lock.createdAt,lock.unlockAt),
        'Token lock invariant failed');
      locked += lock.amount;
      check(natural(locked) && locked <= token.supply, 'Locked token supply invariant failed');
    }
  }
  return locked;
}
