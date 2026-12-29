import type * as Records from '../records.mjs';
// These transitions run after network, nonce, controller and signature verification.
// Time always means the block timestamp. Legacy snapshots acquire no new fields
// until their first Shield instruction.
import {validAddress} from './signatures.mjs';
import {FAST, isHybrid} from './envelope.mjs';

const DAY = 86_400_000;
const id = (x:unknown) => typeof x === 'string' && /^[0-9A-F]{64}$/.test(x);
const time = (x:number|null): x is number => Number.isSafeInteger(x) && x! >= 0;
const plain = (x:unknown) => x && Object.getPrototypeOf(x) === Object.prototype;
const check: Records.Assert = (ok, message) => { if (!ok) throw Error(message); };
const validDelay = (x:number) => Number.isSafeInteger(x) && x >= 30_000 && x <= 30 * DAY;
const direct = new Set(['fundService','fundProposal','transfer','sendName','sendToken','transferNft','relay','shieldSend',
  'createEscrow','withdrawSafe','fundStream','fundMilestone','grant','requestPay','offerName']);
// Contact-only mode fails closed on future actions, especially indirect debits.
// Issued assets and OTH are both covered. Existing commitments remain payable.
const internal = new Set([
  'shieldAdd','shieldRemove','shieldTrusted','shieldCancel','shieldRelease','shieldNominate',
  'shieldEnroll','shieldFreeze','shieldVeto','shieldRetire','shieldRecover','limit','revoke',
  'revokeSponsor','revokeToken','cancelRecovery','guardians','recover','claim','cancelRotation',
  'rotate','acceptRotation','claimRewards','participate','reportDoubleVote','mine','stake','unstake','createSafe',
  'claimEscrow','refundEscrow','claimStream','refundMilestone','releaseMilestone','unlockToken',
  'cancelPayment','transferFromToken','spend','propose','vote','proposeChange','voteChange',
  'cancelOrder','executeChange','upgradePayouts','proposeTarget','publish','certifyFile','revokeFile','registerName','updateName','acceptName',
  'renewName','createToken','issueNft','sealedNote','cancelName'
]);
const duringFreeze = new Set(['cancelOrder','shieldCancel','shieldVeto','shieldRemove','revoke','revokeToken',
  'revokeSponsor','cancelRecovery','cancelRotation','cancelPayment']);
const profile = (acc:Records.Account) => {
  const current = acc.shield;
  if (current !== null && current !== undefined) return current;
  const initial:Records.Shield = {contacts:{}, restricted:false, exit:null, standby:null, incident:null};
  acc.shield = initial;
  return initial;
};
const frozen = (acc:Records.Account|undefined, now:number) => (acc?.shield?.incident?.endsAt ?? 0) > now;
function allowTarget(policy:Records.Shield|undefined, to:string|undefined, now:number) {
  if (policy?.restricted) check(validAddress(to) && Object.hasOwn(policy.contacts,to) &&
    policy.contacts[to] <= now, 'Contact-only mode requires an active trusted recipient');
}

function guard(state:Records.LedgerState, from:string, a:Records.Instruction & {to?:string}, version:number) {
  const now = state.timestamp;
  const sender = state.accounts[from];
  if (frozen(sender, now)) check(duringFreeze.has(a.type), 'Emergency suspension is active');
  const policy = sender.shield;
  if (policy?.restricted) {
    if (direct.has(a.type)) allowTarget(policy, a.to, now);
    else if (a.type === 'multiTransfer') {
      check(Array.isArray(a.payments), 'Missing payments');
      for (const row of a.payments) allowTarget(policy, row?.to, now);
    } else check(internal.has(a.type), 'Disable contact-only mode after its waiting period to use this action');
  }
  // A separate agent, spender or fee beneficiary may otherwise debit an account
  // without the protected owner being the transaction sender.
  let source, to;
  if (a.type === 'spend') {
    const grant = id(a.id) && state.grants[a.id];
    if (grant) { source = grant.owner; to = grant.to; }
  } else if (a.type === 'transferFromToken') {
    source = a.owner;
    to = a.to;
  } else if (a.type === 'relay') {
    source = id(a.id) && state.sponsorships?.[a.id]?.sponsor;
  }
  if (source) {
    const payer = state.accounts[source];
    check(!frozen(payer, now), 'Debited account is suspended');
    if (payer?.shield) check(isHybrid(version) && (!payer.requireFast || version === FAST),
      'Delegated Shield debits require the protected account signature suite');
    if (a.type === 'relay') check(!payer?.shield?.restricted, 'Contact-only accounts cannot sponsor relay fees');
    else allowTarget(payer?.shield, to, now);
  }
  if (a.type === 'acceptRotation' || a.type === 'claim')
    check(!frozen(state.accounts[a.owner], now), 'Account control is suspended');
}

// A controller must explicitly reapprove contacts and standby authority. A
// rotation never shortens the delay for turning off contact-only protection.
export function resetShield(state:Records.LedgerState, owner:string) {
  const policy = state.accounts[owner]?.shield;
  if (!policy) return;
  policy.contacts = {};
  policy.exit = policy.standby = policy.incident = null;
}

function changeRestriction(p:Records.Shield, mode:string, now:number, txId:string, request:string|undefined) {
  if (mode === 'enable') {
    check(!p.restricted && Object.values(p.contacts).some(at => at <= now),
      'Wait for one trusted address to activate before enabling contact-only mode');
    p.restricted = true;
  } else if (mode === 'schedule') {
    check(p.restricted && !p.exit, 'Contact-only mode must be active with no pending exit');
    p.exit = {id:txId, readyAt:now + DAY};
  } else {
    check(p.exit && p.exit.id === request, 'Missing or stale exit request');
    if (mode === 'disable') {
      check(p.exit.readyAt <= now, 'Contact-only exit requires 24 hours');
      p.restricted = false;
    } else check(mode === 'cancel', 'Invalid contact-only action');
    p.exit = null;
  }
}

function standbyAction(state:Records.LedgerState, from:string, signer:string, version:number, txId:string, a:Records.Instruction<'shieldEnroll'|'shieldFreeze'|'shieldRecover'>, {fields,changeController,isGuardianKey}:Records.ShieldOps) {
  const now = state.timestamp;
  fields(a, ['owner','id']);
  check(validAddress(a.owner) && from === signer && signer !== a.owner, 'Use the independent standby key directly');
  const owner = state.accounts[a.owner], policy = owner?.shield;
  const nomination = policy?.standby;
  check(nomination && signer === nomination.backup && signer !== owner.controller &&
    !isGuardianKey(state,owner,signer), 'Only the nominated independent key may sign');
  if (a.type === 'shieldEnroll') {
    check(a.id === nomination.id && nomination.readyAt === null &&
      now < nomination.createdAt + DAY, 'Nomination must be accepted within 24 hours');
    nomination.readyAt = now + DAY;
  } else if (a.type === 'shieldFreeze') {
    check(a.id === nomination.id && nomination.readyAt !== null && nomination.readyAt <= now &&
      !policy.incident, 'Standby enrollment needs 24 hours and can only be used once');
    policy.incident = {id:txId, claimAt:now + DAY, endsAt:now + 2 * DAY, vetoed:false};
    policy.exit = null;
    owner.pendingLimit = null;
    owner.rotation = null;
    owner.recovery = null;
  } else {
    const incident = policy.incident;
    check(incident && a.id === incident.id && !incident.vetoed && now >= incident.claimAt &&
      now < incident.endsAt, 'Recovery requires a live, unopposed incident after the 24 hour wait');
    // Both the enrolled key and the transaction author have suite 04.
    // changeController revokes allowances, grants, sponsorships and Shield.
    changeController(state, a.owner, signer, version);
    owner.guardians = [];
    owner.threshold = 0;
  }
}

// Committed payment legs may be checked against the policy without any
// mutating operations. All other actions require the complete Shield API.
export function guardAndApplyShield(state:Records.LedgerState, from:string, signer:string, version:number, txId:string, a:Records.PaymentAction, ctx:Record<string,never>):false;
export function guardAndApplyShield(state:Records.LedgerState, from:string, signer:string, version:number, txId:string, a:Records.Instruction, ctx:Records.ShieldOps):boolean;
export function guardAndApplyShield(state:Records.LedgerState, from:string, signer:string, version:number, txId:string, a:Records.Instruction, ctx:Records.ShieldOps|Record<string,never>) {
  guard(state, from, a, version);
  if (typeof a.type !== 'string' || !a.type.startsWith('shield')) return false;
  check(state.economy && isHybrid(version), 'Shield requires a network-bound hybrid wallet');
  const {fields, account, debit} = ctx;
  const acc = state.accounts[from], now = state.timestamp;
  switch (a.type) {
    case 'shieldSend': {
      fields(a, ['to','amount','delayMs']);
      check(validAddress(a.to) && a.to !== from, 'Choose another valid OTH recipient');
      check(validDelay(a.delayMs), 'Choose a delay between 30 seconds and 30 days');
      const sends = state.shieldSends ??= {};
      check(!Object.hasOwn(sends,txId), 'Duplicate pending transfer');
      debit(acc, a.amount); // Count once on reservation, including on cancellation.
      sends[txId] = {id:txId, from, to:a.to, amount:a.amount, createdAt:now,
        releaseAt:now + a.delayMs, status:'pending', settledAt:null, settlement:null};
      break;
    }
    case 'shieldCancel':
    case 'shieldRelease': {
      fields(a, ['id']);
      const send = id(a.id) && state.shieldSends?.[a.id];
      check(send && send.status === 'pending', 'Unknown or already settled protected transfer');
      if (a.type === 'shieldCancel') {
        check(send.from === from && now < send.releaseAt, 'Only the sender can cancel before release time');
        send.status = 'cancelled';
        acc.balance += send.amount;
      } else {
        check(from === send.from || from === send.to, 'Only the sender or recipient may finalize this release');
        check(now >= send.releaseAt, 'Waiting period has not ended');
        account(state, send.to).balance += send.amount;
        send.status = 'released';
      }
      send.settledAt = now;
      send.settlement = txId;
      break;
    }
    case 'shieldAdd':
    case 'shieldRemove': {
      fields(a, ['to']);
      check(validAddress(a.to) && a.to !== from, 'Choose a different valid OTH contact');
      const contacts = profile(acc).contacts;
      if (a.type === 'shieldAdd') {
        check(!Object.hasOwn(contacts,a.to) && Object.keys(contacts).length < 32,
          'Duplicate contact or 32-contact limit reached');
        contacts[a.to] = now + DAY;
      } else {
        check(Object.hasOwn(contacts,a.to), 'Trusted contact not found');
        delete contacts[a.to];
      }
      break;
    }
    case 'shieldTrusted':
      fields(a, ['mode', ...(['cancel','disable'].includes(a.mode) ? ['id'] : [])]);
      changeRestriction(profile(acc), a.mode, now, txId, a.id);
      break;
    case 'shieldNominate': {
      fields(a, ['backup']);
      const p = profile(acc);
      check(!p.standby && validAddress(a.backup) && a.backup !== from && a.backup !== signer &&
        (state.accounts[a.backup]?.controller ?? a.backup) === a.backup &&
        !ctx.isGuardianKey(state,acc,a.backup) && !Object.values(acc.recovery?.ballots ?? {}).includes(a.backup) &&
        !(acc.rotation?.expiresAt! > now && acc.rotation!.newKey === a.backup),
        'Use a new independent standby wallet outside the guardian list and pending replacements');
      p.standby = {id:txId, backup:a.backup, createdAt:now, readyAt:null};
      break;
    }
    case 'shieldEnroll':
    case 'shieldFreeze':
    case 'shieldRecover':
      check(version === FAST, 'Standby actions require a suite 04 hybrid key');
      standbyAction(state, from, signer, version, txId, a, ctx as Records.ShieldOps);
      break;
    case 'shieldVeto': {
      fields(a, ['id']);
      const incident = acc.shield?.incident;
      check(incident && !incident.vetoed && incident.endsAt > now && incident.id === a.id,
        'No active recovery to veto');
      incident.vetoed = true;
      break;
    }
    case 'shieldRetire': {
      fields(a, ['id']);
      check(acc.shield?.standby && acc.shield.standby.id === a.id, 'No matching standby nomination');
      acc.shield.standby = acc.shield.incident = null;
      break;
    }
    default: throw Error('Unknown Shield action');
  }
  return true;
}

export function checkShield(state:Records.LedgerState) {
  const now = state.timestamp;
  for (const [owner, acc] of Object.entries<Records.Account>(state.accounts)) {
    if (acc.shield === undefined) continue;
    const p = acc.shield;
    check(plain(p) && acc.requireHybrid && typeof p.restricted === 'boolean' &&
      plain(p.contacts) && Object.keys(p.contacts).length <= 32 &&
      Object.entries(p.contacts).every(([to,ready]) => validAddress(to) && to !== owner &&
        time(ready) && ready >= DAY && ready <= now + DAY), 'Shield contact invariant failed');
    check(p.exit === null || (p.restricted && id(p.exit?.id) && time(p.exit.readyAt) &&
      p.exit.readyAt >= DAY && p.exit.readyAt <= now + DAY), 'Shield exit invariant failed');
    const standby = p.standby;
    check(standby === null || (id(standby?.id) && validAddress(standby.backup) && standby.backup !== owner &&
      standby.backup !== acc.controller && time(standby.createdAt) && standby.createdAt <= now &&
      (standby.readyAt === null || (time(standby.readyAt) && standby.readyAt >= standby.createdAt + DAY &&
       standby.readyAt < standby.createdAt + 2 * DAY && standby.readyAt <= now + DAY))),
      'Shield nomination invariant failed');
    const incident = p.incident;
    check(incident === null || (standby?.readyAt != null && id(incident?.id) && time(incident.claimAt) &&
      incident.claimAt >= standby.readyAt + DAY && incident.claimAt <= now + DAY &&
      incident.endsAt === incident.claimAt + DAY && typeof incident.vetoed === 'boolean'),
      'Shield incident invariant failed');
  }
  if (state.shieldSends === undefined) return 0;
  check(plain(state.shieldSends), 'Invalid protected payment records');
  let locked = 0;
  for (const [key,send] of Object.entries<Records.ShieldSend>(state.shieldSends)) {
    check(id(key) && key === send?.id && validAddress(send.from) && validAddress(send.to) &&
      send.from !== send.to && Object.hasOwn(state.accounts,send.from) &&
      Number.isSafeInteger(send.amount) && send.amount > 0 && send.amount <= state.issued &&
      time(send.createdAt) && send.createdAt <= now && time(send.releaseAt) &&
      validDelay(send.releaseAt - send.createdAt), 'Protected payment invariant failed');
    if (send.status === 'pending') {
      check(send.settledAt === null && send.settlement === null, 'Pending transfer invariant failed');
      locked += send.amount;
      check(time(locked) && locked <= state.issued, 'Protected balance invariant failed');
    } else {
      check(id(send.settlement) && key !== send.settlement && time(send.settledAt) &&
        send.settledAt >= send.createdAt && send.settledAt <= now &&
        (send.status === 'cancelled' ? send.settledAt < send.releaseAt :
          send.status === 'released' && send.settledAt >= send.releaseAt &&
          Object.hasOwn(state.accounts,send.to)), 'Protected settlement invariant failed');
    }
  }
  return locked;
}
