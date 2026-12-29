import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
const base = new URL('../evidence/', import.meta.url);
const load = (file: string|URL) => readFileSync(new URL(file, base));
const save = (file: string|URL, value:unknown) => writeFileSync(new URL(file, base), JSON.stringify(value, null, 2) + '\n');
const original = load('baseline-030.json');
const baseline = JSON.parse(original.toString('utf8'));
assert.equal(baseline.workload.paymentsPerBatch, 32);
assert.equal(baseline.measurements.finalizedDistinctPayments, 768);
const results = [],
  full = [];
/** @type {[number,boolean][]} */
const matrix:[number,boolean][] = [
  [32, false],
  [32, true],
  [64, true],
  [128, true],
  [256, true],
];
for (const [size, pipeline] of matrix) {
  const runs = [];
  for (let i = 0; i < 3; i++) {
    const args = [
      fileURLToPath(new URL('./benchmark.mjs', import.meta.url)),
      '--size',
      String(size),
      '--batches',
      '24',
    ];
    if (pipeline) args.push('--pipeline');
    const r = JSON.parse(
      execFileSync(process.execPath, args, { encoding: 'utf8', windowsHide: true, timeout: 120000 }),
    );
    const m = r.measurements;
    assert.equal(m.finalizedDistinctPayments, 24 * size);
    assert.ok(
      Object.entries(r.verified).every(([k, v]) => (k === 'supplyOth' ? v === 1e9 : v === true)),
    );
    assert.deepEqual(r.mesh.measuredBlocksByProposer, [6, 6, 6, 6]);
    runs.push(r);
  }
  const order = [...runs].sort((a, b) => a.measurements.endToEndTps - b.measurements.endToEndTps);
  const median = order[1],
    m = median.measurements;
  full.push(...runs);
  results.push({
    size,
    pipeline,
    rounds: 24,
    count: m.finalizedDistinctPayments,
    tps: m.endToEndTps,
    p95: m.batchLatencyMs.signingThroughCommit.p95,
    ms: m.elapsedMs,
    trials: runs.map((x) => x.measurements.endToEndTps),
    capturedAt: median.capturedAt,
  });
  console.error(
    'Size',
    size,
    pipeline ? 'pipeline' : 'sequential',
    'observations',
    results.at(-1)!.trials,
    'median',
    m.endToEndTps,
  );
}
const featured = results.filter((x) => x.pipeline).sort((a, b) => b.tps - a.tps)[0];
const summary = {
  version: '0.5.0',
  baseline: {
    sha256: createHash('sha256').update(original).digest('hex'),
    capturedAt: baseline.capturedAt,
    tps: baseline.measurements.endToEndTps,
  },
  workload:
    'One machine. Each fresh run uses four validator processes, 24 blocks and four sender wallets. The measured clock spans the first signature through the final certified block. Pipelining overlaps signing of the next batch with current consensus. All votes, nonces, unique transaction IDs and balances checked after timing.',
  excludes: 'Startup, warmup, HTTP routing, wide-area links, post-run checks and web UI',
  featured,
  results,
  transactions: results.reduce((sum, x) => sum + 3 * x.count, 0),
};
console.log(JSON.stringify(summary, null, 2));
if (process.argv.includes('--save')) {
  save('throughput-trials.json', full);
  save('throughput.json', summary);
  save(
    'quorum.json',
    full.find((x) => x.capturedAt === featured.capturedAt),
  );
}
