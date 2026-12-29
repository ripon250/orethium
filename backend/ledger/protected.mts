import type * as Records from '../records.mjs';
// One savings balance requires the current ML-DSA controller AND the separate
// SLH-DSA key registered when the balance was locked. No key is stored here
// other than the public SLH key. The shared intent has a fixed typed format.
import {createPublicKey, verify} from 'node:crypto';
import {safeIntent} from '../web/safe-intent.js';
import {validAddress} from './signatures.mjs';

const scheme='slh-dsa-sha2-128s';
const txId = (x:unknown) => typeof x === 'string' && /^[0-9A-F]{64}$/.test(x);
const validKey = (x:unknown) => typeof x === 'string' && /^[0-9a-f]{64}$/.test(x);
const check: Records.Assert = (ok, message) => { if (!ok) throw Error(message); };

function authorize(network:string, owner:string, signer:string, nonce:number, action:Records.Instruction<'createSafe'|'withdrawSafe'>, key:string) {
  check(validKey(key), 'Invalid SLH-DSA public key');
  check(typeof action.proof==='string' && action.proof.length===15712 &&
    /^[0-9a-f]+$/.test(action.proof), 'Invalid SLH-DSA signature encoding');
  const bytes=Buffer.from(safeIntent(network, owner, nonce, action, signer), 'utf8');
  const publicKey=createPublicKey({
    key:Buffer.from(key,'hex'),format:'raw-public',asymmetricKeyType:scheme,
  });
  check(publicKey.asymmetricKeyType===scheme && verify(null,bytes,publicKey,Buffer.from(action.proof,'hex')),
    'Invalid SLH-DSA safe authorization');
}

// Only called after ordinary account authorization and a daily debit.
export function createSafe(state:Records.DevState, owner:string, signer:string, nonce:number, id:string, action:Records.Instruction<'createSafe'>) {
  authorize(state.network,owner,signer,nonce,action,action.key);
  const records=state.safes ??= {};
  check(txId(id) && !Object.hasOwn(records,id), 'Duplicate safe');
  records[id]={id,owner,key:action.key,amount:action.amount,balance:action.amount,createdAt:state.timestamp};
}

export function withdrawSafe(state:Records.DevState, owner:string, signer:string, nonce:number, action:Records.Instruction<'withdrawSafe'>) {
  const {id,amount,to}=action;
  check(txId(id) && Object.hasOwn(state.safes ?? {},id), 'Unknown safe');
  const safe=state.safes![id];
  check(safe.owner===owner,'Only the safe owner may withdraw');
  check(validAddress(to),'Invalid safe withdrawal address');
  check(safe.balance>=amount,'Insufficient locked OTH');
  authorize(state.network,owner,signer,nonce,action,safe.key);
  safe.balance-=amount;
}

// Preserve genesis and historic roots. Only the first deposit creates this map.
export function checkSafes(state:Records.LedgerState) {
  if (state.safes===undefined) return 0;
  check(state.economy && state.safes && Object.getPrototypeOf(state.safes)===Object.prototype, 'Invalid safe map');
  let total=0;
  for (const [id,safe] of Object.entries<Records.Safe>(state.safes)) {
    check(txId(id) && safe?.id===id && Object.keys(safe).length===6 &&
      validAddress(safe.owner) && Object.hasOwn(state.accounts,safe.owner) &&
      validKey(safe.key) && Number.isSafeInteger(safe.amount) && safe.amount>0 && safe.amount<=state.issued &&
      Number.isSafeInteger(safe.balance) && safe.balance>=0 && safe.balance<=safe.amount &&
      Number.isSafeInteger(safe.createdAt) && safe.createdAt>=0 && safe.createdAt<=state.timestamp,
      'Safe record invariant failed');
    total+=safe.balance;
    check(Number.isSafeInteger(total) && total<=state.issued, 'Safe supply invariant failed');
  }
  return total;
}
