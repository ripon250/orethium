import type * as Records from '../records.mjs';
import {createHash} from 'node:crypto';
import {applyRegistry} from './registry.mjs';
import {validAddress} from './signatures.mjs';
const check: Records.Assert =(ok,reason)=>{if(!ok)throw Error(reason)};
const txid=(id:unknown) =>typeof id==='string'&&/^[A-F0-9]{64}$/.test(id);
const policy='adaptive-mining-v1';
export function applyCouncil(state:Records.LedgerState,from:string,id:string,a:Records.CouncilRule,api:Records.CouncilOps){
  const {fields,account,debit}=api;
  const sender=account(state,from);
  if(a.type==='upgradePayouts'||a.type==='fundService'){
    const service=a.type==='fundService';
    fields(a,['title','summary',...(service?['role','evidence','to','amount']:[])]);
    check(state.economy&&state.validatorKeys?.length,'Requires a network');
    let terms:Records.Terms;
    if(service){
      check(['archive','rpc','pool','explorer','snapshot','validator'].includes(a.role)&&
        typeof a.evidence==='string'&&/^[0-9a-f]{64}$/.test(a.evidence),'Invalid service evidence');
      check(validAddress(a.to)&&a.to!==from&&Number.isSafeInteger(a.amount)&&a.amount>0,'Invalid service grant');
      terms={rule:'escrow-grant-v1',role:a.role,evidence:a.evidence,to:a.to,amount:a.amount};
    }else{
      check(state.profile==='testnet'&&!state.payoutUpgrade,'Upgrade unavailable');
      terms={rule:'payout-limit-v1',before:512,after:2048};
    }
    const digest=createHash('sha256').update(JSON.stringify(['OTH/COUNCIL/1',state.network,terms])).digest('hex');
    applyRegistry(state,from,id,{type:'proposeChange',category:service?'grants':'protocol',title:a.title,summary:a.summary,digest},api);
    if(service)debit(sender,a.amount);
    state.changes![id].terms=terms;
    return;
  }
  if(a.type==='fundProposal'||a.type==='proposeTarget'){
    const grant=a.type==='fundProposal';
    fields(a,['title','summary',...(grant?['to','amount']:[])]);
    check(state.economy,'Requires an active test network');
    let terms:Records.Terms={rule:policy};
    if(grant){
      check(validAddress(a.to)&&a.to!==from&&Number.isSafeInteger(a.amount)&&a.amount>0,'Invalid grant terms');
      terms={rule:'escrow-grant-v1',to:a.to,amount:a.amount};
    }else check(!state.difficulty,'Retarget already activated');
    const digest=createHash('sha256').update(JSON.stringify(['OTH/COUNCIL/1',state.network,terms])).digest('hex');
    applyRegistry(state,from,id,{type:'proposeChange',category:grant?'grants':'protocol',title:a.title,summary:a.summary,digest},api);
    if(grant)debit(sender,a.amount);
    state.changes![id].terms=terms;
    return;
  }
  fields(a,['id']);
  const p=txid(a.id)&&state.changes?.[a.id];
  check(a.type==='executeChange'&&p&&p.terms&&!p.settled&&state.timestamp>=p.reviewAt,'Missing, advisory, already executed or in review');
  // No executable code or administrator-defined payloads. Grant funds come
  // exclusively from the sponsor, never from the faucet or mining reserve.
  const terms=p.terms, grant=terms.rule==='escrow-grant-v1';
  const passed=grant?(p.yes+p.no)*3>=p.total&&p.yes>p.no:p.yes*3>=p.total*2;
  let outcome='declined';
  if(grant){
    account(state,passed?terms.to:p.author).balance+=terms.amount;
    outcome=passed?'released':'refunded';
  }else if(passed&&p.terms.rule==='payout-limit-v1'){
    check(state.profile==='testnet','Wrong upgrade profile');
    if(state.payoutUpgrade)outcome='superseded';
    else{
      state.payoutUpgrade={id:a.id,height:state.height+1};
      outcome='scheduled';
    }
  }else if(passed){
    check(p.terms.rule===policy,'Unrecognized change');
    if(state.difficulty)outcome='superseded';
    else {
      state.difficulty={bits:18,claims:0,startedAt:state.timestamp,startsEpoch:state.economy!.epoch+1};
      outcome='scheduled';
    }
  }
  p.settled={id,height:state.height,outcome};
}
export function reservedGrants(state:Records.LedgerState){
  let total=0;
  for(const p of Object.values<Records.Change>(state.changes??{})){
    if(p.terms?.rule==='escrow-grant-v1'&&!p.settled){
      check(Number.isSafeInteger(p.terms.amount)&&p.terms.amount>0&&validAddress(p.terms.to),'Invalid grant escrow');
      total+=p.terms.amount;
    }
  }
  return total;
}
// Retarget only after all proofs in a boundary block were checked against
// the parent epoch's target. Never use a local wall clock for consensus.
export function finishTarget(state:Records.LedgerState){
  const d=state.difficulty,e=state.economy!;
  if(!d)return;
  check(Number.isSafeInteger(d.bits)&&d.bits>=18&&d.bits<=22&&Number.isSafeInteger(d.claims)&&d.claims>=0,'Invalid mining target');
  if(state.height%e.epochLength||e.epoch<d.startsEpoch)return;
  if(e.epoch>d.startsEpoch){
    const elapsed=Math.max(1000,state.timestamp-d.startedAt);
    // Aim for one claim per ten seconds with a factor-of-two dead band.
    if(d.claims*10000>elapsed*2)d.bits=Math.min(22,d.bits+1);
    else if(d.claims*20000<elapsed)d.bits=Math.max(18,d.bits-1);
  }
  d.startedAt=state.timestamp;d.claims=0;
}
