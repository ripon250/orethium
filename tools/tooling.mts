// Keep compatibility paths for published commands, test discovery and downloads.
// The explicit output list prevents a new input from overwriting an application
// module, a release pin or any other file outside the migration.
import { lstatSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { project, generate } from './typescript.mjs';

const root = fileURLToPath(new URL('../',import.meta.url));
const source = join(root,'tooling');
const declarations = [
  'shared.d.ts',
  'ledger/index.d.mts',
  'services/reader.d.mts',
  'services/testnet-bridge.d.mts',
  'services/community.d.mts',
  'services/mirror.d.mts',
  'pool/dashboard.d.mts',
  'pool/worker.d.mts',
  'staking/index.d.mts',
  'sdk/light10.d.mts',
];
const targets = [
  'exchange/index.test.mjs',
  'exchange/notify.test.mjs',
  'ledger/addresses.test.mjs',
  'ledger/asset-rules.test.mjs',
  'ledger/atomic.test.mjs',
  'ledger/batch.test.mjs',
  'ledger/commerce.test.mjs',
  'ledger/economy.test.mjs',
  'ledger/envelope.test.mjs',
  'ledger/escrow.test.mjs',
  'ledger/fast.test.mjs',
  'ledger/fee-policy.test.mjs',
  'ledger/invoices.test.mjs',
  'ledger/ledger.test.mjs',
  'ledger/markets11.test.mjs',
  'ledger/mining.test.mjs',
  'ledger/parallel-benchmark.mjs',
  'ledger/parallel.test.mjs',
  'ledger/participation.test.mjs',
  'ledger/protected.test.mjs',
  'ledger/registry.test.mjs',
  'ledger/shield.test.mjs',
  'ledger/token-profile.test.mjs',
  'miners/build.mjs',
  'miners/check.mjs',
  'miners/proof.test.mjs',
  'network/mesh-check.mjs',
  'network/operator-check.mjs',
  'network/server-check.mjs',
  'network/server-drill.mjs',
  'network/tests/disagreement.mjs',
  'network/tests/owner.mjs',
  'network/tests/transition.mjs',
  'network/tests/handoff.test.mjs',
  'network/tests/mesh-lifecycle.test.mjs',
  'network/tests/mesh-transport.test.mjs',
  'network/tests/mesh.test.mjs',
  'network/tests/network.test.mjs',
  'network/tests/operator-reader.test.mjs',
  'network/tests/parallel-vote.test.mjs',
  'network/tests/participation.test.mjs',
  'network/tests/private-hosts.test.mjs',
  'network/tests/servers.test.mjs',
  'network/tests/throughput11.test.mjs',
  'pool/dashboard-ui.mjs',
  'pool/dashboard.test.mjs',
  'pool/pool.test.mjs',
  'pool/tls.test.mjs',
  'pool/work10.test.mjs',
  'release-tools/checks.mjs',
  'release-tools/cli.mjs',
  'release-tools/rehearse.mjs',
  'release-tools/release.test.mjs',
  'runtime/runtime.test.mjs',
  'rust/envelope-check.mjs',
  'rust/execution-interop.mjs',
  'rust/interop.mjs',
  'rust/miner-interop.mjs',
  'rust/mobile/tests/gpu.mjs',
  'rust/mobile/tests/handoff.mjs',
  'rust/mobile/tests/verify.mjs',
  'rust/node-interop.mjs',
  'rust/operator-interop.mjs',
  'rust/rpc-interop.mjs',
  'rust/testnet-interop.mjs',
  'rust/validator-interop.mjs',
  'sdk/light10.test.mjs',
  'staking/scenario.mjs',
  'staking/staking.test.mjs',
  'test/agility.test.mjs',
  'test/app-audit.test.mjs',
  'test/app.test.mjs',
  'test/blind-jobs.test.mjs',
  'test/builds11.test.mjs',
  'test/committee-handoff.test.mjs',
  'test/committee.test.mjs',
  'test/community.test.mjs',
  'test/continuity.test.mjs',
  'test/history.test.mjs',
  'test/integration08.test.mjs',
  'test/mining-relay.test.mjs',
  'test/mirror.test.mjs',
  'test/portable-handoff.test.mjs',
  'test/portable.test.mjs',
  'test/preview.test.mjs',
  'test/qr-bundle.test.mjs',
  'test/services.test.mjs',
  'test/settlements.test.mjs',
  'test/testnet-bridge.test.mjs',
  'test/upgrade07.test.mjs',
  'test/vault.test.mjs',
  'test/wallet-recovery.test.mjs',
  'tools/agility-ui.mjs',
  'tools/agility.mjs',
  'tools/assets-ui.mjs',
  'tools/benchmark.mjs',
  'tools/browser-smoke.mjs',
  'tools/commerce-ui.mjs',
  'tools/committee-pilot.mjs',
  'tools/continuity-ui.mjs',
  'tools/continuity.mjs',
  'tools/demo.mjs',
  'tools/desk-ui.mjs',
  'tools/economic-simulation.mjs',
  'tools/emission-simulation.mjs',
  'tools/explorer-ui.mjs',
  'tools/field-check.mjs',
  'tools/field-evidence.test.mjs',
  'tools/fixture.mjs',
  'tools/flows-regression.mjs',
  'tools/gateway.mjs',
  'tools/gpu-check.mjs',
  'tools/guides-check.mjs',
  'tools/hybrid-benchmark.mjs',
  'tools/hybrid-ui.mjs',
  'tools/icons.mjs',
  'tools/identity-ui.mjs',
  'tools/layout-check.mjs',
  'tools/light10.mjs',
  'tools/lint-assets.mjs',
  'tools/media-ui.mjs',
  'tools/mirror-ui.mjs',
  'tools/mirror.mjs',
  'tools/monitor.mjs',
  'tools/motion-check.mjs',
  'tools/native-check.mjs',
  'tools/build-space.mjs',
  'tools/native-rate.mjs',
  'tools/native-rpc.mjs',
  'tools/payouts-ui.mjs',
  'tools/performance.mjs',
  'tools/polish-ui.mjs',
  'tools/portfolio-check.mjs',
  'tools/preview.mjs',
  'tools/qr-bundle.mjs',
  'tools/release10.mjs',
  'tools/release10.test.mjs',
  'tools/report.mjs',
  'tools/review.mjs',
  'tools/shield-ui.mjs',
  'tools/snapshot.mjs',
  'tools/source-bundle.mjs',
  'tools/studio-check.mjs',
  'tools/suite-ui.mjs',
  'tools/sustained.mjs',
  'tools/testnet-preview.mjs',
  'tools/throughput.mjs',
  'tools/upgrade-check.mjs',
  'tools/verify-downloads.mjs',
  'tools/verify.mjs',
  'tools/wallet-ui.mjs',
  'transport/demo.mjs',
  'transport/qkd.test.mjs',
  'transport/transport.test.mjs',
  'wallets/build.mjs',
  'wallets/smoke.mjs',
];

function inputFor(path:string) {
  // Exclude authored tests from Node's default discovery of compiled tests.
  return path.replace(/^test\//,'cases/').replace(/\.test\.mjs$/,'.case.mjs').replace(/\.mjs$/,'.mts');
}

function regular(base:string, path:string, allowMissing=false) {
  if (!lstatSync(base).isDirectory()) throw Error('Invalid source directory');
  for (const segment of path.split('/').slice(0,-1)) {
    base=join(base,segment);
    if (!lstatSync(base).isDirectory()) throw Error('Invalid module directory for '+path);
  }
  const file=join(base,path.slice(path.lastIndexOf('/')+1));
  const info=lstatSync(file,{throwIfNoEntry:false});
  if (!info && allowMissing) return undefined;
  if (!info?.isFile() || info.nlink!==1) throw Error('Expected a regular module '+path);
  return readFileSync(file,'utf8');
}

export function checkTooling(write=false) {
  const settings = JSON.parse(regular(source,'tsconfig.json')!);
  if (settings.compilerOptions.strict!==true) throw Error('Strict checking is required for tooling');
  const checked=project(source);
  const drivers=project(source,'strict.json');
  const changes=new Map<string,string>();
  const seen=new Set<string>();
  for(const path of targets) {
    const name=inputFor(path);
    if (!/^(?:[a-z0-9-]+\/)+[a-z0-9-]+(?:\.case)?\.mts$/.test(name) || seen.has(name))
      throw Error('Invalid tooling module '+name);
    seen.add(name);
    const result=generate(regular(source,name)!,name);
    if (regular(root,path,true)!==result) changes.set(path,result);
  }
  for(const declaration of declarations) regular(source,declaration);
  if(checked!==targets.length+declarations.length) throw Error('Unexpected tooling project inputs');
  if(!write && changes.size) throw Error('Run npm run build:tooling for '+[...changes.keys()].join(', '));
  for(const [file,content] of changes) writeFileSync(join(root,file),content,'utf8');
  return {checked,drivers,strict:targets.length,outputs:targets.length,updated:changes.size};
}

if(process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href) {
  if(process.argv.length>3 || process.argv[2]!==undefined&&process.argv[2]!=='--write')
    throw Error('Usage: node tools/tooling.mts [--write]');
  console.log('Tooling TypeScript',checkTooling(process.argv[2]==='--write'));
}
