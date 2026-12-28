# Orethium local release desk

**Workspace preview** · [Open preview on port 19748](http://127.0.0.1:19748/). The standalone package uses the same default. Keep older installations and wallet backups separate.

**Local testing only · Public testnet closed · Mainnet on hold**

Open the [80-item implementation checklist](CHECKLIST.md) to review each deliverable, current limitation and supporting test record.

The four validators run on one computer. Each fresh installation creates its own ledger. OTH in this build is test currency. All review requests, funding proposals and disclosure procedures here are local drafts. No outreach, grant, bounty or external approval is recorded.

| Audience | Start here | What to record |
| --- | --- | --- |
| Testers | [Release notes](RELEASE-NOTES.md) · [Community test](COMMUNITY-TEST.md) | A transfer receipt and any confusing steps |
| Operators | [Onboarding](OPERATORS.md) · [Monitoring and recovery](MONITORING.md) | Genesis pin, replay, outage and recovery results |
| Wallet developers | [Wallet and Kit review pack](WALLET-REVIEW.md) | Signing, display and integration feedback |
| Program reviewers | [Grant fit](GRANT-FIT.md) · [Ecosystem governance](ECOSYSTEM.md) | Evidence, scope, conflicts and proposed milestones |
| Security reviewers | [Private reporting and bounty draft](SECURITY.md) | Safe intake and launch prerequisites |
| Release owners | [Genesis and supply](GENESIS.md) · [Mainnet decision](MAINNET.md) | Parameter choices and unresolved blockers |

## Reading the evidence

Check [the evidence directory](../evidence/) against the exact archive under review. Use the timestamps and environments inside each report. A missing file means the result is unverified for that archive. Keep reports from different builds separate.

| File | Question answered | Boundary |
| --- | --- | --- |
| [tests.txt](../evidence/tests.txt) | Which automated cases ran and passed? | Only the recorded test run |
| [browser.json](../evidence/browser.json) | Which browser interactions were exercised? | Browser automation on the recorded host |
| [explorer.json](../evidence/explorer.json) | Can users inspect issued tokens, activity, rankings and receipts? | Local market data and browser views |
| [assets.json](../evidence/assets.json) | Do token grants, transfers, locks, releases and burns reconcile? | Test assets on one local network |
| [media-ui.json](../evidence/media-ui.json) | Do public files round-trip and do portable proofs verify? | Text, PNG and WebM fixtures plus local signing and verification |
| [identity.json](../evidence/identity.json) | Can users confirm, check and revoke a read-only wallet session? | Local browser profile and disposable signer |
| [polish.json](../evidence/polish.json) | Are compact headers, search, help and navigation usable across the tested widths? | Chrome viewport checks at 320, 390, 768, 1,024 and 1,440 pixels |
| [review.json](../evidence/review.json) | Which source and specification checks ran? | [Mechanical review](../REVIEW.md), no external certification |
| [mesh.json](../evidence/mesh.json) | Did the local peers exchange votes and recover after interruption? | Four processes under one operator |
| [performance.json](../evidence/performance.json) | What did suite 04 achieve on a single host? | Archived 0.6.0 trials. Distinguish signed transactions from recipient credits |
| [sustained.json](../evidence/sustained.json) · [larger batches](../evidence/sustained-40.json) | How did throughput and receipt intervals vary over a minute? | Two archived 0.6.0 runs on one machine |
| [throughput.json](../evidence/throughput.json) · [individual trials](../evidence/throughput-trials.json) | How did batch size and overlapping signing affect throughput? | Archived v0.5 ML-only fixture with warm connections, HTTP excluded |
| [quorum.json](../evidence/quorum.json) · [archived baseline](../evidence/baseline-030.json) | Which detailed measurements underlie the featured result and historical comparison? | Workload and version vary |
| [servers.json](../evidence/servers.json) | Did separately initialized validators recover after abrupt leader loss and verify signed HTTP submissions? | Archived 0.6.0 run with four encrypted suite 04 server homes on one physical host |
| [gpu.json](../evidence/gpu.json) | Which WebGPU adapter and synthetic SHA-256 test vectors were checked? | Chrome shader correctness only |
| [phone.json](../evidence/phone.json) | Did the offline miner accept public jobs, stop on request and produce a valid solution? | Browser viewport, no physical device |
| [field.json](../evidence/field.json) | Were CPU, GPU and offline proofs claimed and spent through the web client? | Isolated local wallet, community intake and server drill |
| [readiness.json](../evidence/readiness.json) | Do the selected sources, ledger allocation and synthetic review exercise agree? | Unsigned rehearsal summary, no public launch |
| [health.json](../evidence/health.json) | What did the local status probe observe? | Point-in-time sample |
| [emission.json](../evidence/emission.json) | Can the full 800 million OTH be mined by the final cutoff? | Synthetic calendar-based slots assuming valid, accepted claims |
| [agility.json](../evidence/agility.json) | What did the dual-key checkpoint exercise sign? | Disposable key rotation |
| [economics.json](../evidence/economics.json) | How did balances and the reserve change under the scripted schedule? | Synthetic ledger exercise |
| [upgrade.json](../evidence/upgrade.json) | Which wallet, staking and application flows finalized? | One disposable development chain |
| [operators.json](../evidence/operators.json) | Did three separate operators recover from loss of a fourth? | Shared initializer, computer and filesystem |
| [wallets.json](../evidence/wallets.json) | Which offline signing clients and artifacts were checked? | Native runtime validation pending |

## Review a candidate

Use [Server tests](http://127.0.0.1:19748/operations) to repeat the temporary HTTP server exercise and [Throughput](http://127.0.0.1:19748/operations/speed) to inspect saved trials. The [Readiness view](http://127.0.0.1:19748/operations/release) summarizes local release checks. See [release-tool commands](../release-tools/README.md) for the source manifest, archive checksums, genesis, sample ballots and the public gate.

Run all commands in this folder's guides from the project root. Review any file before sharing. Exclude private keys, browser storage, wallet backups, session data, machine paths and merchant records.

## Reading the performance figures

For the archived 0.6.0 results, read [the performance guide](../PERFORMANCE.md), [suite 04 measurements](../evidence/performance.json) and [standalone HTTP measurements](../evidence/servers.json). Run `npm run benchmark` to measure the supervised suite 04 HTTP trials on the current build. The standalone drill has two warm-up batches and six timed batches of 16 individually dual-signed transfers. It includes signing, HTTP submission and commit acknowledgment. The separate commit-only rate starts after signing. Reproduce with `npm run test:servers`.

A `multiTransfer` is one signed transaction with one nonce and up to 2,048 recipient credits. Compare transaction rates separately from credits per second. The v0.5 [ML-only results](../evidence/throughput.json) and [earlier hybrid fixture](../evidence/hybrid-benchmark.json) have different signature profiles and timing boundaries. They are historical context. Each workload uses local test assets on one host. It cannot establish public capacity, remote validator performance or physical KME latency.

### Mining and validator roles

The [browser exercise](../evidence/field.json) uses a disposable installation. See [the community exercise](COMMUNITY-TEST.md#optional-work-exercise) for WebGPU and CPU controls, [the phone instructions](../miners/README.md) for automatic pairing and manually returned jobs, and [pool settlement](../pool/README.md#automatic-settlement) for weighted payouts. Physical device performance and battery usage remain unverified.

Genesis issues 200 million OTH. Signed work can issue up to 800 million more over exactly 50 UTC calendar years. Each of 25 two-year eras contains 105,192 slots lasting about ten minutes. The initial maximum is 3,802.570652 OTH per proof. [The model](GENESIS.md) shows how participation changes actual issuance. The adaptive difficulty policy is experimental. Three enrolled validators must certify each block.

### Release decision

The [public release assessment](MAINNET.md) remains on hold. Review the [local rehearsal](../evidence/readiness.json), [Node run](../evidence/tests.txt), [Rust run](../evidence/rust-tests.txt) and [interoperability record](../evidence/rust-interop.txt) for the exact cases exercised. The [KME integration](../transport/QKD.md) uses simulated key delivery. The [confidential job interfaces](../runtime/CONFIDENTIAL.md) ship without an execution engine or proof provider.
