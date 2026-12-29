import type { Approval, Enrollment, OperatorPlan } from './server-ceremony.mjs';
import type { Block, Committee } from './protocol.mjs';
import type { DevState } from '../records.mjs';
interface Retirement {id:number; target:string; signature:string}
interface Handoff {proposal:OperatorPlan; approvals:Approval[]; retirements:Retirement[]}
export interface Lineage {origin:OperatorPlan; transitions:Handoff[]}
export interface Archive extends Lineage {blocks:Block[]}
interface View {
  origin:OperatorPlan; current:OperatorPlan; first:Block; tip:Block;
  keys:Committee; state:DevState; used:Set<string>;
}
type Retain = (block:Block,before:DevState)=>void;

// Cold, two-committee handoff for the standalone validator servers. Operators
// sign their own last certified tip. No transaction or HTTP command can retire
// a signer. The receiving committee rebuilds state from genesis, never a dump.
import {createHash} from 'node:crypto';
import {existsSync,readFileSync,statSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {applyBlock,checkSupply,createDevGenesis} from '../ledger/index.mjs';
import {FAST,parseEnvelope} from '../ledger/envelope.mjs';
import {EPOCH_LENGTH} from '../ledger/economy.mjs';
import {Journal,journalJSON} from './journal.mjs';
import {
  canonical,check,committee,committeeIds,execute,genesisBlock,identity,quorumFor,
  validatorSignature,verifyCertificate,verifyValidator
} from './protocol.mjs';
import {configuration,fingerprint,inspectPlan,inspectApprovals,unlockServer} from './server-ceremony.mjs';
import {qkdRequired} from '../transport/qkd.mjs';

const MAX_EXPORT=256*1024*1024;
const keysOf=(p:OperatorPlan)=>p.members.map(m=>m.publicKey);
const filename=(dir:string,id:number)=>join(dir,'validator-'+id+'.sqlite');
const pin=(s:unknown)=>typeof s==='string' && /^[a-f0-9]{64}$/.test(s);
const same=(a:unknown,b:unknown)=>canonical(a)===canonical(b);
const ordered=(files:string[])=>files.map(path=>read(path)).sort((a,b)=>a.id-b.id);
const checked=(value:object,keys:string[])=>check(value && Object.getPrototypeOf(value)===Object.prototype &&
  same(Object.keys(value).sort(),keys.sort()),'Unexpected handoff fields');
function read(path:string,max=512*1024) {
  const stat=statSync(path);
  check(stat.isFile() && stat.size<=max,'Invalid or oversized handoff file');
  const raw=readFileSync(path);
  check(raw.length<=max,'Handoff file too large');
  return JSON.parse(new TextDecoder('utf8',{fatal:true}).decode(raw));
}
function save(path:string,data:unknown) {
  const bytes=Buffer.from(JSON.stringify(data)+'\n');
  check(bytes.length<=MAX_EXPORT,'Export exceeds the 256 MiB rehearsal bound');
  writeFileSync(path,bytes,{flag:'wx',mode:0o600});
}
function exclusive<T>(dir:string,task:()=>T) {
  check(existsSync(join(dir,'enrollment.json')),'Missing operator enrollment');
  const owner=new DatabaseSync(join(dir,'server-owner.sqlite'));
  try {
    try {owner.exec('BEGIN EXCLUSIVE');}
    catch {throw Error('Stop the operator before changing its membership');}
    return task();
  } finally { owner.close(); }
}
function endorsement(id:number,target:string) {
  return Buffer.from('ORETHIUM/OPERATOR-HANDOFF/1/RETIRE\0'+id+'\0'+target);
}
function approvalHash(proposal:OperatorPlan,approvals:Approval[]) {
  check(Array.isArray(approvals) && approvals.length===proposal.members.length,'All successor approvals required');
  inspectApprovals({proposal,approval:approvals[0]},approvals);
  return createHash('sha3-256').update(canonical({pin:fingerprint(proposal),approvals})).digest('hex');
}
function authorize(votes:Retirement[],target:string,keys:Committee) {
  const ids=committeeIds(keys.length),threshold=quorumFor(keys.length);
  check(Array.isArray(votes) && votes.length>=threshold && votes.length<=ids.length,
    'Retirement needs '+(threshold===3?'three':'five')+' distinct outgoing approvals');
  const seen=new Set();
  for (const vote of votes) {
    checked(vote,['id','target','signature']);
    const {id,signature}=vote;
    check(ids.includes(id) && !seen.has(id) && target===vote.target,'Duplicate or misbound retirement vote');
    const key=keys[id-1];
    check(key.tag===FAST && verifyValidator(key,endorsement(id,target),signature),'Invalid hybrid retirement signature');
    seen.add(id);
  }
}
function track(plan:OperatorPlan,used:Set<string>) {
  for(const member of plan.members) {
    const {parts}=parseEnvelope(Buffer.from(member.publicKey,'base64'),'publicKey',FAST);
    for (const id of [member.kem,...parts.map((p:Uint8Array)=>Buffer.from(p).toString('base64'))]) {
      check(!used.has(id),'A retired signing component or KEM key cannot rejoin');
      used.add(id);
    }
  }
}
function specification(view:View,members:Enrollment[]) {
  const sequence=(view.current.previous?.sequence??0)+1;
  const contents=canonical({format:'ORETHIUM/COMMITTEE-MANDATE/1',plan:fingerprint(view.current),
    network:view.origin.network,sequence,members})+'\n';
  const digest=createHash('sha256').update(contents).digest('hex');
  const action={type:'proposeChange',category:'protocol',title:'Orethium validator committee '+sequence,
    summary:'Replace all '+(members.length===4?'four':'seven')+' validator signers. Require stake approval for this and all later replacements.',digest};
  return {contents,action};
}
export function mandate(file:string,expectedPin:string,out:string,cards:string[]) {
  // The ballot commits to candidates and generation, independent of the
  // eventual height. The final plan also binds the exact certified checkpoint.
  const view=replayArchive(read(file,MAX_EXPORT),expectedPin);
  const group=configuration(view.origin.treasury,cards.map(path=>read(path)));
  check(group.members.length===view.keys.length,'Handoff cannot change committee size');
  check(group.protocol===view.origin.protocol && group.scope===view.origin.scope,'Handoff cannot change scope');
  track(group,view.used);
  const {contents,action}=specification(view,group.members);
  writeFileSync(out,contents,{flag:'wx',mode:0o600});
  return {network:view.origin.network,action,incoming:keysOf(group).map(identity)};
}
function requireMandate(view:View,proposal:OperatorPlan) {
  const id=proposal.previous!.mandate;
  if(id===undefined) {
    check(!view.current.previous?.mandate,'Stake approval cannot be removed');
    return;
  }
  const p=view.state.changes?.[id],{action}=specification(view,proposal.members);
  check(p && !p.terms && p.category==='protocol' && p.title===action.title &&
    p.summary===action.summary && p.digest===action.digest,'Expected a matching protocol mandate');
  check(p.total>0 && p.yes*3>=p.total*2 && view.state.timestamp>=p.reviewAt,
    'Mandate needs two thirds of snapshot stake and the completed review interval');
}
function checkpoint(view:View,mandateId?:string) {
  const {origin,current,tip}=view;
  check(tip.height>0 && tip.height%EPOCH_LENGTH===0 && tip.height>(current.previous?.height??0),
    'The certified tip must end a fresh staking epoch');
  return {root:fingerprint(origin),initialKeys:keysOf(origin),plan:fingerprint(current),
    sequence:(current.previous?.sequence??0)+1,height:tip.height,hash:tip.hash,
    ...(mandateId!==undefined?{mandate:mandateId}:{})};
}
function inspectSuccessor(view:View,proposal:OperatorPlan,approvals:Approval[]) {
  const {origin}=view;
  check(proposal.previous && same(proposal.previous,checkpoint(view,proposal.previous.mandate)) && proposal.treasury===origin.treasury &&
    proposal.network===origin.network && proposal.genesisHash===origin.genesisHash &&
    proposal.protocol===origin.protocol && proposal.scope===origin.scope,
    'Successor does not match this certified chain, tip or transport scope');
  requireMandate(view,proposal);
  const target=approvalHash(proposal,approvals);
  track(proposal,view.used);
  return target;
}
function activate(view:View,record:Handoff) {
  checked(record,['proposal','approvals','retirements']);
  const {proposal,approvals,retirements}=record;
  const target=inspectSuccessor(view,proposal,approvals);
  authorize(retirements,target,view.keys);
  const {state,tip}=view;
  // Bonds, slashing and payouts stay with their original seats. A transition
  // changes only the signing authority, never a beneficiary or native balance.
  (state.pastCommittees??=[]).push({lastHeight:tip.height,keys:state.validatorKeys});
  state.validatorKeys=keysOf(proposal);
  state.activePlan=fingerprint(proposal);
  view.current=proposal;
  view.keys=committee(state.validatorKeys);
}
export function replayArchive(archive:Archive,expectedPin:string,retain:Retain|undefined=undefined) {
  checked(archive,['origin','transitions','blocks']);
  const {origin,transitions,blocks}=archive;
  check(Array.isArray(transitions) && Array.isArray(blocks) &&
    transitions.length<=Math.floor(blocks.length/EPOCH_LENGTH),'Malformed operator history');
  return replayHistory({origin,transitions},blocks,expectedPin,retain);
}
function replayHistory({origin,transitions}:Lineage,blocks:Iterable<Block>,expectedPin:string,retain:Retain|undefined=undefined) {
  check(pin(expectedPin) && !origin?.previous && Array.isArray(transitions),'Malformed operator history');
  inspectPlan(origin,fingerprint(origin));
  check(fingerprint(transitions.at(-1)?.proposal??origin)===expectedPin,'Active configuration pin mismatch');
  const initial=keysOf(origin);
  const state=createDevGenesis(origin.treasury,initial),first=genesisBlock(state,initial);
  const view:View={origin,first,tip:first,current:origin,keys:committee(initial),state,used:new Set()};
  track(origin,view.used);
  let cursor=0;
  for (const block of blocks) {
    const before=view.state;
    verifyCertificate(view.keys,block);
    view.state=execute(view.tip,view.state,block,applyBlock);
    view.tip=block;
    retain?.(block,before);
    const record=transitions[cursor];
    if (record?.proposal?.previous?.height===block.height) {
      activate(view,record);
      cursor++;
    }
  }
  check(cursor===transitions.length,'Missing, unordered or duplicate operator checkpoint');
  checkSupply(view.state);
  return view;
}
function report(view:View) {
  return {pin:fingerprint(view.current),root:fingerprint(view.origin),network:view.origin.network,
    genesis:view.first.hash,height:view.tip.height,hash:view.tip.hash,sequence:view.current.previous?.sequence??0,
    validatorSuite:FAST,quorum:quorumFor(view.keys.length),mandate:view.current.previous?.mandate??null,
    issued:view.state.issued,identities:keysOf(view.current).map(identity)};
}
export function auditArchive(file:string,expectedPin:string) {
  return report(replayArchive(read(file,MAX_EXPORT),expectedPin));
}
export function successor(file:string,expectedPin:string,out:string,cards:string[],mandateId?:string) {
  const view=replayArchive(read(file,MAX_EXPORT),expectedPin);
  const proposal=configuration(view.origin.treasury,cards.map(path=>read(path)),checkpoint(view,mandateId));
  check(proposal.protocol===view.origin.protocol && proposal.scope===view.origin.scope,'Handoff cannot change scope');
  requireMandate(view,proposal);
  track(proposal,view.used);
  save(out,proposal);
  return {...report(view),successor:fingerprint(proposal),incoming:keysOf(proposal).map(identity)};
}
function schema(db:DatabaseSync) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS lineage(id INTEGER PRIMARY KEY CHECK(id=1),body TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS retirement(id INTEGER PRIMARY KEY CHECK(id=1),target TEXT NOT NULL);
    CREATE TRIGGER IF NOT EXISTS stop_retired_vote BEFORE INSERT ON pending
      WHEN EXISTS(SELECT 1 FROM retirement) BEGIN SELECT RAISE(ABORT,'Retired operator'); END;
    CREATE TRIGGER IF NOT EXISTS stop_retired_commit BEFORE INSERT ON commits
      WHEN EXISTS(SELECT 1 FROM retirement) BEGIN SELECT RAISE(ABORT,'Retired operator'); END;
  `);
}
export class OperatorJournal extends Journal {
  declare proposal: OperatorPlan;
  declare lineage: Lineage;

  constructor({dir,id,proposal}:{dir:string;id:number;proposal:OperatorPlan}) {
    super(filename(dir,id),{compact:true});
    try {
      schema(this.db);
      this.proposal=proposal;
      const record=this.db.prepare('SELECT body FROM lineage WHERE id=1').get();
      check(!!record===!!proposal.previous,'Missing or unexpected operator lineage');
      this.lineage=record?journalJSON(record.body):{origin:proposal,transitions:[]};
      checked(this.lineage,['origin','transitions']);
      check(!this.db.prepare('SELECT 1 FROM checkpoint LIMIT 1').get(),'Operator history must be complete');
    } catch(e) {this.close();throw e;}
  }
  retired() {return this.db.prepare('SELECT target FROM retirement WHERE id=1').get()?.target;}
  archive() {
    return {...this.lineage,blocks:[...this.commits()]};
  }
  review(archive:Archive) {
    return this.checkOrigin(replayArchive(archive,fingerprint(this.proposal)));
  }
  checkOrigin(view:View) {
    const meta=this.db.prepare('SELECT hash,keys FROM membership WHERE id=1').get();
    check(meta?.hash===view.first.hash && same(journalJSON(meta.keys),keysOf(view.origin)),
      'Original committee or genesis mismatch');
    return view;
  }
  replay(genesis:DevState,publicKeys:readonly string[],_transition:import("./protocol.mjs").Transition<DevState>=applyBlock,{hotBlocks=Infinity}:{hotBlocks?:number;allowCheckpoint?:boolean}={}) {
    check(!this.retired(),'Retired operator cannot restart');
    check(hotBlocks===Infinity || (Number.isSafeInteger(hotBlocks) && hotBlocks>=1),'Invalid hot block limit');
    check(same(keysOf(this.proposal),publicKeys) && genesis.network===this.proposal.network,
      'Unexpected operator signing credentials');
    // Validate every historic certificate and transition from the SQLite
    // cursor. Only the requested recent suffix stays in memory at startup.
    const recent:Block[]=[];
    const view=this.checkOrigin(replayHistory(this.lineage,this.commits(),fingerprint(this.proposal),block=>{
      recent.push(block);
      if (recent.length>hotBlocks) recent.shift();
    }));
    const pending=this.pending();
    if (pending) execute(view.tip,view.state,pending,applyBlock);
    return {blocks:[view.first,...recent],state:view.state,keys:view.keys,replayedBlocks:view.tip.height,checkpointHeight:0};
  }
}
function offline<T>(dir:string,fn:(journal:OperatorJournal,archive:Archive,view:View)=>T) {
  return exclusive(dir,()=>{
    const local=read(join(dir,'approval.enc.json'));
    inspectApprovals(local,read(join(dir,'committee.json')));
    const config={dir,id:local.approval.id,proposal:local.proposal};
    check(existsSync(filename(dir,config.id)),'Missing operator journal');
    const journal=new OperatorJournal(config);
    try {
      check(!journal.pending(),'Resolve the pending proposal before handoff');
      const archive=journal.archive();
      return fn(journal,archive,journal.review(archive));
    } finally {journal.close();}
  });
}
export function exportArchive(dir:string,out:string) {
  return offline(dir,(_journal,archive,view)=>{
    save(out,archive);
    return report(view);
  });
}
export function retire(dir:string,file:string,successorPin:string,out:string,files:string[],password:Buffer) {
  return offline(dir,(journal,archive,view)=>{
    check(!existsSync(out),'Choose a new retirement filename');
    // Leave room for a complete incoming plan, approvals and retirement
    // certificate. Never retire into a transition our reader cannot process.
    const headroom=view.keys.length===7?2*1024*1024:1024*1024;
    check(view.tip.height<=10000 && Buffer.byteLength(JSON.stringify(journal.lineage))<=16*1024*1024-headroom &&
      Buffer.byteLength(JSON.stringify(archive))<=MAX_EXPORT-headroom,'History exceeds the local handoff limit');
    // No silent substitution of a standard transport for a QKD-required home.
    check(!qkdRequired(dir),'QKD homes require a separate link migration');
    const proposal=read(file),approvals=ordered(files);
    inspectPlan(proposal,successorPin);
    const target=inspectSuccessor(view,proposal,approvals);
    const config=unlockServer(dir,password);
    check(config.pin===fingerprint(view.current),'Operator configuration changed');
    const {id,privateKey}=config;
    const previous=journal.retired();
    check(!previous || previous===target,'Already retired for a different successor');
    // SQLite FULL autocommit precedes signing. A retry can only re-export the
    // exact same decision. No alternate vote is possible through this server.
    if (!previous) journal.db.prepare('INSERT INTO retirement VALUES(1,?)').run(target);
    const signature=validatorSignature(privateKey,endorsement(id,target));
    save(out,{id,target,signature});
    return {id,target,retired:true,pin:successorPin,height:view.tip.height};
  });
}
export function adopt(dir:string,file:string,voteFiles:string[],approvalFiles:string[]) {
  return exclusive(dir,()=>{
    const local=read(join(dir,'approval.enc.json')),approvals=ordered(approvalFiles);
    inspectApprovals(local,approvals);
    const {proposal,approval:{pin,id}}=local;
    check(proposal.previous,'Expected a successor enrollment');
    const path=filename(dir,id),committeePath=join(dir,'committee.json');
    check(!existsSync(committeePath),'Already adopted a committee');
    const archive=read(file,MAX_EXPORT);
    const view=replayArchive(archive,proposal.previous.plan);
    const transition={proposal,approvals,retirements:ordered(voteFiles)};
    activate(view,transition);
    const lineage={origin:archive.origin,transitions:[...archive.transitions,transition]};
    const db=new Journal(path);
    try {
      schema(db.db);
      db.db.exec('BEGIN IMMEDIATE');
      try {
        // Recovery after a power loss between commit and activation may only
        // complete the *same* independently validated import.
        const stored=db.db.prepare('SELECT body FROM lineage WHERE id=1').get();
        if (stored) {
          check(same(journalJSON(stored.body),lineage),'An unrelated handoff already owns this home');
        } else {
          check(!db.memberKeys() && !db.pending() && !db.db.prepare('SELECT 1 FROM commits LIMIT 1').get() &&
            !db.db.prepare('SELECT 1 FROM transaction_lists LIMIT 1').get(),
            'Refusing to replace an existing history');
          db.db.prepare('INSERT INTO membership VALUES(1,?,?)').run(view.first.hash,JSON.stringify(keysOf(view.origin)));
          db.db.prepare('INSERT INTO lineage VALUES(1,?)').run(JSON.stringify(lineage));
          const insert=db.db.prepare('INSERT INTO commits VALUES(?,?)');
          for (const block of archive.blocks) insert.run(block.height,JSON.stringify(block));
        }
        db.db.exec('COMMIT');
      } catch(e) {db.db.exec('ROLLBACK');throw e;}
    } finally {db.close();}
    const enrolled=new OperatorJournal({dir,id,proposal});
    try {
      check(!enrolled.retired() && !enrolled.pending(),'Unavailable successor journal');
      const confirmed=enrolled.review(enrolled.archive());
      check(confirmed.tip.hash===view.tip.hash,'Imported journal does not match approved tip');
    } finally {enrolled.close();}
    save(committeePath,approvals);
    return {id,pin,height:view.tip.height,hash:view.tip.hash,sequence:proposal.previous.sequence};
  });
}
