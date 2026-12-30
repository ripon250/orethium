// Disposable keys, files and statements only. Nothing here is an independent review.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdtempDisposableSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { FAST, envelopeSigner, generateBundle, packEnvelope, parseEnvelope } from '../ledger/envelope.mjs';
import { canonical } from '../network/protocol.mjs';
import { manifest } from '../release-tools/checks.mjs';
import { inventory, verifyRelease, reviewEvidence, reviewRoles } from '../tools/review-evidence.mts';

const hash = (bytes: string | Buffer) => createHash('sha256').update(bytes).digest('hex');
const challenge = () => randomBytes(32).toString('hex');

test('eight detached reviews bind exact files and source without approving a release', () => {
  const tmp = mkdtempDisposableSync(join(process.env.OTH_TEST_TMP || tmpdir(), 'oth-review-'));
  try {
    const file = (name: string) => join(tmp.path, name);
    const write = (name: string, data: string | Buffer) => writeFileSync(file(name), data);
    const json = (name: string, value: unknown) => write(name, JSON.stringify(value));
    const keys = reviewRoles.map(() => generateBundle(FAST));
    const reviewers = reviewRoles.map((role, i) => ({id:'r0' + (i+1), role, publicKey:keys[i].publicKey}));
    const genesis = randomBytes(100), catalog = randomBytes(120);
    write('genesis', genesis);
    write('catalog', catalog);
    const now = Date.now();
    const context = {format:'OTH-REVIEW-1', build:40, challenge:challenge(), issuedAt:now-60000,
      expiresAt:now+600000, proposedGenesisSHA256:hash(genesis), artifactCatalogSHA256:hash(catalog),
      reviewers, manifestSHA256:manifest().sha256};
    const pin = hash(JSON.stringify(context));
    json('context', context);
    const inputs = [file('context'), pin, file('genesis'), file('catalog'), tmp.path];
    const verify = () => reviewEvidence(['verify', ...inputs]);
    const statements = reviewers.map(({id,role}, i) => {
      const report = randomBytes(70000+i);
      write(id+'.report', report);
      const statement = {contextSHA256:pin, id, role, reviewedAt:now, reportSHA256:hash(report),
        disposition:i === 0 ? 'findings' : i === 1 ? 'inconclusive' : 'no-open-findings'};
      json(id+'.json', statement);
      const args = ['prepare', ...inputs, id, file(id+'.bin')];
      const prepared = reviewEvidence(args);
      assert('detachedSignatureRequired' in prepared);
      assert.equal(prepared.detachedSignatureRequired, true);
      assert.throws(() => reviewEvidence(args), /EEXIST/);
      const message = readFileSync(file(id+'.bin'));
      assert.deepEqual(message, Buffer.concat([Buffer.from('OTH/REVIEW-EVIDENCE/1'),Buffer.of(0),Buffer.from(canonical(statement))]));
      const pair = keys[i];
      const signer = envelopeSigner(FAST, pair.publicKey, pair.privateKey);
      if (i === 0) assert.throws(verify);
      write(id+'.sig', signer.sign(message));
      return statement;
    });
    const result = verify();
    assert.deepEqual(result, {verifiedReports:8, suite:4, reports:statements, advisoryOnly:true,
      authorized:false, publicLaunch:false, releaseGateChanged:false, reviewerIndependenceVerified:false});
    const entry = fileURLToPath(new URL('../tools/review-evidence.mts', import.meta.url));
    const cli = execFileSync(process.execPath, [entry, 'verify', ...inputs], {encoding:'utf8', windowsHide:true});
    assert.deepEqual(JSON.parse(cli), result);
    const native=process.env.OTH_NATIVE_EVIDENCE;
    if(native) {
      const check=(args=inputs)=>JSON.parse(execFileSync(native,
        ['review-panel',context.manifestSHA256,...args],
        {encoding:'utf8',windowsHide:true,stdio:['ignore','pipe','pipe']}));
      for(const {id} of context.reviewers){
        const output=file(id+'.native');
        const make=(who:string=id,catalog:string=file('catalog')):string=>execFileSync(native,
          ['prepare-review',context.manifestSHA256,inputs[0],pin,inputs[2],catalog,tmp.path,who,output],
          {encoding:'utf8',windowsHide:true,stdio:['ignore','pipe','pipe']});
        assert.throws(()=>make('../r01'));
        assert.throws(()=>make(id,file('genesis')));
        assert.equal(JSON.parse(make()).detachedSignatureRequired,true);
        assert.deepEqual(readFileSync(output),readFileSync(file(id+'.bin')));
        assert.throws(()=>make());
      }
      const inspected=check();
      assert.deepEqual(inspected.reports,result.reports);
      assert.equal(inspected.verifiedFiles,0);
      assert.equal(inspected.publicLaunch,false);
      assert.deepEqual(inspected.unresolvedRoles,reviewRoles.slice(0,2));
      assert.throws(()=>check([file('context'),challenge(),...inputs.slice(2)]));
      const detached=readFileSync(file('r01.sig'),'utf8');
      for(const offset of [1,3310]) {
        const bytes=Buffer.from(detached,'base64');
        bytes[offset]^=1;
        write('r01.sig',bytes.toString('base64'));
        assert.throws(()=>check());
      }
      write('r01.sig',detached);
      write('r01.json',JSON.stringify({...statements[0],disposition:'no-open-findings'}));
      assert.throws(()=>check());
      json('r01.json',statements[0]);
      const previous={...context,build:26};
      json('context',previous);
      assert.throws(()=>check([file('context'),hash(JSON.stringify(previous)),...inputs.slice(2)]));
      json('context',context);
      assert.deepEqual(check(),inspected);
    }
    assert.throws(() => reviewEvidence(['verify', ...inputs, 'extra']));
    assert.throws(() => reviewEvidence(['prepare', ...inputs, '../r01', file('outside')]), /Unknown reviewer/);
    assert.throws(() => reviewEvidence(['verify', file('context'), challenge(), ...inputs.slice(2)]), /pin/);
    write('catalog', genesis);
    assert.throws(verify, /catalog/);
    write('catalog', catalog);
    write('genesis', catalog);
    assert.throws(verify, /Genesis/);
    write('genesis', genesis);

    const original = readFileSync(file('r01.report'));
    write('r01.report', readFileSync(file('r02.report')));
    assert.throws(verify, /report digest/);
    write('r01.report', original);
    const first = statements[0];
    const secondReport = readFileSync(file('r02.report'));
    const secondSig = readFileSync(file('r02.sig'));
    const duplicate = {...statements[1], reportSHA256:first.reportSHA256};
    json('r02.json', duplicate);
    write('r02.report', original);
    const secondKey = keys[1];
    const secondSigner = envelopeSigner(FAST, secondKey.publicKey, secondKey.privateKey);
    write('r02.sig', secondSigner.sign(Buffer.from('OTH/REVIEW-EVIDENCE/1\0' + canonical(duplicate))));
    assert.throws(verify, /Repeated report digest/);
    json('r02.json', statements[1]);
    write('r02.report', secondReport);
    write('r02.sig', secondSig);
    write('r01.sig', Buffer.alloc(53001));
    assert.throws(verify, /file or size/);
    const firstKey = keys[0];
    const firstSigner = envelopeSigner(FAST, firstKey.publicKey, firstKey.privateKey);
    write('r01.sig', firstSigner.sign(readFileSync(file('r01.bin'))));
    for (const edit of [
      {role:reviewRoles[1]}, {id:reviewers[1].id}, {contextSHA256:challenge()},
      {reportSHA256:undefined}, {reviewedAt:context.issuedAt-1}, {reviewedAt:context.expiresAt},
      {disposition:'approved'}, {extra:true}, {disposition:'no-open-findings'},
    ]) {
      json('r01.json', {...first, ...edit});
      assert.throws(verify);
    }
    write('r01.json', '{"id":"r02","id":"r01"}');
    assert.throws(verify, /unambiguous/);
    json('r01.json', first);
    const signature = readFileSync(file('r01.sig'), 'utf8');
    for (const offset of [1, 3310]) {
      const altered = Buffer.from(signature,'base64');
      altered[offset] ^= 1;
      write('r01.sig', altered.toString('base64'));
      assert.throws(verify, /signature/);
    }
    write('r01.sig', readFileSync(file('r02.sig')));
    assert.throws(verify, /signature/);
    write('r01.sig', signature);

    const changed = (edit: object) => {
      const revised = {...context, ...edit};
      json('context', revised);
      const newPin = hash(JSON.stringify(revised));
      return {newPin, run:() => reviewEvidence(['verify', inputs[0], newPin, ...inputs.slice(2)])};
    };
    for (const edit of [
      {build:22}, {build:23}, {build:25}, {build:28}, {build:29}, {build:30}, {build:31}, {build:32}, {build:33}, {build:34}, {build:35}, {build:36}, {build:37}, {build:38}, {build:39}, {issuedAt:now+90000}, {expiresAt:now-1}, {expiresAt:now+15*86400000},
      {manifestSHA256:challenge()}, {challenge:'0'.repeat(64)}, {challenge:undefined},
      {reviewers:reviewers.slice(1)}, {proposedGenesisSHA256:challenge()}, {artifactCatalogSHA256:challenge()},
    ]) assert.throws(changed(edit).run);
    const different = changed({challenge:challenge()});
    assert.throws(different.run, /context/);
    json('r01.json', {...first, contextSHA256:different.newPin});
    assert.throws(different.run, /signature/);
    json('r01.json', first);
    for (const edit of [{role:first.role}, {id:first.id}, {publicKey:generateBundle(3).publicKey}]) {
      const panel = reviewers.map(row => ({...row}));
      Object.assign(panel[1], edit);
      assert.throws(changed({reviewers:panel}).run, /reviewer/);
    }
    for (const n of [0,1]) {
      const panel = reviewers.map(row => ({...row}));
      const parts = (i: number) => parseEnvelope(Buffer.from(keys[i].publicKey, 'base64'), 'publicKey', FAST).parts;
      const mixed = [...parts(1)];
      mixed[n] = parts(0)[n];
      panel[1].publicKey = Buffer.from(packEnvelope(FAST,'publicKey',mixed)).toString('base64');
      assert.throws(changed({reviewers:panel}).run, /Repeated reviewer key component/);
    }
    json('context', context);
    assert.deepEqual(verify(), result);
  } finally { tmp.remove(); }
});

test('a missing or untrusted build list cannot satisfy offline review',async()=>{
  const temp=mkdtempDisposableSync(join(tmpdir(),'oth-inventory-'));
  try {
    await assert.rejects(inventory(temp.path));
    writeFileSync(join(temp.path,'Orethium-0.11.0-Builds.json'),JSON.stringify({items:[]}));
    await assert.rejects(inventory(temp.path),/Invalid local build manifest/);
    await assert.rejects(verifyRelease([]),/Expected/);
    await assert.rejects(verifyRelease(['context',challenge(),'genesis',temp.path,'reports']),/Invalid local build manifest/);
  }finally{temp.remove()}
});
