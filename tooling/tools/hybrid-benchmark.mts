import { start } from '../server.mjs';
import { Orethium, generateEnvelopeWallet } from '../sdk/index.mjs';
import { verifySnapshot } from '../services/snapshot.mjs';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtempDisposableSync } from 'node:fs';
import { cpus, tmpdir } from 'node:os';
import { join } from 'node:path';

const dir = mkdtempDisposableSync(join(tmpdir(), 'oth-hybrid-speed-'));
let app;
try {
  app = await start({
    hybridValidators: true,
    dir: dir.path,
    port: 0,
    password: randomBytes(24).toString('hex'),
  });
  const rpc = new Orethium(app.url);
  const sender = generateEnvelopeWallet(),
    recipient = generateEnvelopeWallet();
  const genesis = (await rpc.block(0)).hash;
  await rpc.faucet(sender.address);
  const transfers = Array.from({ length: 8 }, () => ({
    type: 'transfer',
    to: recipient.address,
    amount: 1000,
  }));
  const times = [],
    ids = new Set();
  for (let i = 0; i < 4; i++) {
    const start = performance.now();
    const signed = await rpc.prepare(sender, ...transfers);
    const ready = performance.now();
    const block = await rpc.submit(signed);
    const end = performance.now();
    assert.equal(block.votes.length, 4);
    for (const tx of signed) ids.add(tx.id);
    times.push({ signAndReadMs: ready - start, submitToCommitMs: end - ready, totalMs: end - start });
  }
  const snap = await rpc.request('snapshot');
  const proof = verifySnapshot(snap, genesis);
  assert.equal(proof.transactions, 33);
  assert.equal(ids.size, 32);
  assert.equal(snap.state.accounts[recipient.address]!.balance, 32000);
  assert.equal(snap.state.accounts[sender.address]!.nonce, 32);
  for (const b of snap.blocks.slice(1)) {
    for (const t of b.txs) assert.equal(Buffer.from(t.publicKey, 'base64')[0], 3);
    for (const v of b.votes) assert.equal(Buffer.from(v.signature, 'base64')[0], 3);
  }
  const elapsedMs = times.reduce((n, t) => n + t.totalMs, 0);
  console.log(
    JSON.stringify(
      {
        version: '0.5.0',
        capturedAt: new Date().toISOString(),
        node: process.version,
        cpu: cpus()[0].model,
        scope:
          'Short single-host hybrid sample. Includes status, nonce, Node signing and HTTP submission through commit. Excludes setup, faucet, simulation and replay.',
        walletSuite: 3,
        validatorSuite: 3,
        validators: 4,
        payments: 32,
        batches: 4,
        batchSize: 8,
        votes: 16,
        elapsedMs,
        transactionsPerSecond: 32000 / elapsedMs,
        times,
        verified: true,
      },
      null,
      2,
    ),
  );
} finally {
  await app?.close();
  dir.remove();
}
