import {createHash} from 'node:crypto';
import {createReadStream, readFileSync, lstatSync} from 'node:fs';
import {dirname, join} from 'node:path';
import {canonical, committee, check, genesisBlock, validatorSignature, verifyValidator} from '../network/protocol.mjs';
import {FAST, generateBundle, envelopeSigner} from '../ledger/envelope.mjs';
import {checkSupply, createDevGenesis, generateFastWallet, validAddress, UNIT} from '../ledger/index.mjs';


import type {DevState} from '../backend/records.mjs';

type Ceremony = {
  keys:string[], genesis:DevState, generation?:unknown, pin?:string, validatorSuite?:number
};
type Operator = {publicKeys:string[], treasury:string, network:string, hash:string};
type Context = {network:string, manifestSHA256:string, height:number, roster:string[]};
type Terms = {kind:'upgrade', activate:number, amountOTH?:never} |
  {kind:'grant', recipient:string, amountOTH:number, milestone:string};
type Ballot = {
  proposal:Terms & Omit<Context,'roster'> & {version:string, suite:number, rosterSHA256:string, expires:number};
  votes:{id:number, signature:string}[];
};

export const version = '0.11.0';
export const scope = 'Local suite 04 rehearsal only. Disposable validators, synthetic reviewers and advisory votes.';
export const blockers = Object.freeze([
  'Independent protocol and wallet reviews remain unverified.',
  'Multi-host fault tolerance and operator independence remain unverified.',
  'Public genesis, funding and upgrade authority remain unapproved.',
  'This local toolkit cannot authorize a public deployment.'
]);
const digest = (data:string | Uint8Array) => createHash('sha256').update(data).digest('hex');
const pin = (value:unknown) => digest(canonical(value));
const exact = (item:object, fields:string) => check(item && Object.getPrototypeOf(item) === Object.prototype &&
  canonical(Object.keys(item).sort()) === canonical(fields.split(' ').sort()), 'Unexpected or missing fields');
const hex = (value:unknown) => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const positive = (n:number) => Number.isSafeInteger(n) && n > 0;
// Generated reports (including web/results.js) consume the manifest and must stay outside it.
const files = [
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
  '.gitattributes',
  'tooling/network/tests/disagreement.mts',
  'tooling/network/tests/owner.mts',
  'tooling/network/tests/transition.mts',
  'tooling/cases/agility.case.mts',
  'tooling/cases/app-audit.case.mts',
  'tooling/cases/app.case.mts',
  'tooling/cases/blind-jobs.case.mts',
  'tooling/cases/builds11.case.mts',
  'tooling/cases/committee-handoff.case.mts',
  'tooling/cases/committee.case.mts',
  'tooling/cases/community.case.mts',
  'tooling/cases/continuity.case.mts',
  'tooling/cases/history.case.mts',
  'tooling/cases/integration08.case.mts',
  'tooling/cases/mining-relay.case.mts',
  'tooling/cases/mirror.case.mts',
  'tooling/cases/portable-handoff.case.mts',
  'tooling/cases/portable.case.mts',
  'tooling/cases/preview.case.mts',
  'tooling/cases/qr-bundle.case.mts',
  'tooling/cases/services.case.mts',
  'tooling/cases/settlements.case.mts',
  'tooling/cases/testnet-bridge.case.mts',
  'tooling/cases/upgrade07.case.mts',
  'tooling/cases/vault.case.mts',
  'tooling/cases/wallet-recovery.case.mts',
  'tooling/exchange/index.case.mts',
  'tooling/exchange/notify.case.mts',
  'tooling/ledger/addresses.case.mts',
  'tooling/ledger/asset-rules.case.mts',
  'tooling/ledger/atomic.case.mts',
  'tooling/ledger/batch.case.mts',
  'tooling/ledger/commerce.case.mts',
  'tooling/ledger/economy.case.mts',
  'tooling/ledger/envelope.case.mts',
  'tooling/ledger/escrow.case.mts',
  'tooling/ledger/fast.case.mts',
  'tooling/ledger/fee-policy.case.mts',
  'tooling/ledger/invoices.case.mts',
  'tooling/ledger/ledger.case.mts',
  'tooling/ledger/markets11.case.mts',
  'tooling/ledger/mining.case.mts',
  'tooling/ledger/parallel-benchmark.mts',
  'tooling/ledger/parallel.case.mts',
  'tooling/ledger/participation.case.mts',
  'tooling/ledger/protected.case.mts',
  'tooling/ledger/registry.case.mts',
  'tooling/ledger/shield.case.mts',
  'tooling/ledger/token-profile.case.mts',
  'tooling/miners/build.mts',
  'tooling/miners/check.mts',
  'tooling/miners/proof.case.mts',
  'tooling/network/mesh-check.mts',
  'tooling/network/operator-check.mts',
  'tooling/network/server-check.mts',
  'tooling/network/server-drill.mts',
  'tooling/network/tests/handoff.case.mts',
  'tooling/network/tests/mesh-lifecycle.case.mts',
  'tooling/network/tests/mesh-transport.case.mts',
  'tooling/network/tests/mesh.case.mts',
  'tooling/network/tests/network.case.mts',
  'tooling/network/tests/operator-reader.case.mts',
  'tooling/network/tests/parallel-vote.case.mts',
  'tooling/network/tests/participation.case.mts',
  'tooling/network/tests/private-hosts.case.mts',
  'tooling/network/tests/servers.case.mts',
  'tooling/network/tests/throughput11.case.mts',
  'tooling/pool/dashboard-ui.mts',
  'tooling/pool/dashboard.case.mts',
  'tooling/pool/pool.case.mts',
  'tooling/pool/tls.case.mts',
  'tooling/pool/work10.case.mts',
  'tooling/release-tools/checks.mts',
  'tooling/release-tools/cli.mts',
  'tooling/release-tools/rehearse.mts',
  'tooling/release-tools/release.case.mts',
  'tooling/runtime/runtime.case.mts',
  'tooling/rust/envelope-check.mts',
  'tooling/rust/execution-interop.mts',
  'tooling/rust/interop.mts',
  'tooling/rust/miner-interop.mts',
  'tooling/rust/mobile/tests/gpu.mts',
  'tooling/rust/mobile/tests/handoff.mts',
  'tooling/rust/mobile/tests/verify.mts',
  'tooling/rust/node-interop.mts',
  'tooling/rust/operator-interop.mts',
  'tooling/rust/rpc-interop.mts',
  'tooling/rust/testnet-interop.mts',
  'tooling/rust/validator-interop.mts',
  'tooling/sdk/light10.case.mts',
  'tooling/shared.d.ts',
  'tooling/staking/scenario.mts',
  'tooling/staking/staking.case.mts',
  'tooling/strict.json',
  'tooling/tools/agility-ui.mts',
  'tooling/tools/agility.mts',
  'tooling/tools/assets-ui.mts',
  'tooling/tools/benchmark.mts',
  'tooling/tools/browser-smoke.mts',
  'tooling/tools/commerce-ui.mts',
  'tooling/tools/committee-pilot.mts',
  'tooling/tools/continuity-ui.mts',
  'tooling/tools/continuity.mts',
  'tooling/tools/demo.mts',
  'tooling/tools/desk-ui.mts',
  'tooling/tools/economic-simulation.mts',
  'tooling/tools/emission-simulation.mts',
  'tooling/tools/explorer-ui.mts',
  'tooling/tools/field-check.mts',
  'tooling/tools/field-evidence.case.mts',
  'tooling/tools/flows-regression.mts',
  'tooling/tools/gateway.mts',
  'tooling/tools/gpu-check.mts',
  'tooling/tools/guides-check.mts',
  'tooling/tools/hybrid-benchmark.mts',
  'tooling/tools/hybrid-ui.mts',
  'tooling/tools/icons.mts',
  'tooling/tools/identity-ui.mts',
  'tooling/tools/layout-check.mts',
  'tooling/tools/light10.mts',
  'tooling/tools/lint-assets.mts',
  'tooling/tools/media-ui.mts',
  'tooling/tools/mirror-ui.mts',
  'tooling/tools/mirror.mts',
  'tooling/tools/monitor.mts',
  'tooling/tools/motion-check.mts',
  'tooling/tools/native-check.mts',
  'tooling/tools/native-rate.mts',
  'tooling/tools/native-rpc.mts',
  'tooling/tools/payouts-ui.mts',
  'tooling/tools/performance.mts',
  'tooling/tools/polish-ui.mts',
  'tooling/tools/portfolio-check.mts',
  'tooling/tools/preview.mts',
  'tooling/tools/qr-bundle.mts',
  'tooling/tools/release10.case.mts',
  'tooling/tools/release10.mts',
  'tooling/tools/report.mts',
  'tooling/tools/review.mts',
  'tooling/tools/shield-ui.mts',
  'tooling/tools/snapshot.mts',
  'tooling/tools/source-bundle.mts',
  'tooling/tools/studio-check.mts',
  'tooling/tools/suite-ui.mts',
  'tooling/tools/sustained.mts',
  'tooling/tools/testnet-preview.mts',
  'tooling/tools/throughput.mts',
  'tooling/tools/upgrade-check.mts',
  'tooling/tools/verify-downloads.mts',
  'tooling/tools/verify.mts',
  'tooling/tools/wallet-ui.mts',
  'tooling/transport/demo.mts',
  'tooling/transport/qkd.case.mts',
  'tooling/transport/transport.case.mts',
  'tooling/tsconfig.json',
  'tooling/wallets/build.mts',
  'tooling/wallets/platform.d.ts',
  'tooling/wallets/smoke.mts',
  'tools/typecheck.mts',
  'tools/typescript.mts',
  'tools/tooling.mts',
  'tooling/pool/dashboard.d.mts',
  'tooling/pool/worker.d.mts',
  'tooling/sdk/light10.d.mts',
  'tooling/services/community.d.mts',
  'tooling/services/mirror.d.mts',
  'tooling/services/reader.d.mts',
  'tooling/services/testnet-bridge.d.mts',
  'tooling/staking/index.d.mts',
  'rust/src/explorer.rs',
  'rust/src/cluster.rs',
  'rust/src/admission.rs',
  'rust/tests/admission.rs',
  'tools/cluster-check.mts',
  'tools/lab-ports.mts',
  'tools/fixture.mjs',
  'docs/ADMISSION-23.md',
  'docs/BUILD-23.md',
  'docs/OPERATORS-23.md',
  'docs/NATIVE-23.md',
  'docs/REVIEW-23.md',
  'docs/POOL-23.md',
  'docs/PORTAL-23.md',
  'rust/src/pool.rs',
  'rust/src/portal.rs',
  'rust/src/portal.html',
  'rust/src/portal.css',
  'rust/tests/pool.rs',
  'web/portal.js',
  'typescript/web/portal.ts',
  'docs/ADMISSION-22.md',
  'tooling/tools/fixture.mts',
  'tooling/ledger/index.d.mts',
  'companion/qualify-android.ps1',
  'tools/gateway-check.mts',
  'tools/review-evidence.mts',
  'docs/REVIEW-21.md',
  'test/transfer04.test.mts',
  'test/review-evidence.test.mts',
  'companion/release-apk.ps1',
  '.github/workflows/codeql.yml',
  '.github/workflows/local.yml',
  'network/native.mjs', 'services/native-rpc.mjs', 'tools/native-rpc.mjs', 'sdk/native.ts',
  'rust/src/execution.rs', 'rust/src/validator.rs', 'rust/src/miner.rs', 'rust/src/rpc.rs',
  'rust/examples/native.rs', 'rust/execution-interop.mjs', 'rust/rpc-interop.mjs',
  'rust/miner-interop.mjs', 'rust/validator-interop.mjs', 'docs/BUILD-16.md',
  'rust/src/accounts.rs',
  'rust/src/asset_profile.rs',
  'rust/src/assets.rs',
  'rust/src/commerce.rs',
  'rust/src/contracts.rs',
  'rust/src/evidence.rs',
  'rust/src/gpu.rs',
  'rust/src/http.rs',
  'rust/src/journal.rs',
  'rust/src/mesh.rs',
  'rust/src/node.rs',
  'rust/src/registry.rs',
  'rust/src/shield.rs',
  'rust/src/vault.rs',
  'rust/src/wallet.rs',
  'rust/mobile/bridge.rs',
  'rust/mobile/Cargo.lock',
  'rust/mobile/Cargo.toml',
  'rust/mobile/module.modulemap',
  'rust/mobile/oth_wallet.h',
  'rust/mobile/OthWallet.cs',
  'rust/mobile/OthWallet.java',
  'rust/mobile/OthWallet.swift',
  'rust/mobile/README.md',
  'rust/mobile/tests/BindingCheck.cs',
  'rust/mobile/tests/BindingCheck.java',
  'rust/mobile/tests/gpu.mjs',
  'rust/mobile/tests/verify.mjs',
  'rust/mobile/gpu/Cargo.lock',
  'rust/mobile/gpu/Cargo.toml',
  'rust/node-interop.mjs',
  'rust/examples/throughput.rs',
  'docs/BUILD-17.md',
  'desktop/TransferDialog.cs',
  'docs/BUILD-18.md',
  'docs/COMPONENTS.md',
  'docs/NATIVE-18.md',
  'docs/TYPESCRIPT.md',
  'network/release-pin.mjs',
  'network/runtime.mts',
  'release-tools/components.py',
  'rust/mobile/handoff.rs',
  'rust/mobile/tests/handoff.mjs',
  'rust/operator-interop.mjs',
  'rust/src/checkpoint.rs',
  'rust/src/frames.rs',
  'rust/src/query.rs',
  'rust/src/recovery.rs',
  'tools/devnet.mts',
  'tools/install-native.mts',
  'tools/native-check.mjs',
  'tools/native-rate.mjs',
  'tools/typescript.mjs',
  'typescript/client/agility.ts',
  'typescript/client/browser.ts',
  'typescript/client/pow.ts',
  'typescript/client/qrcode.d.ts',
  'typescript/client/safe-crypto.ts',
  'typescript/miners/phone.ts',
  'typescript/miners/proof.ts',
  'typescript/pool/dashboard.ts',
  'typescript/sdk/connect.mts',
  'typescript/sdk/exchange.mts',
  'typescript/sdk/index.mts',
  'typescript/sdk/light10.mts',
  'typescript/sdk/proofs.mts',
  'typescript/sdk/tsconfig.json',
  'typescript/strict.json',
  'typescript/tsconfig.json',
  'typescript/wallets/app.ts',
  'typescript/wallets/platform.d.ts',
  'typescript/web/advanced-guides.ts',
  'typescript/web/agility-worker.ts',
  'typescript/web/agility.ts',
  'typescript/web/app.ts',
  'typescript/web/asset-controls.ts',
  'typescript/web/commerce.ts',
  'typescript/web/community.ts',
  'typescript/web/continuity.ts',
  'typescript/web/desk11.ts',
  'typescript/web/dom.ts',
  'typescript/web/downloads.ts',
  'typescript/web/education.ts',
  'typescript/web/envelope.ts',
  'typescript/web/explorer.ts',
  'typescript/web/field-guides.ts',
  'typescript/web/gpu.ts',
  'typescript/web/guides.ts',
  'typescript/web/identity.ts',
  'typescript/web/insights.ts',
  'typescript/web/lab-guides.ts',
  'typescript/web/landing-network.ts',
  'typescript/web/markets.ts',
  'typescript/web/media.ts',
  'typescript/web/mining.ts',
  'typescript/web/models.d.ts',
  'typescript/web/motion.ts',
  'typescript/web/operations.ts',
  'typescript/web/payments.ts',
  'typescript/web/phases.ts',
  'typescript/web/pilot.ts',
  'typescript/web/portable.ts',
  'typescript/web/proof-format.ts',
  'typescript/web/proof-worker.ts',
  'typescript/web/protocol-guides.ts',
  'typescript/web/publication.ts',
  'typescript/web/results.ts',
  'typescript/web/routing.ts',
  'typescript/web/safe-intent.ts',
  'typescript/web/safe-worker.ts',
  'typescript/web/safe.ts',
  'typescript/web/shield.ts',
  'typescript/web/sign-worker.ts',
  'typescript/web/statements11.ts',
  'typescript/web/studio.ts',
  'typescript/web/suite.ts',
  'typescript/web/tiers.ts',
  'typescript/web/upgrade-guides.ts',
  'typescript/web/wallet.ts',
  'backend/exchange/cli.mts',
  'backend/exchange/index.mts',
  'backend/exchange/notify.mts',
  'backend/ledger/asset-rules.mts',
  'backend/ledger/atomic.mts',
  'backend/ledger/commerce.mts',
  'backend/ledger/council11.mts',
  'backend/ledger/economy.mts',
  'backend/ledger/emission.mts',
  'backend/ledger/envelope.mts',
  'backend/ledger/escrow.mts',
  'backend/ledger/fee-policy.mts',
  'backend/ledger/index.mts',
  'backend/ledger/invoices.mts',
  'backend/ledger/markets11.mts',
  'backend/ledger/mining.mts',
  'backend/ledger/parallel.mts',
  'backend/ledger/protected.mts',
  'backend/ledger/publication.mts',
  'backend/ledger/registry.mts',
  'backend/ledger/shield.mts',
  'backend/ledger/signatures.mts',
  'backend/ledger/token-profile.mts',
  'backend/ledger/transfer-worker.mts',
  'backend/network/candidate11.mts',
  'backend/network/history.mts',
  'backend/network/index.mts',
  'backend/network/journal.mts',
  'backend/network/mesh-validator.mts',
  'backend/network/mesh.mts',
  'backend/network/native.mts',
  'backend/network/operator-handoff.mts',
  'backend/network/operator-reader.mts',
  'backend/network/operator.mts',
  'backend/network/private-endpoints.mts',
  'backend/network/protocol.mts',
  'backend/network/server-ceremony.mts',
  'backend/network/server.mts',
  'backend/network/worker.mts',
  'backend/pool/coordinator.mts',
  'backend/pool/dashboard.mts',
  'backend/pool/http.mts',
  'backend/pool/operator.mts',
  'backend/pool/receipt.mts',
  'backend/pool/split.mts',
  'backend/pool/tls.mts',
  'backend/pool/work10.mts',
  'backend/pool/worker.mts',
  'backend/records.mts',
  'backend/runtime/cli.mts',
  'backend/runtime/confidential.mts',
  'backend/runtime/index.mts',
  'backend/server.mts',
  'backend/services/blind-jobs.mts',
  'backend/services/catalog.mts',
  'backend/services/community.mts',
  'backend/services/compact10.mts',
  'backend/services/connect.mts',
  'backend/services/dispatch.mts',
  'backend/services/downloads.mts',
  'backend/services/drill.mts',
  'backend/services/gateway.mts',
  'backend/services/http.mts',
  'backend/services/identity.mts',
  'backend/services/mining-relay.mts',
  'backend/services/mirror-source.mts',
  'backend/services/mirror-store.mts',
  'backend/services/mirror.mts',
  'backend/services/native-rpc.mts',
  'backend/services/openapi.mts',
  'backend/services/performance.mts',
  'backend/services/preview-child.mts',
  'backend/services/reader.mts',
  'backend/services/rpc.mts',
  'backend/services/settlements.mts',
  'backend/services/snapshot.mts',
  'backend/services/stream.mts',
  'backend/services/testnet-bridge.mts',
  'backend/services/vault.mts',
  'backend/staking/cli.mts',
  'backend/staking/index.mts',
  'backend/strict.json',
  'backend/transport/mesh.mts',
  'backend/transport/qkd.mts',
  'backend/transport/receiver.mts',
  'backend/transport/session.mts',
  'backend/tsconfig.json',
  'docs/BUILD-22.md',
  'docs/NATIVE-22.md',
  'docs/OPERATORS-22.md',
  'docs/REVIEW-22.md',
  'docs/BUILD-21.md',
  'docs/NATIVE-21.md',
  'docs/OPERATORS-21.md',
  'docs/BUILD-20.md',
  'docs/NATIVE-20.md',
  'docs/OPERATORS-20.md',
  'rust/src/recent.rs',
  'rust/src/views.rs',
  'docs/BUILD-19.md',
  'docs/NATIVE-19.md',
  'docs/OPERATORS-19.md',
  'rust/src/preflight.rs',
  'rust/src/reader.rs',
  'rust/src/readiness.rs',
  'test/portable-handoff.test.mjs',
  'tools/backend.mts',
  'tools/field-evidence.mts',
  'tools/field-evidence.test.mjs',
  'typescript/web/crypto.d.ts',
  'release-tools/build.ps1',
  'network/history.mjs',
  'network/server-drill.mjs',
  'services/dispatch.mjs',
  'services/mirror.mjs',
  'services/mirror-store.mjs',
  'services/mirror-source.mjs',
  'test/committee-handoff.test.mjs',
  'test/committee.test.mjs',
  'test/continuity.test.mjs',
  'test/history.test.mjs',
  'test/mirror.test.mjs',
  'tools/committee-pilot.mjs',
  'tools/continuity-ui.mjs',
  'tools/continuity.mjs',
  'tools/gateway.mjs',
  'tools/mirror-ui.mjs',
  'tools/mirror.mjs',
  'tools/source-bundle.mjs', 'tools/portfolio-check.mjs', 'tools/qr-bundle.mjs', 'test/qr-bundle.test.mjs',
  'tools/testnet-preview.mjs',
  'web/pilot.js',
  'web/landing-network.css',
  'web/landing-network.js',
  'services/testnet-bridge.mjs',
  'test/testnet-bridge.test.mjs',
  'web/continuity.css',
  'web/continuity.html',
  'web/continuity.js',
  'ledger/atomic.mjs',
  'ledger/atomic.test.mjs',
  'ledger/invoices.mjs',
  'ledger/invoices.test.mjs',
  'services/settlements.mjs',
  'test/settlements.test.mjs',
  'test/app-audit.test.mjs',
  'tools/flows-regression.mjs',
  'ledger/council11.mjs',
  'ledger/markets11.mjs',
  'ledger/markets11.test.mjs',
  'network/candidate11.mjs',
  'network/operator-handoff.mjs',
  'network/tests/handoff.test.mjs',
  'network/tests/throughput11.test.mjs',
  'services/build-pin.mjs',
  'services/downloads.mjs',
  'test/builds11.test.mjs',
  'tools/verify-downloads.mjs',
  'tools/desk-ui.mjs',
  'web/desk11.js',
  'web/dom.js', 'web/downloads.js',
  'web/release11.css',
  'web/statements11.js',

  'exchange/notify.mjs',
  'exchange/notify.test.mjs',
  'ledger/commerce.mjs',
  'ledger/commerce.test.mjs',
  'ledger/registry.mjs',
  'ledger/registry.test.mjs',
  'ledger/shield.mjs',
  'ledger/shield.test.mjs',
  'pool/receipt.mjs',
  'pool/split.mjs',
  'pool/work10.mjs',
  'pool/work10.test.mjs',
  'sdk/connect.mjs',
  'sdk/light10.mjs',
  'sdk/light10.test.mjs',
  'sdk/orethium.php',
  'sdk/orethium.py',
  'services/compact10.mjs',
  'test/portable.test.mjs',
  'tools/commerce-ui.mjs',
  'tools/light10.mjs',
  'tools/release10.mjs',
  'tools/release10.test.mjs',
  'tools/shield-ui.mjs',
  'tools/suite-ui.mjs',
  'web/commerce.js',
  'web/commerce.css',
  'web/portable.js',
  'web/suite.js',
  'web/suite.css',
  'web/shield.js',
  'web/shield.css',
  'Start-Orethium.cmd', 'Start-Preview.cmd', 'client/agility.js',
  'client/browser.js', 'client/pow.js', 'client/safe-crypto.js',
  'companion/app/build.gradle', 'companion/app/src/main/AndroidManifest.xml', 'companion/app/src/main/java/dev/orethium/portfolio/MainActivity.java',
  'companion/app/src/main/res/xml/network_security_config.xml', 'companion/build.gradle', 'companion/settings.gradle',
  'desktop/Orethium.cs', 'desktop/build.ps1', 'exchange/cli.mjs',
  'exchange/index.mjs', 'exchange/index.test.mjs', 'ledger/addresses.test.mjs',
  'ledger/asset-rules.mjs', 'ledger/asset-rules.test.mjs', 'ledger/batch.test.mjs',
  'ledger/economy.mjs', 'ledger/economy.test.mjs', 'ledger/emission.mjs',
  'ledger/envelope.mjs', 'ledger/envelope.test.mjs', 'ledger/escrow.mjs',
  'ledger/escrow.test.mjs', 'ledger/fast.test.mjs', 'ledger/fee-policy.mjs',
  'ledger/fee-policy.test.mjs', 'ledger/index.mjs', 'ledger/ledger.test.mjs',
  'ledger/mining.mjs', 'ledger/mining.test.mjs', 'ledger/parallel-benchmark.mjs',
  'ledger/parallel.mjs', 'ledger/parallel.test.mjs', 'ledger/protected.mjs',
  'ledger/protected.test.mjs', 'ledger/publication.mjs', 'ledger/signatures.mjs',
  'ledger/token-profile.mjs', 'ledger/token-profile.test.mjs', 'ledger/transfer-worker.mjs',
  'miners/Start-Miner.cmd', 'miners/android/app/build.gradle', 'miners/android/app/src/main/AndroidManifest.xml',
  'miners/android/app/src/main/java/dev/orethium/phoneminer/MinerActivity.java', 'miners/android/app/src/main/res/drawable/orethium.xml', 'miners/android/build.gradle',
  'miners/android/app/src/main/res/xml/network_security_config.xml',
  'miners/android/settings.gradle', 'miners/build.mjs', 'miners/check.mjs',
  'miners/ios/Assets.xcassets/AppIcon.appiconset/Contents.json', 'miners/ios/Assets.xcassets/Contents.json', 'miners/ios/Info.plist',
  'miners/ios/Miner.swift', 'miners/ios/OrethiumMiner.xcodeproj/project.pbxproj', 'miners/phone.css',
  'miners/phone.html', 'miners/phone.js', 'miners/proof.js',
  'miners/proof.test.mjs', 'miners/template.html', 'network/index.mjs',
  'network/journal.mjs', 'network/mesh-check.mjs', 'network/mesh-validator.mjs',
  'network/mesh.mjs', 'network/operator-check.mjs', 'network/operator-reader.mjs',
  'network/operator.mjs', 'network/private-endpoints.mjs', 'network/protocol.mjs',
  'network/server-ceremony.mjs', 'network/server-check.mjs', 'network/server.mjs',
  'network/tests/disagreement.mjs', 'network/tests/mesh-lifecycle.test.mjs', 'network/tests/mesh-transport.test.mjs',
  'network/tests/mesh.test.mjs', 'network/tests/network.test.mjs', 'network/tests/operator-reader.test.mjs',
  'network/tests/owner.mjs', 'network/tests/parallel-vote.test.mjs', 'network/tests/private-hosts.test.mjs',
  'network/tests/servers.test.mjs', 'network/tests/transition.mjs', 'network/worker.mjs',
  'package-lock.json', 'package.json', 'pool/coordinator.mjs',
  'pool/dashboard-ui.mjs', 'pool/dashboard.css', 'pool/dashboard.html',
  'pool/dashboard.js', 'pool/dashboard.mjs', 'pool/dashboard.test.mjs',
  'pool/http.mjs', 'pool/operator.mjs', 'pool/pool.test.mjs',
  'pool/tls.mjs', 'pool/tls.test.mjs', 'pool/worker.mjs',
  'release-tools/checks.mjs', 'release-tools/cli.mjs', 'release-tools/rehearse.mjs',
  'release-tools/release.test.mjs', 'release-tools/review.json', 'runtime/cli.mjs',
  'runtime/confidential.mjs', 'runtime/examples/high-score.wat', 'runtime/examples/running-total.wat',
  'runtime/examples/stock-remaining.wat', 'runtime/index.mjs', 'runtime/runtime.test.mjs',
  'rust/Cargo.lock', 'rust/Cargo.toml', 'rust/envelope-check.mjs',
  'rust/examples/interop.rs', 'rust/examples/wallet_verify.rs', 'rust/interop.mjs',
  'rust/src/lib.rs', 'rust/src/main.rs', 'rust/src/protected.rs',
  'rust/src/transfer.rs', 'rust/src/verify.rs', 'sdk/exchange.d.mts',
  'sdk/exchange.mjs', 'sdk/index.d.mts', 'sdk/index.mjs',
  'sdk/proofs.mjs', 'server.mjs', 'services/blind-jobs.mjs',
  'services/catalog.mjs', 'services/community.mjs', 'services/connect.mjs',
  'services/drill.mjs', 'services/gateway.mjs', 'services/http.mjs',
  'services/identity.mjs', 'services/mining-relay.mjs', 'services/openapi.mjs', 'services/performance.mjs',
  'services/preview-child.mjs', 'services/reader.mjs', 'services/rpc.mjs',
  'services/snapshot.mjs', 'services/stream.mjs', 'services/vault.mjs',
  'services/websocket.cjs', 'staking/cli.mjs', 'staking/example-results.json',
  'staking/index.mjs', 'staking/scenario.mjs', 'staking/staking.test.mjs',
  'test/agility.test.mjs', 'test/app.test.mjs', 'test/blind-jobs.test.mjs',
  'test/community.test.mjs', 'test/integration08.test.mjs', 'test/preview.test.mjs',
  'test/mining-relay.test.mjs', 'test/services.test.mjs', 'test/upgrade07.test.mjs', 'test/vault.test.mjs',
  'test/wallet-recovery.test.mjs', 'tools/agility-ui.mjs', 'tools/agility.mjs',
  'tools/assets-ui.mjs', 'tools/benchmark.mjs', 'tools/browser-smoke.mjs',
  'tools/demo.mjs', 'tools/economic-simulation.mjs', 'tools/emission-simulation.mjs',
  'tools/explorer-ui.mjs', 'tools/field-check.mjs', 'tools/gpu-check.mjs',
  'tools/guides-check.mjs', 'tools/hybrid-benchmark.mjs', 'tools/hybrid-ui.mjs',
  'tools/icons.mjs', 'tools/identity-ui.mjs', 'tools/layout-check.mjs',
  'tools/media-ui.mjs', 'tools/monitor.mjs', 'tools/motion-check.mjs',
  'tools/payouts-ui.mjs', 'tools/performance.mjs', 'tools/polish-ui.mjs',
  'tools/preview.mjs', 'tools/report.mjs', 'tools/review.mjs',
  'tools/snapshot.mjs', 'tools/studio-check.mjs', 'tools/sustained.mjs',
  'tools/throughput.mjs', 'tools/upgrade-check.mjs', 'tools/typecheck.mjs', 'tools/lint-assets.mjs', 'tools/verify.mjs',
  'tools/wallet-ui.mjs', 'transport/demo.mjs', 'transport/mesh.mjs',
  'transport/qkd-test-certs.ps1', 'transport/qkd.mjs', 'transport/qkd.test.mjs',
  'transport/receiver.mjs', 'transport/session.mjs', 'transport/transport.test.mjs',
  'wallets/android/app/build.gradle', 'wallets/android/app/src/main/AndroidManifest.xml', 'wallets/android/app/src/main/java/dev/orethium/localwallet/MainActivity.java',
  'wallets/android/app/src/main/res/xml/data_rules.xml', 'wallets/android/build.gradle', 'wallets/android/settings.gradle',
  'wallets/platform.d.ts', 'wallets/app.js', 'wallets/build.mjs', 'wallets/extension/manifest.json',
  'wallets/extension/ui/index.html', 'wallets/extension/ui/wallet.css', 'wallets/extension/ui/wallet.js',
  'wallets/ios/Assets.xcassets/AppIcon.appiconset/Contents.json', 'wallets/ios/Assets.xcassets/Contents.json', 'wallets/ios/Info.plist',
  'wallets/ios/Orethium.swift', 'wallets/ios/Orethium.xcodeproj/project.pbxproj', 'wallets/smoke.mjs',
  'web/advanced-guides.js', 'web/agility-crypto.js', 'web/agility-worker.js',
  'web/agility.css', 'web/agility.js', 'web/app.js',
  'web/asset-controls.css', 'web/asset-controls.js', 'web/aurora.css',
  'web/community.css', 'web/community.js', 'web/crypto.js',
  'web/dashboard.css', 'web/design.css', 'web/education.js',
  'web/emissions.css', 'web/envelope.js', 'web/explorer.css',
  'web/explorer.js', 'web/field-guides.js', 'web/flow.css',
  'web/gpu.js', 'web/guides.js', 'web/help.css',
  'web/icons.js', 'web/identity.js', 'web/index.html',
  'web/insights.css', 'web/insights.js', 'web/lab-guides.js',
  'web/markets.js', 'web/media.css', 'web/media.js',
  'web/mesh.css', 'web/mining.js', 'web/motion.css',
  'web/motion.js', 'web/operations.css', 'web/operations.js',
  'web/payments.js', 'web/phases.js', 'web/polish.css',
  'web/pow-worker.js', 'web/proof-format.js', 'web/proof-worker.js',
  'web/protocol-guides.js', 'web/publication.js', 'web/refine.css',
  'web/routing.js', 'web/safe-crypto.js', 'web/safe-intent.js',
  'web/safe-worker.js', 'web/safe.css', 'web/safe.js',
  'web/sign-worker.js', 'web/speed.css', 'web/studio.css',
  'web/studio.js', 'web/style.css', 'web/tiers.js',
  'web/upgrade-guides.js', 'web/wallet.css', 'web/wallet.js'
];
export function manifest(reverse = false) {
  const entries = [...files];
  if (reverse) entries.reverse();
  const records = entries.map(path => {
    const file = new URL('../' + path, import.meta.url);
    check(lstatSync(file).isFile() && lstatSync(new URL('.',file)).isDirectory(), 'Require regular files in local directories');
    const bytes = readFileSync(file);
    return {path, bytes:bytes.length, sha256:digest(bytes)};
  }).sort((a,b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
  const bundle = {version, algorithm:'SHA-256', records};
  return {...bundle, sha256:pin(bundle)};
}

export function verifyManifest(candidate:unknown) {
  const current = manifest(true);
  check(canonical(candidate) === canonical(current), 'Source manifest mismatch');
  return {files:current.records.length, sha256:current.sha256, reproducible:true};
}

// Accept only named, colocated public release artifacts. Never evaluate paths
// from a listing as requests to fetch, execute or unpack the referenced files.
export async function verifyArtifacts(file:string) {
  const info = lstatSync(file);
  check(info.isFile() && info.size <= 65536, 'Expected a small release checksum list');
  const lines = readFileSync(file,'utf8').replace(/^\uFEFF/,'').trimEnd().split(/\r?\n/);
  check(lines.length <= 256, 'Too many release artifacts');
  const seen = new Set();
  const verified = [];
  for (const line of lines) {
    const match = /^([a-f0-9]{64}) [ *](Orethium-[a-z0-9._-]{1,128}\.(?:zip|apk|html|mp4|png|webm|pdf|txt|json|exe))$/i.exec(line);
    check(match && !seen.has(match[2].toLowerCase()), 'Invalid or duplicate artifact entry');
    const [,expected,name] = match!;
    seen.add(name.toLowerCase());
    const artifact = join(dirname(file),name);
    check(lstatSync(artifact).isFile(), 'Expected a regular artifact file');
    const hash = createHash('sha256');
    let bytes = 0;
    for await (const chunk of createReadStream(artifact)) {
      hash.update(chunk);
      bytes += chunk.length;
    }
    check(hash.digest('hex') === expected.toLowerCase(), 'SHA-256 mismatch for ' + name);
    verified.push({name,bytes});
  }
  return {files:verified.length, verified};
}

export function testGenesis() {
  return createDevGenesis(generateFastWallet().address, Array.from({length:4}, () => generateBundle(FAST).publicKey));
}

function requireFastRoster(roster:string[]) {
  const keys = committee(roster);
  check(keys.every((k:{tag:number}) => k.tag === FAST), 'Release check requires suite 04 for every member');
  return keys;
}

export const allocation = Object.freeze({supplyOTH:1_000_000_000, premineOTH:200_000_000, mineableOTH:800_000_000,
  treasuryOTH:149_960_000, reserveOTH:50_000_000, bondsOTH:40_000});
export function validateGenesis(genesis:DevState) {
  requireFastRoster(genesis.validatorKeys);
  const expected = createDevGenesis(genesis.treasury, genesis.validatorKeys);
  check(canonical(genesis) === canonical(expected), 'Genesis differs from canonical local state');
  checkSupply(genesis);
  const summary = {
    supplyOTH:genesis.supply / UNIT,
    premineOTH:genesis.issued / UNIT,
    mineableOTH:(genesis.supply - genesis.issued) / UNIT,
    treasuryOTH:genesis.accounts[genesis.treasury].balance / UNIT,
    reserveOTH:genesis.economy.reserve / UNIT,
    bondsOTH:genesis.economy.validators.reduce((n,v) => n + v.selfStake, 0) / UNIT
  };
  check(canonical(summary) === canonical(allocation) && genesis.economy.validators.every(v => v.selfStake === 10_000 * UNIT),
    'Unexpected allocation for this release');
  return summary;
}

export function inspectGenesis(input:DevState|Ceremony|Operator) {
  let state = input as DevState;
  if (input && Object.hasOwn(input,'genesis') && 'genesis' in input) {
    if (Object.hasOwn(input,'pin')) {
      const hasGeneration = Object.hasOwn(input,'generation');
      exact(input,'keys genesis pin validatorSuite' + (hasGeneration ? ' generation' : ''));
      check(!hasGeneration || Object.is(input.generation,0),
        'Supply a generation-zero committee for genesis inspection. Verify successor history with the operator archive.');
      // The standalone configuration also includes endpoint and enrollment data
      // absent from /committee. Only the full ceremony can authenticate its pin.
      check(hex(input.pin) && input.validatorSuite === FAST, 'Invalid standalone committee header');
    } else exact(input,'keys genesis');
    state = input.genesis;
    check(canonical(input.keys) === canonical(state.validatorKeys), 'Committee envelope key mismatch');
  } else if (input && Object.hasOwn(input,'publicKeys') && 'publicKeys' in input) {
    exact(input,'publicKeys treasury network hash');
    state = createDevGenesis(input.treasury,input.publicKeys);
    check(input.network === state.network && input.hash === genesisBlock(state,input.publicKeys).hash,
      'Operator manifest pin mismatch');
  }
  return {...validateGenesis(state), validatorSuite:FAST, network:state.network, genesisHash:genesisBlock(state,state.validatorKeys).hash};
}

// Advisory votes use a separate message format and fresh keys. They can never
// advance the local chain, sign a transaction or authorize a withdrawal.
const voteBytes = (id:number, proposal:Ballot["proposal"]) => Buffer.from('OTH/LOCAL-RELEASE-REHEARSAL/2\0' + canonical([id, proposal]));
function validateProposal(p:Ballot["proposal"], context:Context) {
  const common = 'kind version suite network manifestSHA256 rosterSHA256 height expires';
  exact(p, common + (p.kind === 'upgrade' ? ' activate' : ' amountOTH recipient milestone'));
  check(p.suite === FAST && p.version === version && hex(p.network) && p.network === context.network &&
    hex(p.manifestSHA256) && p.manifestSHA256 === context.manifestSHA256 &&
    p.rosterSHA256 === pin(context.roster), 'Wrong release, network, manifest or roster');
  check(positive(p.height) && positive(context.height) && positive(p.expires) &&
    p.height <= context.height && context.height < p.expires && p.expires - p.height <= 100, 'Expired or premature proposal');
  if (p.kind === 'upgrade') {
    check(positive(p.activate) && p.activate > p.expires && p.activate - p.expires <= 100, 'Invalid activation window');
  } else {
    check(p.kind === 'grant' && validAddress(p.recipient) && positive(p.amountOTH) && p.amountOTH <= 1000 &&
      typeof p.milestone === 'string' && /^[a-z][a-z0-9-]{2,48}$/.test(p.milestone), 'Invalid grant terms');
  }
}

export function verifyBallot(packet:Ballot, context:Context) {
  exact(packet, 'proposal votes');
  const {proposal, votes} = packet;
  const keys = requireFastRoster(context.roster);
  validateProposal(proposal, context);
  check(Array.isArray(votes) && votes.length >= 3 && votes.length <= 4, 'Need a three-of-four quorum');
  const seen = new Set();
  for (const vote of votes) {
    exact(vote, 'id signature');
    const {id, signature} = vote;
    check(positive(id) && id <= 4 && !seen.has(id), 'Unknown or duplicate reviewer');
    seen.add(id);
    check(verifyValidator(keys[id-1], voteBytes(id, proposal), signature), 'Invalid advisory signature');
  }
  return {id:pin(proposal), kind:proposal.kind, votes:seen.size};
}

export function makeTrial(network:string, manifestSHA256:string, height:number) {
  const panel = Array.from({length:4}, () => generateBundle(FAST));
  const signers = panel.map(k => envelopeSigner(FAST,k.publicKey,k.privateKey));
  const roster = panel.map(k => k.publicKey);
  const context = {network, manifestSHA256, height, roster};
  function collect<T extends Terms>(terms:T, ids:number[]) {
    const proposal = {version, suite:FAST, network, manifestSHA256, rosterSHA256:pin(roster), height, expires:height+10, ...terms};
    validateProposal(proposal, context);
    return {proposal, votes:ids.map(id => ({id,signature:validatorSignature(signers[id-1],voteBytes(id,proposal))}))};
  }
  const upgrade = collect({kind:'upgrade',activate:height+20}, [1,2,3,4]);
  const grant = collect({kind:'grant',recipient:generateFastWallet().address,amountOTH:250,milestone:'sample-wallet-tests'}, [1,3,4]);
  return {context,upgrade,grant};
}

export function verifyTrial({upgrade,grant}:{upgrade:Ballot,grant:Ballot}, context:Context) {
  const a = verifyBallot(upgrade,context);
  const b = verifyBallot(grant,context);
  check(a.kind === 'upgrade' && b.kind === 'grant', 'Require one grant and one upgrade');
  return {reviewerSuite:FAST, reviewers:context.roster.length, quorum:3, upgradeVotes:a.votes, grantVotes:b.votes,
    signaturesVerified:2*(a.votes+b.votes),
    grantOTH:grant.proposal.amountOTH, paidOTH:0};
}

export function review(events:unknown[]) {
  check(Array.isArray(events) && events.length > 0 && events.length <= 4096, 'Expected a bounded review event list');
  const queue = new Map();
  const kinds: Record<string,string> = {open:'severity',triage:'',fix:'patch',pass:'test',fail:'test'};
  for (const event of events as {id:string, by:string, op:string, severity:string, patch?:string, test?:string}[]) {
    const {id, by, op} = event;
    check(typeof op === 'string' && Object.hasOwn(kinds,op), 'Unknown review event');
    exact(event, ('id by op ' + kinds[op]).trim());
    check(typeof id === 'string' && /^R-[1-9][0-9]{0,5}$/.test(id) && typeof by === 'string' &&
      /^[a-z][a-z0-9-]{1,39}$/.test(by), 'Invalid ticket ID or actor');
    const item = queue.get(id);
    if (op === 'open') {
      check(!item && ['critical','high','medium','low'].includes(event.severity), 'Duplicate or invalid finding');
      queue.set(id,{id, severity:event.severity, status:'reported', reporter:by,
        editors:new Set(), testers:new Set(), patches:new Set(), tests:new Set()});
    } else {
      check(item && item.reporter !== by, 'Unknown ticket or reporter conflict');
      if (op === 'triage') {
        check(item.status === 'reported', 'Expected a new ticket');
        item.triager = by;
        item.status = 'accepted';
      } else if (op === 'fix') {
        check(item.status === 'accepted' && by !== item.triager && !item.testers.has(by) &&
          hex(event.patch) && !item.patches.has(event.patch), 'Expected a distinct patch from a separate contributor');
        item.patches.add(event.patch);
        item.editors.add(by);
        item.status = 'retest';
      } else {
        check(item.status === 'retest' && by !== item.triager && !item.editors.has(by) &&
          hex(event.test) && !item.tests.has(event.test),
          'Require evidence and an independent retester');
        item.tests.add(event.test);
        item.testers.add(by);
        item.status = op === 'pass' ? 'resolved' : 'accepted';
      }
    }
  }
  const pending = [...queue.values()].filter(t => t.status !== 'resolved');
  return {opened:queue.size,resolved:queue.size-pending.length,pending:pending.length,
    criticalOpen:pending.filter(t => t.severity === 'critical').length,
    highOpen:pending.filter(t => t.severity === 'high').length,bountyPaidOTH:0,
    backlog:pending.map(({id,severity,status}) => ({id,severity,status}))};
}
