// Optional loopback profile. This module is loaded explicitly by the operator.
// Private keys never enter a job or the prover/verifier child processes.
import { spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { lstatSync, readFileSync, realpathSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import { setTimeout as pause } from 'node:timers/promises';
import { FAST, HybridVerifier, signatureSize } from '../ledger/envelope.mjs';
import { digestField, exactObject, MAX_PROOF } from '../runtime/confidential.mjs';

const profile = 'OTH-TFHE-ADD-1';
const resultFormat = 'OTH-TFHE-ADD-RESULT-1';
const size = 2049 * 8; // TFHE-rs v1.9 profile, native modulus
const ensure = (ok) => {
  if (!ok) throw Error('Private addition rejected');
};
const digest = (value) => createHash('sha3-256').update(value).digest();
function decode(value, limit, exact = true) {
  ensure(typeof value === 'string' && value.length > 0 && value.length <= Math.ceil(limit / 3) * 4);
  const bytes = Buffer.from(value, 'base64');
  ensure(bytes.length <= limit && (!exact || bytes.length === limit) && bytes.toString('base64') === value);
  return bytes;
}
function identity(publicKey) {
  const bytes = decode(publicKey, 2001);
  const verifier = new HybridVerifier(bytes);
  ensure(verifier.tag === FAST);
  return { verifier, signerId: digest(bytes).toString('hex') };
}
function binding({ format, signerId, network, tip, nonce, expires, ciphertext }) {
  return digest('OTH/TFHE-ADD/REQUEST/1\0' +
    JSON.stringify([format, signerId, network, tip, nonce, expires, ciphertext])).toString('base64');
}
const message = (job) => Buffer.from('OTH/TFHE-ADD/AUTHORIZE/1\0' + binding(job));
function ciphertexts(value) {
  const data = decode(value, size * 2);
  for (const start of [0, size]) ensure(data.subarray(start, start + size - 8).some(Boolean));
}
function checkResult(result, id) {
  exactObject(result, ['format', 'binding', 'output', 'proof']);
  ensure(result.format === resultFormat && result.binding === id);
  decode(result.output, size);
  decode(result.proof, MAX_PROOF, false);
}

// The executable and its parent directories must be protected by the operator.
// Recheck the pinned file before every invocation. No URL, shell, inherited
// credentials, files supplied by an RPC caller, or forwarded child diagnostics.
function pinned(binary, sha256) {
  ensure(typeof binary === 'string' && isAbsolute(binary) && digestField(sha256));
  if (process.platform === 'win32') ensure(/^[a-z]:[\\/].+\.exe$/i.test(binary));
  const stat = lstatSync(binary);
  ensure(stat.isFile() && stat.size > 0 && stat.size <= 64 * 1024 * 1024);
  ensure(createHash('sha256').update(readFileSync(binary)).digest('hex') === sha256);
  return realpathSync(binary);
}

async function invoke(binary, sha256, role, args, signal, exchange) {
  ensure(!signal?.aborted && ['client', 'client-u16', 'prove', 'verify'].includes(role));
  const rounds = role === 'client-u16' ? 8 : role === 'client' ? 1 : 0;
  ensure((rounds > 0) === (typeof exchange === 'function'));
  const child = spawn(pinned(binary, sha256), [role], {
    shell: false, windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'],
    env: process.platform === 'win32' ? { SystemRoot: process.env.SystemRoot } : {},
    timeout: 65_000, signal,
  });
  const exit = new Promise((resolve) => {
    child.once('error', () => resolve(false));
    child.once('close', (code) => resolve(code === 0));
  });
  const session = new AbortController();
  void exit.then(() => session.abort());
  child.stdin.on('error', () => child.kill());
  try {
    child.stdin.write(JSON.stringify(args) + '\n');
    if (!exchange) child.stdin.end();
    let buffer = '', lines = 0, value;
    for await (const chunk of child.stdout) {
      ensure(buffer.length + chunk.length <= 432000);
      buffer += chunk.toString('utf8');
      if (!buffer.endsWith('\n')) continue;
      ensure(buffer.indexOf('\n') === buffer.length - 1);
      value = JSON.parse(buffer);
      buffer = '';
      if (lines < rounds) {
        const response = await Promise.race([
          exchange(value, session.signal),
          exit.then(() => { throw Error('Private addition client ended'); }),
        ]);
        child.stdin.write(JSON.stringify(response) + '\n');
        if (lines + 1 === rounds) child.stdin.end();
      }
      lines++;
      ensure(lines <= rounds + 1);
    }
    ensure(buffer === '' && lines === rounds + 1 && await exit && !signal?.aborted);
    return value;
  } finally {
    child.kill();
    await exit;
  }
}

/** Pass the returned object as the trusted blindProvider to start(). */
export function privateAddition({ binary, sha256, publicKey }) {
  const { signerId, verifier } = identity(publicKey);
  const executable = pinned(binary, sha256);
  const admit = (params) => {
    exactObject(params, ['format', 'signerId', 'network', 'tip', 'nonce', 'expires', 'ciphertext', 'authorization']);
    const job = Object.freeze({ ...params });
    ensure(job.format === profile && job.signerId === signerId);
    ensure([job.network, job.tip, job.nonce].every(digestField));
    const remaining = job.expires - Date.now();
    ensure(Number.isSafeInteger(job.expires) && remaining > 0 && remaining <= 60_000);
    ciphertexts(job.ciphertext);
    const signature = decode(job.authorization, signatureSize(FAST));
    ensure(verifier.verify(message(job), signature));
    return job;
  };
  async function execute(request, signal, verifying) {
    // Revalidate at dequeue. Both hybrid signatures are mandatory even for
    // direct callers that have bypassed queue admission.
    const job = admit(request);
    const id = binding(job);
    const pair = await invoke(executable, sha256, 'prove', [id, job.ciphertext], signal);
    ensure(Array.isArray(pair) && pair.length === 2);
    const [output, proof] = pair;
    const result = Object.freeze({ format: resultFormat, binding: id, output, proof });
    checkResult(result, id);
    verifying();
    const ok = await invoke(executable, sha256, 'verify', [id, job.ciphertext, output, proof], signal);
    ensure(ok === true && Date.now() < job.expires);
    return result;
  }
  return Object.freeze({ profile, signerId, admit, execute });
}

/** Adapter for the existing local Orethium SDK. The input is a signed,
 * encrypted job. Never pass a signing handle or decryption key to this API. */
export function submitWith(client) {
  /** @param {{signerId: string, expires: number}} job
   * @param {AbortSignal} [signal] */
  return async (job, signal) => {
    const fresh = () => !signal?.aborted && Date.now() < job.expires;
    ensure(fresh());
    const caps = await client.rpc('orethium_blindProofCapabilities');
    ensure(caps.configured === true && caps.format === profile && caps.signerId === job.signerId);
    ensure(caps.externalDelegation === false && caps.ledgerWrites === false && fresh());
    const { jobId } = await client.rpc('orethium_submitBlindProofJob', job);
    ensure(digestField(jobId));
    const request = { jobId };
    try {
      while (fresh()) {
        const status = await client.rpc('orethium_getBlindProofJob', request);
        ensure(status.jobId === jobId && fresh());
        if (status.status === 'verified') {
          const result = await client.rpc('orethium_getBlindProofResult', request);
          ensure(fresh());
          return result;
        }
        ensure(['queued', 'running', 'verifying'].includes(status.status));
        await pause(100, undefined, { signal });
      }
      throw Error('Private addition expired');
    } catch (error) {
      await client.rpc('orethium_cancelBlindProofJob', request).catch(() => {});
      throw error;
    }
  };
}

async function compute({ binary, sha256, network, tip, publicKey, sign, submit }, left, right, role) {
  const limit = role === 'client-u16' ? 65536 : 4;
  ensure([left, right].every((v) => Number.isSafeInteger(v) && v >= 0 && v < limit));
  ensure(digestField(network) && digestField(tip));
  const { signerId, verifier } = identity(publicKey);
  // A single deadline, signer and pinned tip apply to all digits. Never
  // retry a partial sum against a later tip or extend the signing window.
  const expires = Date.now() + 60_000;
  const result = await invoke(binary, sha256, role, [left, right], undefined, async (ciphertext, signal) => {
    ensure(!signal.aborted && Date.now() < expires);
    ciphertexts(ciphertext);
    const job = Object.freeze({
      format: profile, signerId, network, tip, ciphertext,
      nonce: randomBytes(32).toString('hex'), expires,
    });
    const authorization = await sign(message(job));
    ensure(await verifier.verifyAsync(message(job), decode(authorization, signatureSize(FAST))));
    ensure(!signal.aborted && Date.now() < expires);
    const result = await submit(Object.freeze({ ...job, authorization }), signal);
    const id = binding(job);
    checkResult(result, id);
    ensure(!signal.aborted && Date.now() < expires);
    return [id, result.output, result.proof];
  });
  ensure(Date.now() < expires && result === left + right);
  return result;
}

/** Only run this in the trusted client's process. submit receives ciphertexts. */
export function clientAdd(options, left, right) {
  return compute(options, left, right, 'client');
}

/** Eight authenticated ADD-1 jobs. The trusted client checks every digit
 * proof and propagates carries locally before releasing a 17-bit sum. */
export function clientAddU16(options, left, right) {
  return compute(options, left, right, 'client-u16');
}
