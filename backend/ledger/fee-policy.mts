import type * as Records from '../records.mjs';
// All collected amounts are native micro-OTH from token swaps. No transaction
// here changes the native supply or charges a direct OTH or token transfer.
import {validAddress} from './signatures.mjs';
import {feeRate} from './token-profile.mjs';
import {EPOCH_LENGTH} from './economy.mjs';
import {creatorFeeMilliPct} from '../web/tiers.js';

function check(ok:unknown, message:string): asserts ok {
  if (!ok) throw Error(message);
}
const plain = <T,>(x:T): x is NonNullable<T> => !!x && Object.getPrototypeOf(x) === Object.prototype;
const natural = (x:number|undefined): x is number => Number.isSafeInteger(x) && x! >= 0;
function exact(object:object, required:string[], optional:string[] = []) {
  const fields = [...required,...optional];
  check(plain(object) && required.every(key => Object.hasOwn(object,key)) &&
    Object.keys(object).every(key => fields.includes(key)), 'Unexpected or missing fee policy fields');
}

export function validatePolicy(policy:Records.FeePolicy, owner:string) {
  check(plain(policy),'Invalid fee policy');
  switch (policy.mode) {
    case 'creator':
    case 'holders':
      exact(policy,['mode']);
      break;
    case 'charity':
      exact(policy,['mode','charity'],['name']);
      check(validAddress(policy.charity) && policy.charity !== owner,
        'Choose a valid charity address different from the creator');
      if (Object.hasOwn(policy,'name')) {
        check(typeof policy.name === 'string' && policy.name.trim().length > 0 && policy.name.length <= 64 &&
          !/[<>\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(policy.name), 'Use a plain charity label up to 64 characters');
      }
      break;
    case 'split': {
      exact(policy,['mode','shares']);
      check(Array.isArray(policy.shares) && policy.shares.length >= 2 && policy.shares.length <= 8,
        'Use 2 to 8 split fee recipients');
      const seen = new Set();
      let sum = 0;
      for (const entry of policy.shares) {
        exact(entry,['address','bps']);
        check(validAddress(entry.address) && !seen.has(entry.address), 'Use distinct, valid split addresses');
        check(natural(entry.bps) && entry.bps > 0 && entry.bps <= 10_000, 'Use positive whole basis point shares');
        seen.add(entry.address);
        sum += entry.bps;
      }
      check(sum === 10_000,'Split shares must total 100%');
      break;
    }
    default:
      throw Error('Unknown fee policy');
  }
}

export function initialFeeState(action:Records.Instruction<'createToken'>, owner:string) {
  const {tiered = false, feePolicy = {mode:'creator'}} = action;
  const creatorFeeBps = feeRate(action.creatorFeeBps);
  check(typeof tiered === 'boolean' && (!tiered || creatorFeeBps === 0),
    'Choose a tiered rate or a custom creator fee');
  validatePolicy(feePolicy,owner);
  return {
    tiered, creatorFeeBps, feePolicy:structuredClone(feePolicy), creatorFees:0,
    feePaid:{}, feeVault:0, holderSnapshot:{}, lastPayout:null, lastFee:null,
  };
}

export function checkedRate(pool:Records.Pool, action:{maxCreatorFeeMilliPct?:number}) {
  const rate = creatorFeeMilliPct(pool);
  if (pool.tiered) {
    const ceiling = action.maxCreatorFeeMilliPct;
    check(natural(ceiling) && ceiling <= 950, 'Sign a tiered fee cap from 0 to 950 thousandths of a percent');
    check(rate <= ceiling,'Current creator fee exceeds the signed maximum');
  } else {
    check(!Object.hasOwn(action,'maxCreatorFeeMilliPct'),'Only tiered swaps accept a creator fee cap');
  }
  return rate;
}

function pay(token:Records.Token, credit:Records.Credit, address:string, amount:number) {
  if (!amount) return;
  const total = (token.feePaid[address] ?? 0) + amount;
  check(natural(total),'Cumulative recipient fee limit reached');
  token.feePaid[address] = total;
  credit(address,amount);
}

export function collectFee(token:Records.Token, amount:number, feeMilliPct:number, height:number, txId:string, credit:Records.Credit) {
  if (!amount) return;
  check(natural(token.creatorFees + amount), 'Cumulative creator fee limit reached');
  token.creatorFees += amount;
  token.lastFee = {height,txId,amount,feeMilliPct};
  const policy = token.feePolicy;
  if (policy.mode === 'holders') {
    token.feeVault += amount;
    return;
  }
  let recipients = 1;
  if (policy.mode === 'split') {
    // Largest remainder allocation. Break ties by signed list order.
    let extra = amount;
    const parts = policy.shares.map(({address,bps},order) => {
      const product = BigInt(amount)*BigInt(bps);
      const units = Number(product/10_000n);
      extra -= units;
      return {address,units,order,remainder:Number(product%10_000n)};
    }).sort((a,b) => b.remainder-a.remainder || a.order-b.order);
    recipients = 0;
    for (const [i,part] of parts.entries()) {
      const units = part.units + Number(i<extra);
      if (units) recipients++;
      pay(token,credit,part.address,units);
    }
  } else {
    pay(token,credit,policy.mode === 'charity' ? policy.charity : token.owner, amount);
  }
  token.lastPayout = {height,total:amount,recipients,txId};
}

// The first boundary records ownership. Later boundaries use the lesser of
// previous and current wallet balances. The pool reserve is never a wallet.
export function settleHolders(state:Records.LedgerState, credit:Records.Credit) {
  if (state.height % EPOCH_LENGTH) return;
  for (const token of Object.values<Records.Token>(state.tokens)) {
    if (token.feePolicy.mode !== 'holders') continue;
    const next:Record<string,number> = {}, weights:[string,number][] = [];
    let totalWeight = 0;
    for (const [address,balance] of Object.entries(token.balances)) {
      if (!balance || address === state.treasury) continue;
      next[address] = balance;
      const weight = Math.min(balance,token.holderSnapshot[address] ?? 0);
      if (!weight) continue;
      weights.push([address,weight]);
      totalWeight += weight;
    }
    token.holderSnapshot = next;
    if (!totalWeight || !token.feeVault) continue;
    const budget = BigInt(token.feeVault);
    let total = 0, recipients = 0;
    for (const [address,weight] of weights) {
      const amount = Number(budget*BigInt(weight)/BigInt(totalWeight));
      if (!amount) continue;
      pay(token,credit,address,amount);
      total+=amount;
      recipients++;
    }
    token.feeVault -= total;
    if (total) token.lastPayout = {height:state.height,total,recipients};
  }
}

// Return native value held outside account balances. Cumulative payouts are
// receipts only, and counting them twice would inflate the supply check.
export function checkFeeState(state:Records.LedgerState, token:Records.Token, pool:Records.Pool|undefined) {
  const {tiered,creatorFeeBps,creatorFees,feePaid,feeVault,feePolicy,holderSnapshot,lastFee,lastPayout} = token;
  const valid = (value:unknown) => check(value,'Creator fee invariant failed');
  valid(typeof tiered === 'boolean' && natural(creatorFeeBps) && creatorFeeBps <= 500 &&
    (!tiered || creatorFeeBps === 0) && natural(creatorFees) && natural(feeVault) &&
    plain(feePaid) && plain(holderSnapshot));
  validatePolicy(feePolicy,token.owner);
  valid(!pool || (pool.creatorFeeBps === creatorFeeBps && pool.tiered === tiered &&
    pool.supply === token.supply && pool.owner === token.owner && pool.feeBps === 30));
  valid((pool && (tiered || creatorFeeBps > 0)) || creatorFees === 0);
  const holders = feePolicy.mode === 'holders';
  if (!holders) valid(!feeVault && !Object.keys(holderSnapshot).length);
  let weights = 0;
  for (const [address,value] of Object.entries<number>(holderSnapshot)) {
    valid(validAddress(address) && address !== state.treasury && natural(value) && value > 0);
    weights += value;
  }
  // The preceding epoch's holdings can predate a burn. Actual payouts still
  // take the lesser of the snapshot and each holder's current liquid balance.
  valid(weights <= (token.initialSupply ?? token.supply));
  let paid = 0;
  for (const [address,value] of Object.entries<number>(feePaid)) {
    valid(validAddress(address) && state.accounts[address] && natural(value) && value > 0);
    if (holders) valid(address !== state.treasury);
    else if (feePolicy.mode === 'split') valid(feePolicy.shares.some(entry => entry.address === address));
    else valid(address === (feePolicy.charity ?? token.owner));
    paid += value;
  }
  valid(paid + feeVault === creatorFees);
  const validHeight = (h:number) => natural(h) && h > 0 && h <= state.height;
  valid(creatorFees ? plain(lastFee) && validHeight(lastFee.height) &&
    typeof lastFee.txId === 'string' && /^[A-F0-9]{64}$/.test(lastFee.txId) &&
    natural(lastFee.amount) && lastFee.amount > 0 && lastFee.amount <= creatorFees &&
    natural(lastFee.feeMilliPct) && (tiered ? lastFee.feeMilliPct <= 950 :
      lastFee.feeMilliPct === creatorFeeBps*10) : lastFee === null);
  valid(paid ? plain(lastPayout) && validHeight(lastPayout.height) && natural(lastPayout.total) &&
    lastPayout.total > 0 && lastPayout.total <= paid && natural(lastPayout.recipients) &&
    lastPayout.recipients > 0 && lastPayout.recipients <= Object.keys(feePaid).length &&
    (holders ? lastPayout.height%EPOCH_LENGTH === 0 : lastPayout.txId === lastFee!.txId &&
      lastPayout.total === lastFee!.amount && lastPayout.height === lastFee!.height) : lastPayout === null);
  return feeVault;
}
