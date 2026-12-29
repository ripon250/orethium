import {mkdtempDisposableSync, readFileSync, readdirSync} from 'node:fs';
import {randomBytes} from 'node:crypto';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import assert from 'node:assert/strict';
import {openMesh} from '../network/mesh.mjs';
import {openVault} from '../services/vault.mjs';
import {committee, verifyCertificate, execute, check, canonical, ids} from '../network/protocol.mjs';
import {FAST} from '../ledger/envelope.mjs';
import {applyBlock, checkSupply, createDevGenesis, generateFastWallet, keyVersion, signTx, UNIT} from '../ledger/index.mjs';
import {version, scope, blockers, allocation, validateGenesis, makeTrial, verifyTrial, review, manifest, verifyManifest} from './checks.mjs';

export function fixture() {
  return JSON.parse(readFileSync(new URL('review.json',import.meta.url),'utf8'));
}

export async function restartDrill(hash: string) {
  const temp = mkdtempDisposableSync(join(process.env.OTH_TEST_TMP || tmpdir(),'oth-rehearsal-'));
  let net:Awaited<ReturnType<typeof openMesh>>|undefined, vault;
  try {
    const treasury = generateFastWallet();
    const recipient = generateFastWallet();
    const password = randomBytes(32).toString('hex');
    const dir = join(temp.path,'network');
    const params = {dir,hybridValidators:FAST,genesis:(keys:string[]) => createDevGenesis(treasury.address,keys)};
    vault = openVault(temp.path,password);
    net = await openMesh({...params,vault});
    const initial = net.genesis() as import('../backend/records.mjs').DevState;
    const genesis = validateGenesis(initial);
    const files = readdirSync(dir);
    const encryptedValidators = ids.filter(id => files.includes('validator-' + id + '.oth')).length;
    check(encryptedValidators === 4 && !files.some(f => f.endsWith('.pk8')), 'Expected four sealed validator keys');
    const healthy = () => {
      const current = net!;
      const status = current.status();
      return status.length === 4 && new Set(status.map(v => v.pid)).size === 4 &&
        status.every(v => v.online && v.links.length === 3 && v.height === current.tip().height);
    };
    check(healthy(),'Incomplete initial mesh');
    const tx = signTx(treasury,1,{type:'transfer',network:initial.network,to:recipient.address,amount:UNIT,memo:'Recovery drill'});
    // The fourth validator has to learn about the transfer from a peer.
    await net.stop(4);
    const block = await net.propose([tx]);
    assert.equal(block.votes.length,3);
    await net.stop(3);
    await assert.rejects(net.propose([]), /quorum/i);
    const quorumLossBlocked = net.tip().hash === block.hash && net.status().filter(v => v.online).length === 2;
    await net.start(3);
    await net.propose([]);
    await net.start(4);
    const caughtUp = healthy() && net.status().find(v => v.id === 4)!.traffic.pulled === 2;
    const before = net.state();
    const tip = net.tip();
    await net.close();
    net = undefined;
    vault.close();
    vault = openVault(temp.path,password);
    check(vault.existing, 'Expected to reopen the original vault');
    net = await openMesh({...params,vault});
    const restartVerified = healthy() && net.tip().hash === tip.hash && canonical(net.state()) === canonical(before);
    assert.deepEqual(net.publicKeys(),initial.validatorKeys);
    const keys = committee(net.publicKeys());
    let replay = initial;
    const chain = net.blocks();
    assert.equal(chain.length,3);
    assert.deepEqual(chain[1].txs,[tx]);
    assert.deepEqual(chain[2].txs,[]);
    const transferSuite = keyVersion(chain[1].txs[0].publicKey);
    check(transferSuite === FAST, 'Expected suite 04 transfer');
    let voteSignaturesVerified = 0;
    for (const b of chain.slice(1)) {
      verifyCertificate(keys,b);
      voteSignaturesVerified += 2*b.votes.length;
      replay = execute(chain[b.height-1],replay,b,applyBlock);
    }
    checkSupply(replay);
    assert.deepEqual(replay,before);
    const transferPreserved = replay.accounts[recipient.address].balance === UNIT &&
      replay.accounts[treasury.address].nonce === 1 &&
      replay.accounts[treasury.address].balance === initial.accounts[treasury.address].balance - UNIT;
    check(quorumLossBlocked && caughtUp && restartVerified && transferPreserved, 'Recovery checks failed');
    const height = tip.height;
    const trial = makeTrial(initial.network,hash,height);
    const approvals = verifyTrial(trial,trial.context);
    assert.deepEqual(net.state(),before);
    return {genesis, approvals, recovery:{restartVerified,quorumLossBlocked,caughtUp,transferPreserved,height,
      validatorSuite:FAST, encryptedValidators, transferSuite, voteSignaturesVerified,
      certificatesVerified:chain.length-1,validators:net.status().length}};
  } finally {
    try { await net?.close(); } finally { vault?.close(); temp.remove(); }
  }
}

// Report checks concern the supplied local run. This is deliberately incapable
// of changing the public launch decision, even if given a fabricated report.
type TrialReport = Partial<Awaited<ReturnType<typeof restartDrill>>> & {
  version?:string,scope?:string,localPassed?:boolean,capturedAt?:string,publicLaunch?:boolean,
  blockers?:readonly string[],manifest?:ReturnType<typeof verifyManifest>,review?:ReturnType<typeof review>
};
export function gate(report:TrialReport) {
  const failures: string[] = [];
  const requireCheck = (ok: boolean, reason: string) => { if (!ok) failures.push(reason); };
  const {genesis,manifest:m,approvals:a,recovery:r,review:q} = report ?? {};
  requireCheck(report?.localPassed === true && typeof report.capturedAt === 'string' &&
    Number.isFinite(Date.parse(report.capturedAt)), 'Completed local run');
  requireCheck(report?.version === version && report.scope === scope && report.publicLaunch === false &&
    canonical(report.blockers ?? []) === canonical(blockers), 'Release scope');
  const current = manifest();
  requireCheck(m?.sha256 === current.sha256 && m.files === current.records.length && m.reproducible === true,'Source digest');
  requireCheck(canonical(genesis ?? {}) === canonical(allocation),'Genesis allocation');
  requireCheck(a?.reviewerSuite === FAST && a.signaturesVerified === 14 &&
    a.quorum === 3 && a.reviewers === 4 && a.upgradeVotes === 4 &&
    a.grantVotes === 3 && a.grantOTH === 250 && a.paidOTH === 0,'Advisory quorum');
  requireCheck(q?.criticalOpen === 0 && q.highOpen === 0 && canonical(q) === canonical(review(fixture())),'Review backlog');
  requireCheck(r?.validatorSuite === FAST && r.transferSuite === FAST &&
    r.encryptedValidators === 4 && r.voteSignaturesVerified === 12 &&
    r.restartVerified === true && r.quorumLossBlocked === true && r.caughtUp === true &&
    r.transferPreserved === true && r.height === 2 && r.certificatesVerified === 2 && r.validators === 4,'Recovery drill');
  return {localPassed:failures.length === 0, failures, publicLaunch:false, blockers};
}

export async function rehearse() {
  const snapshot = manifest();
  const checks = await restartDrill(snapshot.sha256);
  const result = {version, scope, capturedAt:new Date().toISOString(), publicLaunch:false,
    manifest:verifyManifest(snapshot), ...checks, review:review(fixture()), blockers};
  const decision = gate({...result,localPassed:true});
  check(decision.localPassed,'Readiness checks failed for ' + decision.failures.join(', '));
  return {...result,localPassed:true};
}
