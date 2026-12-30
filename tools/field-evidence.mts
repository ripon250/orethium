// Offline evidence transport for a prearranged private trial. The context and
// reviewer keys must come from an independently authenticated source. Only
// detached signatures are accepted. This command never opens a signing key.
import { createHash } from 'node:crypto';
import { lstatSync, openSync, fstatSync, readSync, closeSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { FAST, HybridVerifier, parseEnvelope } from '../ledger/envelope.mjs';
import { authenticatedSigner, keyVersion } from '../ledger/signatures.mjs';
import { canonical, committee, verifyBlockBody, verifyCertificate, verifyValidator } from '../network/protocol.mjs';
import { manifest } from '../release-tools/checks.mjs';

type Row = Record<string, unknown>;
type Reviewer = { id: string; role: 'host' | 'android' | 'ios'; artifactSHA256: string; publicKey: string };
const hash = (bytes: string) => createHash('sha256').update(bytes).digest('hex');
const hex = (v: unknown): v is string => typeof v === 'string' && /^[a-f0-9]{64}$/.test(v);

function requireField(ok: unknown, message: string): asserts ok {
  if (!ok) throw Error(message);
}
function fields(v: unknown, names: string): asserts v is Row {
  requireField(v && typeof v === 'object' && Object.getPrototypeOf(v) === Object.prototype
    && canonical(Object.keys(v).sort()) === canonical(names.split(' ').sort()), 'Unexpected evidence fields');
}

// Read bounded regular files only. Artifacts are streamed into the digest and
// never interpreted as executable programs. A changed file invalidates the run.
export function read(file: string, limit: number, digest = false): string {
  const initial = lstatSync(file);
  requireField(initial.isFile() && initial.size > 0 && initial.size <= limit, 'Invalid evidence file or size');
  const fd = openSync(file, 'r');
  try {
    const bytes = Buffer.alloc(Math.min(initial.size, 65536));
    const chunks: Buffer[] = [];
    const hasher = createHash('sha256');
    let count = 0;
    for (;;) {
      const n = readSync(fd, bytes, 0, bytes.length, null);
      if (!n) break;
      count += n;
      requireField(count <= initial.size, 'Evidence changed during capture');
      if (digest) hasher.update(bytes.subarray(0, n));
      else chunks.push(Buffer.from(bytes.subarray(0, n)));
    }
    const final = fstatSync(fd);
    requireField(final.isFile() && final.dev === initial.dev && final.ino === initial.ino
      && final.size === count && count === initial.size && final.mtimeMs === initial.mtimeMs,
    'Evidence changed during capture');
    if (digest) return hasher.digest('hex');
    return new TextDecoder('utf-8', { fatal:true, ignoreBOM:true })
      .decode(Buffer.concat(chunks)).replace(/\r?\n$/, '');
  } finally { closeSync(fd); }
}
export function document(file: string, max: number): unknown {
  const raw = read(file, max);
  const data: unknown = JSON.parse(raw);
  requireField(JSON.stringify(data) === raw, 'Supply compact, unambiguous JSON');
  return data;
}

function trial(context: unknown, block: unknown) {
  fields(context, 'format build manifestSHA256 challenge expiresAt network prevHash height transaction committee reviewers');
  const now = Date.now();
  requireField(context.format === 'OTH-FIELD-1' && context.build === 34
    && context.manifestSHA256 === manifest().sha256 && hex(context.challenge)
    && hex(context.network) && hex(context.prevHash)
    && typeof context.transaction === 'string' && /^[A-F0-9]{64}$/.test(context.transaction)
    && typeof context.height === 'number' && Number.isSafeInteger(context.height) && context.height > 0
    && typeof context.expiresAt === 'number' && Number.isSafeInteger(context.expiresAt)
    && now < context.expiresAt && context.expiresAt <= now + 14 * 86400000, 'Wrong build, pin or expiry');
  requireField(Array.isArray(context.committee) && [4,7].includes(context.committee.length)
    && Array.isArray(context.reviewers) && context.reviewers.length >= 3 && context.reviewers.length <= 16,
  'Invalid committee or review panel');

  const parts = [new Set<string>(), new Set<string>()];
  function includeKey(key: unknown): asserts key is string {
    requireField(typeof key === 'string' && key.length === 2668, 'Expected a Suite 04 key');
    const raw = Buffer.from(key, 'base64');
    requireField(raw.toString('base64') === key, 'Invalid key encoding');
    for (const [i, component] of parseEnvelope(raw, 'publicKey', FAST).parts.entries()) {
      const value = Buffer.from(component).toString('base64');
      requireField(!parts[i].has(value), 'Repeated key component');
      parts[i].add(value);
    }
  }
  for (const key of context.committee) includeKey(key);
  const seats = committee(context.committee);
  const panel = new Map<string, Reviewer>();
  for (const reviewer of context.reviewers) {
    fields(reviewer, 'id role publicKey artifactSHA256');
    const {id, role, publicKey, artifactSHA256} = reviewer;
    requireField(typeof id === 'string' && /^r[0-9]{2}$/.test(id) && !panel.has(id)
      && (role === 'host' || role === 'android' || role === 'ios') && hex(artifactSHA256), 'Invalid reviewer');
    includeKey(publicKey);
    panel.set(id, {id, role, publicKey, artifactSHA256});
  }
  const hosts = [...panel.values()].filter(r => r.role === 'host').length;
  requireField(hosts >= 2 && hosts < panel.size, 'Require at least two host reports and one mobile report');

  fields(block, 'height prevHash hash stateRoot timestamp txs votes');
  requireField(block.height === context.height && block.prevHash === context.prevHash
    && hex(block.stateRoot) && hex(block.hash) && typeof block.timestamp === 'number'
    && Number.isSafeInteger(block.timestamp) && block.timestamp > 0 && block.timestamp <= now && block.timestamp < context.expiresAt
    && Array.isArray(block.txs) && block.txs.length === 1 && Array.isArray(block.votes),
  'Expected the pinned single-payment trial block');
  for (const vote of block.votes) fields(vote, 'id signature');
  verifyBlockBody(block);
  verifyCertificate(seats, block);
  const observedHash = block.hash;
  const tx: unknown = block.txs[0];
  fields(tx, 'chainId from nonce publicKey action id signature');
  const action = tx.action;
  requireField(action && typeof action === 'object' && 'type' in action
    && (action.type === 'transfer' || action.type === 'multiTransfer')
    && 'network' in action && action.network === context.network
    && tx.id === context.transaction && keyVersion(tx.publicKey) === FAST
    && authenticatedSigner(tx) === tx.from, 'Invalid Suite 04 trial transaction');
  includeKey(tx.publicKey);

  // A report attests to a human's observations. No host names, device IDs,
  // private addresses, telemetry or unstructured logs enter the signed message.
  function message(report: unknown, id?: string) {
    fields(report, 'id blockHash tests');
    const reviewer = typeof report.id === 'string' ? panel.get(report.id) : undefined;
    requireField(reviewer && (!id || reviewer.id === id) && report.blockHash === observedHash,
      'Report does not match this reviewer or block');
    const expected = reviewer.role === 'host'
      ? ['isolatedHost','outage','quorumProgress','rejoined','matchingTip']
      : ['physicalDevice','coldLaunch','review','cancel','tamperRejected','signedPayment'];
    requireField(canonical(report.tests) === canonical(expected), 'Missing or unexpected trial observations');
    const summary = {contextSHA256:hash(canonical(context)), blockSHA256:hash(canonical(block)),
      report, role:reviewer.role, artifactSHA256:reviewer.artifactSHA256};
    return {reviewer, bytes:Buffer.from('OTH/FIELD-EVIDENCE/1\0' + canonical(summary))};
  }
  return {panel, hosts, message, expiresAt:context.expiresAt};
}

export function fieldEvidence(args: string[]) {
  const [command, contextFile, blockFile, input, artifact, output] = args;
  requireField((command === 'prepare' && args.length === 6) || (command === 'verify' && args.length === 4),
    'Expected prepare CONTEXT BLOCK REPORT ARTIFACT OUTPUT or verify CONTEXT BLOCK REPORT_DIRECTORY');
  const run = trial(document(contextFile, 128 * 1024), document(blockFile, 1024 * 1024));
  if (command === 'prepare') {
    const {reviewer, bytes} = run.message(document(input, 2048));
    requireField(read(artifact, 512 * 1024 * 1024, true) === reviewer.artifactSHA256, 'Artifact pin mismatch');
    requireField(Date.now()<run.expiresAt, 'Trial expired during preparation');
    writeFileSync(output, bytes, { flag:'wx', mode:0o600 });
    return {reviewer:reviewer.id, detachedSignatureRequired:true, publicLaunch:false};
  }
  requireField(lstatSync(input).isDirectory(), 'Expected a regular report directory');
  for (const id of run.panel.keys()) {
    const {reviewer, bytes} = run.message(document(join(input, id + '.json'), 2048), id);
    const key = new HybridVerifier(Buffer.from(reviewer.publicKey, 'base64'));
    requireField(verifyValidator(key, bytes, read(join(input, id + '.sig'), 53000)), 'Invalid detached attestation');
  }
  requireField(Date.now()<run.expiresAt, 'Trial expired during verification');
  return {verifiedReports:run.panel.size, hostReports:run.hosts, deviceReports:run.panel.size-run.hosts,
    suite:FAST, publicLaunch:false, physicalIndependenceVerified:false, releaseGateChanged:false};
}

if (import.meta.main) {
  try { console.log(JSON.stringify(fieldEvidence(process.argv.slice(2)))); }
  catch {
    console.error('Field check rejected. Verify the trusted context, certified block, reports, files and signatures.');
    process.exitCode = 1;
  }
}
