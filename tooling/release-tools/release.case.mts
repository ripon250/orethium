import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempDisposableSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {createHash} from 'node:crypto';
import {createDevGenesis, generateWallet, generateEnvelopeWallet, keyVersion} from '../ledger/index.mjs';
import {FAST, HYBRID, signatureSize} from '../ledger/envelope.mjs';
import {manifest, verifyManifest, verifyArtifacts, allocation, validateGenesis, testGenesis, inspectGenesis, review,
  makeTrial, verifyTrial, verifyBallot} from './checks.mjs';
import {fixture, gate, rehearse} from './rehearse.mjs';

test('release checksums reject content drift, duplicate names and path components', async () => {
  const temp = mkdtempDisposableSync(join(process.env.OTH_TEST_TMP || tmpdir(),'oth-artifacts-'));
  try {
    const name = 'Orethium-Fixture.txt';
    const file = join(temp.path,name);
    const list = join(temp.path,'checksums.txt');
    const hash = createHash('sha256').update('fixture').digest('hex');
    const line = hash + '  ' + name + '\r\n';
    writeFileSync(file,'fixture');
    writeFileSync(list,line);
    assert.equal((await verifyArtifacts(list)).files,1);
    writeFileSync(file,'drift');
    await assert.rejects(verifyArtifacts(list),/mismatch/);
    writeFileSync(file,'fixture');
    writeFileSync(list,line+line);
    await assert.rejects(verifyArtifacts(list),/duplicate/);
    writeFileSync(list,hash + '  ../' + name);
    await assert.rejects(verifyArtifacts(list),/Invalid/);
  } finally { temp.remove(); }
});

test('source records are ordered, scoped and checked against local files', () => {
  const m = manifest();
  assert.deepEqual(m,manifest(true));
  assert.equal(verifyManifest(m).files,m.records.length);
  assert.equal(new Set(m.records.map(r => r.path)).size,m.records.length);
  const paths = m.records.map(r => r.path);
  for (const path of ['.github/workflows/codeql.yml','.github/workflows/local.yml',
    'rust/src/grouping.rs',
    'rust/src/field.rs',
    'rust/src/qualification.rs',
    'wallets/ios/verify-release.py',
    'rust/src/reviews.rs',
    'rust/src/distribution.rs',
    'rust/src/cold.rs',
    'rust/src/monitor.rs',
    'rust/src/trial.rs',
    'docs/BUILD-32.md',
    'docs/JOURNAL-32.md',
    'docs/OPERATORS-32.md',
    'rust/src/shared_history.rs',
    'rust/src/watch.rs',
    'rust/src/frame_delta.rs',
    'rust/src/payqueue.rs',
    'rust/src/operations.rs',
    'rust/src/frame_runs.rs',
    'tools/performance-gate.py',
    'tools/release-verify.py',
    'deployment/linux/README.md',
    'deployment/linux/run-role',
    'deployment/linux/oth.service.in',
    '.github/PULL_REQUEST_TEMPLATE.md',
    '.github/ISSUE_TEMPLATE/bug_report.md',
    '.github/ISSUE_TEMPLATE/feature_request.md',
    '.github/dependabot.yml',
    'network/linux.sha256',
    'CHANGELOG.md',
    'ROADMAP.md',
    '.github/workflows/cross-host.yml',
    'tools/cross-host.py',
    'tools/verify-operator.py',
    'docs/BUILD-40.md',
    'docs/BUILD-39.md',
    'docs/OPERATORS-40.md',
    'docs/OPERATORS-39.md',
    'docs/JOURNAL-40.md',
    'docs/JOURNAL-39.md',
    'docs/COMPATIBILITY-40.md',
    'docs/COMPATIBILITY-39.md',
    'rust/src/web_bridge.rs',
    'tools/verify-bridge.py',
    'privacy/Cargo.toml',
    'privacy/Cargo.lock',
    'privacy/provider.mjs',
    'privacy/provider.test.mjs',
    'privacy/src/air.rs',
    'privacy/src/main.rs',
    'docs/BUILD-38.md',
    'docs/OPERATORS-38.md',
    'docs/JOURNAL-38.md',
    'docs/COMPATIBILITY-38.md',
    'docs/BUILD-37.md',
    'docs/OPERATORS-37.md',
    'docs/JOURNAL-37.md',
    'docs/COMPATIBILITY-37.md',
    '.github/workflows/release-verify.yml',
    'docs/BUILD-36.md',
    'docs/OPERATORS-36.md',
    'docs/JOURNAL-36.md',
    'docs/BUILD-35.md',
    'docs/OPERATORS-35.md',
    'docs/JOURNAL-35.md',
    'docs/BUILD-34.md',
    'docs/OPERATORS-34.md',
    'docs/JOURNAL-34.md',
    'docs/BUILD-33.md',
    'docs/JOURNAL-33.md',
    'docs/OPERATORS-33.md',
    'rust/src/devnet.rs',
    'docs/BUILD-31.md',
    'docs/BUILD-30.md',
    'docs/BUILD-29.md',
    'docs/OPERATORS-31.md',
    'docs/OPERATORS-30.md',
    'docs/OPERATORS-29.md',
    'docs/JOURNAL-31.md',
    'docs/JOURNAL-30.md',
    'docs/JOURNAL-29.md',
    'docs/BUILD-28.md',
    'docs/OPERATORS-28.md',
    'docs/JOURNAL-28.md',
    'tools/operator-trial.mts',
    'test/operator-trial.test.mts',
    'rust/proof-check.mjs', 'rust/src/proof_queue.rs', 'rust/src/assurance.rs', 'rust/src/review-files.txt',
    'docs/BUILD-27.md',
    'docs/BUILD-26.md',
    'docs/BUILD-25.md',
    'docs/ARCHIVE-25.md',
    'rust/src/archive.rs', 'rust/src/archive_transport.rs', 'rust/src/exercise_log.rs',
    'rust/src/settlements.rs',
    'rust/src/site.css',
    'rust/src/site.html',
    'rust/src/site.rs',
    'rust/src/site-downloads.json',
    'rust/src/site-openapi.json',
    'rust/src/web_auth.rs',
    'rust/src/web_community.rs',
    'rust/src/web_explorer.rs',
    'rust/src/web_services.rs',
    'rust/src/web_market_archive.rs',
    'rust/src/web_state.rs',
    'rust/src/web_write.rs',
    'web/assets/gems.png',
    'web/assets/horizon.png',
    'web/assets/mark.svg',
    'web/assets/oth.png',
    'web/assets/regions.png',
    'web/assets/studio.png',
    'web/fonts/plex-400.woff2',
    'web/fonts/plex-500.woff2',
    'web/fonts/plex-600.woff2',
    'web/fonts/plex-700.woff2',
    'rust/src/storage.rs',
    'rust/src/verify_workers.rs',
    'tooling/tools/build-space.mts',
    'tools/build-space.mjs',
    'tools/handoff-check.mts',
    'tools/site-check.mts',
    'typescript/web/native-site.ts',
    'web/native-site.js',
    'docs/BUILD-24.md',
    'Start-Rust.ps1',
    'test/storage.test.mts',
    'rust/src/mesh.rs','rust/src/journal.rs','rust/src/vault.rs','rust/src/node.rs',
    'rust/src/http.rs','rust/src/gpu.rs','rust/src/wallet.rs','rust/mobile/bridge.rs',
    'rust/node-interop.mjs','docs/BUILD-17.md',
    'companion/release-apk.ps1','tools/review-evidence.mts','tools/gateway-check.mts','tooling/tools/native-rate.mts',
    'tools/devnet.mts','tools/lab-ports.mts','network/runtime.mts','rust/src/query.rs','rust/src/frames.rs','rust/src/recovery.rs',
    'rust/operator-interop.mjs','rust/src/checkpoint.rs','typescript/sdk/index.mts','tools/typescript.mjs',
    'tools/backend.mts','backend/ledger/signatures.mts','backend/network/native.mts','rust/src/reader.rs',
    'backend/records.mts','tools/field-evidence.mts','docs/BUILD-19.md','docs/BUILD-20.md','docs/BUILD-21.md','docs/BUILD-22.md','docs/BUILD-23.md','rust/src/recent.rs','rust/src/views.rs',
    'network/native.mjs','rust/src/execution.rs','rust/src/validator.rs','rust/src/miner.rs',
    'rust/src/rpc.rs','services/native-rpc.mjs','sdk/native.ts',
    'sdk/index.mjs','services/gateway.mjs','web/app.js','web/operations.js',
    'web/payments.js','network/server-ceremony.mjs','services/performance.mjs','tools/performance.mjs']) {
    assert.ok(paths.includes(path),path);
  }
  assert.ok(!paths.some(path => path.startsWith('evidence/') || path === 'web/results.js' ||
    path.split('/').some(dir => ['.oth-scratch','target','node_modules'].includes(dir)) || path.endsWith('.poolstate')));
  m.records[0].bytes++;
  assert.throws(() => verifyManifest(m),/mismatch/);
  m.records[0].path = '../unlisted';
  assert.throws(() => verifyManifest(m),/mismatch/);
});

test('genesis pins total supply, allocations, validator order and network', () => {
  const state = testGenesis();
  assert.deepEqual(validateGenesis(state),allocation);
  const envelope = {keys:state.validatorKeys,genesis:state};
  const verified = inspectGenesis(envelope);
  assert.equal(verified.validatorSuite,FAST);
  const standalone = {...envelope,pin:'a'.repeat(64),validatorSuite:FAST};
  assert.deepEqual(inspectGenesis(standalone),verified);
  assert.deepEqual(inspectGenesis({...standalone,generation:0}),verified);
  for (const generation of [1,-0,'0',null]) {
    assert.throws(() => inspectGenesis({...standalone,generation}),/generation-zero/);
  }
  assert.throws(() => inspectGenesis({...standalone,validatorSuite:HYBRID}),/header/);
  assert.throws(() => inspectGenesis({...standalone,pin:'bad'}),/header/);
  const operator = {treasury:state.treasury,publicKeys:state.validatorKeys,network:state.network,hash:verified.genesisHash};
  assert.deepEqual(inspectGenesis(operator),verified);
  assert.throws(() => inspectGenesis({...envelope,keys:[...envelope.keys].reverse()}),/mismatch/);
  assert.throws(() => inspectGenesis({...operator,hash:'0'.repeat(64)}),/mismatch/);
  const altered = structuredClone(state);
  altered.accounts[altered.treasury].balance++;
  altered.economy.reserve--;
  assert.throws(() => validateGenesis(altered),/differs/);
  assert.throws(() => validateGenesis({...state,supply:state.supply+1}),/differs/);
  assert.throws(() => validateGenesis({...state,network:'0'.repeat(64)}),/differs/);
  assert.throws(() => validateGenesis({...state,validatorKeys:[...state.validatorKeys].reverse()}),/differs/);
});

test('release checks reject legacy and suite 03 committees and advisory panels', () => {
  const genesis = testGenesis();
  const trial = makeTrial(genesis.network,manifest().sha256,2);
  for (const generate of [generateWallet,() => generateEnvelopeWallet(HYBRID)]) {
    const roster = Array.from({length:4}, () => generate().publicKey);
    const state = createDevGenesis(genesis.treasury,roster);
    assert.throws(() => validateGenesis(state),/suite 04/);
    assert.throws(() => verifyBallot(trial.grant,{...trial.context,roster}),/suite 04/);
    const mixed = [...trial.context.roster.slice(0,3),roster[3]];
    assert.throws(() => verifyBallot(trial.grant,{...trial.context,roster:mixed}),/suite/);
  }
});

test('every advisory approval requires a canonical suite 04 envelope and both valid signatures', () => {
  const {context,grant} = makeTrial(testGenesis().network,manifest().sha256,2);
  assert.ok(context.roster.every(key => keyVersion(key) === FAST));
  assert.equal(grant.proposal.suite,FAST);
  const signature = Buffer.from(grant.votes[0].signature,'base64');
  assert.equal(signature.length,signatureSize(FAST));
  const reject = (signature: string) => {
    const votes = [{...grant.votes[0],signature}, ...grant.votes.slice(1)];
    assert.throws(() => verifyBallot({...grant,votes},context),/signature/);
  };
  for (const offset of [0,1,3310]) {
    const changed = Buffer.from(signature);
    changed[offset] ^= 1;
    reject(changed.toString('base64'));
  }
  reject(signature.subarray(1,3310).toString('base64'));
  reject(signature.subarray(3310).toString('base64'));
  reject(signature.toString('base64').trimEnd() + '\n');
  reject(signature.toString('base64').replace(/=+$/,''));
  assert.throws(() => verifyBallot({...grant,proposal:{...grant.proposal,suite:HYBRID}},context),/Wrong/);
});

test('advisory signatures bind terms, panel, network, source and validity window', () => {
  const trial = makeTrial(testGenesis().network,manifest().sha256,2);
  const {context,grant,upgrade} = trial;
  assert.equal(verifyTrial(trial,context).grantVotes,3);
  const verify = (changes:object) => verifyBallot({...grant, ...changes},context);
  assert.throws(() => verify({votes:grant.votes.slice(1)}),/quorum/);
  assert.throws(() => verify({votes:[...grant.votes, grant.votes[0]]}),/duplicate/);
  assert.throws(() => verify({votes:upgrade.votes}),/signature/);
  assert.throws(() => verify({proposal:{...grant.proposal,amountOTH:251}}),/signature/);
  assert.throws(() => verify({proposal:{...grant.proposal,amountOTH:1001}}),/terms/);
  assert.throws(() => verifyBallot(grant,{...context,height:12}),/Expired/);
  assert.throws(() => verifyBallot(grant,{...context,network:'0'.repeat(64)}),/Wrong/);
  assert.throws(() => verifyBallot(grant,{...context,manifestSHA256:'0'.repeat(64)}),/Wrong/);
  assert.throws(() => verifyBallot(grant,{...context,roster:[...context.roster].reverse()}),/Wrong/);
  assert.throws(() => verifyTrial({...trial,upgrade:grant},context),/Require/);
});

test('failed retest requires another patch, distinct roles and evidence', () => {
  const events = fixture();
  assert.equal(review(events).pending,1);
  const fix = events[2];
  const retest = events[3];
  assert.throws(() => review([...events.slice(0,3),{...retest,by:fix.by}]),/independent/);
  assert.throws(() => review([...events.slice(0,2),{...fix,by:events[0].by}]),/conflict/);
  const failed = [...events.slice(0,3),{...retest,op:'fail'}];
  assert.equal(review(failed).criticalOpen,1);
  assert.throws(() => review([...failed,fix]),/patch/);
  assert.throws(() => review([...failed,retest]),/independent/);
  assert.throws(() => review([...events,{op:'pay',amount:1}]),/Unknown/);
  const corrected = [...failed,{...fix,patch:'1'.repeat(64)}];
  assert.throws(() => review([...corrected,retest]),/independent/);
  assert.equal(review([...corrected,{...retest,test:'2'.repeat(64)}]).bountyPaidOTH,0);
});

test('disposable validator recovery, replay, local gates and unconditional public denial', async () => {
  const result = await rehearse();
  assert.equal(gate(result).localPassed,true);
  assert.equal(result.approvals.signaturesVerified,14);
  assert.equal(result.approvals.reviewerSuite,FAST);
  assert.equal(result.recovery.voteSignaturesVerified,12);
  assert.equal(result.recovery.encryptedValidators,4);
  assert.equal(result.recovery.validatorSuite,FAST);
  assert.equal(result.recovery.transferSuite,FAST);
  for (const field of ['reviewerSuite','signaturesVerified']) {
    assert.deepEqual(gate({...result,approvals:{...result.approvals,[field]:3}}).failures,['Advisory quorum']);
  }
  for (const field of ['validatorSuite','transferSuite','encryptedValidators','voteSignaturesVerified']) {
    assert.deepEqual(gate({...result,recovery:{...result.recovery,[field]:3}}).failures,['Recovery drill']);
  }
  assert.equal(gate({...result,localPassed:false}).localPassed,false);
  assert.equal(gate(result).publicLaunch,false);
  assert.equal(gate({...result,publicLaunch:true,blockers:[]}).publicLaunch,false);
  assert.equal(gate({}).localPassed,false);
  for (const field of ['approvals','recovery','manifest','genesis','review']) {
    assert.equal(gate({...result,[field]:null}).localPassed,false);
  }
  result.recovery.transferPreserved = false;
  assert.deepEqual(gate(result).failures,['Recovery drill']);
});
