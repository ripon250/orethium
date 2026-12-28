# Orethium validator network · v0.7.0

Version 0.11 adds a [certified operator handoff and outage drill](HANDOFF.md) for the standalone servers. The web preview continues to use its existing committee.

[The application server](../server.mjs) starts [`openMesh`](mesh.mjs). Four local Node.js processes each own a signing identity, a proposal lock and a SQLite history. They exchange consensus messages over [authenticated TLS](../transport/README.md). The supervisor handles startup, connection topology, transaction ingress and reads over local process IPC. It verifies committed history to serve the browser and API.

For separate validator servers with fixed loopback ports, per-operator passphrases and individual enrollment, see [validator servers](SERVERS.md). The [earlier operator exercise](OPERATORS.md) uses a shared initializer and filesystem discovery. Use dedicated directories for each mode.

For startup and backups, see [local operations](../LOCAL-NETWORK.md). For the complete message flow, on-disk format and failure behavior, see [the mesh guide](MESH.md).

The website launched with `node server.mjs` and the standalone validators use **suite 04**. Each voter and peer must supply both ML-DSA-65 and SLH-DSA-SHA2-192f signatures. Three distinct voters certify a block. The website treasury uses suite 04. All signed transactions require suite 04 or suite 03 (ML-DSA-65 plus SLH-DSA-SHA2-128s), subject to the account’s policy. Use `start({hybridValidators:4})` for the same setup when embedding. Library calls that omit the option still create single-signature test fixtures. Keep every installation in a separate directory and browser origin.

## Which implementation am I using?

| Entry point | Purpose |
| --- | --- |
| `node server.mjs` | Runs the web application and validator mesh with the development economy |
| [network/server.mjs](server.mjs) | Operates a separate validator server with its own private directory. Follow [the enrollment guide](SERVERS.md) before starting it. |
| `node network/server-check.mjs` | Conducts the separate validator server drill with disposable credentials |
| [operator.mjs](operator.mjs) | Earlier operator lab with one trusted initializer and a command interface in each terminal |
| `node network/mesh-check.mjs` | Creates a disposable mesh and exercises transfers, outage, partition, recovery, restart and replay |
| `node tools/performance.mjs` | Measures suite 04 transfers, streamed transfers and multi-recipient payments |
| `node tools/benchmark.mjs` | Runs the legacy ML-only transfer fixture on a fresh four-peer mesh |
| `openNetwork` in [index.mjs](index.mjs) and [worker.mjs](worker.mjs) | Legacy coordinator and IPC voting fixtures used by regression tests |

The legacy coordinator constructs proposals and journals them in `coordinator.sqlite`. The v0.7 mesh elects a validator to construct each proposal and stores replicated histories in the individual validator journals. Both implementations use [the certificate rules](protocol.mjs) and [journal helpers](journal.mjs). Validator histories use SQLite WAL with `synchronous=FULL`. An existing coordinator directory is rejected by `openMesh`.

The website uses [services/vault.mjs](../services/vault.mjs) to protect treasury and validator files with AES-256-GCM. Windows defaults to CurrentUser DPAPI. Outside Windows, set a private `OTH_KEY_PASSWORD` of at least 16 characters before first launch. This selects scrypt protection, also available on Windows. Keep the same passphrase for restarts. Standalone copies default to `data-local-v12` and the workspace copy under `outputs` uses `../../work/orethium-run-v12`. Only resume an installation with a matching `OTH/EMISSION/3` network and genesis. Keep older data separate.

## Follow one block

1. The supervisor sends batches below 128 transactions to a follower when possible. The follower computes the next available proposer from the [stake schedule](../ledger/economy.mjs) and forwards the batch over TLS. At 128 transactions or more, the supervisor prefers the current proposer directly to avoid one full-batch relay. The receiving validator independently checks its election.
2. The proposer checks reachable tips and outstanding locks, then assigns a timestamp greater than the previous block’s. For new batches of eight or more transactions, validators prepare the block concurrently and compare hashes before voting. Smaller batches use a full proposal request.
3. Each follower checks the proposer and independently computes the state commitment and block hash. Validators can verify signatures concurrently. For transfer-only batches of at least eight, followers can execute independent sender and recipient groups across two worker threads. State changes involving shared accounts stay ordered. Mixed actions use one sequence of state changes. Journal replay uses the synchronous ledger.
4. Each voter reserves the proposal in its own journal before signing. The proposer needs at least three distinct verified validator votes. It awaits responses from the connected peers. An explicit rejection ends that attempt. A disconnected peer can miss a commit.
5. The proposer commits locally. Voting peers receive only the height, block hash and signed votes. Each verifies the certificate against the matching staged block before persisting it. Other connected peers receive the full block. The supervisor independently executes transactions and verifies certificates. An early state calculation is used only if the parent and certified block hash match. A recovering peer fetches full missing blocks from a reachable peer with the highest tip.

Stake changes proposer frequency. Each enrolled identity has one certificate vote. The next available validator can lead when a scheduled peer is offline. Two isolated pairs cannot finalize. A pending proposal may resume after restart. Conflicting pending locks without a certificate require operator review. Never erase a lock to force a vote.

## Embed a disposable legacy mesh

Run this as an ES module in the project root with Node.js 24.21+ and the required TLS support. It creates a fresh installation under the system temporary directory, finalizes one empty block and removes the disposable files after shutdown. This ML-only fixture calls `openMesh` directly without a vault, so its temporary validator keys are raw PKCS#8 files. Use only disposable test identities here.

```js
import { mkdtempDisposableSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openMesh } from './network/mesh.mjs'
import { createDevGenesis, generateWallet } from './ledger/index.mjs'

using scratch = mkdtempDisposableSync(join(tmpdir(), 'oth-example-'))
const treasury = generateWallet()
const mesh = await openMesh({
  dir: scratch.path,
  genesis: keys => createDevGenesis(treasury.address, keys)
})
try {
  const block = await mesh.propose([])
  console.log(block.height, block.hash, block.votes.length)
  console.log(mesh.status().map(({ id, height, links, leader }) =>
    ({ id, height, links, leader })))
} finally {
  await mesh.close()
}
```

For persistent use, supply a dedicated private directory and the same treasury address and [vault](MESH.md) on restart. For suite 04 set `hybridValidators: 4` with an open vault. The genesis factory receives the four ordered Base64 public key bundles. Bind every signed action to `mesh.state().network` using `action.network`. The website accepts 1–256 transactions per direct `/api/submit` or `/api/simulate` request. These endpoints and `/api/rpc` accept JSON bodies up to 3 MiB. Other website POST bodies are limited to 1 MiB. The separate validator servers have their own API limits.

| Method | Result |
| --- | --- |
| `genesis()`, `state()`, `tip()`, `blocks()`, `publicKeys()` | Copies of the initial state, current state, latest block, history from height zero and ordered public keys |
| `status()` | Per-validator identity, process, height, links, transport settings, proposer flags and process-local counters |
| `await propose(txs)` | Certified block. Pass an empty array to request an empty block |
| `await stop(id)`, `await start(id)` | Change availability of an enrolled validator numbered 1 through 4 and reconcile peers |
| `await partition([[1, 2], [3, 4]])`, `await heal()` | Test controls that disconnect and restore actual peer links |
| `await close()` | Finish queued work, disconnect workers and release the installation lock |

`leader` marks the next proposer in a connected group. `lastLeader` reads the first voter ID on the most recent certificate by convention. Vote ordering has no separate signed leadership proof. Transport fields describe configuration. Inspect live links and traffic as well as settings.

## Reproduce checks

Run from the project root. These commands create temporary installations. An existing private directory can be supplied through `OTH_TEST_TMP` for the mesh checks and benchmark.

```sh
node network/mesh-check.mjs
node --test --test-concurrency=1 network/tests/mesh.test.mjs network/tests/mesh-transport.test.mjs network/tests/mesh-lifecycle.test.mjs
node tools/benchmark.mjs
node tools/benchmark.mjs --batches 20 --size 64
node tools/benchmark.mjs --batches 20 --size 64 --pipeline
```

Run the earlier coordinator fixtures separately when changing shared protocol, journal or execution code.

```sh
node --test --test-concurrency=1 network/tests/network.test.mjs network/tests/parallel-vote.test.mjs
```

## Interpret the benchmark

Open [Throughput](http://127.0.0.1:19748/operations/speed) and read the [archived 0.6.0 suite 04 measurements](../evidence/performance.json). Compare signed transaction counts separately from recipient credits. A `multiTransfer` can credit 2,048 distinct recipients with a single authorized transaction. The [standalone HTTP run](../evidence/servers.json) measures individual suite 04 payments through acknowledgment by separately enrolled servers. See [the release decision](../release/MAINNET.md) for limits.

The archived v0.5 [transfer trials](../evidence/throughput.json) and the legacy `tools/benchmark.mjs` fixture use ML-DSA-65 only for payments and votes. Dual-signature wallets and the standalone [QKD integration](../transport/QKD.md) are outside the benchmark. The default run funds four wallets and warms the signing and journal paths before measuring successive batches of signed transfers. Each sender pays the next wallet in a ring. This forms one connected account group with ordered balance updates. Each payment is individually signed and verified using concurrent native ML-DSA-65 operations. The benchmark checks all four votes on every measured block, the selected ingress path and commit delivery, distinct transaction IDs, installation binding, balances, nonces and total supply.

- `endToEndTps` measures finalized payments over the signing-through-commit loop, including the supervisor's read update.
- `commitOnlyTps` uses time spent awaiting each proposal after its transactions have been signed.
- `batchLatencyMs` reports batch-level latency. The 95th percentile uses nearest rank.
- `--pipeline` starts signing the next batch while the preceding proposal commits. One proposal is active at a time. The signing-through-commit interval for adjacent batches may overlap, so use measured elapsed time for throughput and compare runs with the same pipeline setting.

Startup, TLS setup, warm-up, post-run checks, HTTP, browser and wide-area transport fall outside the measurement. See [benchmark source](../tools/benchmark.mjs) for workload limits. The separate [parallel benchmark](../ledger/parallel-benchmark.mjs) measures ledger execution alone.

**Deployment boundary.** One host owns all keys and controls startup. Losing the supervisor shuts down the workers. Fixed enrollment, shared storage access and lack of autonomous view changes limit fault tolerance. These tests cannot establish public throughput, independent custody or audited consensus safety.
