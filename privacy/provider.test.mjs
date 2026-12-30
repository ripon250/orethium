import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { mkdtempDisposableSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as pause } from 'node:timers/promises';
import { FAST, generateBundle, envelopeSigner } from '../ledger/envelope.mjs';
import { createBlindJobs } from '../services/blind-jobs.mjs';
import { start } from '../server.mjs';
import { Orethium } from '../sdk/index.mjs';
import { privateAddition, clientAdd, submitWith } from './provider.mjs';

const binary = process.env.OTH_PRIVATE_ADD;
const native = { skip: binary === undefined && 'Set OTH_PRIVATE_ADD to run the optional Rust profile' };
const submit = 'orethium_submitBlindProofJob';
const get = 'orethium_getBlindProofJob';
const result = 'orethium_getBlindProofResult';
const cancel = 'orethium_cancelBlindProofJob';
const caps = 'orethium_blindProofCapabilities';
const network = '1'.repeat(64), tip = '2'.repeat(64);
function changed(base64, i) {
  const bytes = Buffer.from(base64, 'base64');
  bytes[i] ^= 1;
  return bytes.toString('base64');
}
function config() {
  // Testing a freshly built binary only. Operators pin the digest externally.
  const sha256 = createHash('sha256').update(readFileSync(binary)).digest('hex');
  const { publicKey, privateKey } = generateBundle(FAST);
  const { signAsync: sign } = envelopeSigner(FAST, publicKey, privateKey);
  const options = { binary, sha256, publicKey };
  return { options, provider: privateAddition(options), client: { ...options, network, tip, sign } };
}
async function collect(rpc, job) {
  const { jobId, status } = await rpc(submit, job);
  assert.equal(status, 'queued');
  const handle = { jobId };
  for (let i = 0; i < 600; i++) {
    const info = await rpc(get, handle);
    assert.deepEqual(Object.keys(info).sort(), ['expiresAt', 'jobId', 'status', 'submittedAt']);
    if (info.status === 'verified') return { handle, proof: await rpc(result, handle) };
    assert(['queued', 'running', 'verifying'].includes(info.status), info.status);
    await pause(25);
  }
  throw Error('Private addition timed out');
}

test('real TFHE addition and STARK via session-protected RPC, with no ledger writes', native, async () => {
  const { provider, client } = config();
  const dir = mkdtempDisposableSync(join(tmpdir(), 'oth-private-'));
  let app;
  try {
    const password = randomBytes(32).toString('hex');
    await assert.rejects(start({ port: 0, password, hybridValidators: 3, dir: dir.path, blindProvider: provider }),
      /full hybrid validators/);
    app = await start({ port: 0, password, hybridValidators: 4, dir: dir.path, blindProvider: provider });
    const api = new Orethium(app.url);
    const before = await api.status();
    const profile = await api.rpc(caps);
    assert('format' in profile && 'signerId' in profile);
    assert.equal(profile.format, 'OTH-TFHE-ADD-1');
    assert.equal(profile.signerId, provider.signerId);
    for (const key of ['zeroKnowledge', 'threshold', 'externalDelegation', 'ledgerWrites']) assert.equal(profile[key], false);
    const callback = async (job) => {
      assert.deepEqual(Object.keys(job).sort(),
        ['authorization', 'ciphertext', 'expires', 'format', 'network', 'nonce', 'signerId', 'tip']);
      for (const bad of [
        { amount: 1 }, { key: 'forbidden' }, { authorization: changed(job.authorization, 1) },
        { authorization: changed(job.authorization, 3310) }, { ciphertext: changed(job.ciphertext, 0) },
        { network: '3'.repeat(64) }, { tip: '4'.repeat(64) }, { nonce: '5'.repeat(64) }, { expires: Date.now() - 1 },
        { signerId: '6'.repeat(64) }, { format: 'OTH-BLIND-1' },
      ]) await assert.rejects(api.rpc(submit, { ...job, ...bad }), /Invalid confidential envelope/);
      const proof = await submitWith(api)(job);
      assert.deepEqual(Object.keys(proof).sort(), ['binding', 'format', 'output', 'proof']);
      await assert.rejects(api.rpc(submit, job), /Repeated job nonce/);
      return proof;
    };
    assert.equal(await clientAdd({ ...client, network: before.network, tip: before.tip, submit: callback }, 3, 3), 6);
    assert.equal(await clientAdd({ ...client, network: before.network, tip: before.tip, submit: submitWith(api) }, 0, 1), 1);
    assert.equal((await api.status()).tip, before.tip);
  } finally {
    if (app) await app.close();
    dir.remove();
  }
});

test('client verifies ciphertexts and proof locally, rejects stale jobs, supports cancellation', native, async () => {
  const { provider, options, client } = config();
  const head = { network, tip };
  assert.throws(() => privateAddition({ ...options, sha256: 'f'.repeat(64) }));
  assert.throws(() => privateAddition({ ...options, publicKey: generateBundle(1).publicKey }));
  assert.throws(() => createBlindJobs({ current: () => head, provider, retentionMs: 500 }));
  const jobs = createBlindJobs({ current: () => head, provider });
  try {
    const invalid = { ...client, submit: () => assert.fail('Invalid input reached the queue') };
    await assert.rejects(clientAdd(invalid, 4, 0), /Private addition rejected/);
    for (const key of ['proof', 'output', 'binding']) {
      const callback = async (job) => {
        const { proof, handle } = await collect(jobs.dispatch, job);
        head.tip = 'f'.repeat(64);
        assert.throws(() => jobs.dispatch(result, handle), /unavailable/);
        head.tip = tip;
        assert.equal(jobs.dispatch(get, handle).status, 'stale');
        return { ...proof, [key]: changed(proof[key], 0) };
      };
      await assert.rejects(clientAdd({ ...client, submit: callback }, 1, 2), /Private addition rejected/);
    }
    const cancelJob = (job) => {
      const { jobId } = jobs.dispatch(submit, job);
      assert.equal(jobs.dispatch(cancel, { jobId }).status, 'cancelled');
      assert.throws(() => jobs.dispatch(result, { jobId }), /unavailable/);
      throw Error('Cancelled');
    };
    await assert.rejects(clientAdd({ ...client, submit: cancelJob }, 0, 0), /Cancelled/);
    const short = createBlindJobs({ current: () => head, provider, timeoutMs: 1 });
    try {
      const timeoutJob = async (job) => {
        const { jobId } = short.dispatch(submit, job);
        await pause(100);
        assert.equal(short.dispatch(get, { jobId }).status, 'timed_out');
        assert.throws(() => short.dispatch(result, { jobId }), /unavailable/);
        throw Error('Expired');
      };
      await assert.rejects(clientAdd({ ...client, submit: timeoutJob }, 0, 1), /Expired/);
    } finally {
      await short.close();
    }
  } finally {
    await jobs.close();
  }
});
