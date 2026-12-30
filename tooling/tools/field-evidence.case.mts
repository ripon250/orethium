// Disposable one-process fixtures exercise the detached-signature protocol.
// They are never published as observations of real people or hardware.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdtempDisposableSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { FAST, envelopeSigner, generateBundle } from '../ledger/envelope.mjs';
import { generateFastWallet, signTx } from '../ledger/signatures.mjs';
import { buildBlock, voteBytes } from '../network/protocol.mjs';
import { manifest } from '../release-tools/checks.mjs';
import { fieldEvidence } from './field-evidence.mts';

test('field reports bind separate Suite 04 reviewers, trial certificate, challenge, artifacts and source', () => {
  const temp = mkdtempDisposableSync(join(process.env.OTH_TEST_TMP || tmpdir(), 'oth-field-'));
  try {
    const file = (name: string) => join(temp.path, name);
    const json = (name: string, data:unknown) => writeFileSync(file(name), JSON.stringify(data));
    const key = () => generateBundle(FAST);
    const signer = (pair:ReturnType<typeof key>) => envelopeSigner(FAST, pair.publicKey, pair.privateKey);
    const network = randomBytes(32).toString('hex');
    const peers = Array.from({length:4}, key);
    const testers = Array.from({length:3}, key);
    const owner = generateFastWallet();
    const tx = signTx(owner, 1, {type:'transfer', network, to:generateFastWallet().address, amount:1, memo:'Trial'});
    assert('id' in tx && typeof tx.id==='string');
    const parent = {height:4, hash:randomBytes(32).toString('hex'), timestamp:Date.now()-1000};
    const {block:body} = buildBlock(parent, {}, [tx], Date.now(), (state:object) => state);
    const votes = peers.slice(0,3).map((pair,i) => ({id:i+1,
      signature:signer(pair).sign(voteBytes(i+1,body.hash))}));
    const block = {...body,votes};
    const artifact = randomBytes(140000);
    const artifactSHA256 = createHash('sha256').update(artifact).digest('hex');
    const context = {format:'OTH-FIELD-1',build:40,manifestSHA256:manifest().sha256,
      challenge:randomBytes(32).toString('hex'),expiresAt:Date.now()+600000,
      network, prevHash:parent.hash, height:5, transaction:tx.id, committee:peers.map(pair=>pair.publicKey),
      reviewers:testers.map(({publicKey},i)=>({id:'r0'+i,role:i===2?'android':'host',publicKey,artifactSHA256}))};
    json('context',context);
    json('block',block);
    writeFileSync(file('artifact'),artifact);
    const verify = ['verify',file('context'),file('block'),temp.path];
    for (const [i,pair] of testers.entries()) {
      const id = 'r0'+i;
      const tests = i===2 ? ['physicalDevice','coldLaunch','review','cancel','tamperRejected','signedPayment']
        : ['isolatedHost','outage','quorumProgress','rejoined','matchingTip'];
      json(id+'.json',{id,blockHash:body.hash,tests});
      const args = ['prepare',file('context'),file('block'),file(id+'.json'),file('artifact'),file(id+'.bin')];
      assert.equal(fieldEvidence(args).detachedSignatureRequired,true);
      assert.throws(()=>fieldEvidence(args),/EEXIST/);
      assert.throws(()=>fieldEvidence(verify));
      const bytes = readFileSync(file(id+'.bin'));
      assert(bytes.subarray(0,21).equals(Buffer.from('OTH/FIELD-EVIDENCE/1\0')));
      writeFileSync(file(id+'.sig'),signer(pair).sign(bytes));
    }
    const result = fieldEvidence(verify);
    assert.deepEqual(result,{verifiedReports:3,hostReports:2,deviceReports:1,suite:4,
      publicLaunch:false,physicalIndependenceVerified:false,releaseGateChanged:false});
    const entry = fileURLToPath(new URL('./field-evidence.mts',import.meta.url));
    const cli = execFileSync(process.execPath,[entry,...verify],{encoding:'utf8',windowsHide:true});
    assert.deepEqual(JSON.parse(cli),result);
    // Reuse the exact signed fixtures for the standalone Rust verifier.
    // The caller supplies an independent file pin, separate from the source pin.
    const executable = process.env.OTH_NATIVE_EVIDENCE;
    const pin = () => createHash('sha256').update(readFileSync(file('context'))).digest('hex');
    const originalPin = pin();
    function native(contextPin=originalPin, source=context.manifestSHA256):unknown {
      assert(executable);
      return JSON.parse(execFileSync(executable,[
        'field',source,file('context'),contextPin,file('block'),temp.path,
      ],{encoding:'utf8',windowsHide:true,stdio:'pipe'}));
    }
    if (executable) {
      for(const {id} of context.reviewers){
        const output=file(id+'.native');
        const make=(artifact:string='artifact',who:string=id):string=>execFileSync(executable,
          ['prepare-field',context.manifestSHA256,file('context'),originalPin,file('block'),temp.path,who,file(artifact),output],
          {encoding:'utf8',windowsHide:true,stdio:['ignore','pipe','pipe']});
        assert.throws(()=>make('block'));
        assert.throws(()=>make('artifact','../r00'));
        assert.equal(JSON.parse(make()).authorized,false);
        assert.deepEqual(readFileSync(output),readFileSync(file(id+'.bin')));
        assert.throws(()=>make());
      }
      assert.deepEqual(native(),result);
      assert.throws(()=>native(network));
      assert.throws(()=>native(originalPin,network));
    }
    const sig = Buffer.from(readFileSync(file('r02.sig'),'utf8'),'base64');
    for (const index of [1,3310]) {
      const changed = Buffer.from(sig);
      changed[index] ^= 1;
      writeFileSync(file('r02.sig'),changed.toString('base64'));
      assert.throws(()=>fieldEvidence(verify),/attestation/);
      if (executable) assert.throws(()=>native());
    }
    writeFileSync(file('r02.sig'),sig.toString('base64'));
    const reviewers = context.reviewers.map(row=>({...row}));
    reviewers[1].publicKey = reviewers[0].publicKey;
    for (const edit of [
      {reviewers}, {build:22}, {build:23}, {build:25}, {build:30}, {build:31}, {build:32}, {build:33}, {build:34}, {build:35}, {build:36}, {build:37}, {build:38}, {build:39}, {expiresAt:Date.now()-1}, {challenge:randomBytes(32).toString('hex')},
      {manifestSHA256:network}, {prevHash:network}, {network:parent.hash},
      {committee:[...context.committee.slice(0,3),generateBundle(3).publicKey]},
    ]) {
      json('context',{...context,...edit});
      assert.throws(()=>fieldEvidence(verify));
      if (executable) assert.throws(()=>native(pin()));
    }
    json('context',context);
    json('block',{...block,votes:votes.slice(0,2)});
    assert.throws(()=>fieldEvidence(verify),/quorum/);
    if (executable) assert.throws(()=>native());
    json('block',{...block,txs:[{...tx,nonce:2}]});
    assert.throws(()=>fieldEvidence(verify),/certificate/);
    if (executable) assert.throws(()=>native());
    json('block',block);
    writeFileSync(file('artifact'),randomBytes(1024));
    assert.throws(()=>fieldEvidence(['prepare',file('context'),file('block'),file('r02.json'),
      file('artifact'),file('other.bin')]),/Artifact pin mismatch/);
    json('r02.json',{id:'r02',blockHash:body.hash,tests:['emulator']});
    assert.throws(()=>fieldEvidence(verify),/observations/);
    if (executable) assert.throws(()=>native());
    writeFileSync(file('r02.json'),'{"id":"r01","id":"r02"}');
    assert.throws(()=>fieldEvidence(verify),/unambiguous/);
    if (executable) assert.throws(()=>native());
  } finally { temp.remove(); }
});
