import { readFileSync, writeFileSync } from 'node:fs';
import { gate } from '../release-tools/rehearse.mjs';
const read = (file: string) => JSON.parse(readFileSync(new URL('../evidence/' + file, import.meta.url), 'utf8'));
const readiness=read('readiness.json');
if(!gate(readiness).localPassed)throw Error('Refresh the local release rehearsal before rebuilding the dashboard.');
const q = read('quorum.json'),
  p = read('parallel.json'),
  t = read('transport.txt'),
  b = read('browser.json');
const record = {
  hybridSample:read('hybrid-benchmark.json'),
  fast:read('performance11.json'),
  sustained:[read('sustained11.json'),read('sustained11-dedicated.json')],
  throughput:read('throughput.json'),
  servers:read('servers09.json'),
  readiness,
  date: q.capturedAt.split('T')[0],
  cpu: q.environment.cpu.trim(),
  node: q.environment.node,
  batch: q.workload.paymentsPerBatch,
  rounds: q.workload.batches,
  txs: q.measurements.finalizedDistinctPayments,
  tps: q.measurements.endToEndTps,
  elapsed: q.measurements.elapsedMs,
  latency: q.measurements.batchLatencyMs.signingThroughCommit,
  serial: p.serial.transfersPerSecond,
  parallel: p.experiment.transfersPerSecond,
  hybrid: q.mesh.group,
  transport: q.mesh.protocol,
  links: q.mesh.links,
  proposals: q.mesh.measuredBlocksByProposer,
  transportDemo: t.group,
  screenChecks: b.screenChecks,
};
writeFileSync(new URL('../web/results.js',import.meta.url), 'export const evidence=' + JSON.stringify(record, null, 2) + ';\n');
