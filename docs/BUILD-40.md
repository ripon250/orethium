# Orethium 0.11.0 · Build 40

Experimental local Devnet. Work with disposable test assets only. The Rust executable serves the full website, the local JSON interfaces and the four or seven independent validator processes. Browser screens and extensions ship compiled TypeScript. The source tree also includes a Node.js compatibility server, SDK, test harnesses, platform clients and release tooling.

## Linux and compatibility

Linux x86-64 operators can use the standalone Rust archive with the included run-role launcher and systemd templates. The executable embeds the web assets. The new catalog contains 16 payloads including the checksum list, plus the signed manifest. Do not mix prior release files or reuse an older manifest pin. Prior source and databases remain in their own environments.

## Start the Windows x64 kit

Check the catalog against a trusted SHA-256 pin and check the executable against the digest in network/release-pin.mjs. Use PowerShell 7.4 or newer. In a source checkout place the verified Windows executable in rust/target/release first. From the extracted kit run the following command once.

```powershell
./Start-Rust.ps1 -Initialize -EnableLocalFaucet -EnableMarketArchive
```

Open http://127.0.0.1:20040/ and save the printed genesis pin independently. The launcher reserves ports 27400 through 27416. Use a separate directory and non-overlapping port ranges for each network. Stop with Ctrl+C. On subsequent starts use the same arguments without -Initialize. Protect the private directory under LocalAppData/Orethium/private-devnet-40. Windows binds the encrypted launcher secret to the current profile. The private validator data, DPAPI file, recovery phrases and keys must never enter packages, reports or version control.

To mount the local catalog add -Downloads DIRECTORY and -ManifestSHA256 DIGEST together. Obtain the exact lowercase digest of Orethium-0.11.0-Builds.json through a trusted channel. From the extracted kit run these commands with real values in place of the capitalized arguments.

```powershell
./oth.exe catalog DIRECTORY DIGEST
./oth.exe reader GENESIS_PIN 27410,27411,27412,27413 27419
```

The second command starts an optional loopback reader. Never expose the local faucet or development RPC directly to the internet. The four-seat faucet is opt-in and moves treasury funds. A new enrollment has its own genesis and balances. Check the network before sending test assets.

## Build 40 native services

Both Windows shortcuts use the Rust supervisor. Start-Orethium.cmd leaves the treasury faucet disabled. Start-Preview.cmd enables the four-validator local faucet. They share one Build 40 enrollment, so run only one at a time. Both start the reader and signed gateway. Use the explicit --compat switch for the separate historical Node environment. Never point the two environments at the same data directory.

An optional pilot link provides a read-only view of the seven-validator network. Start the pilot first in its own new directory. Keep the printed genesis pin in an independent record. In a second shell use the exact 64-character lowercase pin for PILOT_HASH. Replace the example paths with private, absent directories for first use.

```powershell
./Start-Rust.ps1 -Initialize -Seats 7 -BasePort 27500 -SitePort 20140 -ReaderPort 27519 -GatewayPort 27518 -DataDirectory "$env:LOCALAPPDATA/Orethium/pilot-40"
./Start-Rust.ps1 -Initialize -EnableLocalFaucet -ReaderPort 27419 -GatewayPort 27418 -PilotGenesis PILOT_HASH -PilotRpcStart 27510 -PilotSitePort 20140
```

A seven-seat launch defaults to no treasury access. Add -EnablePilotFaucet only to the separate pilot command to allow 100 test OTH per request via /api/testnet/demo-coins. On the command line use --pilot-faucet. The four-seat switch cannot enable this. The pilot can be queried through the primary site, but signing and submission require the direct pilot origin.

Omit -Initialize on every subsequent start. The homepage verifies the pilot through its own replay cursor. The network switch opens an explicit link to the separate pilot site. Confirm the genesis and selected account on that site before signing. The Devnet does not proxy wallet or treasury writes into another committee. A pilot outage leaves the primary Devnet available. The launcher's port and genesis settings must come from a trusted operator.

Readers and gateways accept up to seven distinct validator RPC sources, capped by the enrolled committee. The supervisor supplies all seats. Quorum remains three of four or five of seven. Changes to a peer connection never authorize a new genesis.

## Native launch without a JavaScript host

The Rust binary accepts a pinned enrollment and derives its validator ports, seat count and genesis from that enrollment. Use a trusted local secret provider that writes one passphrase line of 20 to 1,024 bytes to a private pipe. Do not put the passphrase in a command, process environment, script or terminal history. Keep the same secret for every restart. The example uses a placeholder provider named Read-OperatorSecret. The enrollment directory must be new on the first invocation.

~~~powershell
Read-OperatorSecret | ./oth.exe node init ./private-validator-data 4 27400
~~~

Keep the printed commitment and genesis outside the enrollment. Verify them independently before using the site. Use the recorded commitment in place of COMMITMENT below. A second init will refuse to overwrite an existing enrollment.

~~~powershell
Read-OperatorSecret | ./oth.exe local ./private-validator-data COMMITMENT 20040 27419 27418 --no-faucet --foreground
~~~

The three ports correspond to the website, read-only replica and signed gateway. Set either optional service port to zero to disable it. The foreground process stays up after the secret provider exits. Stop it with Ctrl+C. For application-managed lifetimes use --supervised and keep stdin open after sending the passphrase. Closing the pipe stops all services. Both paths reject remote rosters, duplicate ports and the four-seat faucet on seven seats. The Windows launcher still provides DPAPI enrollment and process supervision. The separate TypeScript command-line adapter keeps its existing encrypted vault layout, while Rust now starts and monitors its committee and signs and verifies its one-time treasury funding requests.

## Native monitoring and funding

Use the original local validator directory and public commitment. The following example collects twelve observations separated by five-second waits. It never opens a signing vault. Every RPC source gets a separate Rust replica, checked from the enrolled genesis on the first poll and advanced incrementally. The output distinguishes lagging seats from missing or unverified sources. Three of four or five of seven must show the latest verified state. If the tip changes during a poll, repeat at a quiet tip.

~~~powershell
./oth.exe cluster monitor ./private-validator-data COMMITMENT 12 5000
./oth.exe trial verify ./operator-trial EXTERNAL_ANCHOR
~~~

The second command verifies the existing local operator trial format without a JavaScript runtime. Save the latest anchor separately when running the source test driver. The verifier checks the order and exact file digests, two scheduled outages, withdrawal, replay, measured time, block counts and per-seat growth. A matching local report does not certify physical independence or software provenance.

Local funding checks the enrolled committee before dispatch and can select a synchronized alternative when seat 1 is unavailable. A lost receipt must be reconciled with the printed ID before retrying. A sequence is never automatically advanced on a failed response.

## Native payment stream

Use a dedicated local network and disposable wallets. Supply one complete, newline-terminated JSON array per batch. Each line may contain 1 to 48 signed Suite 04 transfers and at most 3 MiB. Wallets must include the correct network and consecutive nonces. The Rust process receives signed transactions only. Keep both the input file and the reconciliation log private.

~~~powershell
Get-Content -Encoding utf8 ./signed-transfers.jsonl | ./oth.exe cluster stream ./private-validator-data COMMITMENT
~~~

Rust verifies the replayed quorum before choosing an endpoint. It checks the entire batch and simulates it in sequence before dispatch. Each confirmed output includes the ordered transaction IDs and the matching validator IDs. Another writer may advance the head during confirmation. On error, stop and look up the original IDs before deciding which transfers remain outstanding. Prior confirmed lines stay committed. No automatic resend occurs.

### Automatic grouping and receipt recovery

```powershell
Get-Content -Encoding utf8 ./signed.jsonl | ./oth.exe cluster queue ./private-validator-data COMMITMENT 15
Get-Content -Raw -Encoding utf8 ./ids.json | ./oth.exe cluster reconcile ./private-validator-data COMMITMENT
```

For the queue, write one signed transfer object per line, each no larger than 64 KiB. Terminate the final line. The wait parameter is 1 to 1,000 milliseconds from the first item. Reaching 48 items or end of input closes a partial group immediately. The wait bounds collection only. It excludes execution, network time and finality. Keep a private log of each signed ID before submitting. Use separate processes for independent network enrollments.

For reconciliation, pass a JSON array of 1 to 48 unique uppercase transaction IDs. Rust compares indexed receipts across independently replayed replicas at a matching quorum head. Results retain the requested order. A missing recent receipt requires an authenticated history lookup. Never treat it as evidence that the payment failed. Neither command resubmits an uncertain transfer.

### Adaptive collection

```powershell
Get-Content -Encoding utf8 ./signed.jsonl | ./oth.exe cluster queue ./private-validator-data COMMITMENT 20 --adaptive
```

Use this option for uneven traffic. Collection stops after a gap of three milliseconds for the first payment on four validators or five milliseconds on seven. The gap falls to three milliseconds after the second item and two after the eighth. The original maximum collection time still applies. The input channel holds at most 48 waiting payments. A blocked producer may wait for the preceding group to finish. There is no deadline guarantee for consensus.

A full group that takes over 500 milliseconds to confirm on four seats or 650 on seven halves the target, down to 12. Full groups that finish below half that limit raise the target by six, up to 48. The settings are local scheduling heuristics. They never change the quorum or signature policy. Without the flag the fixed collection deadline and 48-item cap still apply. A later invalid line cannot undo a group already confirmed.

## Recorded quorum checks

~~~powershell
./oth.exe cluster observe ./private-validator-data COMMITMENT 60 1000 ./observations.jsonl
./oth.exe cluster inspect ./private-validator-data COMMITMENT ./observations.jsonl EXTERNAL_ANCHOR
~~~

Retain the printed SHA-256 on a different trusted system. The recorder creates a fresh file and synchronizes its contents to disk before printing the final anchor. A failed capture leaves an incomplete file. Choose a new filename when restarting. Inspection requires the original enrollment, expected anchor, complete sequence and a valid quorum partition at every sample. These records describe observed local health. They cannot certify independent operators or replace a signed external review.

## Compact history and capacity estimates

Use a stopped seat with its original passphrase and commitment. See [the recovery guide](JOURNAL-40.md) before writing any new records. Build 40 supports bounded history compression and can move a verified prefix out of the hot file and preserves the previous public snapshot encoding. It can stage a verified prefix on a separate mounted disk and restore the combined history to a new file. Staging alone frees no space. Capacity includes both tiers and excludes the hot marker overhead. Earlier executables need a compatible backup to roll back.

~~~powershell
Read-OperatorSecret | ./oth.exe capacity ./private-validator-data/seat-1 COMMITMENT 100 30
Read-OperatorSecret | ./oth.exe node snapshot-compact ./private-validator-data/seat-1 COMMITMENT ./history-35.oth
~~~

The capacity command replays the authenticated journal before estimating bytes for the requested transactions per second and days. It counts finalized transactions once each, includes header and certificate overhead and excludes external archives, databases and backups. The estimate is null for a chain with zero transactions. Read byte counts as decimal strings. The ratio reflects the observed traffic mix. It cannot predict a different sender mix or batching policy.

## Native service lifecycle

The Windows launcher verifies the executable, checks the enrollment and obtains the local passphrase from DPAPI. The new Rust command takes care of the child processes on Windows. It can also be started from a local process manager on another operating system after building and authenticating the executable. Use the same OS identity and private directory each time. The service contract is as follows.

~~~text
oth devnet VALIDATOR_DIRECTORY COMMITMENT GENESIS BASE SEATS SITE READER GATEWAY --no-faucet --supervised
~~~

Pass a single passphrase line on a private pipe. Keep the pipe open until shutdown. Never put a secret into a command argument, shell history or environment variable. Closing the pipe stops the supervisor. Use --local-faucet only for a disposable four-seat development network. The site receives the secret only when the faucet is explicitly requested. Reader and gateway credentials are never required. The supervisor launches the same verified executable with an empty child environment except for required Windows system and site configuration.

BASE is the start of the committee port range. Reserve BASE through BASE+16. SITE is required. READER and GATEWAY each accept 0 to disable the service. Active ports must be distinct, unprivileged and outside that range. The supervisor rejects a mismatched commitment, genesis, peer base, role or seat count. The readiness line identifies the binding, suite, ports and local faucet policy. A supervised service failure stops the group. This supervisor is for local testing. Independent operators must run individual seat processes and keep their own vaults.

## Decisions made before finality

Every standalone payment and vote requires ML-DSA-65 and SLH-DSA-SHA2-192f. Each validator checks both signatures against its enrolled keys, replays the candidate, enforces election and time rules and durably reserves its vote before signing. Three of four or five of seven seats are needed for finality. A short-lived prepared result can be reused only for the same complete ordinary body, including the wallet signatures, parent, timestamp, state root and hash. Certificate verification is mandatory. Handoffs run separately. A storage error blocks publication.

Large batches can prepare journal bytes alongside validation. Each voter checks the proposal commitment before executing a fresh body. Signature verification uses bounded workers. Public key expansion can be reused only for an exact key match. Only verified records reach durable storage. A forwarding validator can return its own most recent certified block directly after durable commit. Historical reads and restarts verify the journal. The benchmark measures separately signed transactions, including wallet signing, submission and receipt checks. Do not count payout recipients as separate transactions.

## Browser trust and history

Verify the genesis pin on first use. The browser checks successive committees against authenticated history before trusting successor votes. Use the current signed state and recheck the final receipt after any disconnect. Stop on a conflicting pin, missing proof or failed signature. The optional market index rebuilds from verified blocks. GET /api/markets/archive reports its status. A tip change invalidates a pinned page. Startup and disk limits are described below. See the [archive guide](ARCHIVE-25.md) and [API reference](../API.md).

## Qualification and independent reviews

Use separate hosts and administrators for a field test. Provision a private enrolled network, compare genesis and roster pins offline, shut down the original operator and submit a new signed transfer and mining claim through a surviving operator. Compare the finalized height, block hash, balances and state root on an independent reader. Rejoin from the pinned public archive and check replay. Multiple processes on a single machine provide local recovery evidence only.

The separate field-trial and eight-reviewer evidence tools require build number 40 in their context. Old contexts cannot authorize a new candidate. All local reviewers and simulated operators in tests use temporary keys. The browser can verify up to 64 handoffs and requires the complete signed history at first sync, with a 131,072 block initial verification limit. Rust independently verifies state execution.

For source review, obtain the source manifest digest from npm run review:source in a clean checkout. Obtain the two reviewers' Suite 04 key fingerprints independently. Check each report's SHA-256 against the signed report field. Save the two statement objects in pin order as a JSON array with exactly publicKey, report and signature. Use canonical Base64 for the key and signature. The signed bytes are the UTF-8 domain OTH/OFFLINE-REVIEW/1, a zero byte and the canonical compact JSON object containing report and subject in that order. Both digest values are lowercase hex.

```powershell
./oth.exe reviews MANIFEST_SHA256 REPORTS_JSON PIN1 PIN2
```

This offline verifier rejects duplicate reports, shared component keys, publisher pins and either damaged signature. It cannot establish the reviewers' identities, independence or review quality by itself. It never authorizes public launch. The distribution catalog uses a separate development key. Windows Authenticode, production Android signing, iOS provisioning, physical device validation, external audits and independent operator trials require their own evidence.

## Run the native services together

The site, verified read replica, and submission gateway can run under one Rust supervisor. The following example adds the latter two services to an **existing** four-seat enrollment. Stop its running supervisor first. For a fresh dedicated directory add `-Initialize` once.

```powershell
./Start-Rust.ps1 -EnableLocalFaucet -EnableMarketArchive -ReaderPort 27419 -GatewayPort 27418
Invoke-RestMethod http://127.0.0.1:27419/api/status
Invoke-RestMethod http://127.0.0.1:27418/api/capabilities
```

Both extra ports default to disabled. The reader accepts no writes. For the Android companion select 27419 and compare the genesis shown on the trusted computer. Only use a local or privately forwarded test connection. The gateway accepts approved signed actions on loopback. Never give it a wallet key. These replicas each follow up to seven sources, limited by the enrolled committee. All seats remain subject to the normal quorum rule. An unavailable source cannot lower the threshold. The supervisor closes its other children if one service exits.

### Sharing a block with other wallets

The TypeScript SDK method `NativeGateway.submitGrouped(head, signedTransfer)` opts into a short queue on the Rust gateway. The corresponding JSON-RPC method is `oth_submitGrouped`. Supply the last verified tip and a one-element array containing the ordinary Suite 04 transfer. Do not submit a multi-transaction list or a mining claim through the queue. For all-or-nothing lists use `submitVerified` or `submitActions`.

The queue collects up to 16 requests for up to eight milliseconds. Every candidate is executed independently against one pinned parent before it can reserve its sender and recipient. The engine checks the aggregate again, submits it once and verifies the returned block, certificate and resulting state. An accepted request receives only its own ID, its zero-based index, the total number of transactions, the previous tip and the new certified head. Check the receipt against the independent reader. For conflicts, timeouts or lost responses reconcile the original ID before signing anything new. A timed-out connection may still have reached a validator.

The loopback TCP connection deadline is now 50 ms. Private machine-to-machine connects retain their 1,200 ms deadline. This does not shorten authentication, signing, durable journal writes or certificate checks. The proposal worker can check a large immutable body's hash while the main thread replays the actual signed transactions. A failed check leaves the published head unchanged.

## Market history and storage

The optional archive stores authenticated pages of 64 row references per market. Its upper bounds are eight million rows, 4 GiB of combined event and index data, 8,192 markets, 250,000 distinct market and trader pairs and 16,384 outstanding positions. The first limit reached stops that optional history service. Query `/api/markets/archive` before relying on its coverage. Index pages persist only for the life of the process. Startup rebuilds them from verified history. Never discard active validator journals to reclaim space.

A release test indexed 250,001 synthetic events exceeding 128 MiB, then checked both ends of the history. This crosses the prior limits. Full-capacity operation, multi-day growth and real disks on independent hosts still need measurement.

## Field trials and reviews in Rust

The Rust CLI verifies detached evidence without Node.js. These are offline tests. They open no network listeners and accept no private keys. Use independently supplied source and context SHA-256 pins. Obtain both through an authenticated channel separate from the report directory. SHA-256 digests in the following commands use 64 lowercase hex digits. The source digest is the exact source manifest SHA-256, distinct from the archive ZIP hash. Obtain the latter separately from the release catalog.

```powershell
./oth.exe field SOURCE_SHA256 FIELD_CONTEXT FIELD_CONTEXT_SHA256 CERTIFIED_BLOCK FIELD_REPORTS
./oth.exe review-panel SOURCE_SHA256 REVIEW_CONTEXT REVIEW_CONTEXT_SHA256 GENESIS CATALOG_JSON REVIEW_REPORTS
./oth.exe qualify SOURCE_SHA256 REVIEW_CONTEXT REVIEW_CONTEXT_SHA256 GENESIS DOWNLOAD_DIRECTORY REVIEW_REPORTS
```

Use the documented context schema and the Rust preparation commands in OPERATORS-40.md for detached signing messages. Keep contexts immutable. File pins cover their exact bytes. Both contexts must name build 40. Regenerate older review packets. The Build 40 panel tools agree on the documented single zero byte after OTH/REVIEW-EVIDENCE/1. A literal backslash and digit zero from earlier preparation tools are rejected. The field verifier validates the pinned committee, the certified payment, and matching signed observations from at least two host reviewers and one device reviewer. A report describes a human observation. Cryptographic verification cannot prove that two hosts were physically separate.

The review panel covers protocol consensus, cryptography, economics, public operations, governance, custody, mobile release and public testnet. Each reviewer supplies a unique ID such as `r01`, two independent public key components, the exact binary report, a compact JSON statement and its detached Suite 04 signature. File names for that example are `r01.report`, `r01.json` and `r01.sig`. The context expires within 14 days. The CLI rejects repeated reports, reused components, invalid windows, wrong subjects and changed statements. `review-panel` checks attachments and statements only. `qualify` additionally checks the pinned signed catalog and all its local files. Examine every role listed in `unresolvedRoles`. Even a clean review leaves public launch disabled.

## Native source and evidence review

The Windows Rust release runs these checks directly. Use the extracted full source for ROOT. Verify the executable digest independently before using it. The source command reads only the build inventory compiled into the verifier. It verifies the content and path of each listed file. An unpinned inspection computes a digest for comparison. A pinned check fails on drift. Verify the digest of the complete release archive separately because generated evidence and additional files fall outside the inventory.

~~~powershell
./oth.exe source ROOT
./oth.exe source ROOT TRUSTED_SOURCE_SHA256
./oth.exe readiness ROOT TRUSTED_SOURCE_SHA256 PANEL PANEL_SHA256 GENESIS_FILE DOWNLOADS REVIEW_REPORTS TRIAL TRIAL_SHA256 CERTIFIED_BLOCK TRIAL_REPORTS
~~~

Use the eight-reviewer context for PANEL and the field context for TRIAL. GENESIS_FILE contains the pinned genesis state object from the trial. The trial must use the original committee. An operator handoff requires a separate trial. Each entry in the review directory must include the statement, signature and original report. Supply the separate field statements and signatures in TRIAL_REPORTS. Use independent, fresh challenges and an out-of-band digest for each context.

The Rust verifier checks every catalog member, both context windows and the original roster against the pinned genesis. It requires distinct public key components for the committee, payment, field observers and panel. The combined command requires both Android and iOS field statements in addition to at least two hosts. The narrower field command accepts a single mobile platform. Both commands only verify signed observations. They cannot establish physical independence, artifact provenance on the phone, platform signing, complete trial history or review quality. Examine unresolved roles and verify inclusion on a separate reader. A successful command leaves public launch disabled.

## Recovery and availability

Follow [journal and snapshot recovery](JOURNAL-40.md) to save the latest checkpoint separately, verify packed public history and bootstrap a new observer. V2 records retain all hybrid signatures. Older journals can be read, but earlier executables cannot read V2 frames. Back up data before opening it. See the [operator trial guide](OPERATORS-40.md) for a continuous trial or independent fault simulations. A successful single-PC trial leaves the independent-host requirement open.

## What still requires external work

Run the operator trial under separate administrators on separate enrolled machines. Compare signed observations with offline genesis and roster pins. Commission independent protocol and wallet reviews. Verify physical Android and iOS launch, cancellation, tamper rejection and signed payment using disposable accounts. Sign production applications under the intended publisher identities, verify the signatures on clean devices, and obtain separate approval for genesis, governance and incident response. Local fixtures cannot satisfy those requirements.

The Rust kit covers this standalone network and its services. The repository still maintains a separate Node.js compatibility network, integration and build tooling, browser and SDK TypeScript, and platform-specific clients. Legacy compatibility data belongs to that original network. Keep it separate. This release provides no automatic database migration or mainnet activation.

## Reproduce the local tests

From the full source tree install locked dependencies, use Node.js 24.21 or newer and a compatible Rust 2024 toolchain, then run the following commands. Browser tests need Chrome. Run performance trials on an idle machine, alternate release order and record all runs with the same flags.

```powershell
cargo test --locked --release --manifest-path rust/Cargo.toml
npm run typecheck
npm test
node tools/site-check.mts --browser
node tools/handoff-check.mts --browser
node tools/gateway-check.mts
node rust/operator-interop.mjs rust/target/release/oth.exe --stake --soak
node rust/operator-interop.mjs rust/target/release/oth.exe --stake --soak --seven
node tools/native-rate.mjs rust/target/release/oth.exe 32 --size=32 --pipeline
```

Keep a single reusable target directory, disable incremental compilation for release-only builds and use the storage inspection command before cleaning build artifacts. Retain the signed catalog, its complete set of members, your private enrollment and every required journal. See the [previous operations guide](BUILD-25.md) for supplementary commands. Use this build's ports and storage directory.

## Upgrading

See [compatibility and replay](COMPATIBILITY-40.md) for native migration, operator failover, published archives and the limits of the cross-host tests.

## Verify a local release

Use the executable for your architecture from a verified release. Keep the source tree at the matching tag. Obtain both SHA-256 values independently of the directory under test. Use the release source digest for the reviewed tree and the digest of the signed catalog for the download directory.

```
oth inspect-release ROOT SOURCE_SHA256 DOWNLOADS CATALOG_SHA256
```

Require a zero exit code. The Rust check verifies its runtime binding, the reviewed sources, catalog signatures and payloads together. A compromised executable could misreport its own identity. Check its file hash using an independent trusted program before execution. The Devnet publisher does not establish production ownership or approval. This procedure complements the offline Python verifier and the independent platform signing process.

## Native encrypted addition

This experimental service runs independently of the web wallet. Use disposable accounts on a private workstation. The Rust command consumes newline-delimited JSON-RPC 2.0 on standard input and replies on standard output. It never listens on a network socket. An operator supplies an immutable network and tip for one offline session. Stop the process and obtain current independent pins when that snapshot expires.

From a source checkout build both programs, then run the interoperability test.

~~~sh
cargo build --locked --release --manifest-path rust/Cargo.toml --bin oth
cargo build --locked --release --manifest-path privacy/Cargo.toml
node rust/proof-check.mjs rust/target/release/oth privacy/target/release/orethium-private-add
~~~

On Windows use the .exe suffix for each executable. The test creates a disposable signer. It exercises both the small profile and the unsigned 16-bit client, tests either signature failing, rejects replays and checks cancellation.

For a private session launch the following command through trusted local software. Supply an absolute executable path in a protected, read-only directory, its independently approved SHA-256 digest, a Base64 Suite 04 public bundle and two lowercase 64-character network and tip pins. The operator controls the program and all parent directories. No caller-supplied worker URLs or secret arguments are supported.

~~~sh
oth proof-rpc WORKER_PATH WORKER_SHA256 PUBLIC_BUNDLE NETWORK TIP
~~~

Use numeric request IDs. Call orethium_blindProofCapabilities before submitting signed encrypted jobs. The same submit, poll, get-result and cancel method names as the local compatibility service work through this pipe. The caller must keep the pipe private. All calls use the pinned context, including subsequent digit requests. The service does not refresh chain state or attest that its tip is current.

The queue holds at most 16 unexpired requests, with one executing at a time. An authorization must expire within 60 seconds. A submitted task has up to 30 seconds to complete. Cancellation reserves the nonce until expiry. A restart clears session memory. Never use this protocol as an authorization for ledger writes. An expired request, invalid proof or interrupted digit aborts the calculation.

Eight authenticated encrypted two-bit jobs support one pair of 16-bit inputs. The trusted client checks the digit proofs and handles carries locally. The proof checks the limited arithmetic relation. No threshold decryption, general private contract, production confidentiality or zero-knowledge guarantee is claimed. Read runtime/CONFIDENTIAL.md in the source tree before testing.

## Release boundaries

The Rust executable runs validators, verified readers, the local website and a signed gateway. The separate proof worker is built from the optional privacy crate. Browser and device interfaces, SDKs, test drivers and the optional compatibility server still use their platform languages. The command in this section does not enable a provider on the browser RPC.

External reviewers, independently operated hosts, publisher identities, real devices, administrator approval of genesis and upgrade controls, hardware quantum links and public testnet evidence must come from outside this local rehearsal. Use no real funds.
