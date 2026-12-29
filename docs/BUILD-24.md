# Orethium Build 24 Devnet candidate

Use disposable wallets and private loopback endpoints. No public network or exchange listing is enabled. The existing Node application and the Rust Devnet have different genesis, credentials and ledgers. Nothing migrates a wallet balance from one into the other.

## Run the Rust site

On Windows x64, check the development catalog using a trusted checkout and `node tools/verify-downloads.mjs DIRECTORY`. Verify the ZIP before extracting it. The native Windows package contains a pinned executable and a PowerShell 7.4+ launcher. The launcher does not require Node.js. Use the following commands from its directory. Run the initialization command only once.

```powershell
./Start-Rust.ps1 -Initialize
# Later, to restart the exact same group
./Start-Rust.ps1
```

The launcher checks the executable against network/release-pin.mjs. It creates four validator processes, listens for the browser on http://127.0.0.1:19998 and stores an encrypted operator secret under the current Windows profile. The default enrollment lives in LocalAppData/Orethium/private-devnet-24. Record the genesis and commitment separately. Keep the whole stopped installation, original Windows account and separate browser wallet backups. Never copy an active signing seat. Use different directories and non-overlapping ports for additional committees. Keep the same parameters at restart. One administrator controls these local test identities.

In a second terminal, replace ADDRESS with a newly created local wallet address and use the next treasury sequence. Each funding action transfers 1,000 test OTH. Reconcile the signed ID before retrying if a connection fails.

```powershell
./Start-Rust.ps1 -Fund ADDRESS -Sequence 1
```

On other platforms build the locked Rust source and follow [native enrollment](BUILD-23.md). The following commands show arguments only. Supply the administrative secret through stdin for initialization and cluster service. Substitute the independently pinned commitment and genesis printed during initialization. Use separate terminals.

```text
oth node init lab24 4 23800
oth cluster serve lab24 COMMITMENT
oth site GENESIS 23810,23811,23812,23813 19998
```

The web server receives no administrative passphrase. The site provides /wallet, /staking, /mining, /explorer, /tokens, /network, /developers and /faucet. The last page explains operator funding. Read /api/overview and /api/capabilities for the live certified view and action list. The program verifies certificates and execution against pinned sources before exposing a head. Use the same genesis for the standalone reader, gateway and pool. Keep browsers, keys and public RPC exposure separate.

The [legacy website](BUILD-23.md) still provides a broader collection of applications using Node. It has its own development network. Native signed API availability does not imply a dedicated browser form or compatible approval screen on every device. The native site does not import legacy application data, issue arbitrary treasury signatures, or enable public validator admission.

## Storage and recovery

Build 24 writes a compact finalization record when the locally reserved proposal exactly matches the committed block. It retains the entire proposal and all votes, with durable reservation before signing and durable finalization before returning success. A peer missing that reservation stores a full record. Build 24 reads older journals. **Older binaries cannot read new compact seals.** Rehearse with a fresh private enrollment before upgrading. Never roll back an active signing journal or discard a pending lock.

Verify an exported public snapshot against an independently confirmed roster commitment and SHA3-256 digest. Split writes numbered segments to a new directory. Join verifies the parts and full history before reconstructing a new snapshot. Keep the original digest separate from the transport manifest.

```text
oth archive verify ROSTER_DIR COMMITMENT SNAPSHOT SHA3_DIGEST
oth archive split ROSTER_DIR COMMITMENT SNAPSHOT SHA3_DIGEST NEW_DIRECTORY
oth archive join ROSTER_DIR COMMITMENT PARTS_DIRECTORY SHA3_DIGEST NEW_SNAPSHOT
```

These are full-history transfer tools. They do not authorize deletion of a live journal or trust a remote state snapshot. There is no production pruning protocol here.

The [private pool](POOL-23.md) now creates a locked .poolstate sidecar next to its configuration. Keep these files together. Assignment, accepted shares, paired claim and payout intent, and certified settlement are written before acknowledgement. A restart replays the work. An operator status request can reconcile an uncertain submission against the exact certified successor. If it cannot confirm both IDs and the expected result, the pool stays paused. Investigate independently and keep all evidence. No background retries, unattended signatures, public worker endpoints or changes to mining issuance. The local hash chain detects accidental damage. It cannot detect replacing an entire local disk with an earlier valid copy. Protect state and maintain independent witnesses.

## Development disk budget

Reuse one checkout, SDK, Cargo registry and compiler toolchain. Keep secrets, release outputs and active ledgers outside scratch. From the source root use Node 24.21+ for development helpers.

```sh
npm run storage:budget -- 6
npm run build:native
npm run test:emulator -- TEST_AVD
oth storage inspect
oth storage plan
oth storage clean PLAN_SHA256
oth storage verify
```

The optional Android helper needs an installed SDK, ANDROID_HOME and a disposable test AVD. It requests a read-only instance without Quick Boot snapshots. Build and test helpers release only their own temporary directories on normal exit or handled failure. After a power cut, inspect leftover jobs manually. Do not delete another job's data. The disk check uses estimated available capacity after a job, warns below 60 GiB, requires inspection below 40 GiB and pauses below 25 GiB. Set OTH_SPACE_REVIEWED=yes for a single inspected job between the last two thresholds.

The Rust storage commands report logical sizes in rust/target, node_modules and .oth-scratch. They never prune a ledger. The optional clean command requires a matching plan digest and Cargo profile locks. It rechecks content and only removes three recognized kinds of incremental compiler metadata older than seven days. Use the inspector in a private, quiescent checkout. There is no automatic purge of older source, dependencies, keys, test failures or previous releases.

## Reproduce and interpret a test

```sh
npm ci --ignore-scripts
npm run typecheck
cargo test --release --locked --manifest-path rust/Cargo.toml
node tools/site-check.mts --browser
node tools/native-rate.mjs rust/target/release/oth 256
node tools/native-rate.mjs rust/target/release/oth 256 --pipeline
node tools/native-rate.mjs rust/target/release/oth 24 --pipeline --multi --size=32
```

The benchmark creates temporary local nodes and disposable signing keys. After one warmup it measures 8, 16, 32 or 48 distinct signed transactions per block. Select --four or --seven to isolate a committee. The default tests both. The pipeline prepares one future synthetic batch while the current block finalizes. It never submits the next batch before the prior block is confirmed on all seats. Use stats.wallTps for throughput including leader lookup, signing, submission, receipt and all destination balance checks. Full independent replay is timed separately. Per-batch elapsed time in pipeline mode excludes work hidden by overlap. Compare identical workloads and flags on the same hardware.

## Release boundary

Suite 04 requires ML-DSA-65 and SLH-DSA-SHA2-192f on every payment and vote. Quorums remain three of four and five of seven. Each validator applies verified results in deterministic order. Live authenticated peer connections expire and must be replaced after disconnection or enrollment changes. Hardware custody, independent operators, external review, geographic fault testing, real device qualification, production publisher signing and public network activation remain outstanding.

For a paced endurance exercise run `node tools/native-rate.mjs rust/target/release/oth 1800 --soak --size=8 --multi --four`. The harness waits one second between confirmed batches, records progress every ten minutes and replays every seat at the end. This workload tests continuity, not peak throughput. Use 600 for the shorter run.
