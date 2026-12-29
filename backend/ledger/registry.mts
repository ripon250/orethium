import type * as Records from '../records.mjs';
import { validAddress } from './signatures.mjs';
import { invoiceMemo } from './invoices.mjs';
const DAY = 86_400_000;
const reserved = new Set(['admin','orethium','treasury','wallet','official','faucet','validator','security','support','exchange','devnet','genesis','explorer','governance','recovery','root','null','undefined']);
const check: Records.Assert =(ok,message)=>{if(!ok)throw Error(message)};
export function validName(name:unknown):name is string{
  return typeof name==='string' && /^[a-z][a-z0-9]{2,23}\.oth$/.test(name) && !reserved.has(name.slice(0,-4));
}
const txid = (x:unknown) => typeof x==='string' && /^[A-F0-9]{64}$/.test(x);
const hex = (x:unknown) => typeof x==='string' && /^[a-f0-9]{64}$/.test(x);
export const categories=['protocol','treasury','grants','security','community'];
const activeStake=(account:Records.Account) =>Object.values<Records.Delegation>(account.delegations??{}).reduce((n,d)=>n+d.active,0);
export function applyRegistry(state:Records.LedgerState,from:string,id:string,a:Records.RegistryRule,{fields,move,text}:Records.RegistryOps){
  const now=state.timestamp, user=state.accounts[from];
  const funded=()=>check(user.balance>=1_000_000,'Keep at least 1 test OTH available to create a record');
  if(['registerName','renewName','offerName','acceptName','cancelName','sendName'].includes(a.type)){
    check(validName(a.name),'Choose a non-reserved .oth name with 3 to 24 lowercase letters or digits, starting with a letter');
    const names=state.names??={},old=names[a.name];
    if(a.type==='registerName'){
      fields(a,['name']);funded();
      check(!old || now>=old.until,'Name already registered');
      check(old || Object.keys(names).length<4096,'Local name registry full');
      check(Object.values<Records.Name>(names).filter(x=>x.owner===from && x.until>now).length<8,'Maximum of eight active names per address');
      names[a.name]={owner:from,revision:id,until:now+365*DAY,offer:null};
      return;
    }
    check(old && old.until>now && old.revision===a.revision,'Name expired or changed. Resolve it again');
    if(a.type==='sendName'){
      fields(a,['name','revision','to','amount']);
      check(a.to===old.owner,'Name recipient mismatch');
      move(state,from,old.owner,a.amount);
      return;
    }
    if(a.type==='acceptName'){
      fields(a,['name','revision']);
      check(old.offer?.to===from && old.offer.until>now,'No active offer for this account');
      check(Object.values<Records.Name>(names).filter(x=>x.owner===from && x.until>now).length<8,'Too many names');
      old.owner=from;
      old.offer=null;
    }else{
      check(old.owner===from,'Only the name owner can do this');
      if(a.type==='renewName'){
        fields(a,['name','revision']);
        check(old.until-now<=30*DAY,'Renew during the last 30 days');
        old.until+=365*DAY;
        old.offer=null;
      }else if(a.type==='offerName'){
        fields(a,['name','revision','to']);
        check(validAddress(a.to)&&a.to!==from,'Choose a different wallet');
        old.offer={to:a.to,until:Math.min(old.until,now+DAY)};
      }else{
        fields(a,['name','revision']);check(old.offer,'Nothing to cancel');old.offer=null;
      }
    }
    old.revision=id;
    return;
  }
  if(a.type==='requestPay'){
    fields(a,['to','amount','reference','expiresAt']);
    check(Number.isSafeInteger(a.expiresAt)&&now<a.expiresAt && a.expiresAt<=now+DAY,'Invalid or expired payment request');
    check(typeof a.reference==='string' && /^[A-Za-z0-9_-]{4,48}$/.test(a.reference),'Invalid request reference');
    check(validAddress(a.to),'Invalid recipient');
    const paid=user.paidRequests??={};
    // Paying the wrong amount must not prevent correcting a reserved invoice.
    const key=a.to+'/'+a.reference+(invoiceMemo(a.reference)?'/'+a.amount:'');
    check(!Object.hasOwn(paid,key),'Already paid this recipient and reference');
    check(Object.keys(paid).length<4096,'Local request limit reached');
    move(state,from,a.to,a.amount);
    paid[key]=id;
    return;
  }
  if(a.type==='sealedNote'){
    fields(a,['to','iv','ciphertext']);
    funded();
    const canonical=(x:unknown, min:number, max:number) =>typeof x==='string' && x.length<=4*Math.ceil(max/3) &&
      Buffer.from(x,'base64').toString('base64')===x && Buffer.from(x,'base64').length>=min && Buffer.from(x,'base64').length<=max;
    check(validAddress(a.to)&&from!==a.to && canonical(a.iv,12,12) && canonical(a.ciphertext,17,2064),'Invalid sealed note');
    if(user.lastNoteHeight!==undefined)check(state.height>user.lastNoteHeight,'Limit one note per sender per block');
    user.lastNoteHeight=state.height;
    return;
  }
  if(a.type==='certifyFile'){
    fields(a,['title','digest','size','kind'],['previous']);funded();
    text(a.title,72,'certificate title');
    check(['image','video','document','software','audio','other'].includes(a.kind),'Invalid file category');
    check(hex(a.digest) && Number.isSafeInteger(a.size) && a.size>=1 && a.size<=2**31,'Invalid file commitment');
    const files=state.certificates??={};
    check(Object.keys(files).length<8192,'Local certificate registry full');
    let version=1;
    if(Object.hasOwn(a,'previous')){
      const old=txid(a.previous)&&files[a.previous!];
      check(old && old.issuer===from && !old.next && old.revokedAt===null && old.digest!==a.digest,'Choose a current, different file certified by this account');
      old.next=id;
      version=old.version+1;
    }
    files[id]={issuer:from,height:state.height,createdAt:now,title:a.title,digest:a.digest,size:a.size,kind:a.kind,version,previous:a.previous??null,next:null,revokedAt:null};
    return;
  }
  if(a.type==='revokeFile'){
    fields(a,['id']);
    const file=txid(a.id)&&state.certificates?.[a.id];
    check(file && file.issuer===from && file.revokedAt===null,'Only the issuer can revoke a live certificate');
    file.revokedAt=now;
    return;
  }
  if(a.type==='proposeChange'){
    fields(a,['title','summary','category','digest']);funded();
    text(a.title,72,'proposal title');text(a.summary,480,'proposal description');
    check(categories.includes(a.category)&&hex(a.digest),'Invalid proposal category or specification digest');
    const votes=state.changes??={};
    check(Object.keys(votes).length<128,'Local proposal registry full');
    const weights:Record<string,number>={};
    let total=0;
    for(const [address,account] of Object.entries<Records.Account>(state.accounts)){
      const weight=activeStake(account);
      if(weight){weights[address]=weight;total+=weight}
    }
    check(total>0 && Object.keys(weights).length<=4096,'Requires 1 to 4096 active delegators');
    votes[id]={author:from,height:state.height,title:a.title,summary:a.summary,category:a.category,digest:a.digest,
      closes:now+7*DAY,reviewAt:now+9*DAY,weights,total,ballots:{},yes:0,no:0};
    return;
  }
  check(a.type==='voteChange','Unknown registry operation');
  fields(a,['id','yes']);
  const proposal=txid(a.id)&&state.changes?.[a.id];
  check(proposal && proposal.closes>now && typeof a.yes==='boolean','Invalid or closed ballot');
  const weight=proposal.weights[from];
  check(weight && !Object.hasOwn(proposal.ballots,from),'No snapshot stake or vote already cast');
  proposal.ballots[from]=a.yes;
  proposal[a.yes?'yes':'no']+=weight;
}
