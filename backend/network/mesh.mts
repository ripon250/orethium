import type {Block, Committee, Proposal} from './protocol.mjs';
import type {Transaction, DevState} from '../records.mjs';
import type {SupervisorReplies} from './mesh-validator.mjs';
type PeerReply = Pick<SupervisorReplies['status'],'height'|'links'> & Partial<SupervisorReplies['status']>;
type ProjectionTask = Promise<{state:DevState; block:Proposal}|null>;
type Preview = {parent:string;timestamp:number};

// Supervisor for a single-host test network. Only enrolled validator workers
// receive private signing keys. This process does not construct proposals,
// gather individual votes or send certificates to validators.
import {fork} from 'node:child_process';
import {recentPerformance} from '../services/settlements.mjs';
import {randomBytes} from 'node:crypto';
import {existsSync,mkdirSync,readFileSync,writeFileSync} from 'node:fs';
import {join,resolve} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {setTimeout as delay} from 'node:timers/promises';
import {applyBlockAsync} from '../ledger/index.mjs';
import {buildChecked,canonical,check,committee,executeChecked,genesisBlock,identity,committeeIds,quorumFor,verifyCertificate} from './protocol.mjs';
import {FAST} from '../ledger/envelope.mjs';
import {historyOptions,Projection} from './history.mjs';
import {GROUP,CIPHER} from '../transport/session.mjs';

const validatorURL=new URL('./mesh-validator.mjs',import.meta.url);
class Process {
  declare id: number;
  declare online: boolean;
  declare child?: import('node:child_process').ChildProcess;
  declare info:PeerReply;
  declare exited:Promise<void>;
  declare request:<K extends keyof SupervisorReplies>(op:K,data?:unknown)=>Promise<SupervisorReplies[K]>;

  /** @type {string | undefined} */
  error:string|undefined;
  /** @type {((draft: {parent:string, timestamp:number}) => void) | null} */
  preview:((draft:Preview)=>void)|null = null;
  constructor(id:number) {
    this.id=id;
    this.info={height:0,links:[]};
    this.online=false;
  }
  launch() {
    check(!this.child,'Duplicate validator');
    const env={...process.env};delete env.OTH_KEY_PASSWORD;
    // V8's structured IPC avoids encoding the full signed request as JSON
    // between trusted local processes. The network wire format is separate.
    const child=this.child=fork(validatorURL,[],{env,serialization:'advanced',
      execArgv:['--no-warnings'],windowsHide:true,stdio:['ignore','ignore','inherit','ipc']
    });
    let seq=0;
    const pending=new Map<number,{resolve(value:unknown):void;reject(error:Error):void}>();
    this.exited=new Promise<void>(done=>{
      const ended=(error:Error)=>{
        if (this.child===child) {this.child=undefined;this.online=false;}
        for (const q of pending.values()) q.reject(error);
        pending.clear();
        done();
      };
      child.on('error',error=>{if (!child.pid) ended(error);});
      child.once('exit',()=>ended(new Error('Validator '+this.id+' disconnected')));
    });
    child.on('message',packet=>{
      if(!packet || typeof packet !== 'object')return;
      if('preparing' in packet && packet.preparing){
        const draft=packet.preparing;
        if(typeof draft!=='object' || !('parent' in draft) || typeof draft.parent!=='string' ||
          !('timestamp' in draft) || typeof draft.timestamp!=='number' || !Number.isSafeInteger(draft.timestamp))return;
        if(this.child===child)this.preview?.({parent:draft.parent,timestamp:draft.timestamp});
        return;
      }
      if ('event' in packet && packet.event) {
        const info=packet.event;
        if(typeof info!=='object' || !('links' in info) || !Array.isArray(info.links) ||
           !('height' in info) || typeof info.height!=='number' || !Number.isSafeInteger(info.height))return;
        if (this.child===child) this.info={...info,height:info.height,links:info.links};
        return;
      }
      if(!('seq' in packet) || !Number.isSafeInteger(packet.seq))return;
      const job=pending.get(packet.seq as number);
      if (!job) return;
      pending.delete(packet.seq as number);
      if ('error' in packet || !('result' in packet)) {
        const reason='error' in packet && typeof packet.error==='string' && packet.error ?
          packet.error : 'Invalid validator response';
        job.reject(new Error(reason));
      } else job.resolve(packet.result);
    });
    this.request=<K extends keyof SupervisorReplies>(op:K,data?:unknown)=>new Promise<SupervisorReplies[K]>((accept,reject)=>{
      check(child.connected,'Validator '+this.id+' is offline');
      const n=++seq;
      const timer=setTimeout(()=>{
        pending.delete(n);
        reject(new Error('Validator '+this.id+' timed out on '+op));
      },op==='init'||op==='sync'?120000:45000);
      pending.set(n,{
        resolve:v=>{clearTimeout(timer);accept(v as SupervisorReplies[K]);},
        reject:e=>{clearTimeout(timer);reject(e);}
      });
      child.send({seq:n,op,data},e=>{
        if(e){pending.get(n)?.reject(e);pending.delete(n);}
      });
    });
  }
  async stop() {
    this.online=false;
    const child=this.child;
    if (!child) return;
    if (child.connected) child.disconnect();
    const timer=setTimeout(()=>child.kill(),3000);
    await this.exited;
    clearTimeout(timer);
  }
}

/**
 * @typedef {import('../backend/records.mjs').DevState} GenesisState
 * @param {{dir:string, genesis:GenesisState|ReturnType<typeof import("../ledger/index.mjs").createGenesis>|((keys:string[])=>GenesisState|Promise<GenesisState>), vault?:{derive:(role:string)=>Buffer},
 * hybridValidators?:boolean|number, validatorCount?:number, history?:{hotBlocks?:number,pruneEvery?:number}}} options
 */
export async function openMesh({dir,genesis,vault,hybridValidators=false,validatorCount=4,history:requested}:{dir:string,genesis:DevState|((keys:string[])=>DevState|Promise<DevState>),vault?:{derive:(role:string)=>Buffer},hybridValidators?:boolean|number,validatorCount?:number,history?:{hotBlocks?:number,pruneEvery?:number}}) {
  const ids=committeeIds(validatorCount),threshold=quorumFor(validatorCount);
  if(process.env.OTH_RUST_VALIDATOR!==undefined) {
    check(process.env.OTH_RUST_VALIDATOR==='1','Rust validators require OTH_RUST_VALIDATOR=1');
    check(hybridValidators===FAST && vault,'Native verification requires an encrypted suite 04 committee');
  }
  check(validatorCount===4 || hybridValidators===FAST,'Seven validators require hybrid suite 04');
  const settings=historyOptions(requested);
  // Every voting quorum contains at least one archive, even with the
  // maximum supported number of disconnected validators.
  const archives=ids.slice(0,ids.length-threshold+1);
  dir=resolve(dir);
  mkdirSync(dir,{recursive:true,mode:0o700});
  check(!existsSync(join(dir,'coordinator.sqlite')),'Use a separate data directory for the validator mesh');
  const manifest=join(dir,'committee.json');
  const guard=new DatabaseSync(join(dir,'mesh.lock.sqlite'));
  const peers=ids.map(id=>new Process(id));
  const member=(id:number)=>{
    check(ids.includes(id),'Unknown validator');
    return peers[id-1];
  };
  const active=()=>peers.filter(p=>p.online);
  const secrets:Record<number,string>[]=ids.map(()=>({}));
  for (const i of ids) for (const j of ids) {
    if (i<j) secrets[i-1][j]=secrets[j-1][i]=randomBytes(32).toString('base64');
  }
  let initial:DevState,publicKeys:string[],keys:Committee,groups=[[...ids]],mirror:DevState,closed=false,closing:Promise<void>|undefined;
  let history:Projection;
  const tip=()=>history.tip;
  const cohort=(p:Process)=>groups.find(list=>list.includes(p.id))!;
  const neighbors=(p:Process)=>cohort(p).filter(id=>id!==p.id && member(id).online).sort((a,b)=>a-b);
  function ready() {
    return active().filter(p=>p.info.links.length>=threshold-1 && p.info.height===tip().height);
  }
  function status() {
    return peers.map(p=>{
      const links=p.online ? p.info.links.filter(id=>member(id).online) : [];
      return {
        id:p.id,online:p.online,height:p.info.height,identity:identity(publicKeys[p.id-1]),
        pid:p.child?.pid ?? null,links,port:p.online?p.info.port:null,
        leader:links.length>=threshold-1 && p.info.nextLeader===p.id,
        lastLeader:p.info.lastLeader ?? null,traffic:{...p.info.traffic},
        transport:'TLSv1.3',group:GROUP,cipher:CIPHER,
        ...(p.error ? {error:p.error} : {})
      };
    });
  }
  async function shutdown() {
    if (closed) return;
    closed=true;
    history?.close();
    await Promise.allSettled(peers.map(p=>p.stop()));
    guard.close();
  }
  function identify(p:Process,enroll:boolean) {
    p.launch();
    const subkey=vault?.derive('validator-'+p.id);
    try{return p.request('identify',{dir,index:p.id,enroll,hybridValidators,validatorCount,
      prunable:settings.pruneEvery>0 && !archives.includes(p.id),box:subkey?.toString('base64')})}finally{subkey?.fill(0)}
  }
  async function initialize(p:Process) {
    p.info=await p.request('init',{genesis:initial,publicKeys,secrets:secrets[p.id-1],
      history:settings,prunable:!archives.includes(p.id)});
    p.online=true;
    p.error=undefined;
  }
  async function verifyCheckpoint(p:Process) {
    const height=p.info.storage!.checkpointHeight;
    if (!height) return;
    const anchor=await p.request('proof',height);
    verifyCertificate(keys,anchor);
    // At initial boot archive validators have already re-executed from
    // genesis. On a later restart the supervisor also has its verified pin.
    const pin=history.hash(height);
    if (pin) check(anchor.hash===pin,'Checkpoint diverges from verified history');
    else for (const id of archives) {
      const proof=await member(id).request('proof',height);
      verifyCertificate(keys,proof);
      check(anchor.hash===proof.hash,'Checkpoint diverges from archive');
    }
  }
  async function checkpoint() {
    const {height,hash}=tip();
    if (!settings.pruneEvery || height<settings.pruneEvery) return;
    if (!archives.every(id=>{
      const p=member(id);
      return p.online && p.info.height===height && p.info.hash===hash && !p.info.pending;
    })) return;
    const eligible=active().filter(p=>!archives.includes(p.id) && !p.info.pending &&
      p.info.hash===hash && height-p.info.storage!.checkpointHeight>=settings.pruneEvery);
    if (!eligible.length) return;
    // Re-read the durable bodies and every vote in the segment about to leave
    // each pruned validator. Cached heads alone do not establish retention.
    history.confirmArchives(archives,Math.min(...eligible.map(p=>p.info.retainedFrom!)),height);
    await Promise.all(eligible.map(async p=>{p.info=await p.request('checkpoint',{height,hash});}));
  }
  async function poll() {
    await Promise.all(active().map(async p=>{p.info=await p.request('status');}));
  }
  async function wire() {
    await Promise.all(active().map(p=>p.request('allow',neighbors(p))));
    // TLS connections are made once by the lower numbered endpoint.
    for (let attempt=0;attempt<5;attempt++) {
      const results=await Promise.allSettled(active().map(p=>p.request('dial',
        neighbors(p).filter(id=>id>p.id).map(peer=>({peer,port:member(peer).info.port}))
      )));
      await poll();
      if (active().every(p=>canonical(p.info.links)===canonical(neighbors(p)))) return;
      if (attempt===4) throw results.find(x=>x.status==='rejected')?.reason ?? Error('Incomplete validator mesh');
      await delay(40);
    }
  }
  // The supervisor maintains a read-only projection for synchronous HTTP
  // queries. It only reads complete certificates already committed by a peer.
  async function refresh(projected?:ProjectionTask|null) {
    await poll();
    const sources=active().sort((a,b)=>b.info.height-a.info.height || a.info.retainedFrom!-b.info.retainedFrom!);
    if (!sources.length) return;
    while (tip().height<sources[0].info.height) {
      const source=sources.find(p=>p.info.height>tip().height && p.info.retainedFrom!<=tip().height+1);
      check(source,'Missing verified archive for projection');
      // Overlap read-model execution with the validators. Only install
      // a local projection if a real certificate signs the exact same hash.
      if(projected){
        const guess=await projected;
        projected=null;
        if(guess?.block.prevHash===tip().hash){
          const certificate=await source.request('proof',tip().height+1);
          verifyCertificate(keys,certificate);
          if(guess.block.hash===certificate.hash){
            history.push({...guess.block,votes:certificate.votes});
            mirror=guess.state;
            continue;
          }
        }
      }
      const block=await source.request('block',tip().height+1);
      verifyCertificate(keys,block);
      mirror=await executeChecked(tip(),mirror,block,applyBlockAsync);
      history.push(block);
    }
    for (const p of active()) {
      check(history.hash(p.info.height)===p.info.hash,'Divergent validator history at '+p.info.height);
    }
    try {
      await checkpoint();
    } catch (cause) {
      throw Error('Pruning failed after certified height '+tip().height+'. Check committed history before retrying. '+(cause instanceof Error ? cause.message : 'Unknown storage error'),{cause});
    }
  }
  function ingress(large=false) {
    // A large request can enter at the current proposer to avoid one extra
    // full-body relay. The receiving peer always checks its own election.
    const available=ready();
    check(available.length>=threshold,'No quorum. At least '+threshold+' linked validators must be online.');
    return available.find(p=>large ? p.info.nextLeader===p.id : p.info.nextLeader!==p.id) ?? available[0];
  }
  async function reconcile() {
    await wire();
    await Promise.all(active().map(p=>p.request('sync')));
    await refresh();
    if (ready().length>=threshold && ready().some(p=>p.info.pending)) {
      await ingress().request('resume');
      await refresh();
    }
  }
  try {
    guard.exec('PRAGMA temp_store=FILE; BEGIN EXCLUSIVE');
    const enrolled=existsSync(manifest) ? JSON.parse(readFileSync(manifest,'utf8')) : null;
    check(!enrolled || enrolled.publicKeys?.length===validatorCount,'Validator count mismatch');
    publicKeys=await Promise.all(peers.map(p=>identify(p,!enrolled)));
    keys=committee(publicKeys);
    check(!enrolled || canonical(enrolled.publicKeys)===canonical(publicKeys),'Validator key mismatch');
    const input=typeof genesis==='function'? await genesis([...publicKeys]) : genesis;
    initial=structuredClone(input);
    check(initial && initial.height===0,'Provide a genesis state at height zero');
    if (initial.validatorKeys?.length) {
      check(canonical(initial.validatorKeys)===canonical(publicKeys),'Genesis validator key mismatch');
    }
    history=new Projection(guard,genesisBlock(initial,publicKeys),settings.hotBlocks);
    mirror=structuredClone(initial);
    check(!enrolled || enrolled.genesis===tip().hash,'Genesis mismatch');
    await Promise.all(peers.map(initialize));
    await Promise.all(peers.map(verifyCheckpoint));
    history.open(dir,ids);
    if (!enrolled) {
      writeFileSync(manifest,JSON.stringify({version:1,publicKeys,genesis:tip().hash}),{mode:0o600,flag:'wx'});
    }
    await reconcile();
  } catch(e) {
    await shutdown();
    throw e;
  }
  let queue=Promise.resolve();
  /** @template T
   * @param {() => Promise<T>} fn
   * @returns {Promise<T>}
   */
  function serialized<T>(fn:()=>Promise<T>) {
    if (closed || closing) return Promise.reject(new Error('Network closed'));
    const result=queue.then(fn);
    queue=result.then(()=>{},()=>{});
    return result;
  }
  function partition(sets:number[][]) {
    const config=structuredClone(sets);
    return serialized(async()=>{
      check(Array.isArray(config) && config.every(s=>Array.isArray(s) && s.length) &&
        canonical(config.flat().sort((a,b)=>a-b))===canonical(ids),'Partition must include each validator exactly once');
      groups=config;
      await reconcile();
      return status();
    });
  }
  return {
    state:()=>structuredClone(mirror),
    genesis:()=>structuredClone(initial),
    blocks:()=>[...history.iterate()],
    iterateBlocks:(from=0,through=tip().height)=>history.iterate(from,through),
    block:(index:string|number)=>structuredClone(history.get(index)),
    historyStats:()=>({...settings,cachedBlocks:history.hot.size,archives:[...archives],
      validators:peers.map(p=>({id:p.id,online:p.online,...p.info.storage}))}),
    // Return only copies. Avoid cloning the whole signed chain for a single receipt.
    performance:(now?:number)=>recentPerformance({length:tip().height+1},now,h=>history.get(h)),
    tipHash:()=>tip().hash,
    height:()=>tip().height,
    account:(address:string)=>structuredClone(mirror.accounts[address]),
    tip:()=>structuredClone(tip()),
    publicKeys:()=>[...publicKeys],
    status,
    partition,
    heal:()=>partition([[...ids]]),
    propose(txs:Transaction[]) {
      const transactions=structuredClone(txs);
      return serialized(async()=>{
        const mismatched=active().some(p=>p.info.height!==tip().height ||
          canonical(p.info.links)!==canonical(neighbors(p)));
        if (mismatched) await reconcile();
        let committed:SupervisorReplies["submit"],projected:ProjectionTask|undefined;
        if(Array.isArray(transactions)&&(transactions.length>=8 || (hybridValidators===4 && transactions.length>0))){
          const start=({parent,timestamp}:Preview)=>{
            if(!projected && parent===tip().hash)
              projected=buildChecked(tip(),mirror,transactions,timestamp,applyBlockAsync).catch(()=>null);
          };
          for(const node of peers)node.preview=start;
        }
        try {committed=await ingress(hybridValidators===4 || transactions.length>=128).request('submit',transactions);}
        finally {
          for(const node of peers)node.preview=null;
          await refresh(projected);
        }
        const block=history.get(committed.height);
        check(block && block.hash===committed.hash,'Unconfirmed validator result');
        return structuredClone(block);
      });
    },
    stop:(id:number)=>serialized(async()=>{
      await member(id).stop();
      await reconcile();
    }),
    start:(id:number)=>serialized(async()=>{
      const p=member(id);
      if (!p.online) {
        await p.stop();
        try {
          check(await identify(p,false)===publicKeys[p.id-1],'Validator key mismatch');
          await initialize(p);
          await verifyCheckpoint(p);
        } catch(e) {p.error=e instanceof Error ? e.message : 'Validator restart failed';await p.stop();throw e;}
      }
      await reconcile();
    }),
    close:() => {
      closing ??= queue.then(shutdown);
      return closing;
    }
  };
}
