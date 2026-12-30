import {test} from 'node:test';
import {randomBytes} from 'node:crypto';
import assert from 'node:assert/strict';
import {mkdtempDisposableSync,writeFileSync} from 'node:fs';
import {setTimeout as pause} from 'node:timers/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {start} from '../server.mjs';
import {Orethium} from '../sdk/index.mjs';
import {createBlindJobs,providerFile} from '../services/blind-jobs.mjs';
import {BlindProver,StarkVerifier,ConfidentialExecutionEngine,parseJob,serializeJob,deserializeJob,
  parseEncryptedState,parseStarkProof,publicStatement,statementId} from '../runtime/confidential.mjs';

const network='1'.repeat(64),tip='2'.repeat(64),head={network,tip};
const methods=Object.freeze({caps:'orethium_blindProofCapabilities',submit:'orethium_submitBlindProofJob',
  get:'orethium_getBlindProofJob',cancel:'orethium_cancelBlindProofJob',result:'orethium_getBlindProofResult'});
const job=(nonce=1)=>({format:'OTH-BLIND-1',...head,programId:'3'.repeat(64),keySetId:'4'.repeat(64),
  nonce:nonce.toString(16).padStart(64,'0'),inputCommitment:'5'.repeat(64),outputCommitment:'6'.repeat(64),
  ciphertext:'AQI=',blindedWitness:'AwQ='});
const output={format:'OTH-ENCRYPTED-1',network,keySetId:job().keySetId,commitment:job().outputCommitment,ciphertext:'BQY='};
const temp=()=>mkdtempDisposableSync(join(tmpdir(),'oth-blind-test-'));
const runtime=new URL('../runtime/confidential.mjs',import.meta.url).href;
async function waitFor<T extends {status:string}>(read:()=>T|Promise<T>,accept:(data:string)=>boolean) {
  for(let i=0;i<300;i++){
    const entry=await read();
    if(accept(entry.status)) return entry;
    await pause(12);
  }
  throw Error('No terminal job state');
}
const terminal=(state: string)=>!['queued','running','verifying'].includes(state);

// The only mock implementation. No private material or real encryption. Each
// test writes this fixture into its own disposable, non-served directory.
function adapter(dir: {path:string},mode: string) {
  const path=join(dir.path,'test-only-'+mode+'.mjs');
  writeFileSync(path,`
  import {BlindProver,StarkVerifier,ConfidentialExecutionEngine,statementId} from '${runtime}';
  import {workerData} from 'node:worker_threads';
  const mode='${mode}';
  export class Engine extends ConfidentialExecutionEngine {
    async validateInput(context,input,blindedWitness){
      if (mode==='hang') return new Promise(ok=>setTimeout(ok,5000,true));
      if (mode==='error') throw Error('SENSITIVE ADAPTER ERROR');
      if (mode==='rejectInput') return false;
      if (mode==='delay') await new Promise(ok=>setTimeout(ok,100));
      return input.ciphertext==='AQI=' && blindedWitness==='AwQ=';
    }
    async transition(context,input){
      return {...input,commitment:mode==='wrongState'?input.commitment:context.outputCommitment,ciphertext:'BQY='};
    }
  }
  export class Prover extends BlindProver {
    async prove(statement,input,output,blind){
      if(!Object.isFrozen(statement) || !Object.isFrozen(output) || blind!=='AwQ=') throw Error();
      const result={format:'OTH-STARK-1',statementId:mode==='wrongStatement'?'b'.repeat(64):statementId(statement),proof:'Bwg='};
      if(mode==='extra') result.raw='forbidden';
      return result;
    }
  }
  export class Verifier extends StarkVerifier {
    async verify(statement,record){
      if(workerData.job || statement.ciphertext || statement.blindedWitness || record.blindedWitness) throw Error();
      if(mode==='badType') return 'true';
      if(mode==='rejectProof') return false;
      return mode!=='bypass' && record.proof==='Bwg=' && statementId(statement)===record.statementId;
    }
  }`);
  return pathToFileURL(path);
}

test('strict envelope checks, deterministic public statement and fail-closed interfaces',async()=>{
  const bytes=serializeJob(job());
  assert.deepEqual(deserializeJob(bytes),job());
  assert.deepEqual(serializeJob(Object.fromEntries(Object.entries(job()).reverse())),bytes);
  assert.throws(()=>deserializeJob(Buffer.concat([bytes,Buffer.from(' ')])));
  for(const changed of [
    {secretKey:'x'}, {witness:'x'}, {amount:5}, {url:'https://example.invalid/'},
    {nonce:1}, {nonce:'A'.repeat(64)}, {keySetId:null},{programId:'../x'},
    {format:'OTH-BLIND-2'},{ciphertext:'AQI'}, {ciphertext:' AQI='},{blindedWitness:''},
    {blindedWitness:{key:'x'}},{blindedWitness:Buffer.alloc(65537).toString('base64')},
  ]) assert.throws(()=>parseJob({...job(),...changed}));
  assert.throws(()=>parseEncryptedState({...output,balance:1}));
  assert.throws(()=>publicStatement(job(),{...output,keySetId:'1'.repeat(64)}));
  const statement=publicStatement(job(),output);
  assert.ok(!('ciphertext' in statement) && !('blindedWitness' in statement));
  assert.notEqual(statementId(statement),statementId(publicStatement(job(2),output)));
  assert.notEqual(statementId(statement),statementId(publicStatement({...job(),blindedWitness:'BQY='},output)));
  assert.throws(()=>parseStarkProof({format:'OTH-STARK-1',statementId:tip,proof:'AQI='},statement));
  await assert.rejects(new ConfidentialExecutionEngine().transition(),/unavailable/);
  await assert.rejects(new BlindProver().prove(),/unavailable/);
  await assert.rejects(new StarkVerifier().verify(),/unavailable/);
  assert.throws(()=>providerFile(new URL('https://example.invalid/adapter.mjs')));
});

test('loopback RPC exposes asynchronous status without claiming encryption or accepting raw fields',async()=>{
  const dir=temp();
  const app=await start({port:0,password:randomBytes(32).toString('hex'),dir:dir.path});
  try{
    const client=new Orethium(app.url), before=await client.status();
    const req={...job(),network:before.network,tip:before.tip};
    const caps=await client.rpc(methods.caps);
    assert.equal(caps.configured,false);
    assert.equal(caps.externalDelegation,false);
    assert.equal(caps.ledgerWrites,false);
    for (const fields of [{privateKey:'PRIVATE SENTINEL'},{rawWitness:'PRIVATE SENTINEL'},{balance:123},{ciphertext:'Bad'}]) {
      const result=await client.request('rpc',{jsonrpc:'2.0',method:methods.submit,id:1,params:{...req,...fields}});
      assert(result?.error);
      assert.equal(result.error.code,-32602);
      assert.doesNotMatch(JSON.stringify(result),/SENTINEL|ciphertext|privateKey|rawWitness/);
    }
    await assert.rejects(client.rpc(methods.submit,{...req,tip} ),/stale/);
    const queued=await client.rpc(methods.submit,req);
    assert.equal(queued.status,'queued');
    const read={jobId:queued.jobId};
    assert.match(queued.jobId,/^[a-f0-9]{64}$/);
    const status=await waitFor(()=>client.rpc(methods.get,read),terminal);
    assert.equal(status.status,'unavailable');
    assert.doesNotMatch(JSON.stringify(status),/ciphertext|blindedWitness|AQI=|AwQ=/);
    await assert.rejects(client.rpc(methods.result,read),/unavailable/);
    await assert.rejects(client.rpc(methods.submit,req),/Repeated/);
    await assert.rejects(client.rpc(methods.get,{jobId:network}),/Unknown/);
    assert.equal((await client.status()).tip,before.tip);
  }finally{await app.close();dir.remove();}
});

test('test-only provider produces a result only after separate public verification, then goes stale',async()=>{
  const dir=temp();
  const app=await start({port:0,password:randomBytes(32).toString('hex'),dir:dir.path,blindProvider:adapter(dir,'pass')});
  try{
    const client=new Orethium(app.url), status=await client.status();
    const req={...job(),network:status.network,tip:status.tip};
    const {jobId}=await client.rpc(methods.submit,req);
    const result=await waitFor(()=>client.rpc(methods.get,{jobId}),terminal);
    assert.equal(result.status,'verified');
    const verified=await client.rpc(methods.result,{jobId});
    assert.equal(verified.proof.statementId,statementId(verified.statement));
    assert.equal(verified.output.commitment,req.outputCommitment);
    assert.doesNotMatch(JSON.stringify(verified),/AwQ=|AQI=|blindedWitness/);
    assert.equal((await client.status()).tip,status.tip);
    await client.request('checkpoint',{});
    await assert.rejects(client.rpc(methods.result,{jobId}),/unavailable/);
    assert.equal((await client.rpc(methods.get,{jobId})).status,'stale');
  }finally{await app.close();dir.remove();}
});

test('malformed ciphertext transitions, adapter errors and unverified proofs never produce results',async()=>{
  const dir=temp();
  try{
    for(const [mode,expected] of [
      ['rejectInput','failed'],['wrongState','failed'],['wrongStatement','failed'],
      ['error','failed'],['extra','failed'],['badType','rejected'],['rejectProof','rejected'],
    ]){
      const q=createBlindJobs({provider:adapter(dir,mode),current:()=>head});
      try{
        const {jobId}=q.dispatch(methods.submit,job());
        const status=await waitFor(()=>q.dispatch(methods.get,{jobId}),terminal);
        assert.equal(status.status,expected,mode);
        assert.doesNotMatch(JSON.stringify(status),/SENSITIVE|AwQ=/);
        assert.throws(()=>q.dispatch(methods.result,{jobId}),/unavailable/);
      }finally{await q.close()}
    }
  }finally{dir.remove()}
});

test('queue enforces capacity, cancellation, timeouts, expiration and shutdown',async()=>{
  const dir=temp(), q=createBlindJobs({provider:adapter(dir,'hang'),current:()=>head,capacity:2,timeoutMs:400,retentionMs:240});
  try{
    const a={jobId:q.dispatch(methods.submit,job()).jobId};
    const b={jobId:q.dispatch(methods.submit,job(2)).jobId};
    assert.throws(()=>q.dispatch(methods.submit,job(3)),/full/);
    assert.equal(q.dispatch(methods.cancel,b).status,'cancelled');
    assert.equal((await waitFor(()=>q.dispatch(methods.get,a),terminal)).status,'timed_out');
    await pause(300);
    assert.throws(()=>q.dispatch(methods.get,a),/expired/);
    const c={jobId:q.dispatch(methods.submit,job(3)).jobId};
    await waitFor(()=>q.dispatch(methods.get,c),(s: string)=>s==='running');
    assert.equal(q.dispatch(methods.cancel,c).status,'cancelled');
    await q.close();
    assert.throws(()=>q.dispatch(methods.submit,job(4)),/unavailable/);
  }finally{await q.close();dir.remove()}
});
