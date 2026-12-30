// Exercise the native stdio profile with a disposable client and real TFHE worker.
// The local hash is acceptable only for this isolated source-build check.
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {createHash, randomBytes} from 'node:crypto';
import {once} from 'node:events';
import {readFileSync} from 'node:fs';
import {resolve} from 'node:path';
import {createInterface} from 'node:readline';
import {FAST, generateBundle, envelopeSigner} from '../ledger/envelope.mjs';
import {clientAdd, clientAddU16, submitWith} from '../privacy/provider.mjs';

const [exe, path] = process.argv.slice(2);
assert(exe && path, 'Pass the two locally compiled test executables');
const binary = resolve(path);
const sha256 = createHash('sha256').update(readFileSync(binary)).digest('hex');
const {publicKey, privateKey} = generateBundle(FAST);
const {signAsync: sign} = envelopeSigner(FAST, publicKey, privateKey);
const network = randomBytes(32).toString('hex'), tip = randomBytes(32).toString('hex');
const child = spawn(resolve(exe), ['proof-rpc', binary, sha256, publicKey, network, tip], {
  windowsHide:true, timeout:110000, stdio:['pipe', 'pipe', 'inherit']
});
const end = once(child, 'close');
const lines = createInterface({input:child.stdout})[Symbol.asyncIterator]();
let id = 0;
async function rpc(method, params) {
  child.stdin.write(JSON.stringify({jsonrpc:'2.0',id:++id,method,params})+'\n');
  const row = await lines.next();
  assert(!row.done, 'Proof service stopped');
  const reply = JSON.parse(row.value);
  assert.equal(reply.id,id);
  assert.equal(reply.jsonrpc,'2.0');
  if (reply.error) throw Error(reply.error.message);
  return reply.result;
}
const run = submitWith({rpc});
const send = 'orethium_submitBlindProofJob';
const refused = /Encrypted request rejected/;
let mutations = 0;
const options = {binary,sha256,network,tip,publicKey,sign,submit:run};
try {
  const caps = await rpc('orethium_blindProofCapabilities');
  assert.equal(caps.tip,tip);
  assert.equal(caps.network,network);
  assert.equal(caps.ledgerWrites,false);
  assert.equal(caps.externalDelegation,false);
  assert.equal(caps.zeroKnowledge,false);
  assert.equal(await clientAdd({...options,submit:async (job,signal)=>{
    for(const at of [0,1,3310]) {
      const sig=Buffer.from(job.authorization,'base64');
      sig[at]^=1;
      await assert.rejects(rpc(send,{...job,authorization:sig.toString('base64')}),refused);
      mutations++;
    }
    for(const bad of [{network:tip},{tip:network},{expires:1},{rawWitness:'rejected'},{nonce:'0'.repeat(64)}]){
      await assert.rejects(rpc(send,{...job,...bad}),refused);
      mutations++;
    }
    const result=await run(job,signal);
    await assert.rejects(rpc(send,job),refused);
    return result;
  }},2,3),5);
  assert.equal(await clientAddU16(options,65535,65535),131070);
  await assert.rejects(clientAdd({...options,submit:async job=>{
    const {jobId}=await rpc(send,job);
    const h={jobId};
    assert.equal((await rpc('orethium_cancelBlindProofJob',h)).status,'cancelled');
    await assert.rejects(rpc('orethium_getBlindProofResult',h),refused);
    await assert.rejects(rpc(send,job),refused);
    throw Error('Cancellation verified');
  }},1,1),/Cancellation verified/);
  console.log(JSON.stringify({suite:4,mutations,verifiedDigits:9,replayRejected:true,cancelled:true,ledgerWrites:false}));
} finally {
  child.stdin.end();
  const [code]=await end;
  assert.equal(code,0);
}
