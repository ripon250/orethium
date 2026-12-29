// Strict wire and provider boundaries. No encryption, decryption, quantum
// protocol or proof system is implemented by this adapter.
import {createHash} from 'node:crypto';
import {isMainThread, parentPort, workerData} from 'node:worker_threads';

export const BLIND_FORMAT = 'OTH-BLIND-1';
export const MAX_CIPHER = 65536;
export const MAX_PROOF = 262144;
const ids = ['network','tip','programId','keySetId','nonce','inputCommitment','outputCommitment'];
const check: (ok:unknown)=>asserts ok = (ok) => { if (!ok) throw Error('Invalid confidential envelope'); };
const hash = (bytes:string) => createHash('sha3-256').update(bytes).digest('hex');
export const digestField = (s:unknown):s is string => typeof s==='string' && s.length===64 && /^[a-f0-9]+$/.test(s);
export function exactObject(obj:unknown, fields:readonly string[]):asserts obj is Record<string,unknown> {
  check(obj && typeof obj==='object' && Object.getPrototypeOf(obj)===Object.prototype &&
    Object.keys(obj).length===fields.length && fields.every(k=>Object.hasOwn(obj,k)));
}
function canonicalBase64(s:unknown,limit:number) {
  check(typeof s==='string' && s.length>0 && s.length<=Math.ceil(limit/3)*4);
  const buffer=Buffer.from(s,'base64');
  try { check(buffer.length>0 && buffer.length<=limit && buffer.toString('base64')===s); }
  finally {buffer.fill(0);}
  return s;
}
interface Context {
  network:string; tip:string; programId:string; keySetId:string;
  nonce:string; inputCommitment:string; outputCommitment:string;
}
type EncryptedState=ReturnType<typeof parseEncryptedState>;
type Statement=ReturnType<typeof publicStatement>;
type Proof=ReturnType<typeof parseStarkProof>;
function identifiers(job:Record<string,unknown>) {
  const {network,tip,programId,keySetId,nonce,inputCommitment,outputCommitment}=job;
  const context={network,tip,programId,keySetId,nonce,inputCommitment,outputCommitment};
  for(const id of Object.values(context))check(digestField(id));
  return Object.freeze(context) as Readonly<Context>;
}
export function parseJob(job:unknown) {
  exactObject(job,['format',...ids,'ciphertext','blindedWitness']);
  check(job.format===BLIND_FORMAT);
  return Object.freeze({format:BLIND_FORMAT,...identifiers(job),
    ciphertext:canonicalBase64(job.ciphertext,MAX_CIPHER),
    blindedWitness:canonicalBase64(job.blindedWitness,MAX_CIPHER)});
}
export function serializeJob(job:unknown) {
  return Buffer.from(JSON.stringify(parseJob(job)),'utf8');
}
export function deserializeJob(bytes:Uint8Array) {
  check(bytes instanceof Uint8Array && bytes.length>0 && bytes.length<=180000);
  const job=parseJob(JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(bytes)));
  check(serializeJob(job).equals(bytes));
  return job;
}
export function parseEncryptedState(value:unknown) {
  exactObject(value,['format','network','keySetId','commitment','ciphertext']);
  check(value.format==='OTH-ENCRYPTED-1' && digestField(value.network) &&
    digestField(value.keySetId) && digestField(value.commitment));
  return Object.freeze({format:value.format,network:value.network,keySetId:value.keySetId,
    commitment:value.commitment,ciphertext:canonicalBase64(value.ciphertext,MAX_CIPHER)});
}
function outputFor(job:Context,value:unknown) {
  const out=parseEncryptedState(value);
  check(out.network===job.network && out.keySetId===job.keySetId && out.commitment===job.outputCommitment);
  return out;
}
export function publicStatement(request:unknown,output:unknown) {
  const job=parseJob(request), result=outputFor(job,output);
  // Hash canonical transport bytes. These IDs bind metadata, not a claim
  // that opaque bytes are encrypted or that their transition is valid.
  return Object.freeze({format:'OTH-STARK-STATEMENT-1',...identifiers(job),
    inputDigest:hash(job.ciphertext),outputDigest:hash(result.ciphertext),
    delegationDigest:hash(job.blindedWitness)});
}
export function statementId(statement:unknown) {
  exactObject(statement,['format',...ids,'inputDigest','outputDigest','delegationDigest']);
  check(statement.format==='OTH-STARK-STATEMENT-1' && digestField(statement.inputDigest) &&
    digestField(statement.outputDigest) && digestField(statement.delegationDigest));
  return hash(JSON.stringify({format:statement.format,...identifiers(statement),
    inputDigest:statement.inputDigest,outputDigest:statement.outputDigest,
    delegationDigest:statement.delegationDigest}));
}
export function parseStarkProof(value:unknown,statement:Statement) {
  exactObject(value,['format','statementId','proof']);
  check(value.format==='OTH-STARK-1' && value.statementId===statementId(statement));
  return Object.freeze({format:value.format,statementId:value.statementId,
    proof:canonicalBase64(value.proof,MAX_PROOF)});
}

const unavailable=()=>{throw Error('Confidential provider unavailable')};
export class ConfidentialExecutionEngine {
  // Implementations must validate parameter sets, input commitments,
  // encryption, client blinding, permissions and program before admission.
  async validateInput(_context:Context,_input:EncryptedState,_blindedWitness:string):Promise<boolean> {return unavailable();}
  async transition(_context:Context,_input:EncryptedState):Promise<EncryptedState> {return unavailable();}
}
export class BlindProver {
  async prove(_statement:Statement,_input:EncryptedState,_output:EncryptedState,_blindedWitness:string):Promise<Proof> {return unavailable();}
}
export class StarkVerifier {
  // A real implementation must verify the pinned circuit and proof over
  // ALL statement fields. Neither ciphertext nor witness reaches this call.
  async verify(_statement:Statement,_proof:Proof):Promise<boolean> {return unavailable();}
}

export async function delegate(request:unknown,engine:ConfidentialExecutionEngine,prover:BlindProver) {
  check(engine instanceof ConfidentialExecutionEngine && prover instanceof BlindProver);
  const job=parseJob(request), context=identifiers(job);
  const input=parseEncryptedState({format:'OTH-ENCRYPTED-1',network:job.network,
    keySetId:job.keySetId,commitment:job.inputCommitment,ciphertext:job.ciphertext});
  check(await engine.validateInput(context,input,job.blindedWitness)===true);
  const output=outputFor(job,await engine.transition(context,input));
  const statement=publicStatement(job,output);
  const proof=parseStarkProof(await prover.prove(statement,input,output,job.blindedWitness),statement);
  return {output,proof};
}
export async function verifyStatement(statement:Statement,proof:unknown,verifier:StarkVerifier) {
  check(verifier instanceof StarkVerifier);
  const checked=parseStarkProof(proof,statement);
  return (await verifier.verify(Object.freeze({...statement}),checked))===true;
}

// Adapter selection is a trusted operator choice at startup. A separate
// verifier worker receives just the public statement and the candidate proof.
async function providerOperation() {
  if (!parentPort) throw Error('Expected a provider worker');
  try {
    const plugin=await import(workerData.module);
    if (workerData.operation==='delegate') {
      const result=await delegate(workerData.job,new plugin.Engine(),new plugin.Prover());
      parentPort.postMessage({ok:true,result});
    } else if (workerData.operation==='verify') {
      const verified=await verifyStatement(workerData.statement,workerData.proof,new plugin.Verifier());
      parentPort.postMessage({ok:true,verified});
    } else unavailable();
  } catch {
    parentPort.postMessage({ok:false});
  }
}
// Allow the adapter to import these classes after this module has initialized.
if (!isMainThread && workerData?.domain==='OTH/CONFIDENTIAL/1') setImmediate(providerOperation);
