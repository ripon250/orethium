import type { Transaction } from '../records.mjs';
import type { Block } from '../network/protocol.mjs';
type DeliveryAction = Transaction['action'] & {payments?:PayoutAction['payments'];memo?:string;reference?:string;owner?:string};
export type Delivery = Pick<Transaction,'from'|'nonce'|'id'> & {action:DeliveryAction};
export type PayoutAction=import('../records.mjs').Instruction<'multiTransfer'>;
export type AtomicAction=import('../records.mjs').Instruction<'atomicTransfer'|'atomicPayout'>;
// These are delivery projections, never replacement signed envelopes. A staged
// transaction keeps its own id and leg numbering, but the settlement block is
// the first block in which a merchant may count or confirm those credits.
import {isAtomic,planDigest} from '../ledger/atomic.mjs';
import {check} from '../network/protocol.mjs';

function baseAction({type,network,plan,part,parts,until,prevHeight,...payment}:AtomicAction) {
  return {type:type==='atomicTransfer'?'transfer':'multiTransfer',...payment};
}

// Yield heights to the caller so a local archive and an asynchronous exchange
// can share the same backwards walk. The caller supplies only replayed blocks
// or blocks checked against its pinned committee. Verify the parent chain even
// across unrelated blocks, including a scan which started after the first part.
function* resolvePlan(block:Block,index:number):Generator<number,Delivery[],Block|undefined> {
  const last=block.txs[index], end=last.action as AtomicAction;
  check(typeof last.publicKey==='string' && last.publicKey.length>0 &&
    Number.isSafeInteger(last.nonce) && last.nonce>=end.parts &&
    typeof end.plan==='string' && /^[a-f0-9]{64}$/.test(end.plan) &&
    Number.isSafeInteger(end.until) && end.until>block.timestamp,
    'Invalid atomic settlement');
  const settled=new Array<Delivery & {action:Parameters<typeof planDigest>[0][number]}>(end.parts);
  for(let part=end.parts-1;part>=0;part--){
    const tx=block.txs[index], a=tx?.action as AtomicAction;
    check(tx?.from===last.from && tx.publicKey===last.publicKey &&
      tx.nonce===last.nonce-end.part+part && a?.type===end.type &&
      a.part===part && a.parts===end.parts && a.plan===end.plan &&
      a.network===end.network && a.until===end.until && a.until>block.timestamp &&
      Number.isSafeInteger(a.prevHeight) && a.prevHeight>=0 && a.prevHeight<block.height,
      'Missing or mismatched atomic payment part');
    settled[part]={id:tx.id,from:tx.from,nonce:tx.nonce,action:baseAction(a) as Parameters<typeof planDigest>[0][number]};
    if(part===0){
      check(a.prevHeight===0,'Unexpected atomic payment origin');
      break;
    }
    const target=a.prevHeight || block.height;
    // Another sender can appear between two parts. Another transaction from
    // this sender cannot, since a new nonce supersedes an unfinished plan.
    for(;;){
      index--;
      while(index>=0 && block.txs[index].from!==last.from)index--;
      if(index>=0 || block.height===target)break;
      const previous=yield block.height-1;
      check(previous?.height===block.height-1 && previous.hash===block.prevHash &&
        previous.timestamp<block.timestamp,'Disconnected atomic payment history');
      block=previous;
      index=block.txs.length;
    }
    check(index>=0 && block.height===target,'Missing atomic payment predecessor');
  }
  check(planDigest(settled.map(tx=>tx.action))===end.plan,'Atomic payment digest mismatch');
  return settled;
}

function* project(block:Block):Generator<number,Delivery[],Block|undefined> {
  const deliveries=[];
  for(const [index,tx] of block.txs.entries()){
    const {type,part,parts}=tx.action as AtomicAction;
    if(!isAtomic(type)){
      deliveries.push(tx);
      continue;
    }
    check(Number.isSafeInteger(parts) && parts>=2 && parts<=(type==='atomicTransfer'?4096:32) &&
      Number.isSafeInteger(part) && part>=0 && part<parts,'Invalid atomic payment coordinates');
    if(part===parts-1){
      const plan=yield* resolvePlan(block,index);
      deliveries.push(...plan);
    }
  }
  return deliveries;
}

export function effectiveTransactions(block:Block,getBlock?:(height:number)=>Block|undefined) {
  const steps=project(block);
  let step=steps.next();
  while(!step.done)step=steps.next(getBlock?.(step.value as number));
  return step.value;
}

export async function resolvedTransactions(block:Block,getBlock:(height:number)=>Promise<Block|undefined>) {
  const steps=project(block);
  let step=steps.next();
  while(!step.done)step=steps.next(await getBlock(step.value as number));
  return step.value;
}

// One definition of explicit deposit events for both the credits API and
// the live node/reader counters. An uncompleted plan yields no deliveries.
const native = new Set(['transfer','requestPay','sendName','relay','multiTransfer']);
export function deliverySymbol(action:{type:string,symbol?:string}) {
  if(native.has(action.type)) return 'OTH';
  if(action.type==='sendToken'||action.type==='transferFromToken') return action.symbol;
}

export function recentPerformance(chain:ArrayLike<Block>,endMs=Date.now(),getBlock:(height:number)=>Block|undefined=h=>chain[h]) {
  let transactions=0,credits=0,blocks=0,votes=0;
  for(let i=chain.length-1;i>0;i--){
    const b=getBlock(i);
    if(!b || b.timestamp<=endMs-60000)break;
    if(b.timestamp>endMs)continue;
    blocks++;
    votes+=b.votes.length;
    transactions+=b.txs.length;
    for(const {action} of effectiveTransactions(b,getBlock)){
      if(deliverySymbol(action))credits+=action.type==='multiTransfer'?action.payments!.length:1;
    }
  }
  return {endMs,periodSeconds:60,transactions,credits,blocks,votes,tps:transactions/60};
}
