import type {Action, LedgerState} from '../backend/records.mjs';
type FixtureWallet = {address:string,publicKey:string,privateKey:string,algorithm?:number};
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { mkdtempDisposableSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseEnvelope, packEnvelope, HybridVerifier } from './envelope.mjs';
import {
  generateEnvelopeWallet,
  generateWallet,
  keyVersion,
  signTx,
  signBatch,
  verifyTx,
  signingBytes,
  addressFromPublicKey,
  validAddress,
  applyBlock,
  applyBlockAsync,
  createDevGenesis,
  DAY,
} from './index.mjs';
import { authenticatedSigners } from './signatures.mjs';
import { createWallet, sign, unlock, verifyTip } from '../client/browser.js';
import { start } from '../server.mjs';
import { Orethium } from '../sdk/index.mjs';
import { committee, verifyCertificate } from '../network/protocol.mjs';
import { verifySnapshot } from '../services/snapshot.mjs';

const decode = (x: string) => Buffer.from(x, 'base64');
const encode = (x:Uint8Array) => Buffer.from(x).toString('base64');
function mutate(b64: string, at: number) {
  const bytes = decode(b64);
  bytes[at] ^= 1;
  return encode(bytes);
}
const treasury = generateWallet(),
  owner = generateEnvelopeWallet(),
  other = generateEnvelopeWallet(),
  single = generateEnvelopeWallet(1);
const intent = { type: 'transfer', to: single.address, amount: 1 };
const tx = signTx(owner, 1, intent);
const pass = () => randomBytes(28).toString('hex');

test('0x01/02/03 exact widths, SHA3 commitments, no raw or legacy aliases', () => {
  for (const [w, p, s] of /** @type {const} */ ([
    [single, 1953, 3310],
    [generateEnvelopeWallet(2), 33, 7857],
    [owner, 1985, 11166],
  ]) as const) {
    const raw = decode(w.publicKey),
      signed = w === owner ? tx : signTx(w, 1, intent);
    assert.equal(raw.length, p);
    assert.equal(decode(signed.signature).length, s);
    assert.equal(keyVersion(w.publicKey), w.algorithm);
    assert.equal(decode(signed.signature)[0], w.algorithm);
    assert.equal(verifyTx(signed), true);
    assert.ok(validAddress(w.address));
    const digest = createHash('sha3-256').update('OTH/v1/address\0').update(raw).digest();
    const bits = [...digest].map((n) => n.toString(2).padStart(8, '0')).join('') + '0000';
    const expected = bits
      .match(/.{5}/g)!
      .map((x) => 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'[parseInt(x, 2)])
      .join('');
    assert.equal(w.address.slice(3, -6).toUpperCase(), expected);
    assert.equal(addressFromPublicKey(w.publicKey), w.address);
    assert.throws(() => addressFromPublicKey(w.publicKey + '='));
    for (const malformed of [raw.subarray(0, -1), Buffer.concat([raw, Buffer.of(0)])])
      assert.throws(() => addressFromPublicKey(encode(malformed)));
    for (const kind of ['publicKey', 'signature']) {
      const b = kind === 'signature' ? decode(signed.signature) : raw;
      assert.deepEqual(Buffer.from(packEnvelope(w.algorithm, kind, parseEnvelope(b, kind).parts)), b);
    }
  }
  for (const tag of [0, 5, 48, 255]) {
    const raw = decode(owner.publicKey);
    raw[0] = tag;
    assert.throws(() => addressFromPublicKey(encode(raw)));
    assert.throws(() => generateEnvelopeWallet(tag));
  }
  assert.throws(() => parseEnvelope(Buffer.alloc(0), 'signature'));
  assert.throws(() => packEnvelope(3, 'signature', []));
  assert.equal(keyVersion(treasury.publicKey), 0);
});

test('hybrid requires both components on the same signed intent in serial and parallel paths', async () => {
  const message = signingBytes(tx.from, 1, intent, tx.publicKey);
  const v = new HybridVerifier(decode(tx.publicKey));
  assert.equal(v.verify(message, decode(tx.signature)), true);
  const unrelated = signTx(other, 1, intent);
  for (const index of [1, 3309, 3310, 11165]) {
    const bad = { ...tx, signature: mutate(tx.signature, index) };
    assert.equal(verifyTx(bad), false);
    assert.equal(await v.verifyAsync(message, decode(bad.signature)), false);
    await assert.rejects(authenticatedSigners([tx, bad]));
  }
  const { parts } = parseEnvelope(decode(tx.signature), 'signature');
  const foreign = parseEnvelope(decode(unrelated.signature), 'signature').parts;
  for (const signature of [
    tx.signature + '=',
    tx.signature + ' ',
    encode(decode(tx.signature).subarray(0, -1)),
    encode(packEnvelope(3, 'signature', [foreign[0], parts[1]])),
    encode(packEnvelope(3, 'signature', [parts[0], foreign[1]])),
    encode(packEnvelope(1, 'signature', [parts[0]])),
    encode(packEnvelope(2, 'signature', [parts[1]])),
    mutate(tx.signature, 0),
  ])
    assert.equal(verifyTx({ ...tx, signature }), false);
  const altered = structuredClone(tx);
  assert(typeof altered.action.amount==='number');
    altered.action.amount++;
  assert.equal(verifyTx(altered), false);
  assert.throws(() => signTx({ ...owner, privateKey: other.privateKey }, 1, intent));
  const batch = await signBatch(
    [owner, single, treasury].map((wallet) => ({ wallet, nonce: 1, action: intent })),
  );
  assert.deepEqual(await authenticatedSigners(batch), [owner.address, single.address, treasury.address]);
});

test('browser keys interoperate with OpenSSL and encrypted backup cannot switch suites', async () => {
  for (const tag of [1, 2, 3]) {
    const pw = pass(),
      { vault, wallet } = await createWallet(pw, tag);
    const restored = await unlock(vault, pw);
    assert.equal(addressFromPublicKey(restored.publicKey), vault.address);
    assert.equal(verifyTx(sign(restored, 1, intent)), true);
    await assert.rejects(unlock({ ...vault, format: 'OTH-LOCAL-2-' + (tag === 1 ? 3 : 1) }, pw));
    await assert.rejects(unlock({ ...vault, data: mutate(vault.data, 1) }, pw));
    await assert.rejects(unlock({ ...vault, address: other.address }, pw));
    await assert.rejects(unlock(vault, pass()));
    restored.secretKey.fill(0);
    wallet.secretKey.fill(0);
  }
});

const step = (s: LedgerState, ...txs:import('../backend/records.mjs').Transaction[]) => applyBlock(s, txs, s.height + 1, s.timestamp + 1);
const signAt = (s: {accounts:Record<string,{nonce:number}|undefined>,network?:string}, w: FixtureWallet, a: Action) =>
  signTx(w, (s.accounts[w.address]?.nonce ?? 0) + 1, { ...a, network: s.network });
const send = (s: LedgerState, w: FixtureWallet, a: Action) => step(s, signAt(s, w, a));
const init = createDevGenesis(treasury.address);
const funded = send(init, treasury, { type: 'transfer', to: owner.address, amount: 120 });
test('receive reveals only commitment, first spend is bound to the address and upgrade is sticky', async () => {
  assert.ok(!JSON.stringify(funded).includes(owner.publicKey));
  const first = signAt(funded, owner, intent);
  assert.throws(
    () => step(funded, signAt(funded, { ...single, address: owner.address }, intent)),
    /control/,
  );
  const after = step(funded, first);
  assert.equal(after.accounts[owner.address].requireHybrid, true);
  assert.throws(() => step(after, first), /nonce/);
  const second = signAt(after, owner, intent);
  assert.deepEqual(await applyBlockAsync(funded, [first, second], 2, 2), step(funded, first, second));
  const toSingle = send(after, owner, { type: 'rotate', newKey: single.address });
  assert.throws(
    () => send(toSingle, single, { type: 'acceptRotation', owner: owner.address }),
    /Hybrid replacement/,
  );
  const toHybrid = send(after, owner, { type: 'rotate', newKey: other.address });
  const changed = send(toHybrid, other, { type: 'acceptRotation', owner: owner.address });
  assert.equal(changed.accounts[owner.address].controller, other.address);
  assert.equal(changed.accounts[owner.address].requireHybrid, true);
  assert.throws(() => send(changed, owner, intent), /control/);
  assert.equal(
    send(changed, { ...other, address: owner.address }, intent).accounts[single.address].balance,
    2,
  );
});
test('hybrid authority is required through recovery, grants, and fee sponsorship', () => {
  const guarded = send(funded, owner, {
    type: 'guardians',
    guardians: [single.address, other.address],
    threshold: 2,
  });
  assert.throws(
    () => send(guarded, single, { type: 'recover', owner: owner.address, newKey: treasury.address }),
    /Hybrid guardian/,
  );
  const third = generateEnvelopeWallet();
  const strong = send(guarded, owner, {
    type: 'guardians',
    guardians: [third.address, other.address],
    threshold: 2,
  });
  const recovery = { type: 'recover', owner: owner.address, newKey: single.address };
  const queued = send(send(strong, third, recovery), other, recovery);
  assert.throws(
    () =>
      applyBlock(
        queued,
        [signAt(queued, single, { type: 'claim', owner: owner.address })],
        queued.height + 1,
        queued.timestamp + DAY + 1,
      ),
    /Hybrid replacement/,
  );
  const grant = signAt(guarded, owner, {
    type: 'grant',
    agent: single.address,
    to: other.address,
    amount: 25,
    expiresAt: DAY,
  });
  const authorized = step(guarded, grant);
  assert.throws(
    () => send(authorized, single, { type: 'spend', id: grant.id, amount: 2 }),
    /Hybrid grant/,
  );
  const sponsor = signAt(authorized, owner, {
    type: 'sponsor',
    beneficiary: single.address,
    amount: 1000,
    expiresAt: DAY,
  });
  assert.throws(
    () =>
      send(step(authorized, sponsor), single, {
        type: 'relay',
        id: sponsor.id,
        to: other.address,
        amount: 1,
      }),
    /Hybrid beneficiary/,
  );
});

test('hybrid committee, faucet and payment survive restart. Modified vote halves and downgrades fail', async () => {
  const dir = mkdtempDisposableSync(join(tmpdir(), 'oth-envelopes-'));
  const suite = process.env.OTH_RUST_VALIDATOR===undefined ? 3 : 4;
  const owner = generateEnvelopeWallet(suite);
  const opts = { dir: dir.path, port: 0, password: pass(), hybridValidators: suite };
  let app;
  try {
    if (suite===4) await assert.rejects(start({...opts,dir:join(dir.path,'old'),hybridValidators:true}),/encrypted suite 04 committee/);
    app = await start(opts);
    const rpc = new Orethium(app.url);
    const { keys } = await rpc.request('committee'),
      trusted = committee(keys);
    assert.deepEqual(keys.map(keyVersion), [suite,suite,suite,suite]);
    assert.throws(() => committee([keys[0], keys[1], keys[2], treasury.publicKey]));
    const bad = decode(keys[0]);
    decode(keys[1]).copy(bad, 1, 1, 1953);
    assert.throws(() => committee([encode(bad), ...keys.slice(1)]), /reused/);
    await rpc.request('faucet', { to: owner.address });
    const state = await rpc.state();
    const payment = signAt(state, owner, intent);
    for (const at of [1, 3310])
      await assert.rejects(
        rpc.request('submit', { txs: [{ ...payment, signature: mutate(payment.signature, at) }] }),
      );
    assert.equal((await rpc.status()).height, 1);
    await rpc.request('submit', { txs: [payment] });
    const snap = await rpc.request('snapshot'),
      pin = snap.blocks[0].hash;
    assert.equal(snap.blocks[1].txs[0].publicKey.includes(owner.publicKey), false);
    assert.equal(keyVersion(snap.blocks[1].txs[0].publicKey), suite);
    assert.equal(snap.blocks[2].votes.length, 4);
    verifySnapshot(snap, pin);
    const checkTip=(b:object)=>verifyTip(snap,b,pin,snap.tip);
    assert.deepEqual(checkTip(snap.blocks[2]),{hybrid:true,votes:4,signatures:8});
    assert.throws(()=>checkTip({...snap.blocks[2],height:1}));
    assert.throws(()=>checkTip({...snap.blocks[2],votes:snap.blocks[2].votes.slice(0,2)}));
    assert.throws(()=>checkTip({...snap.blocks[2],votes:Array(3).fill(snap.blocks[2].votes[0])}));
    assert.throws(()=>verifyTip(snap,snap.blocks[2],'0'.repeat(64),snap.tip));
    assert.deepEqual(verifyTip(snap,snap.blocks[0],pin,pin),{hybrid:true,votes:0,signatures:0});
    for (const index of [0, 1, 3310]) {
      const changed = structuredClone(snap.blocks[2]);
      const v = changed.votes[0];
      v.signature = mutate(v.signature, index);
      assert.throws(()=>checkTip(changed));
      assert.throws(() => verifyCertificate(trusted, changed), /Invalid hybrid vote/);
    }
    await app.close();
    app = null;
    await assert.rejects(start({ ...opts, hybridValidators: false }), /different validator suite/);
    app = await start(opts);
    assert.equal((await new Orethium(app.url).status()).tip, snap.tip);
  } finally {
    await app?.close();
    dir.remove();
  }
});
