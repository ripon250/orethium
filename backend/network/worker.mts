import type {Block, Committee, Proposal, Transition} from './protocol.mjs';
import type {DevState} from '../records.mjs';
interface Startup {genesis:DevState; publicKeys:string[]; ledgerModule:string}
import {generateKeyPairSync,createPrivateKey,createPublicKey,sign} from 'node:crypto';
import {existsSync,readFileSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {Journal} from './journal.mjs';
import {check,execute,ids,verifyCertificate,voteBytes} from './protocol.mjs';

let id:number, privateKey:import('node:crypto').KeyObject, publicKey:string, journal:Journal;
let tip:Block, state:DevState, keys:Committee, applyBlock:Transition<DevState>;
let staged:{wire:string;after:DevState;execution:{mode:string;lanes:number}}|undefined;
const defaultLedger = new URL('../ledger/index.mjs', import.meta.url).href;
let useTransferExecutor = false, executor:ReturnType<typeof import("../ledger/parallel.mjs").openTransferExecutor>|undefined, stopping = false;
function identify({dir, index, enroll}:{dir:string,index:number,enroll:boolean}) {
  check(!id && ids.includes(index),'Invalid validator bootstrap');
  id = index;
  const path = join(dir,'validator-' + id + '.pk8');
  if (enroll && !existsSync(path)) {
    const {privateKey:key} = generateKeyPairSync('ml-dsa-65');
    writeFileSync(path, key.export({format:'der',type:'pkcs8'}),{mode:0o600,flag:'wx'});
  }
  privateKey = createPrivateKey({key:readFileSync(path),type:'pkcs8',format:'der'});
  check(privateKey.asymmetricKeyType === 'ml-dsa-65','Wrong validator key type');
  publicKey = createPublicKey(privateKey).export({type:'spki',format:'der'}).toString('base64');
  journal = new Journal(join(dir,'validator-' + id + '.sqlite'));
  return publicKey;
}
const checkpoint = () => ({height:tip.height, hash:tip.hash});

async function executeVote(data:Proposal) {
  if (useTransferExecutor && Array.isArray(data.txs) && data.txs.length >= 8 &&
      data.txs.every(tx => tx?.action?.type === 'transfer')) {
    if (!executor) {
      const {openTransferExecutor} = await import('../ledger/parallel.mjs');
      executor = openTransferExecutor({workers: 2});
    }
    const run = await executor.run(state, data.txs, tip.height + 1, data.timestamp);
    // Rebuild every commitment against the locally executed state. execute()
    // also verifies height, timestamp, parent and the ordered transaction digest.
    const after = execute(tip, state, data, () => run.state);
    return {after, execution: {mode:run.mode, lanes:run.lanes}};
  }
  return {after:execute(tip, state, data, applyBlock), execution:{mode:'serial',lanes:1}};
}

async function processRequest(op:string, data:unknown) {
  if (op === 'identify') return identify(data as Parameters<typeof identify>[0]);
  if (op === 'init') {
    const startup = data as Startup;
    check(!tip && publicKey === startup.publicKeys[id-1],'Validator enrollment mismatch');
    ({applyBlock} = await import(startup.ledgerModule));
    useTransferExecutor = startup.ledgerModule === defaultLedger;
    const result = journal.replay(startup.genesis,startup.publicKeys,applyBlock);
    tip = result.blocks.at(-1)!;
    state = result.state;
    keys = result.keys;
    return checkpoint();
  }
  check(tip,'Validator has not initialized');
  if (op === 'vote') {
    const proposal = data as Proposal;
    const now = Date.now();
    check(!('votes' in proposal) && Number.isSafeInteger(proposal.timestamp) && proposal.timestamp <= now+30000 &&
      (proposal.timestamp >= now-30000 || journal.pendingInfo()?.hash === proposal.hash), 'Invalid live proposal');
    const {after,execution} = await executeVote(proposal);
    journal.reserve(proposal);
    staged = {wire:JSON.stringify(data),after,execution};
    return {id, signature:sign(null, voteBytes(id,proposal.hash),privateKey).toString('base64')};
  }
  if (op === 'commit') {
    for (const block of data as Block[]) {
      verifyCertificate(keys,block);
      const {votes,...body} = block;
      // Reuse the previously verified transition only for an identical body.
      // Catch-up and crash recovery always execute the full transition.
      const after = staged && staged.wire===JSON.stringify(body) ? staged.after : execute(tip,state,block,applyBlock);
      journal.commit(block);
      state = after;
      staged = undefined;
      tip = block;
    }
    return checkpoint();
  }
  throw new Error('Unknown validator operation');
}

async function shutdown() {
  if (stopping) return;
  stopping = true;
  journal?.close();
  await executor?.close();
  process.exit(0);
}
function respond(message:object) {
  if (!process.connected) return shutdown();
  process.send!(message,error=>{if (error) shutdown();});
}
let queue = Promise.resolve();
process.on('message', message => {
  if (!message || typeof message !== 'object' || Array.isArray(message)) return;
  if (!('seq' in message) || !('op' in message)) return;
  const {seq,op} = message;
  const data = 'data' in message ? message.data : undefined;
  if (typeof seq !== 'number' || !Number.isSafeInteger(seq) || typeof op !== 'string') return;
  queue = queue.then(async () => {
    try {
      const result = await processRequest(op,data);
      // Diagnostics travel only on the IPC envelope. They are neither a part
      // of the signed vote nor included in persistent blocks or public RPCs.
      respond({seq,result,...(op==='vote' ? {execution:staged!.execution} : {})});
    } catch(e) {
      respond({seq,error:(e instanceof Error && e.message) || 'Validator error'});
    }
  });
});
process.on('disconnect',shutdown);
