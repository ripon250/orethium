# Orethium supervised validator mesh · v0.11.0

**Four validator processes, six direct TLS links and one trusted host.** Use only test assets. Each validator owns its signing key, transaction execution, pending proposal lock and SQLite history. A rotating validator proposes blocks and collects votes directly from the other validators.

This guide covers the website and `openMesh`. The [optional validator servers](SERVERS.md) run on fixed loopback ports with separate private directories and independent enrollment steps. The [earlier operator lab](OPERATORS.md) uses one initializer and local port advertisements.

The website launched with `node server.mjs` and the standalone validators use **suite 04**. Each voter and peer must supply both ML-DSA-65 and SLH-DSA-SHA2-192f signatures. Three distinct voters certify a block. The website treasury uses suite 04. All signed transactions require suite 04 or suite 03 (ML-DSA-65 plus SLH-DSA-SHA2-128s), subject to the account’s policy. Use `start({hybridValidators:4})` for the same setup when embedding. Library calls that omit the option still create single-signature test fixtures. Keep every installation in a separate directory and browser origin.

## Reproduce the network checks

From the project root, run the following commands with Node.js 24.21 or a compatible build that supports SQLite, ML-DSA-65, SLH-DSA-SHA2-192f, SLH-DSA-SHA2-128s, TLS 1.3, X25519MLKEM768 and ChaCha20-Poly1305.

```sh
node network/mesh-check.mjs
node --test --test-concurrency=1 network/tests/mesh.test.mjs network/tests/mesh-transport.test.mjs network/tests/mesh-lifecycle.test.mjs
node tools/benchmark.mjs
node tools/benchmark.mjs --pipeline
```

Each command creates its own disposable installation. No operation targets the running preview. The check script submits two signed test payments, stops the next proposer, checks a three-vote commit and brings the missing peer up to date. It then breaks the six connections into two pairs. Neither pair can commit. After restoring full connectivity it verifies additional blocks, restarts every process, checks each certificate, replays the ledger and reconciles the full OTH supply.

The tests also cover membership changes on disk, invalid transactions, wrong installation bindings, conflicting locks, altered certificates, a lagging first validator at boot, abrupt process loss, cross-epoch delegation, parallel execution, an incorrect TLS signing identity and simultaneous fragmented messages in both directions.

## How a payment reaches finality

1. The launcher starts four workers, provisions listening endpoints and arranges one encrypted TCP connection between each pair on 127.0.0.1. Suite 04 prefers the available proposer, saving one relay of the full transaction list. Legacy test fixtures prefer a follower below 128 transactions. The launcher cannot issue a vote or force a commit through the worker control API.
2. The receiving validator computes the next proposer using [leaderOrder](../ledger/economy.mjs). If the proposer is another peer, it forwards the submitted transactions over the authenticated link. Direct ingress changes only routing. Every normal vote and certificate check still applies. The proposer compares peer tips and checks for existing proposal locks before starting a new block.
3. For every nonempty suite 04 batch and for legacy test batches of at least eight transactions, the proposer sends the transactions, timestamp and parent hash to its peers. The proposer and followers independently compute the candidate in parallel. Followers return the candidate hash. The proposer checks for agreement before requesting signatures on that hash. A prepared candidate alone carries no vote. Other batches use a full proposal for the vote request.
4. Each peer checks the proposer, signed actions, resulting state and block hash. Native signature verification can run concurrently. Followers can split transfer-only batches of at least eight into independent account groups on two worker threads. Connected accounts preserve transaction order. A prepared voter checks that the requested hash, proposer and parent match its candidate. Each voter saves its proposal lock to SQLite before signing.
5. At least three distinct verified votes from enrolled validators are required. An explicit validation disagreement stops that attempt. The proposer commits locally and sends only the height, hash and votes to peers that already voted. Each such peer matches this certificate to its locally verified proposal, verifies the votes and persists the complete block. Other connected peers receive the full block. Catch-up also uses complete certified blocks.
6. The launcher maintains a verified read view for the HTTP API. It can compute a tentative view while validators prepare. It accepts that result only after verifying the certificate and matching the committed hash and parent. Otherwise it retrieves the committed block and reconstructs state from the signed transactions. The launcher has no coordinator ledger or signing-vote journal. Its read projection can be rebuilt from a validator’s history.

### Compact proposals and durable payloads in 0.11

The authenticated TLS handshake advertises the OCP1 transport option. A suite 04 leader encodes a proposal of two or more transactions once and sends the same payload on each supporting link. The transport adds a NUL and six-byte big-endian sequence number inside the existing length-delimited frame. The [codec](candidate11.mjs) uses a separate OCP1 tag and the [binary transaction encoding](COMPACT.md) with transaction list, timestamp and parent hash as metadata. A candidate has no state root, block hash or votes. It cannot be decoded as a certified OCB1 block. The JSON fallback for an older link receives the same signature and ledger checks. The per-process compactDrafts and compactBytes counters measure received proposal payloads before validation, excluding framing, TLS and votes.

Before upgrading, stop all processes and preserve the complete installation and key protection. Upgrade every validator and reader together. An existing journal keeps inline blocks. At 131,072 serialized UTF-16 code units or more, a new transaction list is written once in transaction_lists, keyed by block hash. A single synchronous SQLite transaction durably reserves both the list and the pending lock. Commit stores the certificate and references the same list before clearing the lock atomically. Small blocks and catch-up records can remain inline. Replay restores every transaction before verifying the certificate, ledger and commitment. Missing lists fail closed. Older releases cannot read the reference marker. No downgrade of a used 0.11 journal is supported. Never restore a stale validator copy to a live network.

Run `node --test network/tests/throughput11.test.mjs` for frame, signature, list corruption, restart and pinned payout coverage.

### Who proposes and who votes

The four enrolled validators keep equal certificate voting power. Active self-bonds and delegations determine proposer frequency through smooth weighted round robin. New delegations become active at an epoch boundary. The highest-ranked available peer proposes when the scheduled validator is absent. Replicas advance their scheduling scores using the deterministic on-chain schedule, including during fallback.

The live status field `leader` denotes the next available proposer. The proposer places its own vote first in the certificate when the block is assembled. `lastLeader` reports that convention. Signatures bind the block hash and voter ID. Certificate ordering itself is not a separately signed leadership proof.

### Transport and trust

The [mesh transport](../transport/mesh.mjs) uses Node TLS 1.3, the X25519MLKEM768 hybrid group and TLS_CHACHA20_POLY1305_SHA256. The launcher provisions a fresh random pre-shared key for each pair at startup. Each endpoint proves possession of all enrolled signing keys for its identity using the TLS exporter binding, mesh protocol identifier, genesis hash and ordered peer IDs. Only authenticated links can exchange validator requests. The maximum frame size is 8 MiB. The website accepts 1–256 transactions per direct `/api/simulate` or `/api/submit` request, with a request body up to 3 MiB. The JSON-RPC endpoint shares the same byte limit. Other website POST bodies are limited to 1 MiB.

The control channel uses local process IPC for lifecycle, topology, transaction ingress and read queries. The validator connections carry proposals, individual votes, certificates and catch-up requests. The separate [single-payment demonstration](../transport/README.md) uses its own test identities and in-memory ledger.

## State, restart and recovery

Use a dedicated directory. The mesh refuses a directory containing a previous coordinator database. The supervised website keeps the [vault](../services/vault.mjs) in `vault.oth` and the encrypted treasury in `faucet.oth`, both in the parent of the mesh directory. On Windows, the default vault protects the root key with DPAPI under CurrentUser. When creating a new installation outside Windows, supply `OTH_KEY_PASSWORD` with at least 16 private characters. This selects the scrypt passphrase mode, which is also available on Windows. Opening that vault again requires the same passphrase. See [local operations](../LOCAL-NETWORK.md) for profile and backup requirements.

The supervisor derives an individual key per validator, passes that key over local IPC and removes `OTH_KEY_PASSWORD` from the worker environment. The server and operating system remain trusted. Each validator uses SQLite WAL with `synchronous=FULL`. Preserve the complete stopped installation including any sidecar files. The following paths are relative to the mesh directory.

| Stored item | Purpose |
|---|---|
| `committee.json` | Ordered public keys and initial genesis commitment. |
| `validator-1.oth` through `validator-4.oth` | AES-256-GCM encrypted signing keys when the website supplies its vault. |
| `validator-1.pk8` through `validator-4.pk8` | Raw private keys for direct `openMesh` fixtures without a vault, including the disposable benchmark. Restrict their directory to the test user. |
| `validator-1.sqlite` through `validator-4.sqlite` | Individual histories, membership information, proposal locks and any superseded minority lock records. |
| `mesh.lock.sqlite` | Prevents two active launchers from owning the same data directory. |

Workers replay their journals on boot. A lagging validator pulls missing blocks directly from a reachable validator with the highest tip. It verifies and executes every received block. A consistent pending proposal can resume after reconnection. If different pending locks exist at one height without a certificate, the group stops for operator review. A lone returning validator may adopt a conflicting finalized certificate signed by the other three voters. It archives the superseded lock without signing another proposal at that height.

After a timeout, inspect the transaction ID, committed tip and current account nonce before retrying. Never erase a pending lock to force progress. If enrollment or history fails verification, stop writes and compare against a trusted complete backup.

## Developer interface

```js
import { openMesh } from './network/mesh.mjs'
import { createDevGenesis } from './ledger/index.mjs'

// The embedding application supplies dir, its open vault and treasury address.
const network = await openMesh({
  dir, vault, hybridValidators: 4, genesis: keys => createDevGenesis(treasuryAddress, keys)
})
try {
  const snapshot = network.state()
  console.log(snapshot.height, snapshot.network, network.status())
} finally {
  await network.close()
}
```

Keep the vault open for the lifetime of the mesh so restarted workers can obtain their own key. The embedding application owns vault shutdown. Use the genesis factory for the development economy. Sign each action with the installation identifier in `action.network`. A plain genesis object is also supported for deterministic test fixtures. The synchronous methods `genesis()`, `state()`, `blocks()`, `tip()` and `publicKeys()` return copies. Await `propose(txs)`, `stop(id)`, `start(id)` and `close()`. The test controls `partition([[1, 2], [3, 4]])` and `heal()` physically remove and reconnect links on this host.

The status array reports validator numbers, public fingerprints, process IDs, listening ports, links, heights, transport and proposer flags. Per-process traffic counters reset when a worker restarts. They count forwarded requests, proposal attempts, prepared drafts, signatures, received certificates and commits, blocks pulled during catch-up and parallel voting runs.

## Interpreting measurements

See [archived 0.6.0 suite 04 performance](../evidence/performance.json) for the supervised exercise and [the standalone HTTP run](../evidence/servers.json) for separately enrolled servers. A single signed `multiTransfer` may pay up to 2,048 recipients. Count it once in transactions per second and report recipient credits separately. The supervised network does not use the [optional standalone QKD protocol](../transport/QKD.md).

The archived v0.5 ML-DSA-65 [throughput report](../evidence/throughput.json) compares supervised batch settings and an archived v0.3 baseline. [Individual trials](../evidence/throughput-trials.json) preserve each recorded result. The [standalone server drill](SERVERS.md) includes HTTP client time and uses a separate validator configuration.

The legacy ML-only [benchmark](../tools/benchmark.mjs) creates four wallets on a fresh mesh and measures successive batches of distinct signed transfers. Each wallet pays the next one in a ring. This single connected account group uses concurrent signing and signature checks while balance changes stay ordered. The end-to-end timer includes transaction signing, any peer forwarding, execution, voting, persistence and the supervisor’s read update. Commit-only timing begins when a signed batch is proposed. With `--pipeline`, signing the following batch can overlap that interval. Only one proposal is in flight. Both measurements exclude initial TLS setup, the browser, HTTP and wide-area networks. The standalone parallel executor benchmark measures a different workload and excludes consensus entirely.

This is a local experiment with a fixed enrollment list, one process supervisor, a shared host clock and trusted bootstrap configuration. It has no public discovery, independent operator custody, autonomous view-change protocol or guarantee of progress during conflicting locks. A supervisor failure shuts down its workers. No public deployment, production fault-tolerance claim or independent security audit follows from these tests.

## Native verification with a bounded local journal

For the supervised compatibility mesh, set OTH_RUST_VALIDATOR to 1 and pin the
trusted executable digest in OTH_RUST_SHA256. Use an encrypted Suite 04 enrollment.
A missing executable, digest mismatch or incompatible enrollment prevents startup.
The first two validators of a four-seat mesh and the first three of a seven-seat
mesh retain complete archives. Every remaining validator can use the configured
pruning interval after all archives verify the certified segment.

On restart a pruned validator reopens the archives read-only and compares each
discarded height against its own retained hash. It checks the complete block body
and votes from every archive. The pinned Rust replica executes the full chain from
genesis through the signed anchor and local tail before opening peer transport.
A missing archive or mismatched hash prevents startup. The nativeReplayed counter
reports this startup work separately from the local checkpoint replay count.
This design trades cold-start time for local disk space in the supervised mesh.
It does not prune the standalone Rust validator journal.

The default isolated operator drill forbids subprocesses. The separate native
test profile starts a digest-pinned Rust replica for the enrolled genesis and
revokes subprocess creation before reading credentials. Each server verifies
revocation again when attaching the replica. Run these tests only on a trusted
checkout using a runtime with revocable child-process permission.
