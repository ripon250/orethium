interface EncryptedAddJob {
  format:'OTH-TFHE-ADD-1';network:string;tip:string;nonce:string;
  signerId:string;ciphertext:string;authorization:string;expires:number;
}
export interface PrivateAddition {
  readonly profile:'OTH-TFHE-ADD-1';
  readonly signerId:string;
  admit(value:unknown):Readonly<EncryptedAddJob>;
  execute(job:Readonly<EncryptedAddJob>,signal:AbortSignal,verifying:()=>void):Promise<object>;
}
interface Job {
  encrypted?:Readonly<EncryptedAddJob>;
  jobId:string;network:string;tip:string;nonce:string;status:string;submittedAt:number;expiresAt:number|null;
  request?:ReturnType<typeof parseJob>;result?:object;deadline?:NodeJS.Timeout;expiry?:NodeJS.Timeout;abort?:()=>void;
}
import {randomBytes} from 'node:crypto';
import {statSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import {Worker} from 'node:worker_threads';
import {
  BLIND_FORMAT, MAX_CIPHER, MAX_PROOF, exactObject, digestField,
  parseJob, parseEncryptedState, publicStatement, parseStarkProof,
} from '../runtime/confidential.mjs';

const accepted = new Set(['queued','running','verifying']);
const methods = new Set(['orethium_blindProofCapabilities','orethium_submitBlindProofJob',
  'orethium_getBlindProofJob','orethium_cancelBlindProofJob','orethium_getBlindProofResult']);
export const blindMethod = (name:string) => methods.has(name);
function check(valid:unknown,message='Invalid confidential request'):asserts valid { if(!valid) throw Error(message); }

export function providerFile(value:URL|PrivateAddition|undefined) {
  if (value===undefined) return undefined;
  if(!(value instanceof URL)) {
    check(value?.profile==='OTH-TFHE-ADD-1' && digestField(value.signerId) &&
      typeof value.admit==='function' && typeof value.execute==='function' && Object.isFrozen(value),
      'Expected a trusted local adapter module');
    return undefined;
  }
  check(value instanceof URL && value.protocol==='file:' && !value.host && !value.hash && !value.search &&
    value.pathname.endsWith('.mjs') && !value.pathname.includes('//') && statSync(fileURLToPath(value)).isFile(),
    'Expected a trusted local adapter module');
  return value.href;
}

/** @typedef {ReturnType<typeof import('../privacy/provider.mjs').privateAddition>} AdditionProvider */
/** @param {{current?:()=>{network:string,tip:string}, provider?:URL|AdditionProvider, timeoutMs?:number, retentionMs?:number, capacity?:number}} [options] */
export function createBlindJobs({current, provider, timeoutMs=30_000, retentionMs=300_000,
  capacity=16}:{current?:()=>{network:string,tip:string},provider?:URL|PrivateAddition,timeoutMs?:number,retentionMs?:number,capacity?:number}={}) {
  check(typeof current==='function' && Number.isSafeInteger(timeoutMs) && timeoutMs>0 && timeoutMs<=60000 &&
    Number.isSafeInteger(retentionMs) && retentionMs>=100 && retentionMs<=600000 &&
    Number.isSafeInteger(capacity) && capacity>=1 && capacity<=32);
  const module=providerFile(provider);
  const native=provider instanceof URL?undefined:provider;
  if(native) check(retentionMs>=60_000,'Private addition requires nonce retention for the signature lifetime');
  const jobs=new Map<string,Job>();
  const capabilities=native?Object.freeze({format:native.profile,configured:true,experimental:true,
    encryption:'TFHE-rs',proofSystem:'Winterfell-STARK',signerId:native.signerId,
    zeroKnowledge:false,threshold:false,externalDelegation:false,ledgerWrites:false,
    capacity,parallelism:1,timeoutMs,retentionMs,maxCiphertextBytes:MAX_CIPHER,maxProofBytes:MAX_PROOF
  }):Object.freeze({format:BLIND_FORMAT,configured:!!module,
    proofSystem:'zk-STARK',encryption:'threshold-TFHE',externalDelegation:false,
    ledgerWrites:false,capacity,parallelism:1,timeoutMs,retentionMs,maxCiphertextBytes:MAX_CIPHER,
    maxBlindedWitnessBytes:MAX_CIPHER,maxProofBytes:MAX_PROOF});
  let closed=false,active:Promise<void>|undefined,scheduled:NodeJS.Immediate|undefined;
  const summary = (job:Job) => ({jobId:job.jobId,status:job.status,submittedAt:job.submittedAt,
    expiresAt:job.expiresAt});
  function fresh(job:Pick<Job,"network"|"tip">) {
    const head=current!();
    return head.network===job.network && head.tip===job.tip;
  }
  function finish(job:Job,status:string,result?:object) {
    if(!accepted.has(job.status)) return;
    job.status=status;
    job.request=undefined;
    job.encrypted=undefined;
    job.result=result;
    clearTimeout(job.deadline);
    job.expiresAt=Date.now()+retentionMs;
    if(!closed) job.expiry=setTimeout(()=>jobs.delete(job.jobId),retentionMs).unref();
    job.abort?.();
  }
  function schedule(){
    if (!closed && !active && !scheduled) scheduled=setImmediate(()=>{
      scheduled=undefined;
      const job=[...jobs.values()].find(j=>j.status==='queued');
      if(!job || closed) return;
      active=run(job).finally(()=>{active=undefined;schedule()});
    });
  }
  async function stage(job:Job,payload:object) {
    const worker=new Worker(new URL('../runtime/confidential.mjs',import.meta.url),{
      workerData:{domain:'OTH/CONFIDENTIAL/1',module,...payload},
      env:{},execArgv:[],stdout:true,stderr:true,
      resourceLimits:{maxOldGenerationSizeMb:64,maxYoungGenerationSizeMb:16,stackSizeMb:4},
    });
    // Drop adapter logs. Do not forward provider strings to the RPC or console.
    worker.stdout.resume();
    worker.stderr.resume();
    try {
      return await new Promise<{ok:boolean,result?:{proof:string,output:string},verified?:boolean}|null>(resolve=>{
        job.abort=()=>resolve(null);
        worker.once('message',resolve);
        worker.once('error',()=>resolve(null));
        worker.once('exit',()=>resolve(null));
      });
    } finally {
      job.abort=undefined;
      await worker.terminate();
    }
  }
  async function run(job:Job) {
    try {
      if(!module && !native) return finish(job,'unavailable');
      if(!fresh(job)) return finish(job,'stale');
      job.status='running';
      if(native) {
        const control=new AbortController();
        job.abort=()=>control.abort();
        try {
          const output=await native.execute(job.encrypted!,control.signal,()=>{
            if(job.status==='running') job.status='verifying';
          });
          if(!accepted.has(job.status)) return;
          if(!fresh(job)) return finish(job,'stale');
          check(String(job.status)==='verifying');
          return finish(job,'verified',output);
        } catch {return finish(job,'rejected');}
        finally {job.abort=undefined;control.abort();}
      }
      const candidate=await stage(job,{operation:'delegate',job:job.request});
      if(job.status!=='running') return;
      if(candidate?.ok!==true) return finish(job,'failed');
      if(!fresh(job)) return finish(job,'stale');
      exactObject(candidate.result,['output','proof']);
      const output=parseEncryptedState(candidate.result.output);
      const statement=publicStatement(job.request!,output);
      const proof=parseStarkProof(candidate.result.proof,statement);
      job.request=undefined;
      job.status='verifying';
      const verdict=await stage(job,{operation:'verify',statement,proof});
      if(job.status!=='verifying') return;
      if(!fresh(job)) return finish(job,'stale');
      if(verdict?.ok!==true || verdict.verified!==true) return finish(job,'rejected');
      finish(job,'verified',Object.freeze({statement,proof,output}));
    } catch {finish(job,'failed');}
  }
  function submit(params:unknown) {
    const encrypted=native?.admit(params);
    const legacy=native?undefined:parseJob(params);
    const request=encrypted??legacy!;
    check(fresh(request),'Wrong network or stale tip');
    check(jobs.size<capacity,'Blind proof queue full');
    check(![...jobs.values()].some(j=>j.nonce===request.nonce),'Repeated job nonce');
    const job:Job={jobId:randomBytes(32).toString('hex'),network:request.network,tip:request.tip,
      nonce:request.nonce,status:'queued',submittedAt:Date.now(),expiresAt:null,
      request:module?legacy:undefined,encrypted};
    jobs.set(job.jobId,job);
    // A single deadline includes queue time, proving and verification.
    job.deadline=setTimeout(()=>finish(job,'timed_out'),timeoutMs).unref();
    schedule();
    return summary(job);
  }
  function dispatch(method:string, params:unknown) {
    check(!closed && methods.has(method),'Blind proof service unavailable');
    if(method==='orethium_blindProofCapabilities') {
      exactObject(params,[]);
      return capabilities;
    }
    if(method==='orethium_submitBlindProofJob') return submit(params);
    exactObject(params,['jobId']);
    const job=digestField(params.jobId) && jobs.get(params.jobId);
    check(job && (job.expiresAt===null || Date.now()<job.expiresAt),'Unknown or expired job');
    if (method==='orethium_cancelBlindProofJob') finish(job,'cancelled');
    if (job.status==='verified' && !fresh(job)) {
      job.status='stale';
      job.result=undefined;
    }
    if(method==='orethium_getBlindProofResult') {
      check(job.status==='verified' && job.result,'Verified result unavailable');
      return job.result;
    }
    return summary(job);
  }
  async function close() {
    closed=true;
    clearImmediate(scheduled!);
    for(const job of jobs.values()) {
      clearTimeout(job.expiry);
      finish(job,'cancelled');
      job.result=undefined;
    }
    jobs.clear();
    await active;
  }
  return {dispatch,close};
}
