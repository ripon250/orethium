/** Read-only loopback client. The node verifies blocks. This client trusts that
 * local process and enforces the chain pin and monotonic response heights. */
export type NativeHead = {
  genesis: string; network: string; tip: string; stateRoot: string; height: number;
  votes: number; transactions: number; leaderOrder: number[];
};
export type NativeAccount = {
  address: string; balance: number; staked: number; nonce: number; mined: number; rewards: number;
};
export type NativeSupply = {cap:number; issued:number; decimals:number};
const hex=(text:unknown)=>typeof text==='string' && /^[0-9a-f]{64}$/.test(text);
const amount=(value:unknown)=>Number.isSafeInteger(value)&&Number(value)>=0;
export type NativeBlock = {height:number;hash:string;stateRoot:string;timestamp:number;transactions:number;votes:number};
export type NativeSummary = {index:number;id:string;from:string;type:string;nonce:number;amount:number|null;symbol:string|null;to:string|null};
export type NativeToken = {symbol:string;name:string;owner:string;supply:number;balance:number|null;creatorFeeBps:number|null};
export type Page<T> = {rows:T[];next:string|null};
type Snapshot<T> = {head:NativeHead} & T;
type History<T> = Snapshot<{oldest:number|null} & T>;
export type NativeReceipt = History<{status:'finalized';summary:NativeSummary;block:NativeBlock}|{status:'outsideRecentIndex';summary:null}>;
export type ReconciledTransfer = {id:string} & ({status:'finalized';summary:NativeSummary;block:NativeBlock}|{status:'outsideRecentIndex';summary:null});
export type NativeActivity = History<{status:'indexed';transactions:NativeSummary[];block:string;height:number}|{status:'outsideRecentIndex';transactions:null}>;
export type NativeSimulation = Snapshot<{
  simulation:true; submitted:false; ids:string[]; projectedHeight:number;
  projectedStateRoot:string; timestamp:number; issued:number;
}>;
export type GroupedConfirmation = NativeConfirmation & {index:number;blockTransactions:number};
export type NativeConfirmation = Snapshot<{ids:string[];previousTip:string}>;

function checkAccount(a:NativeAccount,address:string) {
  if(!a||a.address!==address||![a.balance,a.staked,a.nonce,a.mined,a.rewards].every(amount))throw Error('Invalid account response');
}
function checkBlock(b:NativeBlock,head:NativeHead) {
  if(!b||![b.height,b.timestamp,b.transactions,b.votes].every(amount)||!hex(b.hash)||!hex(b.stateRoot)||
    b.height<1||b.height>head.height||(b.height===head.height&&(b.hash!==head.tip||b.stateRoot!==head.stateRoot)))
    throw Error('Invalid block summary');
}
function checkSummary(tx:NativeSummary){
  if(!tx||typeof tx.id!=='string'||!/^[A-F0-9]{64}$/.test(tx.id)||!amount(tx.index)||!amount(tx.nonce)||
    typeof tx.type!=='string'||typeof tx.from!=='string'||(tx.amount!==null&&!amount(tx.amount))||
    (tx.to!==null&&typeof tx.to!=='string')||(tx.symbol!==null&&typeof tx.symbol!=='string'))throw Error('Invalid activity summary');
}
function checkPage(page:Page<NativeToken>,cursor:string,limit:number,owned:boolean) {
  if(!Array.isArray(page?.rows)||page.rows.length>limit)throw Error('Invalid token page');
  for(const item of page.rows){
    if(typeof item?.symbol!=='string'||item.symbol<=cursor||typeof item.name!=='string'||typeof item.owner!=='string'||
      !amount(item.supply)||(item.creatorFeeBps!==null&&!amount(item.creatorFeeBps))||
      (owned?(!amount(item.balance)||!item.balance||item.balance>item.supply):item.balance!==null))throw Error('Invalid token');
    cursor=item.symbol;
  }
  if(page.next!==null&&(page.rows.length!==limit||page.next!==cursor))throw Error('Invalid page cursor');
}
import type {Address,Transfer04,Tx} from './index.mjs';
// Only the declared action fields are allowed over the wire. The verifying
// gateway remains responsible for signature, chain-state and proof checks.
const address=(value:unknown):value is string=>typeof value==='string' && /^OTH[A-Za-z2-7]{58}$/.test(value);
const positive=(value:unknown):value is number=>amount(value)&&Number(value)>0;
const cap=1_000_000_000_000_000;
const bounded=(n:unknown,max=cap):n is number=>positive(n)&&n<=max;
const uint=(n:unknown,max:number):n is number=>amount(n)&&Number(n)<=max;
const label=(s:unknown,max:number):s is string=>typeof s==='string'&&s.length<=max&&s.trim().length>0&&
  !/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(s);
const symbol=(s:unknown)=>typeof s==='string'&&/^[A-Z][A-Z0-9]{1,11}$/.test(s)&&s!=='OTH';
const intent=(s:unknown)=>typeof s==='string'&&/^[0-9A-F]{64}$/.test(s);
const reference=(s:unknown)=>label(s,64)&&s===s.trim()&&!/[<>]/.test(s);
const record=(x:unknown):x is Record<string,unknown>=>!!x&&typeof x==='object'&&Object.getPrototypeOf(x)===Object.prototype;
const only=(row:Record<string,unknown>,...allowed:string[])=>Object.keys(row).every(key=>allowed.includes(key));
const binarySize=(s:unknown,max:number)=>{
  if(typeof s!=='string'||!s.length||s.length>4*Math.ceil(max/3)||s.length%4||!/^[A-Za-z0-9+/]+={0,2}$/.test(s))return 0;
  const size=s.length/4*3-(s.endsWith('==')?2:s.endsWith('=')?1:0);
  return size<=max?size:0;
};
function profile(value:unknown){
  if(!record(value))return false;
  return Object.entries(value).every(([key,s])=>{
    if(typeof s!=='string')return false;
    if(key==='description')return s.length<=280&&!/[<>]/.test(s);
    if(key==='logo'||key==='banner'){
      const prefix='data:image/webp;base64,';
      return !s||(s.startsWith(prefix)&&binarySize(s.slice(prefix.length),(key==='logo'?24:72)*1024)>0);
    }
    return ['website','x','telegram','discord'].includes(key)&&
      (!s||(s.startsWith('https://')&&s.length<=240&&!/[\s<>"'\\]/u.test(s)));
  });
}
function feePolicy(policy:unknown,issuer:string){
  if(!record(policy))return false;
  switch(policy.mode){
    case 'creator': case 'holders':return only(policy,'mode');
    case 'charity':return only(policy,'mode','charity','name')&&address(policy.charity)&&policy.charity!==issuer&&
      (policy.name===undefined||(label(policy.name,64)&&!/[<>]/.test(policy.name)));
    case 'split':{
      if(!only(policy,'mode','shares')||!Array.isArray(policy.shares)||policy.shares.length<2||policy.shares.length>8)return false;
      const seen=new Set<string>();
      let total=0;
      for(const share of policy.shares){
        if(!record(share)||!only(share,'address','bps')||!address(share.address)||seen.has(share.address)||!bounded(share.bps,10000))return false;
        total+=share.bps;
        seen.add(share.address);
      }
      return total===10000;
    }
    default:return false;
  }
}
function publication(a:Tx['action']){
  if(!label(a.title,80)||typeof a.caption!=='string'||a.caption.length>1600||!hex(a.digest)||!positive(a.size)||
    (a.recipient!==undefined&&!address(a.recipient)))return false;
  switch(a.kind){
    case 'text':return a.mime==='text/plain'&&a.data===''&&a.caption.trim().length>0&&
      a.size<=6400&&new TextEncoder().encode(a.caption).length===a.size;
    case 'image':return (a.mime==='image/png'||a.mime==='image/jpeg'||a.mime==='image/webp')&&binarySize(a.data,384*1024)===a.size;
    case 'video':return (a.mime==='video/mp4'||a.mime==='video/webm')&&binarySize(a.data,1536*1024)===a.size;
    default:return false;
  }
}
function allowedAction(tx:Tx,network:string,seats:number,actions:boolean):boolean {
  const a=tx.action;
  if(!a||typeof a!=='object'||Array.isArray(a)||a.network!==network||(!actions&&a.type!=='transfer'))return false;
  const fields=(...keys:string[])=>Object.keys(a).every(k=>k==='type'||k==='network'||keys.includes(k));
  const recipient=(to:unknown):to is string=>address(to)&&to!==tx.from;
  const side=()=>a.side==='buy'||a.side==='sell';
  const domain=()=>typeof a.name==='string'&&/^[a-z][a-z0-9]{2,23}\.oth$/.test(a.name);
  const revision=()=>domain()&&intent(a.revision);
  const memo=()=>a.memo===undefined||a.memo===''||(typeof a.memo==='string'&&a.memo.length<=120&&
    a.memo.trim().length>0&&!/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(a.memo));
  switch(a.type){
    case 'transfer':
      return fields('to','amount','memo')&&recipient(a.to)&&positive(a.amount)&&a.amount<=cap&&memo();
    case 'multiTransfer': {
      if(!fields('payments','memo')||!memo()||!Array.isArray(a.payments)||!a.payments.length||a.payments.length>2048)return false;
      let total=0;
      const seen=new Set<string>();
      for(const payment of a.payments){
        if(!payment||Object.keys(payment).sort().join(',')!=='amount,to'||!recipient(payment.to)||
          seen.has(payment.to)||!positive(payment.amount)||payment.amount>cap-total)return false;
        seen.add(payment.to);
        total+=payment.amount;
      }
      return true;
    }
    case 'stake':
    case 'unstake':
      return fields('validator','amount')&&positive(a.validator)&&a.validator<=seats&&positive(a.amount)&&a.amount<=cap;
    case 'claimRewards':
      return fields();
    case 'sendToken':
      return fields('to','amount','symbol')&&recipient(a.to)&&positive(a.amount)&&typeof a.symbol==='string'&&
        /^[A-Z][A-Z0-9]{1,11}$/.test(a.symbol)&&a.symbol!=='OTH';
    case 'mine':
      return fields('epoch','solution')&&amount(a.epoch)&&amount(a.solution)&&Number(a.solution)<=0xffff_ffff;
    case 'createToken':
      return fields('symbol','name','supply','profile','creatorFeeBps','tiered','feePolicy')&&symbol(a.symbol)&&
        label(a.name,40)&&!/[<>]/.test(a.name)&&positive(a.supply)&&(a.tiered===undefined||typeof a.tiered==='boolean')&&
        (a.creatorFeeBps===undefined||uint(a.creatorFeeBps,a.tiered?0:500))&&
        (a.feePolicy===undefined||feePolicy(a.feePolicy,tx.from))&&(a.profile===undefined||profile(a.profile));
    case 'approveToken':
      return fields('symbol','spender','amount','expiresAt','expected')&&symbol(a.symbol)&&recipient(a.spender)&&
        positive(a.amount)&&positive(a.expiresAt)&&amount(a.expected);
    case 'revokeToken':
      return fields('symbol','spender','expected')&&symbol(a.symbol)&&recipient(a.spender)&&amount(a.expected);
    case 'transferFromToken':
      return fields('symbol','owner','to','amount','expected')&&symbol(a.symbol)&&recipient(a.owner)&&
        address(a.to)&&a.owner!==a.to&&positive(a.amount)&&amount(a.expected);
    case 'burnToken':return fields('symbol','amount')&&symbol(a.symbol)&&positive(a.amount);
    case 'lockToken':return fields('symbol','amount','unlockAt')&&symbol(a.symbol)&&positive(a.amount)&&positive(a.unlockAt);
    case 'unlockToken':return fields('symbol','id')&&symbol(a.symbol)&&intent(a.id);
    case 'issueNft':
      return fields('name','uri')&&label(a.name,40)&&(a.uri===undefined||a.uri===''||
        (typeof a.uri==='string'&&a.uri.length<=256&&/^(https|ipfs):\/\/[a-z0-9][a-z0-9.:/_?&=%#~+-]*$/i.test(a.uri)));
    case 'transferNft':return fields('id','to')&&intent(a.id)&&recipient(a.to);
    case 'createPool':return fields('symbol','oth','token')&&symbol(a.symbol)&&bounded(a.oth)&&positive(a.token);
    case 'swap':
      return fields('symbol','side','amount','minOut','expiresAt','maxCreatorFeeMilliPct')&&symbol(a.symbol)&&side()&&
        positive(a.amount)&&positive(a.minOut)&&positive(a.expiresAt)&&
        (a.maxCreatorFeeMilliPct===undefined||uint(a.maxCreatorFeeMilliPct,950));
    case 'addLiquidity': case 'removeLiquidity':
      return fields('symbol','shares','oth','token','expiresAt')&&symbol(a.symbol)&&positive(a.shares)&&
        bounded(a.oth)&&bounded(a.token)&&positive(a.expiresAt);
    case 'swapRoute':
      return fields('symbol','outputSymbol','amount','minBridge','minOut','expiresAt','sellFeeCap','buyFeeCap')&&
        symbol(a.symbol)&&symbol(a.outputSymbol)&&a.symbol!==a.outputSymbol&&positive(a.amount)&&positive(a.minBridge)&&
        positive(a.minOut)&&positive(a.expiresAt)&&uint(a.sellFeeCap,5000)&&uint(a.buyFeeCap,5000);
    case 'placeOrder': case 'fillOrder':
      return fields('symbol','side','token','oth','expiresAt','maxCreatorFeeMilliPct',...(a.type==='fillOrder'?['id']:[]))&&
        (a.type==='placeOrder'||intent(a.id))&&symbol(a.symbol)&&side()&&bounded(a.oth)&&bounded(a.token)&&
        positive(a.expiresAt)&&uint(a.maxCreatorFeeMilliPct,5000);
    case 'createEscrow':
      return fields('to','amount','unlockAt','expiresAt')&&recipient(a.to)&&bounded(a.amount)&&positive(a.unlockAt)&&
        positive(a.expiresAt)&&a.unlockAt<a.expiresAt;
    case 'fundStream':
      return fields('reference','to','symbol','amount','startsAt','cliffAt','endsAt')&&reference(a.reference)&&recipient(a.to)&&
        (a.symbol==='OTH'?bounded(a.amount):symbol(a.symbol)&&positive(a.amount))&&positive(a.startsAt)&&
        positive(a.cliffAt)&&positive(a.endsAt)&&a.startsAt<=a.cliffAt&&a.cliffAt<=a.endsAt&&a.startsAt<a.endsAt;
    case 'fundMilestone':
      return fields('reference','to','amount','stages','expiresAt')&&reference(a.reference)&&recipient(a.to)&&
        bounded(a.amount)&&bounded(a.stages,24)&&a.stages<=a.amount&&positive(a.expiresAt);
    case 'releaseMilestone':return fields('id','stage')&&intent(a.id)&&bounded(a.stage,24);
    case 'claimEscrow': case 'refundEscrow': case 'claimStream': case 'refundMilestone': case 'cancelOrder': case 'revokeFile':
      return fields('id')&&intent(a.id);
    case 'publish':return fields('kind','title','caption','mime','digest','size','data','recipient')&&publication(a);
    case 'registerName':return fields('name')&&domain();
    case 'renewName': case 'cancelName': case 'acceptName':return fields('name','revision')&&revision();
    case 'offerName':return fields('name','revision','to')&&revision()&&recipient(a.to);
    case 'sendName':return fields('name','revision','to','amount')&&revision()&&recipient(a.to)&&bounded(a.amount);
    case 'certifyFile':
      return fields('title','digest','size','kind','previous')&&label(a.title,72)&&hex(a.digest)&&bounded(a.size,2**31)&&
        typeof a.kind==='string'&&['image','video','document','software','audio','other'].includes(a.kind)&&
        (a.previous===undefined||intent(a.previous));
    case 'requestPay':
      return fields('to','amount','reference','expiresAt')&&recipient(a.to)&&bounded(a.amount)&&
        typeof a.reference==='string'&&/^[a-zA-Z0-9_-]{4,48}$/.test(a.reference)&&positive(a.expiresAt);
    case 'sealedNote':
      return fields('to','iv','ciphertext')&&recipient(a.to)&&binarySize(a.iv,12)===12&&binarySize(a.ciphertext,2064)>=17;
    case 'proposeChange':
      return fields('title','summary','category','digest')&&label(a.title,72)&&label(a.summary,480)&&hex(a.digest)&&
        typeof a.category==='string'&&['protocol','treasury','grants','security','community'].includes(a.category);
    case 'voteChange':return fields('id','yes')&&intent(a.id)&&typeof a.yes==='boolean';
    case 'deploy':
      return fields('name','code')&&label(a.name,40)&&a.name.trim()===a.name&&/^[a-zA-Z0-9 _-]+$/.test(a.name)&&binarySize(a.code,512)>0;
    case 'call':
      return fields('id','input')&&typeof a.id==='string'&&/^CTR_[A-F0-9]{64}$/.test(a.id)&&
        typeof a.input==='number'&&Number.isInteger(a.input)&&a.input>=-(2**31)&&a.input<2**31;
    default:
      return false;
  }
}
const write=Symbol('verified-write');
type WriteResult=Snapshot<Record<string,unknown>>;
const sameIds=(actual:unknown,expected:string[])=>Array.isArray(actual)&&actual.length===expected.length&&
  expected.every((id,i)=>id===actual[i]);
// A transient connect error is safe to repeat only for the named read calls.
// Preserve the original request, absolute timeout, redirect policy and chain pin.
// Never retry a submission, simulation, response body error or RPC rejection.
export function retryableReaderConnect(method:string,error:unknown):boolean {
  if(!['oth_getHead','oth_getAccount','oth_getAccounts','oth_getSupply','oth_recentBlocks',
    'oth_reconcileTransfers','oth_getReceiptSummary','oth_getActivity','oth_portfolio','oth_listTokens','oth_getValidators'].includes(method)
    || !(error instanceof TypeError))return false;
  const cause=error.cause;
  if(!cause||typeof cause!=='object'||!('code' in cause))return false;
  return cause.code==='UND_ERR_CONNECT_TIMEOUT'||('syscall' in cause&&cause.syscall==='connect'&&
    (cause.code==='ETIMEDOUT'||cause.code==='ECONNRESET'));
}
export class NativeReader {
  #pin:string;
  #url:string;
  #seq=0;
  #height=-1;
  #tip='';
  #network='';
  constructor(pin:string,port=19779) {
    if(!hex(pin)||!Number.isInteger(port)||port<1||port>65535)throw Error('Invalid pin or port');
    this.#pin=pin;
    this.#url='http://127.0.0.1:'+port+'/rpc';
  }
  async #request(method:string,params:unknown[]=[],confirm?:(row:WriteResult)=>void){
    const id=++this.#seq;
    const body=JSON.stringify({id,jsonrpc:'2.0',method,params});
    if(confirm&&new TextEncoder().encode(body).length>3*1024*1024)throw Error('Gateway request exceeds 3 MiB');
    const signal=AbortSignal.timeout(65000);
    const send=()=>fetch(this.#url,{method:'POST',redirect:'error',credentials:'omit',
      headers:{'content-type':'application/json'},body,signal});
    const response=await send().catch((error:unknown)=>{
      if(confirm||signal.aborted||!retryableReaderConnect(method,error))throw error;
      return send();
    });
    if(!response.ok)throw Error('Reader unavailable');
    const row=await response.json();
    // A rejection is never a receipt. Bind it to this request, keep the
    // verified cursor unchanged and never replay the batch automatically.
    if(confirm && row?.id===id && row.jsonrpc==='2.0' && row.result===undefined){
      switch(row.error?.code){
        case -32003: throw Error('Stale preflight tip. Refresh the verified head');
        case -32004: throw Error('Unconfirmed submission. Reconcile original IDs before retrying');
        case -32005: throw Error('Gateway rejected the simulation');
        case -32007: throw Error('Grouping unavailable or conflict. Reconcile original ID before retrying');
        case -32006: throw Error('Gateway reports rejection before submission');
      }
    }
    const head=row?.result?.head;
    if(row?.id!==id||row.jsonrpc!=='2.0'||row.error||head?.genesis!==this.#pin||
      ![head.tip,head.network,head.stateRoot].every(hex)||![head.height,head.votes,head.transactions].every(amount)||
      !Array.isArray(head.leaderOrder)||![4,7].includes(head.leaderOrder.length)||
      new Set(head.leaderOrder).size!==head.leaderOrder.length||
      !head.leaderOrder.every((n:number)=>Number.isInteger(n)&&n>=1&&n<=head.leaderOrder.length)||
      (this.#network&&head.network!==this.#network)||head.height<this.#height||
      (head.height===this.#height&&head.tip!==this.#tip))throw Error('Unverified, stale or conflicting response');
    // A malformed receipt must not advance our monotonic reader cursor.
    confirm?.(row.result);
    this.#height=head.height;
    this.#tip=head.tip;
    this.#network=head.network;
    return row.result;
  }
  [write](anchor:NativeHead,signed:readonly Tx[],actions:boolean):Promise<NativeConfirmation>;
  [write](anchor:NativeHead,signed:readonly Tx[],actions:true,simulate:true):Promise<NativeSimulation>;
  [write](anchor:NativeHead,signed:readonly Tx[],actions:false,simulate:false,grouped:true):Promise<GroupedConfirmation>;
  async [write](anchor:NativeHead,signed:readonly Tx[],actions:boolean,simulate=false,grouped=false):Promise<NativeConfirmation|NativeSimulation>{
    const {genesis,network,height,tip,transactions,votes,stateRoot,leaderOrder}=structuredClone(anchor);
    if(!Array.isArray(leaderOrder)||![4,7].includes(leaderOrder.length)||genesis!==this.#pin||!hex(tip)||!hex(network)||!amount(height)||!amount(transactions)||
      !hex(stateRoot)||!amount(votes)||new Set(leaderOrder).size!==leaderOrder.length||
      !leaderOrder.every(n=>Number.isInteger(n)&&n>=1&&n<=leaderOrder.length)||
      (this.#network&&network!==this.#network)||height<this.#height||(height===this.#height&&tip!==this.#tip))
      throw Error('Stale or unpinned head');
    if(!Array.isArray(signed)||!signed.length||signed.length>48)throw Error('Expected 1 to 48 signed transactions');
    // Copy plain data once. Reject wallet objects or metadata before any I/O.
    const batch:Tx[]=structuredClone(signed);
    const ids=Array.from(batch,tx=>{
      const key=tx?.publicKey, sig=tx?.signature;
      if(!tx||Object.keys(tx).sort().join(',')!=='action,chainId,from,id,nonce,publicKey,signature'||
        tx.chainId!=='orethium-local-1'||!address(tx.from)||
        !amount(tx.nonce)||!tx.nonce||typeof tx.id!=='string'||!/^[A-F0-9]{64}$/.test(tx.id)||
        typeof key!=='string'||typeof sig!=='string'||key.length!==2668||sig.length!==51968||
        !/^B[A-P][A-Za-z0-9+/]*={0,2}$/.test(key)||!/^B[A-P][A-Za-z0-9+/]*={0,2}$/.test(sig)||
        !allowedAction(tx,network,leaderOrder.length,actions))
        throw Error(actions?'Expected signed Suite 04 action for this network':'Expected signed Suite 04 transfer for this network');
      return tx.id;
    });
    if(new Set(ids).size!==ids.length)throw Error('Duplicate intent');
    if(batch.filter(tx=>tx.action.type==='mine').length>1)throw Error('Only one mining claim per block');
    if(actions){
      const payouts=batch.reduce((n,{action:a})=>n+(a.type==='multiTransfer'&&Array.isArray(a.payments)?a.payments.length:0),0);
      if(payouts>4096)throw Error('Too many payout recipients');
      // Check both signature components and each ID before sending anything.
      // State-dependent authority (including key rotation) remains with Rust.
      const {verifyTx}=await import('../ledger/signatures.mjs');
      if(!batch.every(tx=>verifyTx(tx)))throw Error('Invalid signed Suite 04 action');
      if(height<this.#height||(height===this.#height&&tip!==this.#tip)||(this.#network&&network!==this.#network))
        throw Error('Stale or unpinned head');
    }
    if(grouped&&(actions||simulate||batch.length!==1||batch[0].action.type!=='transfer'))
      throw Error('Grouping accepts one ordinary transfer');
    const method=grouped?'oth_submitGrouped':simulate?'oth_simulateActions':actions?'oth_submitActions':'oth_submitVerified';
    return this.#request(method,[tip,batch],result=>{
      const head=result.head;
      const linked=head.network===network&&head.leaderOrder.length===leaderOrder.length&&sameIds(result.ids,ids);
      if(simulate){
        if(!linked||result.simulation!==true||result.submitted!==false||head.tip!==tip||head.height!==height||
          head.stateRoot!==stateRoot||head.transactions!==transactions||head.votes!==votes||
          !leaderOrder.every((id,i)=>id===head.leaderOrder[i])||
          !positive(result.projectedHeight)||result.projectedHeight!==height+1||!hex(result.projectedStateRoot)||
          !positive(result.timestamp)||!uint(result.issued,cap))
          throw Error('Invalid signed simulation response');
        return;
      }
      const added=head.votes-votes;
      const count=grouped?result.blockTransactions:ids.length;
      if(typeof count!=='number'||!Number.isSafeInteger(count)||count<1||
        (grouped&&(count>16||typeof result.index!=='number'||!amount(result.index)||result.index>=count))||
        !linked||result.previousTip!==tip||head.height!==height+1||head.transactions!==transactions+count||
        head.tip===tip||added<(leaderOrder.length===4?3:5)||added>leaderOrder.length||
        result.simulation!==undefined||result.submitted===false)
        throw Error('Unconfirmed receipt. Reconcile original IDs before retrying');
    });
  }
  async head():Promise<NativeHead>{return (await this.#request('oth_getHead')).head}
  async account(address:string):Promise<{head:NativeHead;account:NativeAccount}> {
    const row=await this.#request('oth_getAccount',[address]);
    checkAccount(row.account,address);
    return row;
  }
  async supply():Promise<{head:NativeHead;supply:NativeSupply}>{
    const row=await this.#request('oth_getSupply');
    const s=row.supply;
    if(!s||s.cap!==1_000_000_000_000_000||s.decimals!==6||!amount(s.issued)||s.issued>s.cap)
      throw Error('Invalid supply response');
    return row;
  }
  async accounts(addresses:readonly string[]):Promise<Snapshot<{accounts:NativeAccount[]}>> {
    const keys=[...addresses];
    if(!keys.length||keys.length>16||new Set(keys).size!==keys.length)throw Error('Expected 1 to 16 distinct addresses');
    const row=await this.#request('oth_getAccounts',[keys]);
    if(!Array.isArray(row.accounts)||row.accounts.length!==keys.length)throw Error('Invalid account list');
    keys.forEach((key,i)=>checkAccount(row.accounts[i],key));
    return row;
  }
  async recentBlocks(limit=10):Promise<History<{blocks:NativeBlock[]}>> {
    const row=await this.#request('oth_recentBlocks',[limit]);
    if(!Array.isArray(row.blocks)||row.blocks.length>limit)throw Error('Invalid block list');
    let height=row.head.height;
    for(const block of row.blocks){
      checkBlock(block,row.head);
      if(block.height!==height--)throw Error('Nonconsecutive blocks');
    }
    return row;
  }
  /** Results share a verified tip. An absent ID may be outside the retained window. */
  async reconcileTransfers(original:readonly string[]):Promise<History<{receipts:ReconciledTransfer[]}>> {
    const ids=Array.from(original);
    if(ids.length<1||ids.length>28||new Set(ids).size!==ids.length||
      !ids.every(id=>typeof id==='string'&&/^[A-F0-9]{64}$/.test(id)))throw Error('Expected 1 to 28 distinct transaction IDs');
    const row=await this.#request('oth_reconcileTransfers',[ids]);
    if(!Array.isArray(row.receipts)||row.receipts.length!==ids.length||
      (row.oldest!==null&&(!amount(row.oldest)||row.oldest<1||row.oldest>row.head.height)))throw Error('Invalid reconciliation window');
    for(const [i,id] of ids.entries()){
      const item=row.receipts[i];
      if(item?.id!==id)throw Error('Mismatched transaction ID');
      if(item.status==='outsideRecentIndex'&&item.summary===null&&item.block===undefined)continue;
      checkSummary(item.summary);
      checkBlock(item.block,row.head);
      if(item.status!=='finalized'||item.summary.id!==id||item.summary.index>=item.block.transactions||
        row.oldest===null||item.block.height<row.oldest)throw Error('Invalid reconciled receipt');
    }
    return row;
  }
  async receiptSummary(id:string):Promise<NativeReceipt> {
    const row=await this.#request('oth_getReceiptSummary',[id]);
    if(row.status==='outsideRecentIndex'&&row.summary===null)return row;
    checkSummary(row.summary);
    checkBlock(row.block,row.head);
    if(row.status!=='finalized'||row.summary.id!==id||row.summary.index>=row.block.transactions)throw Error('Invalid receipt');
    return row;
  }
  async activity(address:string,height:number):Promise<NativeActivity> {
    const row=await this.#request('oth_getActivity',[address,height]);
    if(row.status==='outsideRecentIndex'&&row.transactions===null)return row;
    if(row.status!=='indexed'||!hex(row.block)||row.height!==height||height>row.head.height||
      (height===row.head.height&&row.block!==row.head.tip)||!Array.isArray(row.transactions))throw Error('Invalid activity');
    row.transactions.forEach(checkSummary);
    return row;
  }
  async portfolio(address:string,cursor='',limit=25):Promise<Snapshot<{account:NativeAccount;tokens:Page<NativeToken>}>> {
    const row=await this.#request('oth_portfolio',[address,cursor,limit]);
    checkAccount(row.account,address);
    checkPage(row.tokens,cursor,limit,true);
    return row;
  }
  async tokens(cursor='',limit=25):Promise<Snapshot<{tokens:Page<NativeToken>}>> {
    const row=await this.#request('oth_listTokens',[cursor,limit]);
    checkPage(row.tokens,cursor,limit,false);
    return row;
  }
  async validators():Promise<Snapshot<{suite:4;seats:4|7;quorum:3|5;publicLaunch:false;requiredSignatures:string[];transitions:number}>> {
    const row=await this.#request('oth_getValidators');
    if(row.suite!==4||row.seats!==row.head.leaderOrder.length||row.quorum!==(row.seats===4?3:5)||
      row.publicLaunch!==false||!amount(row.transitions)||!Array.isArray(row.requiredSignatures)||
      row.requiredSignatures.length!==2||row.requiredSignatures[0]!=='ML-DSA-65'||row.requiredSignatures[1]!=='SLH-DSA-SHA2-192f')
      throw Error('Unexpected validator configuration');
    return row;
  }
}

export class NativePipelineError extends Error {
  readonly confirmedIds:string[];
  readonly unconfirmedIds:string[];
  constructor(cause:unknown,confirmed:string[],pending:string[]){
    super('Transfer pipeline stopped. Reconcile original IDs before retrying',{cause});
    this.name='NativePipelineError';
    this.confirmedIds=confirmed.slice();
    this.unconfirmedIds=pending.slice();
  }
}
export type TransferBatchSigner=(network:string,firstNonce:number,payments:readonly Transfer04[])=>Promise<readonly Tx[]>;

/** Explicit opt-in to the local Rust gateway. A timeout is an unknown outcome.
 * Reconcile the original IDs through receiptSummary() before retrying. */
export class NativeGateway extends NativeReader {
  /** Opt into sharing one certified block with disjoint payments. Never auto-retry. */
  submitGrouped(head:NativeHead,signed:Tx){return this[write](head,[signed],false,false,true)}
  constructor(pin:string,port=19780){super(pin,port)}
  submitVerified(head:NativeHead,signed:readonly Tx[]){return this[write](head,signed,false)}
  /** Explicit opt-in for the action allowlist. Requires a writable gateway. */
  submitActions(head:NativeHead,signed:readonly Tx[]){return this[write](head,signed,true)}
  /** Run signed actions at this verified head without broadcasting. A signed
   * request is still a bearer authorization. Use only a trusted local gateway. */
  simulateActions(head:NativeHead,signed:readonly Tx[]){return this[write](head,signed,true,true)}

  /** Explicitly approve an ordered plan of up to 1,536 payments. The callback
   * signs only; never submit from it. One batch may be signed ahead, and each
   * confirmed batch is final independently. Stopping cannot revoke signatures.
   * Persist original IDs in the signer and reconcile before any manual retry. */
  async pipelineTransfers(head:NativeHead,from:Address,payments:readonly Transfer04[],sign:TransferBatchSigner,
      {batchSize=32,signal}:{batchSize?:number;signal?:AbortSignal}={}):Promise<Snapshot<{ids:string[]}>>{
    if(!Array.isArray(payments)||!payments.length||payments.length>1536||!bounded(batchSize,48)||typeof sign!=='function')
      throw Error('Expected 1 to 1536 transfers and batch size 1 to 48');
    const plan:readonly Transfer04[]=structuredClone(payments);
    let anchor=structuredClone(head);
    const {network}=anchor;
    const {validAddress}=await import('../ledger/signatures.mjs');
    if(!validAddress(from))throw Error('Invalid pipeline sender');
    let remaining=cap;
    for(const row of plan){
      if(!record(row)||!only(row,'to','amount','memo')||!validAddress(row.to)||row.to===from||
        !bounded(row.amount,remaining)||(row.memo!==undefined&&row.memo!==''&&!label(row.memo,120)))
        throw Error('Invalid transfer plan');
      remaining-=row.amount;
    }
    signal?.throwIfAborted();
    const current=await this.account(from);
    if(current.head.genesis!==anchor.genesis||current.head.network!==network||current.head.tip!==anchor.tip||
      current.head.height!==anchor.height||current.head.stateRoot!==anchor.stateRoot||
      current.account.nonce>Number.MAX_SAFE_INTEGER-plan.length)
      throw Error('Stale transfer plan or nonce overflow');
    anchor=current.head;
    const first=current.account.nonce+1;
    async function prepare(offset:number){
      signal?.throwIfAborted();
      const expected=plan.slice(offset,offset+batchSize);
      const batch=structuredClone(await sign(network,first+offset,structuredClone(expected)));
      if(!Array.isArray(batch)||batch.length!==expected.length)throw Error('Missing signed transfers');
      for(const [i,row] of expected.entries()){
        const tx=batch[i],a=tx?.action;
        if(tx?.from!==from||tx.nonce!==first+offset+i||a?.type!=='transfer'||a.network!==network||
          a.amount!==row.amount||a.to!==row.to||a.memo!==row.memo)
          throw Error('Signer changed the transfer plan');
      }
      return batch;
    }
    const ids:string[]=[];
    let pending:string[]=[];
    try{
      let prepared=prepare(0);
      for(let offset=0;offset<plan.length;offset+=batchSize){
        const batch=await prepared;
        signal?.throwIfAborted();
        const simulation=await this.simulateActions(anchor,batch);
        signal?.throwIfAborted();
        if(offset+batchSize<plan.length){
          prepared=prepare(offset+batchSize);
          // Observe immediately if the in-flight submission also fails.
          void prepared.catch(()=>undefined);
        }
        signal?.throwIfAborted();
        pending=simulation.ids;
        const confirmed=await this.submitVerified(anchor,batch);
        ids.push(...confirmed.ids);
        pending=[];
        anchor=confirmed.head;
      }
      return {head:anchor,ids};
    }catch(cause){
      throw new NativePipelineError(cause,ids,pending);
    }
  }
}
