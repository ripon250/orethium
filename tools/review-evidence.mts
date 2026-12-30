// Local inspection only. Every role is independent of the release gate.
// A signature demonstrates control of the signing keys. It cannot establish
// that a finding is correct or that two signers are independent people.
import { createHash } from 'node:crypto';
import { lstatSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { FAST, HybridVerifier, parseEnvelope } from '../ledger/envelope.mjs';
import { canonical, verifyValidator } from '../network/protocol.mjs';
import { manifestName,readCatalog,verifiedFile,MINER_SHA256 } from '../services/downloads.mjs';
import { manifest } from '../release-tools/checks.mjs';
import { document, read } from './field-evidence.mts';

export const reviewRoles = Object.freeze([
  'protocol-consensus', 'cryptography', 'economics', 'public-operations',
  'governance', 'hardware-custody', 'mobile-release', 'public-testnet',
] as const);
type Role = typeof reviewRoles[number];
type Reviewer = { id: string; role: Role; key: HybridVerifier };
const maxWindow = 14 * 86400000;
const maxContext = 64 * 1024;
const maxAttachment = 16 * 1024 * 1024;
const digest = (value: unknown): value is string =>
  typeof value === 'string' && /^[0-9a-f]{64}$/.test(value) && value !== '0'.repeat(64);
const time = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
function check(ok: unknown, message: string): asserts ok {
  if (!ok) throw Error(message);
}
function fields(value: unknown, names: string): asserts value is Record<string, unknown> {
  check(value && typeof value === 'object' && Object.getPrototypeOf(value) === Object.prototype
    && canonical(Object.keys(value).sort()) === canonical(names.split(' ').sort()),
  'Missing or unexpected review fields');
}

function round(file: string, pin: string, genesis: string, catalog: string) {
  // Compare the exact file digest and the independently parsed bytes. This
  // excludes duplicate keys, whitespace changes and file replacement races.
  check(digest(pin) && read(file, maxContext, true) === pin, 'Untrusted context pin');
  const context = document(file, maxContext);
  check(createHash('sha256').update(JSON.stringify(context)).digest('hex') === pin, 'Context bytes changed');
  fields(context, 'format build manifestSHA256 challenge issuedAt expiresAt proposedGenesisSHA256 artifactCatalogSHA256 reviewers');
  const {issuedAt, expiresAt, reviewers} = context;
  const now = Date.now();
  check(context.format === 'OTH-REVIEW-1' && context.build === 40 && digest(context.challenge)
    && time(issuedAt) && time(expiresAt) && issuedAt <= now && now < expiresAt
    && expiresAt - issuedAt <= maxWindow, 'Invalid review context or expiry');
  check(context.manifestSHA256 === manifest().sha256, 'Source manifest mismatch');
  check(digest(context.proposedGenesisSHA256) && digest(context.artifactCatalogSHA256)
    && context.proposedGenesisSHA256 !== context.artifactCatalogSHA256
    && read(genesis, maxAttachment, true) === context.proposedGenesisSHA256
    && read(catalog, maxAttachment, true) === context.artifactCatalogSHA256, 'Genesis or catalog mismatch');
  check(Array.isArray(reviewers) && reviewers.length === reviewRoles.length, 'Incomplete review panel');
  const panel = new Map<string, Reviewer>();
  const remaining = new Set<string>(reviewRoles);
  const components = new Set<string>();
  for (const row of reviewers) {
    fields(row, 'id role publicKey');
    const {id, role, publicKey} = row;
    const assigned = reviewRoles.find(name => name === role);
    check(typeof id === 'string' && /^r[0-9]{2}$/.test(id) && !panel.has(id)
      && assigned && remaining.delete(assigned), 'Invalid or repeated reviewer ID or role');
    check(typeof publicKey === 'string' && publicKey.length === 2668, 'Expected Suite 04 reviewer key');
    const raw = Buffer.from(publicKey, 'base64');
    check(raw.toString('base64') === publicKey, 'Invalid reviewer key encoding');
    for (const component of parseEnvelope(raw, 'publicKey', FAST).parts) {
      const bytes = Buffer.from(component).toString('base64');
      check(!components.has(bytes), 'Repeated reviewer key component');
      components.add(bytes);
    }
    panel.set(id, {id, role:assigned, key:new HybridVerifier(raw)});
  }
  return {panel, issuedAt, expiresAt};
}

export function reviewEvidence(args: string[]) {
  const [command, file, pin, genesis, catalog, directory, selected, output] = args;
  check((command === 'prepare' && args.length === 8) || (command === 'verify' && args.length === 6),
    'Expected prepare CONTEXT PIN GENESIS CATALOG DIRECTORY ID OUTPUT or verify CONTEXT PIN GENESIS CATALOG DIRECTORY');
  const {panel, issuedAt, expiresAt} = round(file, pin, genesis, catalog);
  check(lstatSync(directory).isDirectory(), 'Expected a regular review directory');

  // File names come only from a validated, pinned reviewer ID. The report
  // itself is streamed as opaque bytes. It is never executed or rendered.
  function inspect(reviewer: Reviewer) {
    const {id, role} = reviewer;
    const row = document(join(directory, id + '.json'), 2048);
    fields(row, 'contextSHA256 id role reviewedAt disposition reportSHA256');
    const {reviewedAt, disposition, reportSHA256} = row;
    check(row.contextSHA256 === pin && row.id === id && row.role === role
      && time(reviewedAt) && issuedAt <= reviewedAt && reviewedAt <= Date.now() && reviewedAt < expiresAt
      && (disposition === 'findings' || disposition === 'inconclusive' || disposition === 'no-open-findings'),
    'Mismatched review context, role, time or disposition');
    check(digest(reportSHA256) && read(join(directory, id + '.report'), maxAttachment, true) === reportSHA256,
      'Review report digest mismatch');
    const summary = {contextSHA256:pin, id, role, reviewedAt, disposition, reportSHA256};
    // Build 30 follows the documented one-byte domain separator. Recreate
    // statements from the current pinned context, never accept both forms.
    const bytes = Buffer.from('OTH/REVIEW-EVIDENCE/1\0' + canonical(summary));
    return {summary, bytes};
  }

  const limits = {advisoryOnly:true, authorized:false, publicLaunch:false,
    releaseGateChanged:false, reviewerIndependenceVerified:false};
  if (command === 'prepare') {
    const reviewer = panel.get(selected);
    check(reviewer, 'Unknown reviewer');
    const {summary, bytes} = inspect(reviewer);
    check(Date.now() < expiresAt, 'Review expired during preparation');
    writeFileSync(output, bytes, {flag:'wx', mode:0o600});
    return {...limits, summary, detachedSignatureRequired:true};
  }
  const reports: ReturnType<typeof inspect>['summary'][] = [];
  const seen = new Set<string>();
  for (const reviewer of panel.values()) {
    const {summary, bytes} = inspect(reviewer);
    check(!seen.has(summary.reportSHA256), 'Repeated report digest');
    seen.add(summary.reportSHA256);
    const signature = read(join(directory, reviewer.id + '.sig'), 53000);
    check(verifyValidator(reviewer.key, bytes, signature), 'Invalid detached reviewer signature');
    reports.push(summary);
  }
  check(Date.now() < expiresAt, 'Review expired during verification');
  return {...limits, suite:FAST, verifiedReports:reports.length, reports};
}

/** Check every named file, including the exact catalog bytes. A successful
 * package check says nothing about reviewer independence or app signing. */
export async function inventory(directory:string){
  check(lstatSync(directory).isDirectory(),'Expected a release directory');
  const files:Awaited<ReturnType<typeof import('../backend/services/downloads.mjs').readCatalog>>=await readCatalog(directory);
  const catalog=files.find(item=>item.id==='manifest');
  check(catalog?.name===manifestName&&files.some(item=>item.id==='miner'&&item.sha256===MINER_SHA256),
    'Catalog does not match the local phone build');
  for(const item of files)await verifiedFile(directory,item);
  return {artifactCatalogSHA256:catalog.sha256,verifiedFiles:files.length,suite:FAST,
    publicLaunch:false,authorized:false,releaseGateChanged:false};
}

export async function verifyRelease(args:string[]){
  check(args.length===5,'Expected CONTEXT PIN GENESIS DOWNLOADS REPORTS');
  const [file,pin,genesis,directory,reports]=args;
  const files=await inventory(directory);
  const catalog=join(directory,manifestName);
  const reviews=reviewEvidence(['verify',file,pin,genesis,catalog,reports]);
  check('reports' in reviews && reviews.reports,'Missing report panel');
  const context=document(file,maxContext);
  check(createHash('sha256').update(JSON.stringify(context)).digest('hex')===pin,
    'Review context changed');
  check(context && typeof context==='object' && 'artifactCatalogSHA256' in context
    && context.artifactCatalogSHA256===files.artifactCatalogSHA256
    && 'expiresAt' in context && time(context.expiresAt) && context.expiresAt>Date.now(),
    'Reviewed artifacts or expiry do not match');
  const unresolvedRoles=reviews.reports.filter(r=>r.disposition!=='no-open-findings').map(r=>r.role);
  return {...reviews, ...files, unresolvedRoles};
}

if (import.meta.main) {
  try {
    const args=process.argv.slice(2);
    const result=args[0]==='verify-release'?await verifyRelease(args.slice(1)):
      args[0]==='inventory'&&args.length===2?await inventory(args[1]):reviewEvidence(args);
    console.log(JSON.stringify(result));
  }
  catch {
    console.error('Review evidence rejected. Check the trusted pin, dates, files and detached signatures.');
    process.exitCode = 1;
  }
}
