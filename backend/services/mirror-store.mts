import type {SQLOutputValue} from 'node:sqlite';
import type {DevState} from '../records.mjs';
import type {Block,Committee} from '../network/protocol.mjs';
import type {SourcePeer} from './mirror-source.mjs';
import type {PayoutAction} from './settlements.mjs';
type TransactionProjection={type:string;part?:number;parts?:number;payments?:PayoutAction['payments']};
type Snapshot = ReturnType<typeof import('./snapshot.mjs').checkpoint>;
type Handoff = Awaited<ReturnType<SourcePeer['handoff']>>;
interface Chain {
  first:Block;group:Committee;keys:string[];genesis:DevState;state:DevState;parent:Block;
  past:{last:number,group:Committee}[];handoff?:Handoff;
}
// Local, keyless observer storage. One writer stages an entire candidate range
// in SQLite. A separate WAL reader only sees the previous verified head until
// commit. A failed source or interrupted import cannot leak a partial index.
import {mkdirSync} from 'node:fs';
import {join,resolve} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {isDeepStrictEqual} from 'node:util';
import {check,committee,execute,stateRoot,verifyBlockBody,verifyCertificate} from '../network/protocol.mjs';
import {replayArchive} from '../network/operator-handoff.mjs';
import {applyBlock,checkSupply,authenticatedSigner,keyVersion,validAddress} from '../ledger/index.mjs';
import {isHybrid} from '../ledger/envelope.mjs';
import {isAtomic} from '../ledger/atomic.mjs';
import {handoffHeight,pinnedCommittee} from '../sdk/light10.mjs';
import {deliverySymbol} from './settlements.mjs';
import {packBlock,unpackBlock} from './compact10.mjs';
import {digest} from './mirror-source.mjs';

const parse=(value:unknown)=>{
  if(typeof value!=='string')throw Error('Missing mirror metadata');
  return JSON.parse(value);
};
const decode=(row:Record<string,SQLOutputValue>|undefined)=>row&&unpackBlock(Buffer.from(row.frame as Uint8Array));
const encode=JSON.stringify;
function start({genesis,keys}:{genesis:DevState,keys:string[]},pin:string):Chain{
  const {first,group}=pinnedCommittee({genesis,keys},pin);
  return {first,group,keys,genesis,state:genesis,parent:first,past:[],handoff:undefined};
}

// The local operator manifest and the immutable genesis are separate anchors.
// Replay the outgoing prefix in full, even when a transition shares our tip.
// The first block after each certified checkpoint uses the incoming signers.
function rotate(chain:Chain,handoff:Handoff,blocks:Block[],retain:Parameters<typeof replayArchive>[2]=undefined){
  const {generation,planPin,lineage,until}=handoff;
  const keys=lineage.transitions.at(-1)!.proposal.members.map(m=>m.publicKey);
  const data={genesis:chain.genesis,keys,pin:planPin,generation};
  check(handoffHeight(data,chain.first.hash,planPin,lineage)===until&&blocks.length===until,
    'Incomplete handoff prefix');
  const view=replayArchive({...lineage,blocks},planPin,retain);
  check(view.first.hash===chain.first.hash&&view.state.activePlan===planPin&&
    isDeepStrictEqual(keys,view.state.validatorKeys),'Handoff does not match the pinned network');
  const past=view.state.pastCommittees!.map(p=>({last:p.lastHeight,group:committee(p.keys)}));
  return {...chain,handoff,past,group:view.keys,keys,state:view.state,parent:view.tip};
}
function advance(chain:Chain,block:Block){
  verifyCertificate(chain.group,block);
  // applyBlock authenticates each signature and enforces the enrolled hybrid
  // suite, installation, nonce, balance and supply. execute checks every
  // header field against that transition, including the parent and state root.
  const state=execute(chain.parent,chain.state,block,applyBlock);
  checkSupply(state);
  return {...chain,state,parent:block};
}
function restoreBoundary(chain:Chain,block:Block,state:DevState){
  // Only used on local restart after pruning. Import always replays genesis.
  verifyCertificate(chain.group,block);
  verifyBlockBody(block);
  check(state.height===block.height&&state.timestamp===block.timestamp&&state.network===chain.genesis.network&&
    isDeepStrictEqual(state.validatorKeys,chain.keys)&&stateRoot(state)===block.stateRoot,'Invalid pruned checkpoint');
  for(const tx of block.txs){
    check(tx.action.network===state.network&&isHybrid(keyVersion(tx.publicKey)),'Invalid checkpoint transaction');
    authenticatedSigner(tx);
  }
  checkSupply(state);
  return {...chain,state,parent:block};
}

function replaySnapshot(input:Snapshot,pin:string,accept?:((chain:Chain,before?:DevState,frame?:Buffer)=>void)){
  check(input?.format==='OTH-SNAPSHOT-3'&&Array.isArray(input.blocks)&&input.blocks.length>0,'Invalid community snapshot');
  let chain=start(input,pin);
  const {blocks,tip}=input;
  check(isDeepStrictEqual(blocks[0],chain.first),'Snapshot genesis mismatch');
  accept?.(chain);
  for(let h=1;h<blocks.length;h++){
    const before=chain.state;
    const frame=packBlock(blocks[h]);
    chain=advance(chain,blocks[h]);
    accept?.(chain,before,frame);
  }
  check(chain.parent.hash===tip&&stateRoot(chain.state)===chain.parent.stateRoot&&
    isDeepStrictEqual(input.state,chain.state),'Snapshot tip or replayed state mismatch');
  return chain;
}

export function verifyCommunitySnapshot(input:Snapshot,pin:string){
  const {parent,state}=replaySnapshot(input,pin,undefined);
  return {verified:true,network:state.network,genesis:pin,height:parent.height,tip:parent.hash,stateRoot:parent.stateRoot};
}

// A delivery count belongs to the settlement height, even when the signed
// first instruction is outside a pruned observer's window.
function deliveryCount(before:DevState,block:Block){
  const counts=new Map<string,number>();
  const count=(a:{type:string,payments?:PayoutAction["payments"]})=>!deliverySymbol(a)?0:a.type==='multiTransfer'?a.payments!.length:1;
  let total=0;
  for(const tx of block.txs){
    const a:TransactionProjection=tx.action;
    if(!isAtomic(a.type)){total+=count(a);continue}
    let prior=counts.get(tx.from);
    if(!a.part)prior=0;
    if(prior===undefined)prior=before.accounts[tx.from].pendingBatch!.items.reduce((n,item)=>n+count(item.action),0);
    const n=prior+(a.type==='atomicPayout'?a.payments!.length:1);
    counts.set(tx.from,n);
    if(a.part===a.parts!-1)total+=n;
  }
  return total;
}

export function mirrorStore({dir,pin,mode,retain}:{dir:string,pin:string,mode:string,retain:number}){
  check(typeof dir==='string'&&dir.trim()&&digest(pin),'Supply a mirror directory and independent genesis pin');
  check(['full','archive','pruned'].includes(mode),'Expected full, archive or pruned mode');
  check(Number.isSafeInteger(retain)&&retain>=1&&retain<=100000,'Invalid pruned retention');
  const base=resolve(dir),file=join(base,'mirror.sqlite');
  mkdirSync(base,{recursive:true,mode:0o700});
  const lock=new DatabaseSync(join(base,'mirror-owner.sqlite'));
  let writer:DatabaseSync,db:DatabaseSync,current:Chain|undefined;
  function close(){db?.close();writer?.close();lock.close()}
  try{
    lock.exec('BEGIN EXCLUSIVE');
    writer=new DatabaseSync(file);
    writer.exec(`
      PRAGMA journal_mode=WAL;
      PRAGMA synchronous=FULL;
      PRAGMA foreign_keys=ON;
      CREATE TABLE IF NOT EXISTS enrollment(
        id INTEGER PRIMARY KEY CHECK(id=1), pin TEXT NOT NULL, mode TEXT NOT NULL, retain INTEGER NOT NULL,
        genesis TEXT NOT NULL, keys TEXT NOT NULL, height INTEGER NOT NULL, tip TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS operator_history(id INTEGER PRIMARY KEY CHECK(id=1),manifest TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS history(
        height INTEGER PRIMARY KEY, hash TEXT UNIQUE NOT NULL, frame BLOB NOT NULL, state TEXT,
        timestamp INTEGER NOT NULL, transactions INTEGER NOT NULL, votes INTEGER NOT NULL, credits INTEGER NOT NULL);
      CREATE INDEX IF NOT EXISTS history_time ON history(timestamp);
      CREATE TABLE IF NOT EXISTS checkpoints(height INTEGER PRIMARY KEY,hash TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS activity(
        address TEXT NOT NULL, height INTEGER NOT NULL REFERENCES history(height) ON DELETE CASCADE,
        position INTEGER NOT NULL, PRIMARY KEY(address,height,position)) WITHOUT ROWID;
      CREATE INDEX IF NOT EXISTS activity_height ON activity(height);
    `);
    db=new DatabaseSync(file,{readOnly:true});
    const meta=db.prepare('SELECT * FROM enrollment WHERE id=1').get();
    const history=db.prepare('SELECT manifest FROM operator_history WHERE id=1').get();
    check(!history||(meta&&mode==='full'),'Operator history requires a full enrolled mirror');
    if(meta){
      check(meta.pin===pin&&meta.mode===mode&&(mode!=='pruned'||meta.retain===retain),'Mirror genesis, mode or retention mismatch');
      let chain=start({genesis:parse(meta.genesis),keys:parse(meta.keys)},pin);
      const floor=mode==='pruned'?Math.max(1,Number(meta.height)-retain+1):1;
      const anchors=db.prepare('SELECT count(*) n,min(height) first,max(height) last FROM checkpoints').get()!;
      check(anchors.n===floor-1&&(!anchors.n||(anchors.first===1&&anchors.last===floor-1)),'Missing historical checkpoints');
      let expected=floor;
      const handoff:Handoff|undefined=history&&parse(history.manifest),prefix:Block[]=[];
      let budget=256*1024*1024;
      if(history)check(handoff&&Number.isSafeInteger(handoff.until)&&handoff.until>0&&
        handoff.until<=10000&&typeof meta.height==='number'&&handoff.until<=meta.height,'Invalid stored transition boundary');
      for(const row of db.prepare('SELECT height,hash,frame,state FROM history ORDER BY height').iterate()){
        const block=decode(row)!;
        check(row.height===expected++&&row.hash===block.hash&&row.height===block.height,'Corrupt or missing mirror history');
        if(handoff&&block.height<=handoff.until){
          budget-=Buffer.byteLength(encode(block));
          check(budget>=0,'Stored handoff exceeds the local replay bound');
          prefix.push(block);
          if(block.height===handoff.until)chain=rotate(chain,handoff,prefix);
        }else if(block.height===floor&&floor>1){
          check(db.prepare('SELECT hash FROM checkpoints WHERE height=?').get(floor-1)?.hash===block.prevHash,
            'Broken pruned checkpoint link');
          chain=restoreBoundary(chain,block,parse(row.state));
        }
        else chain=advance(chain,block);
        if(mode!=='full')check(isDeepStrictEqual(parse(row.state),chain.state),'Historical state mismatch');
      }
      check(chain.parent.height===meta.height&&chain.parent.hash===meta.tip,'Missing verified mirror tip');
      current=chain;
    }else check(!db.prepare('SELECT 1 FROM history LIMIT 1').get(),'Mirror lacks enrollment');
  }catch(error){close();throw error}

  const record=writer.prepare('INSERT INTO history VALUES(?,?,?,?,?,?,?,?)');
  const addressRow=writer.prepare('INSERT INTO activity VALUES(?,?,?)');
  const remember=writer.prepare('INSERT INTO checkpoints SELECT height,hash FROM history WHERE height<?');
  const trim=writer.prepare('DELETE FROM history WHERE height<?');
  function append(chain:Pick<Chain,"parent"> & {state?:DevState},before:DevState,frame:Buffer){
    const b=chain.parent;
    record.run(b.height,b.hash,frame,mode==='full'?null:encode(chain.state),b.timestamp,b.txs.length,b.votes.length,deliveryCount(before,b));
    for(const [position,tx] of b.txs.entries()){
      const a=tx.action;
      const addresses=new Set([tx.from,a.to,a.recipient,a.owner,...(Array.isArray(a.payments)?a.payments.map(p=>p.to):[])]);
      for(const address of addresses)if(validAddress(address))addressRow.run(address,b.height,position);
    }
    if(mode==='pruned'&&b.height>retain){
      remember.run(b.height-retain+1);
      trim.run(b.height-retain+1);
    }
  }
  function commit(chain:Chain){
    const {genesis,parent,handoff}=chain;
    writer.prepare('INSERT OR REPLACE INTO enrollment VALUES(1,?,?,?,?,?,?,?)')
      .run(pin,mode,retain,encode(genesis),encode(genesis.validatorKeys),parent.height,parent.hash);
    if(handoff&&handoff!==current?.handoff)
      writer.prepare('INSERT OR REPLACE INTO operator_history VALUES(1,?)').run(encode(handoff));
    writer.exec('COMMIT');
    current=chain;
  }
  function importSnapshot(input:Snapshot){
    check(!current?.handoff,'A rotated operator mirror requires its verified operator history');
    writer.exec('BEGIN IMMEDIATE');
    try{
      const at=current?.parent.height??0;
      check(!current||input?.blocks?.[at]?.hash===current.parent.hash,'Snapshot conflicts with the verified tip or rolls it back');
      const chain=replaySnapshot(input,pin,(next,before,frame)=>{
        if(next.parent.height>at)append(next,before!,frame!);
      });
      // Keep no input objects owned by an external caller.
      commit({...start(structuredClone({genesis:chain.genesis,keys:chain.keys}),pin),
        state:structuredClone(chain.state),parent:structuredClone(chain.parent)});
    }catch(error){writer.exec('ROLLBACK');throw error}
  }
  async function ingest(peer:SourcePeer,signal:AbortSignal){
    let chain=current??start(peer,pin);
    check(peer.height>=chain.parent.height,'Provider behind the verified head');
    const generation=chain.handoff?.generation??0,next=peer.generation??0;
    check(next>=generation,'Provider uses a retired generation');
    if(next===generation&&generation){
      check(peer.planPin===chain.handoff!.planPin&&isDeepStrictEqual(chain.keys,peer.activeKeys),
        'Provider does not match the active committee');
    }
    if(current&&next===generation&&peer.height===chain.parent.height){
      check(peer.tip===chain.parent.hash,'Provider disagrees with the verified head');
      return;
    }
    writer.exec('BEGIN IMMEDIATE');
    try{
      if(next>generation){
        check(mode==='full','Use a full mirror for operator handoff');
        const handoff=await peer.handoff();
        const at=chain.parent.height;
        const checkpoint=handoff.lineage.transitions[generation].proposal.previous!;
        check(checkpoint.height>=at&&(!generation||checkpoint.plan===chain.handoff!.planPin),
          'Successor conflicts with an already verified generation');
        const prefix:Block[]=[];
        let budget=256*1024*1024;
        for(let h=1;h<=handoff.until;h++){
          signal.throwIfAborted();
          const item=h<=at?block(h):await peer.block(h);
          check(item?.height===h,'Missing handoff history');
          budget-=Buffer.byteLength(encode(item));
          check(budget>=0,'Handoff exceeds the local replay bound');
          prefix.push(item);
        }
        if(at)check(prefix[at-1].hash===chain.parent.hash,'History conflicts with the verified head');
        chain=rotate(chain,handoff,prefix,(item,before)=>{
          if(item.height>at)append({parent:item},before,packBlock(item));
        });
        check(peer.planPin===chain.handoff!.planPin&&isDeepStrictEqual(peer.activeKeys,chain.keys),
          'Provider supplied inconsistent successor keys');
      }
      for(let h=chain.parent.height+1;h<=peer.height;h+=4){
        signal.throwIfAborted();
        const batch=await Promise.all(Array.from({length:Math.min(4,peer.height-h+1)},(_,i)=>peer.block(h+i)));
        for(const block of batch){
          const before=chain.state,frame=packBlock(block);
          chain=advance(chain,block);
          append(chain,before,frame);
        }
      }
      signal.throwIfAborted();
      check(chain.parent.hash===peer.tip,'Provider supplied a mismatched tip');
      commit(chain);
    }catch(error){writer.exec('ROLLBACK');throw error}
  }
  const view=()=>{
    check(current,'Initialize the mirror with sync or a verified snapshot');
    return current;
  };
  const firstHeight=()=>mode==='pruned'?Math.max(1,view().parent.height-retain+1):1;
  function block(id:number|string){
    if(id===0||id===pin)return structuredClone(view().first);
    if(Number.isSafeInteger(id))return decode(db.prepare('SELECT frame FROM history WHERE height=?').get(id));
    if(digest(id))return decode(db.prepare('SELECT frame FROM history WHERE hash=?').get(id));
  }
  function historicalState(height:number):DevState|undefined{
    if(height===0)return structuredClone(view().genesis);
    if(height===view().parent.height)return structuredClone(view().state);
    if(mode!=='archive')return;
    const row=db.prepare('SELECT state FROM history WHERE height=?').get(height);
    if(row)return parse(row.state);
  }
  function checkpoint(height:number){
    if(!Number.isSafeInteger(height)||height<0||height>view().parent.height)return;
    const hash=height===0?pin:height<firstHeight()?
      db.prepare('SELECT hash FROM checkpoints WHERE height=?').get(height)?.hash:
      db.prepare('SELECT hash FROM history WHERE height=?').get(height)?.hash;
    if(hash)return {height,hash,genesis:pin,network:view().genesis.network};
  }
  function activity(address:string,limit=25,offset=0){
    check(validAddress(address)&&Number.isSafeInteger(limit)&&limit>=1&&limit<=100&&
      Number.isSafeInteger(offset)&&offset>=0&&offset<=2147483647,'Invalid address, limit or offset');
    const rows=db.prepare('SELECT height,position FROM activity WHERE address=? ORDER BY height DESC,position DESC LIMIT ? OFFSET ?')
      .all(address,limit,offset) as {height:number,position:number}[];
    let b:Block|undefined;
    const items=rows.map(({height,position})=>{
      if(b?.height!==height)b=block(height)!;
      const {id,from,action}=b.txs[position];
      return {id,height,position,from,type:action.type,blockHash:b.hash,timestamp:b.timestamp};
    });
    return {address,limit,offset,items,firstHeight:firstHeight(),height:view().parent.height,tip:view().parent.hash};
  }
  function performance(){
    const endMs=Date.now();
    const counters=db.prepare(`SELECT COUNT(*) blocks,coalesce(sum(transactions),0) transactions,
      coalesce(sum(credits),0) credits,coalesce(sum(votes),0) votes FROM history WHERE timestamp>? AND timestamp<=?`)
      .get(endMs-60000,endMs) as Record<"blocks"|"transactions"|"credits"|"votes",number>;
    return {...counters,endMs,periodSeconds:60,tps:counters.transactions/60};
  }
  function snapshot(){
    check(!view().handoff,'Use a signed operator archive for rotated history');
    const {genesis,keys,first,state,parent}=view();
    check(firstHeight()===1,'Pruned history cannot produce a complete community snapshot');
    const limit=256*1024*1024;
    const {bytes}=db.prepare('SELECT coalesce(sum(length(frame)),0) bytes FROM history').get()!;
    check(Number(bytes)<=limit,'Snapshot exceeds local size limit. Use incremental sync.');
    let size=Buffer.byteLength(encode({format:'OTH-SNAPSHOT-3',genesis,keys,state,blocks:[first],tip:parent.hash}));
    check(size<=limit,'Snapshot exceeds local size limit. Use incremental sync.');
    const blocks=[structuredClone(first)];
    for(const row of db.prepare('SELECT frame FROM history ORDER BY height').iterate()){
      const b=decode(row)!;
      size+=Buffer.byteLength(encode(b))+1;
      check(size<=limit,'Snapshot exceeds local size limit. Use incremental sync.');
      blocks.push(b);
    }
    return {format:'OTH-SNAPSHOT-3',...structuredClone({genesis,keys,state}),blocks,tip:parent.hash};
  }
  const net={height:()=>view().parent.height,tipHash:()=>view().parent.hash,firstHeight,block,performance,
    generation:()=>view().handoff?.generation??0,
    committeeAt:(h:number)=>view().past.find(entry=>h<=entry.last)?.group??view().group,
    metadata:()=>structuredClone({genesis:view().genesis,keys:view().keys,
      ...(view().handoff?{generation:view().handoff!.generation,pin:view().handoff!.planPin}:{})}),
    genesis:()=>structuredClone(view().genesis),state:()=>structuredClone(view().state),publicKeys:()=>view().keys.slice(),
    account:(a:string)=>structuredClone(view().state.accounts[a])};
  return {net,initialized:()=>!!current,close,ingest,importSnapshot,snapshot,activity,historicalState,checkpoint};
}
