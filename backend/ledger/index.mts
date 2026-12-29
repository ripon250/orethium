import type * as Records from '../records.mjs';
import {guardAndApplyShield,checkShield,resetShield} from './shield.mjs';
import {applyMarket,checkMarkets} from './markets11.mjs';
import {applyCouncil,reservedGrants,finishTarget} from './council11.mjs';
import {applyRegistry} from './registry.mjs';
import {claimInvoice} from './invoices.mjs';
import {isAtomic,stagePayment,validatePayout} from './atomic.mjs';
import {applyCommerce,checkCommerce} from './commerce.mjs';
import {recordPublication} from './publication.mjs';
import {FAST,isHybrid} from './envelope.mjs';
import {keyVersion, authenticatedSigner, authenticatedSigners, CHAIN_ID, validAddress} from './signatures.mjs';
import {miningChallenge, validProof} from './mining.mjs';
import {PREMINE, SUPPLY, checkIssuance, issueMiningReward} from './emission.mjs';
import {deploy, call} from '../runtime/index.mjs';
import {openEscrow, settleEscrow, checkEscrows} from './escrow.mjs';
import {createSafe, withdrawSafe, checkSafes} from './protected.mjs';
import {tokenProfile} from './token-profile.mjs';
import {applyAssetRule, checkAssetRules, revokeAssetAllowances} from './asset-rules.mjs';
import {creatorFeeMilliPct} from '../web/tiers.js';
import {initialFeeState, checkedRate, collectFee, settleHolders, checkFeeState} from './fee-policy.mjs';
import {
  installEconomy, beginBlock, endBlock, delegate, claimRewards, reportDoubleVote, checkEconomy, recordParticipation,
} from './economy.mjs';
export {
  CHAIN_ID, addressFromPublicKey, generateWallet, generateEnvelopeWallet, generateFastWallet, keyVersion, validAddress,
  signingBytes, makeTx, signTx, signBatch, verifyTx, authenticatedSigner,
} from './signatures.mjs';

export {UNIT, SUPPLY, PREMINE} from './emission.mjs';
export const FEE = 0;
export const DAY = 86_400_000;

function ensure(test:unknown, message:string): asserts test {
  if (!test) throw new Error(message);
}

function address(value:string) {
  ensure(validAddress(value), 'Invalid OTH address or checksum');
}

function amount(value:number, allowZero = false) {
  ensure(Number.isSafeInteger(value) && value >= (allowZero ? 0 : 1), 'Invalid amount in atomic units');
}

function text(value:string, length:number, label:string) {
  ensure(typeof value === 'string' && value.length <= length && value.trim().length > 0 &&
    !/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(value), 'Invalid ' + label);
}

function fields(action:{type:string}, required:string[], optional:string[] = []) {
  const keys = new Set(['type', ...required, ...optional]);
  ensure(Object.keys(action).every(k => keys.has(k)) && required.every(k => Object.hasOwn(action, k)),
    'Unexpected or missing ' + action.type + ' fields');
}

function emptyAccount():Records.Account {
  return {
    balance: 0, staked: 0, nonce: 0, day: 0, spentToday: 0, dailyLimit: 0, pendingLimit: null,
    controller: null, guardians: [], threshold: 0, recovery: null,
  };
}

export function createGenesis(treasury:string):Records.LedgerState {
  address(treasury);
  return {
    chainId: CHAIN_ID, treasury, supply: SUPPLY, issued: PREMINE, height: 0, timestamp: 0,
    accounts: {[treasury]: {...emptyAccount(), balance: PREMINE}},
    tokens: {}, nfts: {}, pools: {}, proposals: {}, grants: {}, contracts: {},
  };
}

export function createDevGenesis(treasury:string, keys:string[] = []) {
  const state = installEconomy(createGenesis(treasury), keys);
  checkSupply(state);
  return state;
}

function account(state:Records.LedgerState, addr:string) {
  address(addr);
  const acc = state.accounts[addr] ??= emptyAccount();
  const day = Math.floor(state.timestamp / DAY);
  if (acc.day !== day) {
    acc.spentToday = 0;
    acc.day = day;
  }
  if (acc.pendingLimit && acc.pendingLimit.readyAt <= state.timestamp) {
    acc.dailyLimit = acc.pendingLimit.amount;
    acc.pendingLimit = null;
  }
  return acc;
}

function lookup<V>(map:Record<string,V>, id:string, label:string) {
  ensure(typeof id === 'string' && Object.hasOwn(map, id), 'Unknown ' + label);
  return map[id];
}

function recordDailyDebit(acc:Records.Account, units:number) {
  ensure(!acc.dailyLimit || acc.spentToday + units <= acc.dailyLimit, 'Daily spending limit exceeded');
  // Unlimited accounts may recycle funds many times. Above SUPPLY, all possible
  // nonzero daily limits are already exceeded for the rest of this UTC day.
  acc.spentToday = Math.min(SUPPLY, acc.spentToday + units);
}

function debit(acc:Records.Account, units:number) {
  amount(units);
  ensure(acc.balance >= units, 'Insufficient OTH balance');
  recordDailyDebit(acc, units);
  acc.balance -= units;
}

function debitToken(token:Records.Token, owner:string, units:number) {
  amount(units);
  ensure((token.balances[owner] ?? 0) >= units, 'Insufficient token balance');
  token.balances[owner] -= units;
}

function creditToken(token:Records.Token, owner:string, units:number) {
  token.balances[owner] = (token.balances[owner] ?? 0) + units;
}

function move(state:Records.LedgerState, from:string, to:string, units:number) {
  ensure(from !== to, 'Receiver must differ from sender');
  debit(account(state, from), units);
  account(state, to).balance += units;
}

function satisfiesPolicy(account:Records.Account,version:number) {
  return (!account.requireHybrid || isHybrid(version)) && (!account.requireFast || version===FAST);
}
function bindPolicy(account:Records.Account,version:number) {
  if (isHybrid(version)) account.requireHybrid=true;
  if (version===FAST) account.requireFast=true;
}

// A controller is a signing key, not a pointer to another account. Use the
// same single lookup as execute(), even if the key has its own rotated account.
function guardianKey(state:Records.LedgerState, address:string) {
  return state.accounts[address]?.controller ?? address;
}

function isGuardianKey(state:Records.LedgerState, owner:Records.Account, key:string) {
  return owner.guardians.some(id => id === key || guardianKey(state, id) === key);
}

function independentGuardians(state:Records.LedgerState, ownerId:string, list:string[]) {
  const owner = state.accounts[ownerId];
  const reserved = new Set([ownerId, owner.controller, owner.shield?.standby?.backup]);
  const signers = new Set();
  for (const id of list) {
    const key = guardianKey(state, id);
    ensure(!reserved.has(id) && !reserved.has(key) && !signers.has(key),
      'Use independent guardian signing keys separate from the owner and standby');
    signers.add(key);
  }
}

function tallyRecovery(owner:Records.Account, ballots:Record<string,string>, now:number) {
  const groups = new Map<string,string[]>();
  for (const guardian of owner.guardians) {
    const selected = ballots[guardian];
    if (!selected) continue;
    if (!groups.has(selected)) groups.set(selected, []);
    groups.get(selected)!.push(guardian);
  }
  if (!groups.size || owner.guardians.length < owner.threshold) return null;
  const [newKey, approvals] = [...groups].sort((a, b) => b[1].length - a[1].length)[0];
  const previous = owner.recovery?.newKey === newKey ? owner.recovery.readyAt : null;
  return {newKey, approvals, ballots, readyAt: approvals.length >= owner.threshold ? previous ?? now + DAY : null};
}

// Guardian slots are grants of authority to the keys at enrollment. A change
// of controller cannot transfer someone else's grant or veto that handoff.
// Never lower the recovery threshold, even when too few guardians remain.
function retireControllerRoles(state:Records.LedgerState, changed:string) {
  for (const owner of Object.values<Records.Account>(state.accounts)) {
    if (owner.guardians.includes(changed)) {
      owner.guardians = owner.guardians.filter(id => id !== changed);
      if (owner.recovery) {
        const {ballots} = owner.recovery;
        delete ballots[changed];
        owner.recovery = tallyRecovery(owner, ballots, state.timestamp);
      }
    }
    const policy = owner.shield;
    if (policy?.standby?.backup === changed) {
      // Never lift an active suspension when an external standby key changes.
      if (policy.incident && state.timestamp < policy.incident.endsAt) policy.incident.vetoed = true;
      else policy.standby = policy.incident = null;
    }
  }
}

function changeController(state:Records.LedgerState, ownerAddress:string, replacement:string, version:number) {
  const owner = account(state, ownerAddress);
  ensure(satisfiesPolicy(owner,version), 'Hybrid replacement required');
  ensure(!isGuardianKey(state, owner, replacement), 'Replacement must be separate from guardian keys');
  bindPolicy(owner,version);
  owner.controller = replacement;
  retireControllerRoles(state, ownerAddress);
  resetShield(state,ownerAddress);
  owner.recovery = null;
  owner.pendingLimit = null;
  delete owner.pendingBatch;
  revokeAssetAllowances(state, ownerAddress);
  if (state.economy) {
    owner.rotation = null;
    // The first signature is the proposal itself. Retire the entire open
    // instruction if any approval belongs to the outgoing controller.
    for (const payment of Object.values<Records.Payment>(state.payments)) {
      if (payment.status === 'pending' && state.timestamp < payment.expiresAt &&
          payment.approvals.includes(ownerAddress)) payment.status = 'cancelled';
    }
    for (const sponsorship of Object.values<Records.Sponsorship>(state.sponsorships)) {
      if (sponsorship.sponsor === ownerAddress) sponsorship.revoked = true;
    }
  }
  for (const grant of Object.values<Records.Grant>(state.grants)) {
    if (grant.owner === ownerAddress) grant.revoked = true;
  }
}

function executeAccountAction(state:Records.DevState, from:string, signer:string, txId:string, a:Records.Instruction, version:number) {
  const acc = state.accounts[from];
  const now = state.timestamp;
  switch (a.type) {
    case 'rotate': {
      fields(a, ['newKey']);
      address(a.newKey);
      ensure(a.newKey !== (acc.controller ?? from) && !isGuardianKey(state, acc, a.newKey) &&
        a.newKey !== acc.shield?.standby?.backup, 'Choose a separate replacement key outside the guardian and standby keys');
      acc.rotation = {newKey:a.newKey, expiresAt:now + DAY};
      break;
    }
    case 'cancelRotation': {
      fields(a, []);
      ensure(acc.rotation, 'No pending rotation');
      acc.rotation = null;
      break;
    }
    case 'acceptRotation': {
      fields(a, ['owner']);
      const owner = account(state, a.owner);
      const pending = owner.rotation;
      ensure(pending && signer === pending.newKey && pending.expiresAt > now &&
        signer !== owner.shield?.standby?.backup, 'Need the approved replacement key within 24 hours');
      changeController(state, a.owner, signer, version);
      break;
    }
    case 'createMultisig': {
      fields(a, ['members','threshold','amount']);
      const m = a.members;
      ensure(Array.isArray(m) && m.length >= 2 && m.length <= 8 && new Set(m).size === m.length &&
        m.includes(from) && m.every(validAddress), 'Use 2 to 8 unique member accounts including yourself');
      ensure(new Set(m.map(addr => state.accounts[addr]?.controller ?? addr)).size === m.length,
        'Members must initially have distinct controlling keys');
      ensure(Number.isSafeInteger(a.threshold) && a.threshold >= 2 && a.threshold <= m.length,
        'Multisig threshold must be between 2 and the member count');
      debit(acc, a.amount);
      state.multisigs[txId] = {
        id:txId, creator:from, members:[...m], threshold:a.threshold, balance:a.amount,
      };
      break;
    }
    case 'fundMultisig': {
      fields(a, ['id','amount']);
      const vault = lookup(state.multisigs, a.id, 'multisig vault');
      debit(acc, a.amount);
      vault.balance += a.amount;
      break;
    }
    case 'proposePayment': {
      fields(a, ['vault','to','amount']);
      const vault = lookup(state.multisigs, a.vault, 'multisig vault');
      ensure(vault.members.includes(from), 'Only vault members can propose payments');
      address(a.to);
      amount(a.amount);
      ensure(vault.balance >= a.amount, 'Insufficient vault balance');
      state.payments[txId] = {
        id:txId, vault:a.vault, proposer:from, to:a.to, amount:a.amount, approvals:[from],
        signers:[signer], expiresAt:now + 7 * DAY, status:'pending',
      };
      break;
    }
    case 'approvePayment':
    case 'cancelPayment': {
      fields(a, ['id']);
      const payment = lookup(state.payments, a.id, 'payment');
      ensure(payment.status === 'pending' && now < payment.expiresAt, 'Payment expired or already closed');
      if (a.type === 'cancelPayment') {
        ensure(from === payment.proposer, 'Only the proposer may cancel this payment');
        payment.status = 'cancelled';
        break;
      }
      const vault = state.multisigs[payment.vault];
      ensure(vault.members.includes(from) && !payment.approvals.includes(from) &&
        !payment.signers.includes(signer), 'Approval requires a different member and signing key');
      payment.approvals.push(from);
      payment.signers.push(signer);
      if (payment.approvals.length === vault.threshold) {
        ensure(vault.balance >= payment.amount, 'Insufficient vault balance');
        vault.balance -= payment.amount;
        account(state, payment.to).balance += payment.amount;
        payment.status = 'executed';
      }
      break;
    }
    case 'sponsor': {
      fields(a, ['beneficiary','amount','expiresAt']);
      address(a.beneficiary);
      ensure(a.beneficiary !== from && from !== state.treasury, 'Use a separate non-treasury fee payer');
      amount(a.amount);
      ensure(a.amount >= state.economy.fee && a.amount <= SUPPLY, 'Budget must cover at least one relay fee');
      ensure(Number.isSafeInteger(a.expiresAt) && a.expiresAt > now && a.expiresAt <= now + 365 * DAY,
        'Expiration must fall within the next 365 days');
      state.sponsorships[txId] = {
        id:txId, sponsor:from, beneficiary:a.beneficiary, limit:a.amount,
        spent:0, expiresAt:a.expiresAt, revoked:false,
      };
      break;
    }
    case 'revokeSponsor': {
      fields(a, ['id']);
      const policy = lookup(state.sponsorships, a.id, 'sponsorship');
      ensure(from === policy.sponsor && !policy.revoked, 'Only the sponsor may revoke an active policy');
      policy.revoked = true;
      break;
    }
    case 'relay': {
      fields(a, ['id','to','amount'], ['memo']);
      if (a.memo !== undefined && a.memo !== '') text(a.memo, 120, 'memo');
      const policy = lookup(state.sponsorships, a.id, 'sponsorship');
      ensure(from === policy.beneficiary && !policy.revoked && policy.expiresAt > now,
        'Unauthorized, expired or revoked sponsorship');
      ensure(satisfiesPolicy(account(state,policy.sponsor),version), 'Hybrid beneficiary required');
      const fee = state.economy.fee;
      ensure(policy.limit - policy.spent >= fee, 'Sponsorship budget exhausted');
      ensure(Number.isSafeInteger(state.economy.fees + fee), 'Cumulative fee limit reached');
      debit(account(state, policy.sponsor), fee);
      account(state, state.treasury).balance += fee;
      policy.spent += fee;
      state.economy.fees += fee;
      move(state, from, a.to, a.amount);
      break;
    }
    default:
      throw new Error('Unknown transaction action');
  }
}

export function quoteDetails(pool:Records.Pool, side:string, units:number) {
  ensure(side === 'buy' || side === 'sell', 'Swap side must be buy or sell');
  amount(units);
  const [reserveIn, reserveOut] = side === 'buy' ? [pool.oth, pool.token] : [pool.token, pool.oth];
  amount(reserveIn);
  amount(reserveOut);
  // Fees are always in OTH. Buyers budget a gross input. Sellers protect a
  // net payout. The creator never receives an additional mint or a pool share.
  const feeMilliPct = creatorFeeMilliPct(pool);
  const fee = (value:number) => Number(BigInt(value) * BigInt(feeMilliPct) / 100000n);
  const poolIn = side === 'buy' ? units - fee(units) : units;
  const net = BigInt(poolIn) * 9970n;
  const poolOut = Number(BigInt(reserveOut) * net / (BigInt(reserveIn) * 10000n + net));
  const creatorFee = side === 'buy' ? units - poolIn : fee(poolOut);
  const out = side === 'buy' ? poolOut : poolOut - creatorFee;
  return {poolIn, poolOut, creatorFee, out, feeMilliPct};
}

export function quote(pool:Records.Pool, side:string, units:number) {
  return quoteDetails(pool, side, units).out;
}

function execute(state:Records.LedgerState, tx:Records.Transaction, signer:string, parentEpoch:number|undefined) {
  const {from, nonce} = tx;
  // The signature authenticates the raw envelope. The branch-specific field
  // checks below still validate the wire data before any operation commits.
  let a = tx.action as Records.Instruction;
  if (state.economy) {
    const {network, ...action} = a;
    ensure(network === state.network, 'Wrong installation or missing network binding');
    a = action;
  }
  const acc = account(state, from);
  ensure((acc.controller ?? from) === signer, 'Signer does not control this account');
  ensure(nonce === acc.nonce + 1, 'Wrong nonce or replayed transaction');
  const version = keyVersion(tx.publicKey);
  if(state.validatorKeys?.length && keyVersion(state.validatorKeys[0])===FAST) ensure(isHybrid(version),'Hybrid transactions required by the enrolled committee');
  ensure(satisfiesPolicy(acc,version), 'Hybrid authorization required');
  bindPolicy(acc,version);
  if (a.type === 'createSafe' || a.type === 'withdrawSafe')
    ensure(version !== 2, 'A savings vault needs an ML-DSA wallet component');
  acc.nonce = nonce;
  const now = state.timestamp;
  // Limit each signed payout instruction, including parts of an atomic plan.
  // validatePayout continues to enforce the absolute 2,048 recipient cap.
  if (state.profile === 'testnet' && (!state.payoutUpgrade || state.height < state.payoutUpgrade.height) &&
      (a.type === 'multiTransfer' || a.type === 'atomicPayout')) {
    ensure(Array.isArray(a.payments) && a.payments.length <= 512, 'Invalid payout count. Current testnet limit is 512');
  }
  if(isAtomic(a.type)){
    ensure(state.economy&&isHybrid(version),'Atomic payment requires a network-bound hybrid signature');
    return stagePayment(state,from,signer,version,tx.id,a as Records.Instruction<'atomicTransfer'|'atomicPayout'>,{
      fields,text,
      guard:action=>guardAndApplyShield(state,from,signer,version,tx.id,action,{}),
      settle({total,items}){
        debit(acc,total);
        for(const {action,id} of items){
          for(const p of action.type==='multiTransfer'?action.payments:[action])
            account(state,p.to).balance+=p.amount;
          claimInvoice(state,action,id);
        }
      }
    });
  }
  // Any other signed action advances the nonce and abandons the old prefix.
  if(acc.pendingBatch)delete acc.pendingBatch;
  if (guardAndApplyShield(state,from,signer,version,tx.id,a,{account,debit,fields,changeController,isGuardianKey})) return;
  switch (a.type) {
    case 'placeOrder': case 'fillOrder': case 'cancelOrder':
    case 'addLiquidity': case 'removeLiquidity': {
      ensure(isHybrid(version),'Market operations require hybrid signatures');
      applyMarket(state,from,tx.id,a,{fields,account,debit,debitToken,creditToken});
      break;
    }
    case 'fundService': case 'upgradePayouts':
    case 'fundProposal': case 'proposeTarget': case 'executeChange': {
      ensure(isHybrid(version),'Council operations require hybrid signatures');
      applyCouncil(state,from,tx.id,a,{fields,move,text,account,debit});
      break;
    }
    case 'registerName': case 'renewName': case 'offerName': case 'cancelName':
    case 'acceptName': case 'sendName': case 'certifyFile': case 'revokeFile':
    case 'requestPay': case 'sealedNote': case 'proposeChange': case 'voteChange': {
      ensure(isHybrid(version), 'Registry requires hybrid signatures');
      applyRegistry(state,from,tx.id,a,{fields,move,text});
      break;
    }
    case 'fundStream': case 'claimStream': case 'fundMilestone':
    case 'releaseMilestone': case 'refundMilestone': case 'swapRoute': {
      ensure(isHybrid(version), 'Commerce requires hybrid signatures');
      applyCommerce(state,from,tx.id,a,{fields,account,debit,debitToken,creditToken,quoteDetails});
      break;
    }
    case 'publish': {
      ensure(isHybrid(version),'Publishing requires hybrid authorization');
      fields(a,['kind','title','caption','mime','digest','size','data'],['recipient']);
      recordPublication(acc,a,state.height);
      break;
    }
    case 'multiTransfer': {
      ensure(isHybrid(version),'Multi-transfer requires a hybrid signer');
      fields(a,['payments'],['memo']);
      if(a.memo!==undefined&&a.memo!=='') text(a.memo,120,'memo');
      const total=validatePayout(from,a.payments);
      // One authenticated instruction, one nonce and one cumulative daily-limit debit.
      debit(acc,total);
      for(const p of a.payments)account(state,p.to).balance+=p.amount;
      break;
    }
    case 'transfer': {
      fields(a, ['to', 'amount'], ['memo']);
      if (a.memo !== undefined && a.memo !== '') text(a.memo, 120, 'memo');
      move(state, from, a.to, a.amount);
      break;
    }
    case 'stake': {
      fields(a, ['amount'], state.economy ? ['validator'] : []);
      amount(a.amount);
      ensure(acc.balance >= a.amount, 'Insufficient available OTH');
      if (state.economy) delegate(state, acc, a.validator === undefined ? 1 : a.validator, a.amount, false);
      acc.balance -= a.amount;
      acc.staked += a.amount;
      break;
    }
    case 'unstake': {
      fields(a, ['amount'], state.economy ? ['validator'] : []);
      amount(a.amount);
      ensure(acc.staked >= a.amount, 'Insufficient bonded OTH');
      if (state.economy) delegate(state, acc, a.validator === undefined ? 1 : a.validator, a.amount, true);
      acc.staked -= a.amount;
      acc.balance += a.amount;
      break;
    }
    case 'createSafe': {
      ensure(state.economy, 'Development economy required');
      fields(a, ['amount','key','proof']);
      debit(acc, a.amount);
      createSafe(state, from, signer, nonce, tx.id, a);
      break;
    }
    case 'withdrawSafe': {
      ensure(state.economy, 'Development economy required');
      fields(a, ['id','to','amount','proof']);
      amount(a.amount);
      recordDailyDebit(acc, a.amount);
      withdrawSafe(state, from, signer, nonce, a);
      account(state, a.to).balance += a.amount;
      break;
    }
    case 'createEscrow': {
      fields(a, ['to', 'amount', 'unlockAt', 'expiresAt']);
      debit(acc, a.amount);
      openEscrow(state, from, tx.id, a);
      break;
    }
    case 'claimEscrow':
    case 'refundEscrow': {
      fields(a, ['id']);
      acc.balance += settleEscrow(state, from, tx.id, a);
      break;
    }
    case 'participate': {
      ensure(state.economy, 'Development economy required');
      fields(a, ['validator', 'policy', 'epoch', 'anchor']);
      recordParticipation(state, tx, a);
      break;
    }
    case 'claimRewards': {
      ensure(state.economy, 'Development economy required');
      fields(a, []);
      claimRewards(state, from);
      break;
    }
    case 'mine': {
      const e = state.economy;
      ensure(e, 'Development economy required');
      fields(a, ['epoch', 'solution']);
      ensure(from !== state.treasury, 'Treasury cannot claim mining rewards');
      // Boundary blocks settle staking first, then accept proofs for the
      // parent epoch. The signed sender nonce also has to remain current.
      ensure(a.epoch === parentEpoch, 'Mining epoch expired or incorrect');
      const challenge = miningChallenge(state.network, from, nonce, parentEpoch);
      ensure(validProof(challenge, a.solution, state.difficulty?.bits), 'Invalid mining proof');
      issueMiningReward(state, acc);
      if(state.difficulty)state.difficulty.claims++;
      break;
    }
    case 'reportDoubleVote': {
      ensure(state.economy, 'Development economy required');
      fields(a, ['validator', 'first', 'second']);
      reportDoubleVote(state, from, a);
      break;
    }
    case 'limit': {
      fields(a, ['amount']);
      amount(a.amount, true);
      ensure(a.amount <= SUPPLY, 'Limit exceeds initial supply');
      if (acc.dailyLimit > 0 && (!a.amount || a.amount > acc.dailyLimit)) {
        acc.pendingLimit = {amount: a.amount, readyAt: now + DAY};
      } else {
        acc.dailyLimit = a.amount;
        acc.pendingLimit = null;
      }
      break;
    }
    case 'createToken': {
      fields(a, ['symbol', 'name', 'supply'], ['profile', 'creatorFeeBps','tiered','feePolicy']);
      ensure(typeof a.symbol === 'string' && /^[A-Z][A-Z0-9]{1,11}$/.test(a.symbol) &&
        a.symbol !== 'OTH', 'Token symbol must be 2–12 uppercase alphanumeric characters, excluding OTH');
      ensure(!Object.hasOwn(state.tokens, a.symbol), 'Token symbol already issued');
      text(a.name, 40, 'token name');
      ensure(!/[<>]/.test(a.name), 'Use plain text for the token name');
      amount(a.supply);
      state.tokens[a.symbol] = {
        symbol: a.symbol, name: a.name, owner: from, supply: a.supply, balances: {[from]: a.supply},
        profile: tokenProfile(a.profile), ...initialFeeState(a,from),
      };
      break;
    }
    case 'sendToken': {
      fields(a, ['symbol', 'to', 'amount']);
      const token = lookup(state.tokens, a.symbol, 'token');
      address(a.to);
      ensure(a.to !== from, 'Receiver must differ from sender');
      debitToken(token, from, a.amount);
      creditToken(token, a.to, a.amount);
      break;
    }
    case 'approveToken':
    case 'revokeToken':
    case 'transferFromToken':
    case 'burnToken':
    case 'lockToken':
    case 'unlockToken': {
      if (a.type === 'transferFromToken') {
        // Read without touching the owner's OTH spending day or limit timers.
        const owner = validAddress(a.owner) && state.accounts[a.owner];
        ensure(owner && satisfiesPolicy(owner, version), 'Token debit requires the owner signature policy');
      }
      applyAssetRule(state, from, tx.id, a, {fields, debitToken, creditToken});
      break;
    }
    case 'issueNft': {
      fields(a, ['name'], ['uri']);
      text(a.name, 40, 'collectible name');
      const uri = a.uri ?? '';
      ensure(typeof uri === 'string' && uri.length <= 256 &&
        (uri === '' || /^(https|ipfs):\/\/[A-Za-z0-9][A-Za-z0-9.:/_?&=%#~+-]*$/.test(uri)),
        'Use an HTTPS or IPFS metadata URI or leave it blank');
      // Public metadata only. The protocol never fetches, renders or executes it.
      state.nfts[tx.id] = {id: tx.id, owner: from, creator: from, name: a.name, uri};
      break;
    }
    case 'transferNft': {
      fields(a, ['id', 'to']);
      const item = lookup(state.nfts, a.id, 'collectible');
      ensure(item.owner === from, 'Only the current owner may transfer this collectible');
      address(a.to);
      ensure(a.to !== from, 'Receiver must differ from sender');
      item.owner = a.to;
      break;
    }
    case 'createPool': {
      fields(a, ['symbol', 'oth', 'token']);
      const token = lookup(state.tokens, a.symbol, 'token');
      ensure(from === token.owner, 'Only the issuer can initialize this market');
      ensure(!Object.hasOwn(state.pools, a.symbol), 'Market already exists');
      debit(acc, a.oth);
      debitToken(token, from, a.token);
      state.pools[a.symbol] = {symbol: a.symbol, owner: from, oth: a.oth, token: a.token,
        feeBps:30, creatorFeeBps:token.creatorFeeBps, tiered:token.tiered, supply:token.supply};
      break;
    }
    case 'swap': {
      fields(a, ['symbol', 'side', 'amount', 'minOut', 'expiresAt'], ['maxCreatorFeeMilliPct']);
      const pool = lookup(state.pools, a.symbol, 'market');
      const token = lookup(state.tokens, a.symbol, 'token');
      amount(a.minOut);
      ensure(Number.isSafeInteger(a.expiresAt) && a.expiresAt > now, 'Swap expired');
      const feeMilliPct = checkedRate(pool,a);
      const {poolIn, poolOut, creatorFee, out} = quoteDetails(pool, a.side, a.amount);
      ensure(out >= a.minOut, 'Swap would return less than the minimum');
      if (a.side === 'buy') {
        debit(acc, a.amount);
        creditToken(token, from, out);
        pool.oth += poolIn;
        pool.token -= out;
      } else {
        debitToken(token, from, a.amount);
        acc.balance += out;
        pool.token += a.amount;
        pool.oth -= poolOut;
      }
      collectFee(token,creatorFee,feeMilliPct,state.height,tx.id,(address,units) => {
        account(state,address).balance += units;
      });
      break;
    }
    case 'propose': {
      fields(a, ['title']);
      text(a.title, 100, 'proposal');
      ensure(acc.balance + acc.staked > 0, 'Proposals require a funded account');
      state.proposals[tx.id] = {
        id: tx.id, title: a.title, author: from, yes: 0, no: 0, votes: {}, endsAt: now + 7 * DAY,
      };
      break;
    }
    case 'vote': {
      fields(a, ['id', 'yes']);
      const p = lookup(state.proposals, a.id, 'proposal');
      ensure(now < p.endsAt, 'Voting has ended');
      ensure(typeof a.yes === 'boolean', 'Vote must be yes or no');
      ensure(acc.balance + acc.staked > 0, 'Voting requires a funded account');
      ensure(!Object.hasOwn(p.votes, from), 'Account already voted');
      p.votes[from] = a.yes;
      p[a.yes ? 'yes' : 'no']++;
      break;
    }
    case 'grant': {
      fields(a, ['agent', 'to', 'amount', 'expiresAt'], ['periodMs']);
      address(a.agent);
      address(a.to);
      ensure(a.agent !== from && a.to !== from, 'Use a separate agent and recipient from the owner');
      amount(a.amount);
      ensure(a.amount <= SUPPLY, 'Allowance exceeds initial supply');
      ensure(Number.isSafeInteger(a.expiresAt) && a.expiresAt > now && a.expiresAt <= now + 365 * DAY,
        'Expiration must fall within the next 365 days');
      if (a.periodMs !== undefined) {
        ensure(Number.isSafeInteger(a.periodMs) && a.periodMs >= 0 && a.periodMs <= 365 * DAY,
          'Invalid budget period');
      }
      state.grants[tx.id] = {
        id: tx.id, owner: from, agent: a.agent, to: a.to, limit: a.amount, spent: 0,
        startsAt: now, periodMs: a.periodMs ?? 0, period: 0, totalSpent: 0,
        expiresAt: a.expiresAt, revoked: false,
      };
      break;
    }
    case 'spend': {
      fields(a, ['id', 'amount']);
      const g = lookup(state.grants, a.id, 'grant');
      ensure(g.agent === from && !g.revoked && g.expiresAt > now, 'Unauthorized, expired or revoked grant');
      amount(a.amount);
      ensure(satisfiesPolicy(account(state,g.owner),version), 'Hybrid grant agent required');
      ensure(a.amount <= g.limit - g.spent, 'Grant budget exceeded');
      ensure(Number.isSafeInteger(g.totalSpent + a.amount), 'Cumulative spending exceeds supported range');
      move(state, g.owner, g.to, a.amount);
      g.spent += a.amount;
      g.totalSpent += a.amount;
      break;
    }
    case 'revoke': {
      fields(a, ['id']);
      const g = lookup(state.grants, a.id, 'grant');
      ensure(g.owner === from && !g.revoked, 'Only the owner may revoke an active grant');
      g.revoked = true;
      break;
    }
    case 'guardians': {
      fields(a, ['guardians', 'threshold']);
      const list = a.guardians;
      ensure(Array.isArray(list) && list.length <= 8 && new Set(list).size === list.length &&
        list.every(addr => validAddress(addr) && addr !== from && addr !== acc.controller), 'Invalid guardian list');
      ensure(Number.isInteger(a.threshold) && ((a.threshold === 0 && list.length === 0) ||
        (a.threshold >= 2 && a.threshold <= list.length)), 'Set a threshold of 2 or more, or remove all guardians');
      independentGuardians(state, from, list);
      acc.guardians = [...list];
      acc.threshold = a.threshold;
      acc.recovery = null;
      break;
    }
    case 'recover': {
      fields(a, ['owner', 'newKey']);
      address(a.newKey);
      const owner = account(state, a.owner);
      ensure(satisfiesPolicy(owner,version), 'Hybrid guardian approval required');
      ensure(owner.guardians.includes(from), 'Not an authorized guardian');
      ensure(owner.threshold >= 2 && owner.guardians.length >= owner.threshold, 'Insufficient active guardians');
      independentGuardians(state, a.owner, owner.guardians);
      ensure((owner.controller ?? a.owner) !== a.newKey && !isGuardianKey(state, owner, a.newKey) &&
        owner.shield?.standby?.backup !== a.newKey,
        'Choose a distinct recovery key');
      // One guardian must not be able to lock the others onto its choice of key.
      // Each guardian has one changeable ballot until a candidate meets quorum.
      const ballots = owner.recovery?.ballots ?? {};
      ensure(owner.recovery?.readyAt == null && ballots[from] !== a.newKey,
        'Rejected duplicate approval or threshold already met');
      ballots[from] = a.newKey;
      owner.recovery = tallyRecovery(owner, ballots, now);
      break;
    }
    case 'cancelRecovery': {
      fields(a, []);
      ensure(acc.recovery, 'No pending recovery');
      acc.recovery = null;
      break;
    }
    case 'claim': {
      fields(a, ['owner']);
      const owner = account(state, a.owner);
      const r = owner.recovery;
      ensure(r && r.newKey === signer && r.readyAt !== null && now >= r.readyAt,
        'Claim needs the approved key and completed waiting period');
      independentGuardians(state, a.owner, owner.guardians);
      ensure(owner.threshold >= 2 && owner.guardians.filter(id => r.ballots[id] === signer).length >= owner.threshold &&
        signer !== owner.shield?.standby?.backup, 'Claim requires a current independent guardian quorum');
      changeController(state, a.owner, signer, version);
      owner.guardians = [];
      owner.threshold = 0;
      break;
    }
    case 'deploy':
      fields(a, ['name', 'code']);
      deploy(state.contracts, from, a.code, a.name);
      break;
    case 'call':
      fields(a, ['id', 'input']);
      call(state.contracts, from, a.id, a.input);
      break;
    default:
      if (!state.economy) throw new Error('Unknown transaction action');
      executeAccountAction(state, from, signer, tx.id, a, version);
  }
  claimInvoice(state, a, tx.id);
}

export function checkSupply(state:Records.LedgerState) {
  checkIssuance(state);
  let total = state.economy ? checkEconomy(state) : 0;
  const held = checkCommerce(state);
  checkMarkets(state,held);
  total += held.oth + reservedGrants(state);
  total += checkEscrows(state);
  total += checkSafes(state);
  total += checkShield(state);
  for (const {balance, staked} of Object.values<Records.Account>(state.accounts)) {
    amount(balance, true);
    amount(staked, true);
    total += balance + staked;
  }
  for (const pool of Object.values<Records.Pool>(state.pools)) {
    amount(pool.oth);
    amount(pool.token);
    total += pool.oth;
  }
  for (const token of Object.values<Records.Token>(state.tokens)) {
    const pool = state.pools[token.symbol];
    total += checkFeeState(state,token,pool);
    let sum = (pool?.token ?? 0) + checkAssetRules(state, token) + (held.tokens[token.symbol] ?? 0);
    for (const value of Object.values(token.balances)) {
      amount(value, true);
      sum += value;
    }
    ensure(Number.isSafeInteger(token.supply) && sum === token.supply, 'Token supply invariant failed');
  }
  ensure(total === state.issued, 'OTH supply invariant failed');
  return true;
}

// These are limits on the original signed list, including when workers
// independently execute smaller, disjoint partitions of a proposal.
export function checkTransactionList(prevState:Records.LedgerState, txs:Records.Transaction[]) {
  ensure(Array.isArray(txs) && txs.length <= 4096, 'Invalid transaction list size');
  let miningClaims=0;
  for(const tx of txs) if(tx?.action?.type==='mine')
    ensure(++miningClaims<=1,'Only one mining reward per block');
  // Include signatures and every co-batched action in this bound. A proposal
  // with uploaded media must fit in one mesh frame, including after catch-up.
  const fast=prevState.validatorKeys?.length && keyVersion(prevState.validatorKeys[0])===FAST;
  if (fast || txs.some(tx => isAtomic(tx?.action?.type)||['createToken','createSafe','withdrawSafe','multiTransfer','publish'].includes(tx?.action?.type))) {
    let payouts=0,settlements=0;
    let remaining = 3 * 1024 * 1024 - 2;
    for (const [i, tx] of txs.entries()) {
      const action=tx?.action as Records.Instruction|undefined;
      if((action?.type==='atomicTransfer'||action?.type==='atomicPayout')&&action.part===action.parts-1)
        ensure(++settlements<=1,'Only one atomic plan can settle in a block');
      if(action?.type==='multiTransfer'||action?.type==='atomicPayout'){
        payouts+=action.payments?.length ?? 0;
        ensure(payouts<=4096,'Too many recipients in one block');
      }
      remaining -= Buffer.byteLength(JSON.stringify(tx) ?? 'null') + (i ? 1 : 0);
      ensure(remaining >= 0, 'Proposed block exceeds the 3 MiB limit');
    }
  }
}

// No wall clock, randomness, I/O or mutation of the input snapshot. Any rejected
// transaction invalidates the whole proposed block and leaves the prior state intact.
function startBlock<State extends Records.LedgerState>(prevState:State, txs:Records.Transaction[], height:number, timestamp:number) {
  ensure(prevState.chainId === CHAIN_ID, 'Wrong ledger network');
  ensure(Number.isSafeInteger(height) && height === prevState.height + 1, 'Invalid next block height');
  ensure(Number.isSafeInteger(timestamp) && timestamp >= prevState.timestamp &&
    timestamp < Number.MAX_SAFE_INTEGER - 365 * DAY, 'Invalid block timestamp');
  checkTransactionList(prevState, txs);
  const state = structuredClone(prevState);
  state.height = height;
  state.timestamp = timestamp;
  for(const acc of Object.values<Records.Account>(state.accounts)){
    if(acc.pendingBatch&&acc.pendingBatch.until<=timestamp)delete acc.pendingBatch;
  }
  if (state.economy) beginBlock(state);
  // Periods are anchored at creation and half-open. Unused funds never roll over.
  for (const g of Object.values<Records.Grant>(state.grants)) {
    if (g.revoked || !g.periodMs) continue;
    const period = Math.floor((Math.min(timestamp, g.expiresAt - 1) - g.startsAt) / g.periodMs);
    if (period !== g.period) {
      g.period = period;
      g.spent = 0;
    }
  }
  return state;
}

function finishBlock<State extends Records.LedgerState>(state:State) {
  if (state.economy) endBlock(state);
  finishTarget(state);
  settleHolders(state,(address,units) => {account(state,address).balance += units;});
  checkSupply(state);
  return state;
}

export function applyBlock<State extends Records.LedgerState>(prevState:State, txs:Records.Transaction[], height:number, timestamp:number) {
  const parentEpoch = prevState.economy?.epoch;
  const state = startBlock(prevState, txs, height, timestamp);
  for (const tx of txs) execute(state, tx, authenticatedSigner(tx), parentEpoch);
  return finishBlock(state);
}

// Cryptographic checks are independent. Nonces, controller changes, debits
// and all other state transitions still execute in their original order.
export async function applyBlockAsync<State extends Records.LedgerState>(prevState:State, txs:Records.Transaction[], height:number, timestamp:number) {
  if (Array.isArray(txs) && txs.length < 2) return applyBlock(prevState, txs, height, timestamp);
  const parentEpoch = prevState.economy?.epoch;
  const state = startBlock(prevState, txs, height, timestamp);
  for (const tx of txs) {
    ensure(tx && Object.getPrototypeOf(tx) === Object.prototype, 'Invalid transaction fields');
    ensure(tx.action && Object.getPrototypeOf(tx.action) === Object.prototype, 'Invalid action');
  }
  // Never let the caller replace a checked transaction while a worker runs.
  const copied = structuredClone(txs);
  const signers = await authenticatedSigners(copied);
  for (let i = 0; i < copied.length; i++) execute(state, copied[i], signers[i], parentEpoch);
  return finishBlock(state);
}
