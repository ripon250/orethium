import type * as Records from '../records.mjs';
import {createHash} from 'node:crypto';
import {validAddress} from './signatures.mjs';
import {SUPPLY} from './emission.mjs';

export const isAtomic = (type:unknown): type is 'atomicTransfer'|'atomicPayout' => type==='atomicTransfer'||type==='atomicPayout';
const check: Records.Assert =(ok,message)=>{if(!ok)throw Error(message)};
const hour=3_600_000;

// Commit to the exact ordered instructions, including the distinction between
// an absent and an empty memo. The signed wrapper also binds the network,
// sender, nonce, deadline, index, count and link to the prior block.
export function planDigest(actions:ReadonlyArray<{memo?:string}&(
    {type:'transfer',to:string,amount:number}|{type:'multiTransfer',payments:{to:string,amount:number}[]}
  )>) {
  const rows=actions.map(a=>a.type==='transfer'
    ? ['transfer',a.to,a.amount,a.memo??null]
    : ['multiTransfer',a.payments.map(p=>[p.to,p.amount]),a.memo??null]);
  return createHash('sha3-256').update('OTH/atomic/v1\0').update(JSON.stringify(rows)).digest('hex');
}

export function validatePayout(from:string,payments:{to:string,amount:number}[]) {
  check(Array.isArray(payments)&&payments.length>=1&&payments.length<=2048,'Invalid payout count');
  const seen=new Set();
  let total=0;
  for(const p of payments){
    check(p && Object.getPrototypeOf(p)===Object.prototype && Object.keys(p).length===2 &&
      Object.hasOwn(p,'to') && Object.hasOwn(p,'amount'),'Unexpected payout fields');
    check(validAddress(p.to),'Invalid OTH address or checksum');
    check(p.to!==from && !seen.has(p.to),'Duplicate or self payout');
    seen.add(p.to);
    check(Number.isSafeInteger(p.amount)&&p.amount>0,'Invalid amount in atomic units');
    total+=p.amount;
    check(Number.isSafeInteger(total)&&total<=SUPPLY,'Combined payout exceeds supply');
  }
  return total;
}

// Called only after BOTH signatures, chain binding, controller and nonce have
// been verified. A prefix consumes nonces but never moves or reserves money.
// The last part causes one debit and all credits within the same block clone.
export function stagePayment(state:Records.LedgerState,from:string,signer:string,version:number,id:string,a:Records.Instruction<'atomicTransfer'|'atomicPayout'>,{fields,text,guard,settle}:Records.AtomicOps){
  const sender=state.accounts[from],payout=a.type==='atomicPayout';
  const {plan,part,parts,until,prevHeight,type,...body}=a;
  fields(a,['plan','part','parts','until','prevHeight',...(payout?['payments']:['to','amount'])],['memo']);
  check(typeof plan==='string'&&/^[0-9a-f]{64}$/.test(plan)&&
    Number.isSafeInteger(parts)&&parts>=2&&parts<=(payout?32:4096)&&
    Number.isSafeInteger(part)&&part>=0&&part<parts&&
    Number.isSafeInteger(prevHeight)&&prevHeight>=0&&prevHeight<state.height,
    'Invalid atomic payment header');
  check(Number.isSafeInteger(until)&&state.timestamp<until&&until<=state.timestamp+hour,
    'Invalid or expired atomic payment deadline');
  if(body.memo!==undefined&&body.memo!=='')text(body.memo,120,'memo');
  const action={type:payout?'multiTransfer':'transfer',...body} as Records.PaymentAction;
  const units=validatePayout(from,payout?action.payments!:[{to:body.to!,amount:body.amount!}]);
  guard(action);
  if(part===0){
    check(prevHeight===0,'First part cannot reference another block');
    sender.pendingBatch={plan,parts,type,until,signer,version,height:state.height,total:0,items:[]};
  }
  const batch=sender.pendingBatch;
  check(batch&&batch.plan===plan&&batch.parts===parts&&batch.type===type&&
    batch.until===until&&batch.signer===signer&&batch.version===version&&batch.items.length===part&&
    (batch.height===state.height?0:batch.height)===prevHeight,'Atomic payment sequence mismatch');
  batch.height=state.height;
  batch.total+=units;
  check(batch.total<=sender.balance,'Insufficient OTH balance for atomic payment');
  batch.items.push({id,action:structuredClone(action)});
  if(part+1!==parts)return;
  check(planDigest(batch.items.map(item=>item.action))===plan,'Atomic payment commitment mismatch');
  const seen=payout?new Set<string>():null;
  for(const item of batch.items){
    // Re-evaluate the entire plan under the policy at the settlement block.
    guard(item.action);
    if(payout)for(const row of item.action.payments!){
      check(!seen!.has(row.to),'Duplicate recipient across payout groups');
      seen!.add(row.to);
    }
  }
  delete sender.pendingBatch;
  settle(batch);
}
