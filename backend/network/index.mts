import type { Block, Vote, Committee, Proposal, Transition } from './protocol.mjs';
import type { Transaction, DevState } from '../records.mjs';
type Checkpoint = Pick<Block,'hash'|'height'>;
interface Replies {identify:string;init:Checkpoint;vote:Vote;commit:Checkpoint}
type Disagreement = {rejected: Error};

import {fork} from 'node:child_process';
import {mkdirSync} from 'node:fs';
import {resolve,join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {channel} from 'node:diagnostics_channel';
import {buildBlock,canonical,check,execute,identity,ids,threshold,verifyCertificate} from './protocol.mjs';
import {Journal} from './journal.mjs';

const workerUrl = new URL('./worker.mjs',import.meta.url);
const defaultLedger = new URL('../ledger/index.mjs',import.meta.url);
const executionDiagnostics = channel('orethium.validator.execution');

class Peer {
  declare id: number;
  declare online: boolean;
  declare child?: import('node:child_process').ChildProcess;
  declare height:number;
  declare ended:Promise<void>;
  declare send:<K extends keyof Replies>(op:K,data?:unknown)=>Promise<Replies[K]>;

  disagreed = false;
  /** @type {string | undefined} */
  error:string|undefined;
  constructor(id:number) {this.id = id; this.height = 0; this.online = false;}
  spawn() {
    check(!this.child,'Validator process already exists');
    const child = this.child = fork(workerUrl,[],{execArgv:['--no-warnings'],windowsHide:true,stdio:['ignore','ignore','inherit','ipc']});
    const pending = new Map<number,{resolve(value:unknown):void; reject(error:Error):void}>();
    let seq = 0;
    this.ended = new Promise<void>(done => {
      const failed = (err:Error) => {
        if (this.child === child) this.online = false;
        for (const job of pending.values()) job.reject(err);
        pending.clear();
      };
      const ended = () => {
        if (this.child===child) this.child = undefined;
        done();
      };
      child.on('error',err=>{failed(err); if (!child.pid) ended();});
      child.once('exit',()=>{failed(new Error('Validator ' + this.id + ' exited')); ended();});
      child.once('close',ended);
    });
    child.on('message', answer => {
      if (!answer || typeof answer !== 'object' || !('seq' in answer) || !Number.isSafeInteger(answer.seq)) return;
      const job = pending.get(answer.seq as number);
      if (!job) return;
      pending.delete(answer.seq as number);
      if ('error' in answer || !('result' in answer)) {
        const reason='error' in answer && typeof answer.error==='string' && answer.error ?
          answer.error : 'Invalid validator response';
        job.reject(Object.assign(new Error(reason), {code:'VALIDATOR_REJECTED'}));
      }
      else {
        if ('execution' in answer && answer.execution && typeof answer.execution === 'object' && executionDiagnostics.hasSubscribers) {
          executionDiagnostics.publish({id:this.id, ...answer.execution});
        }
        job.resolve(answer.result);
      }
    });
    this.send = <K extends keyof Replies>(op:K,data?:unknown) => new Promise<Replies[K]>((accept,reject) => {
      check(child.connected,'Validator ' + this.id + ' is offline');
      const index = ++seq;
      const timeout = setTimeout(() => {
        pending.delete(index);
        reject(new Error('Validator ' + this.id + ' timed out on ' + op));
      },op === 'init' ? 120000 : 30000);
      pending.set(index,{
        resolve:result=>{clearTimeout(timeout);accept(result as Replies[K]);},
        reject:error=>{clearTimeout(timeout);reject(error);}
      });
      child.send({seq:index,op,data},error=>{
        if (error) {pending.get(index)?.reject(error); pending.delete(index);}
      });
    });
  }
  async stop() {
    this.online = false;
    const child = this.child;
    if (!child) return;
    if (child.connected) child.disconnect();
    const timeout = setTimeout(()=>child.kill(),2500);
    await this.ended;
    clearTimeout(timeout);
  }
}

// In-process proposal coordinator. Each child runs the state transition in
// isolation and is the only participant that opens its private signing key.
export async function openNetwork({dir,genesis,ledgerModule=defaultLedger}:{dir:string;genesis:DevState;ledgerModule?:URL|string}) {
  const base = resolve(dir);
  mkdirSync(base,{recursive:true,mode:0o700});
  const moduleURL = new URL(ledgerModule, import.meta.url).href;
  const {applyBlock}:{applyBlock:Transition<DevState>} = await import(moduleURL);
  check(typeof applyBlock === 'function','Ledger needs applyBlock');
  const initial = structuredClone(genesis);
  canonical(initial);
  const peers = ids.map(id => new Peer(id));
  const getPeer = (id:number) => {
    check(ids.includes(id),'Unknown validator');
    return peers[id-1];
  };
  let journal:Journal, blocks:Block[], state:DevState, publicKeys:string[], keys:Committee, closed = false;
  const exclusive = new DatabaseSync(join(base,'coordinator.lock.sqlite'));
  const tip = () => blocks.at(-1)!;
  const readyPeers = () => peers.filter(p => p.online && p.height === tip().height);
  async function shutdown() {
    if (closed) return;
    closed = true;
    await Promise.allSettled(peers.map(p=>p.stop()));
    journal?.close();
    exclusive.close();
  }
  async function identify(p:Peer,enroll:boolean) {
    p.spawn();
    return p.send('identify',{dir:base,index:p.id,enroll});
  }
  function recordCheckpoint(p:Peer,remote:Checkpoint) {
    check(blocks[remote.height]?.hash === remote.hash, 'Validator ' + p.id + ' history disagrees with coordinator');
    p.height = remote.height;
  }
  async function synchronize(p:Peer) {
    const remote = await p.send('init',{genesis:initial,publicKeys,ledgerModule:moduleURL});
    recordCheckpoint(p, remote);
    while (p.height < tip().height) {
      const missing = blocks.slice(p.height+1,p.height+9);
      recordCheckpoint(p,await p.send('commit',missing));
    }
    p.online = true;
    p.error = undefined;
  }
  async function tryPeer<K extends "vote"|"commit">(p:Peer,op:K,data:K extends "vote"?Proposal:Block[]):Promise<Replies[K]|Disagreement|null> {
    try {
      const result = await p.send(op,data);
      if (op === 'vote') {
        p.disagreed = false;
        p.error = undefined;
      }
      return result;
    }
    catch(e) {
      const failure = e instanceof Error ? e : Error('Validator operation failed');
      p.error = failure.message;
      // A negative validation result is not a dropped connection. Keep the
      // dissenting peer in the set and refuse this proposal until resolved.
      if (op === 'vote' && 'code' in failure && failure.code === 'VALIDATOR_REJECTED') {
        p.disagreed = true;
        return {rejected:failure};
      }
      await p.stop();
      return null;
    }
  }
  async function certify(block:Proposal,after:DevState) {
    const voters = readyPeers();
    check(voters.length >= threshold,'No quorum. At least three validators must be online.');
    journal.reserve(block);
    const votes = (await Promise.all(voters.map(p => tryPeer(p,'vote',block)))).filter(v=>v!==null);
    const disagreement = votes.find(v => "rejected" in v);
    if (disagreement) throw new Error('Validator rejected proposal. ' + disagreement.rejected.message);
    check(!peers.some(p=>p.disagreed), 'A dissenting validator must recover before finalization.');
    check(votes.length >= threshold,'Quorum lost. Proposal remains locked until validators recover.');
    const certified = {...block,votes:votes as Vote[]};
    verifyCertificate(keys, certified);
    // Coordinator durable first. A crash before dissemination is repaired by
    // synchronize(), which independently checks every missed certificate.
    journal.commit(certified);
    blocks.push(certified);
    state = after;
    await Promise.all(voters.filter(p=>p.online).map(async p => {
      const entry = await tryPeer(p,'commit',[certified]);
      if (entry && !("rejected" in entry)) recordCheckpoint(p,entry);
    }));
    return structuredClone(certified);
  }
  async function recoverPending() {
    const pending = journal.pending();
    if (pending) await certify(pending,execute(tip(),state,pending,applyBlock));
  }
  try {
    exclusive.exec('BEGIN EXCLUSIVE');
    journal = new Journal(join(base,'coordinator.sqlite'));
    const enrolled = journal.memberKeys();
    publicKeys = await Promise.all(peers.map(p=>identify(p,!enrolled)));
    check(!enrolled || canonical(enrolled) === canonical(publicKeys),'Validator key mismatch');
    ({blocks,state,keys} = journal.replay(initial, publicKeys, applyBlock));
    await Promise.all(peers.map(synchronize));
    await recoverPending();
  } catch(e) {
    await shutdown();
    throw e;
  }

  let queue = Promise.resolve(), closing:Promise<void>|undefined;
  /** @template T
   * @param {() => Promise<T>} fn
   * @returns {Promise<T>}
   */
  function serialize<T>(fn:()=>Promise<T>) {
    if (closing || closed) return Promise.reject(new Error('Network closed'));
    const result = queue.then(fn);
    queue = result.then(()=>{},()=>{});
    return result;
  }
  return {
    state:()=>structuredClone(state),
    blocks:()=>structuredClone(blocks),
    tip:()=>structuredClone(tip()),
    publicKeys:()=>[...publicKeys],
    status:()=>peers.map(p=>({id:p.id,online:p.online,height:p.height,identity:identity(publicKeys[p.id-1]),pid:p.child?.pid ?? null,...(p.error ? {error:p.error} : {})})),
    propose(txs:Transaction[]) {
      const transactions = structuredClone(txs);
      return serialize(async () => {
        await recoverPending();
        const {block,state:after} = buildBlock(tip(),state,transactions,Math.max(Date.now(),tip().timestamp+1),applyBlock);
        return certify(block,after);
      });
    },
    stop:(id:number)=>serialize(()=>getPeer(id).stop()),
    start:(id:number)=>serialize(async () => {
      const p = getPeer(id);
      if (p.online) return;
      await p.stop();
      try {
        check(await identify(p,false) === publicKeys[p.id-1],'Validator key mismatch');
        await synchronize(p);
      } catch(e) {p.error=e instanceof Error ? e.message : 'Validator restart failed';await p.stop();throw e;}
      if (readyPeers().length >= threshold) await recoverPending();
    }),
    // A concurrent restart must wait for every worker and the exclusive
    // journal lock, including when another caller began shutdown first.
    close:() => {
      closing ??= queue.then(shutdown);
      return closing;
    }
  };
}
