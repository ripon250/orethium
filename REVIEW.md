# Orethium 0.11.0 · Earlier local review

See [Build 15](docs/BUILD-15.md) for current results. The following counts are from the previous local baseline.

The [network operating guide](NETWORK-20.md) covers this build. The [Node suite](evidence/tests11.txt) passed 312 tests and the Rust library passed 28. The [source review](evidence/review.json) contains syntax, lock, registry, OpenAPI and manifest checks. The [shutdown exercise](evidence/continuity.json) and [browser payment test](evidence/continuity-ui.json) used disposable local data. No independent audit was performed.

## Lint and dependency checks

The original scan reported 73 findings across 29 files. All 50 project findings were resolved in source. The same scan after the dependency preparation below also cleared the 23 reports in locally installed assets. It ran with the original rules and no inline suppression.

- The 48 assignment callbacks now separate changes from their return values. The network, reader, mesh, server and preview close methods each keep a single in-flight promise. A Shield account keeps its current profile until a new profile is needed.
- The two character filters now check control codes explicitly. Regression tests cover all 65,536 UTF-16 code units for spreadsheet exports and signed text, including multiline messages.
- The 15 Playwright control-character reports covered 59 bytes in five bundles. Hexadecimal escapes retain the original decoded values. The eight empty CSS blocks were redundant animation endpoints and two unused rules in a PNG coverage report.
- The media publication test waits for the recorder to produce data and confirms the fixture dimensions before checking video previews, publication and downloads.

For a full development install with npm, use the following sequence.

```sh
npm ci --ignore-scripts
npm run lint:prepare
npm run lint:verify
npm run typecheck
npm test
```

[Asset preparation](tools/lint-assets.mjs) is an explicit local development step. A fresh install restores upstream bytes. Run preparation again before scanning dependencies. Verification alone is read-only. The script checks both input and output SHA-256 digests for nine exact files and stops on unexpected content. It only touches installed Playwright Core 1.66.1 assets and the pngjs 5.0.0 report stylesheet under qrcode 1.5.4. It leaves the lockfile, upstream archives, signature libraries and node runtime unchanged. Review and repin the assets when changing versions. The separate lint report includes the scanner, original locations and per-item results.

## JavaScript and SDK review

The original TypeScript 5.9.3 run produced 1,234 diagnostics in 145 files among 253 inputs. Repeating that run after the fixes returned zero. The expanded check covers 257 project files and checks imported declarations. Run `npm ci` and `npm run typecheck`. Use `node tools/typecheck.mjs --json` for file names and exact locations. This is a JavaScript inference and declaration check. The SDK also passes a separate strict declaration check.

- The [browser wallet](web/app.js) separates files from text fields, invalidates changed offline drafts and uses single-use signing callbacks. The portable wallet checks its encrypted record again after asynchronous operations.
- [The device miner](miners/phone.js) validates relay totals and work fields. Stop clears the native callback. [Pool tests](pool/work10.test.mjs) cover damaged round data and counters.
- [Deposit tests](exchange/index.test.mjs) require a consistent checkpoint. [Merchant tests](exchange/notify.test.mjs) require independent signing components for notifications and acknowledgments.
- [SDK tests](test/services.test.mjs) confirm that client origins remain fixed and malformed notifications close the event stream. Reader and validator processes check IPC messages before using them.
- The signed ledger and both hybrid signature requirements remain in effect. A clean compiler result and passing tests have limited scope and cannot certify the absence of defects.

## Mining schedule and automatic credits

The [emission checks](evidence/emission.json) exercise all 2,629,800 reward slots in a 50-year synthetic calendar. A two-year era contains 105,192 slots. Enough valid claims release 800 million OTH on top of the 200 million OTH premine. Unclaimed units stay unissued when mining closes.

The [field checks](tools/field-check.mjs) exercise consecutive CPU, WebGPU and paired claims on a disposable ledger. The [relay tests](test/mining-relay.test.mjs) exercise pairing, expiration and credential separation. A miner needs only a temporary work token. The wallet signs and submits the claim. Keep the wallet open during paired mining.

## Follow-up authorization and reliability review

Review [development chain compatibility](ledger/README.md#compatibility-of-delegated-token-and-multisig-checks) before opening a different older database. A delegated token debit must satisfy the owner's signing policy. A controller handoff cancels outstanding multisig proposals already approved by that account. The mining schedule changes the genesis commitment. Start a fresh development chain for OTH/EMISSION/3. Keep old databases separate.

- The [web wallet](web/app.js) checks a full quorum certificate before displaying a finalized transaction. [Browser regressions](tools/flows-regression.mjs) cover partial certificates, cancellation during simulation, live token permissions and retry after an interrupted startup read.
- The [portable wallet](wallets/app.js) invalidates its signing session on a vault change in another window. Unreadable storage blocks new setup until reviewed.
- [SDK and exchange checks](test/integration08.test.mjs) cover existing invoice claims, uncertain writes, reader identity, checkpoint depth and certified transaction history. See [settlement receipts](API.md#settlement-receipts).
- The pool checks worker enrollment again after reading incoming data. The dashboard handles concurrent shutdown calls.

## Application maintenance

| Area | Changes and regression checks |
| --- | --- |
| Wallet and payments | [Browser checks](tools/flows-regression.mjs) cover interrupted submissions, cross-tab lock, damaged storage, stale invoices and the signing checkpoint. After an ambiguous response, check the original transaction IDs before retrying. |
| Sign-in and mining | A delayed check cannot log out a replacement session. Unrelated blocks preserve live wallet challenges, pending mining jobs and proofs. A changed mining context still invalidates work. |
| SDK and merchant tools | Payment, alias and sealed note actions retain their network. [Exchange tests](test/integration08.test.mjs) cover withdrawal validation. Stored notification receipts require both signatures. |
| Ledger and clients | Committee setup, zero-time revocations, Rust payment validation, fee precision, market quotes, escrow totals and settlement displays received updates. |
| Operations | Monitors check hybrid votes and transport. Read-only service shutdown, pool enrollment, historical difficulty and offline download verification have additional checks. |

The Node runner measured 90.53% line, 87.76% branch and 81.29% function coverage across the files loaded for that run. Browser, emulator and native runs have separate scopes. Windows executables are local unsigned builds, Android packages are debug builds and Apple archives contain source. This is a local development review. Public deployment requires independent assessment.

## Settlement and recovery update

| Previous failure | Updated rule | Regression evidence |
| --- | --- | --- |
| Two wallets paid one invoice | The recipient account records the exact amount and reserved reference once. All supported payment paths consult the same ledger state. | [Two successful simulations, one settlement, rejection after restart](ledger/invoices.test.mjs) |
| An interruption paid only some recipients | The current SDK signs the whole plan commitment into every part. Only a complete, valid plan pays out. A stopped prefix spends nonces and creates no credits. | [Expiry, order, policy, controller, digest and both signatures](ledger/atomic.test.mjs) and [credit history, restart and exchange scans](test/settlements.test.mjs) |
| Multiple guardian addresses came under one key | Controller changes remove affected seats and votes. Unaffected guardians retain their votes. Losing quorum cancels the pending deadline. A restored quorum begins a fresh 24-hour wait. | [Guardian and standby cases](ledger/shield.test.mjs) and [Rust controller checks](rust/src/verify.rs) |

An isolated test combined all three changes, restarted with a pending payout, completed it and compared the same pinned 11-block history in Node and Rust. Node replayed ledger execution and supply. Rust verified commitments, controller authority, signatures and votes. A separate 13-block test covered both guardian and standby recovery. See the [test record](evidence/audit11.json) and [measured performance](PERFORMANCE.md).

## App audit and repairs

| Area | Behavior verified after repair |
| --- | --- |
| Merchant checkout | An invoice QR keeps its original amount when a second tab creates an invoice. Lookup checks both the recipient and invoice ID when supplied. Settlement handles later blocks, detects repeat payments in finalized history and keeps the receipt visible after a failed refresh. |
| Payments and SDK | The multi-block sender checks the full list, memos, balance and wallet policy before submitting the first group. RPC notifications can return an empty HTTP 204 response. |
| Wallet and recovery | Setup checks for shared recovery controllers and expires after inactivity. Offline signing clears a previous request when a replacement file fails to load. |
| Markets and explorer | Open orders, quotes and voting data refresh without losing drafts. Order history and exports include fills and cancellations where applicable. Holdings include escrow and vesting. The app directory links to liquidity management. |
| Node and services | Proposal sizing applies before parallel processing. Synchronization handles large archived proposals. Database shutdown drains concurrent closes. Exchange indexing checks stored delivery and custody data. The worker handles uppercase transaction IDs. |
| Downloads and docs | Availability checks file contents as well as size. A new file selection supersedes pending results. Windows apps handle attachments correctly. API descriptions distinguish the read-only service from the full node. Liquidity guides explain withdrawals. |

The [browser results](evidence/audit11.json) include twelve regression scenarios, cross-tab changes and an interrupted refresh. [Layout checks](evidence/layout11.json) covered 133 app routes and 13 reader routes at five viewport widths. The [guide checks](evidence/guides11.json) covered 58 guides and 143 snippets. The [hero comparison](evidence/hero11.json) checks the original template and layout. The active preview retained its block 1 tip across restart. The older block 12 run below is historical evidence from another test installation.

### Upgrade and operating limits

Use the refreshed SDK and node together. Each old SDK submission of ordinary payments remains an independent authorization. Reconcile the original receipt after a connection loss before retrying a final submission. Use unique [invoice references](ledger/README.md#invoice-matching) and avoid reserved memo formats for recurring transfers. If the guardian count falls below threshold, re-enroll independent keys while you still control the wallet. A ledger can check distinct signing keys but cannot establish who holds them. Replay a copy of any other installation before upgrading its validators together.

The [desk flow](evidence/desk11.json) includes two disposable hybrid wallets, limit order creation, a taker fill, liquidity deposit and withdrawal, an invoice QR, payment matching, encrypted statement import, replay, restart and verification through an independent reader. A mobile test revealed clipped merchant addresses. Both fields now wrap across rows. The corrected flow passed at six viewport widths. [App testing](evidence/devices11.json) includes separate Windows packages and Android emulator coverage. [Operator evidence](evidence/handoff11.json) used a single computer.

Development distribution is authorized by a dedicated local build identity. The node pins its public key, requires both signatures and rechecks named files before delivery. The release toolkit separately rehearses multi-person approval. These local checks cannot replace independent release signers or platform certification. Keep public launch closed. No independent line-by-line audit, external security assessment or multi-host operation has taken place.

## Historical 0.10 record

### Orethium 0.10.0 · Verification record

[Current results and limitations](FEATURES-10.md#validation-and-measurements) · [New ledger rules](ledger/SHIELD.md) · [Accounting](ledger/COMMERCE.md) · [Compact verification](network/COMPACT.md) · [Software policy](tools/ATTESTATIONS.md)

The 0.10 run included 217 Node tests and 17 Rust tests, 321 inventoried source and configuration files, 233 JavaScript syntax checks, nine JSON parses and 37 OpenAPI paths. The reproducibility manifest includes 320 selected files. The installed npm tree had zero reported advisories at the recorded check time.

## Historical context from 0.9.0

The following describes the previous engineering review. Versioned evidence retains its original scope. Unversioned test logs, inventory, readiness and Rust test records now refer to the current run. For the exact older copies consult the archived 0.9.0 source package.

**Decision — local use with test assets only.** Public testnet and mainnet remain closed. This is a first-party engineering review and automated check of the release tree. An independent full-source security audit, formal proof, external penetration test and multi-host exercise have not taken place. No result here establishes security against all future threats.

## Scope and method

The [inventory](evidence/review.json) records a SHA-256 hash for each of **289 source and configuration files** under the application, CLI, tools, SDK, ledger, runtime, network, transport, staking, browser, wallet, miner and platform directories. It covers source, tests, generated bundles and native project configuration. It excludes local databases, vaults, dependency trees, documentation, evidence, build directories, images and fonts. The first-party review concentrated on the authorization, state transitions, API, content handling and release paths described below. The inventory is mechanical. It does not mean every line was manually assessed.

- Node 24.21 parsed 206 JavaScript files. Nine source JSON files parsed successfully. A PEM marker check ran across the inventory. The release tool also covered 288 selected files with a separate reproducibility manifest.
- Direct npm versions matched their lock entries. The 66 npm package entries had registry origins and SHA-512 integrity fields. npm audit reported zero known advisories at the timestamp in the report. That result depends on the registry and excludes Rust and platform dependencies. No separate Rust advisory database check was performed.
- The OpenAPI check traversed local schema references, required path variables and POST header declarations for 32 paths. The schema describes the published developer subset. Local operator functions and the WebSocket stream have separate documentation. Schema checks alone do not validate every response a client could receive.
- The package uses a reviewed file list, excludes secrets, ledgers and dependency caches, and compares each archived file with the source bytes. A checksum obtained from the same location as a download does not authenticate the publisher.

## New local verification

- The [supervisor](tools/preview.mjs) starts the full node and separate companion processes. Tests covered fresh launch, restart with the same pin, incorrect pins, an unrelated pool database, conflicting ports and failed startup cleanup. Child process environments omit node and pool passwords. One OS account remains a shared trust boundary.
- The [private network rehearsal](evidence/hosts09.json) used four processes, six links, four plan approvals and three votes during a proposer outage. Recovery restored four matching tips. The standalone reader re-executed ten blocks and refused writes. Tests used private IP addresses as signed test data and loopback for communication. Physical multi-host and public tests remain outstanding.
- The [deposit tests](exchange/index.test.mjs) checked competing scanners, duplicate rejection, atomic rollback, internal transfers, cold restart and certified reconciliation. The journal records incoming amounts only. It has no access to external accounts.
- The [pool dashboard tests](evidence/dashboard09.json) checked 20 renders across five widths, refresh behavior and two confirmed receipts. The [local views](evidence/views09.json) add 30 checks for responsive service status and guide pages. No mining took place on the existing preview.
- The [sustained test](evidence/sustained09.json) recorded 5,184 individual transfers in 61.899 seconds with both signatures required. See [measurement scope](PERFORMANCE.md).

Some browser, media and device evidence comes from prior versions. The Node suite, documentation, responsive views, dashboard, Android signing and recovery and package checks ran for this update.

## Checks for this release

| Area | Result | Remaining limit |
| --- | --- | --- |
| [Wallet recovery](evidence/wallets.json) | Browser, offline and native JavaScript derivation agreed. Tests cover checksum, private seed export with reauthentication, imported suite and address checks, incorrect passwords, token transfers and live changes. Test secrets were checked against storage and outbound requests. | A copied phrase or OTHSK1 string is a complete signing credential. A compromised device can observe a key while in use. JavaScript cannot promise reliable memory erasure. |
| [Read-only service](services/reader.mjs) | Verified allocation, pin, committee, supply and parent links before exposing an updated view. Tests reject a mismatched pin, mutation, untrusted browser origin and invalid query parameters. The local reader reached the same height and tip as the four validators. | In-memory replica with one loopback source. A stale source can withhold data. Sync and offline status must be checked by the consuming application. |
| [Exchange integration](test/integration08.test.mjs) | Tested separate credit IDs for batched deliveries, a rejected changed checkpoint, a failed commit, successor verification and a bounded 1–128 confirmation window. A simulated, signed token withdrawal settled and a repeated submission failed. The native market quote rounded the minimum output upward. | Deposit records require the exchange's durable database, reconciliation, policy and offline approvals. No external provider connection or listing was attempted. |
| [Mining](evidence/pool08.json) | Two workers, a certified claim and proportional payout, recovery after missing responses and authenticated worker TLS tests passed. Revoked access, missing and mismatched client certificates were refused. | Local test PKI and one host. Conventional certificate signatures and hybrid key exchange. The operator controls accounting and the payout signer. Stock Bitcoin equipment and a public pool were not tested. |
| Device builds | Windows x64 Wallet and Miner compiled with WebView2 and passed disposable startup and viewport tests. Android 15 emulator checks covered an offline wallet upgrade, address and lock UI, and a mining ticket. An [Android 15 emulator](evidence/android09.json) restored a disposable 12-word wallet and signed a synthetic 1 OTH transfer. The full 55,114-byte packet from Copy JSON passed native ledger verification of both signatures, address, network, recipient, amount and nonce. Nothing was broadcast. The separate Android viewer matched 220.817617 test OTH and ten tokens, refused a mismatched genesis and recovered after the USB bridge was restored. | Windows executables are unsigned. Android debug builds require a dedicated test device. The portfolio viewer trusts the host and refreshes every five seconds while foregrounded. Offline mobile signing does not stream balances. iOS source remains uncompiled. No store release or physical-device validation. |
| [Visual comparison](evidence/hero09.json) | The homepage hero template, live helper, motion file and artwork match the archived build. DOM, geometry and sampled styles match across all five widths. The 390 px capture matched exactly. The 1440 px paired comparison differed by one level at three pixels. | The 1024 px paired render matched exactly. The original v0.7 badge stays on the hero. |
| Documentation and build | TypeScript 5.9.3 strict declaration checks passed. The clean extraction rehearsal for the [developer package](INTEGRATION.md) verified every approved ZIP entry against source, started the node with bundled dependencies, checked 123 routes and assets, committed 15 transactions, restarted, replayed and scanned deposits from the new reader. | A clean Windows installation under this account does not cover other platforms. The first WebM UI attempt timed out under load. The same suite passed unchanged in isolation. |

This historical run predates the 0.11.0 Rust update and build 14 clients. The current Rust checks cover original four- and seven-validator committees. The Windows GNU Rust test environment used the documented getrandom Windows legacy backend configuration. Rust tested the SDK and verified the recorded chain independently. The 186 Node tests cover the current local functionality. Signature, wallet and storage tests exercise selected properties. A manual line-by-line audit of all dependencies, operating systems and client runtimes remains outstanding.

## Decisions and evidence

| Area | Implemented and tested | Residual concerns |
|---|---|---|
| Signatures and controllers | Default suite 04 requires both ML-DSA-65 and SLH-DSA-SHA2-192f. Hybrid proof tests reject an alteration in either component. Transaction, statement and login signatures have separate domains. Ordinary transactions check installation, sender authority and nonce. | The schemes share a device, software stack and operating environment. Compromised endpoints, software supply chains, loss of both keys and a simultaneous failure of the schemes require separate mitigations. Test helpers still support other suites. |
| Login | One-time 32-byte random challenges bind public key, address, fixed message, origin and installation. Requests expire after two minutes. Each verification attempt consumes its nonce. Handles grant only an identity check and logout for ten minutes. The two maps each retain at most 256 entries. | A valid signature proves control of that key. Authorization of a rotated account and legal identity are separate questions. The browser holds the handle in memory. Server expiry is the fallback if logout cannot reach the node. |
| Publishing | Validators enforce allowed containers, canonical encoding, digest, byte count, plain text bounds and sender limits. An encoded transaction block is bounded. Full receipt reads recheck transaction signatures, block commitment and distinct votes. The browser checks the attachment digest and record before creating a temporary media URL. | Headers do not establish content safety or playability. Public messages, tags, media and metadata remain visible. Storage grows across wallets and windows. The development quota is insufficient as public anti-spam economics. |
| Token controls | Revision checks prevent a stale allowance operation from silently replacing a newer one. Delegated transfers debit the named owner. Controller changes revoke outgoing allowances. Lock and burn checks preserve accounting and keep native issuance separate. | Expiring grants do not reserve funds. Block time is authoritative. A burn cannot be undone. An authentic token profile can still contain misleading information. |
| Explorer | The index reconstructs history from finalized blocks. Watchlists stay in the local browser. Receipt checks include the block body. CSV output escapes delimiters, quotes and formula prefixes. | The browser trusts its local origin and initial pin. Rankings count wallets, which need not represent distinct people. The in-memory projection and full snapshots require limits or external indexing before public scale. |
| Server boundaries | IPv4 loopback, host and origin checks, same-origin loading, no object embedding, request size bounds, strict UTF-8 and local POST header. Executable media and HTML are outside the publication allowlist. | Any sufficiently privileged local process can access the node. The local request token is not user authentication or a production API gateway. Keep the node off public interfaces. |
| Recovery and distribution | Four local validators exchanged signed records and reconciled after a proposer outage. Standalone processes retain per-directory permissions. The local release rehearsal checks enrollment, votes, restart and accounting. | All four processes share one host. External operator independence, public economics, external custody, actual upgrade authority and production incident response remain unverified. |

The separate server drill initially stopped during module loading. The sandbox could not read the new shared publication validator. The fix added only `web/publication.js` to the allowed source list in `network/server-check.mjs`. Both the standalone run and the in-app isolated drill then completed. The homepage retains its full illustrated hero and live validator meter. Secondary pages retain compact headers without subtitles.

## Reproducible checks

| Evidence | Result |
|---|---|
| [Node suite](evidence/tests.txt) and [Rust tests](evidence/rust-tests.txt) | 186 Node tests and 17 previously recorded Rust tests passed. Node includes browser/native proof exchange, sign-in replay and expiry, oversized content refusal and full-size 1.5 MiB container recovery after restart. |
| [Preview replay](evidence/local-verification.json), [Rust pin check](evidence/rust-verification.txt) and [health](evidence/health.json) | 12 non-genesis blocks, 36 transactions and 48 votes on the preview. Node re-executed ledger transitions. Rust checked the pinned history, transaction signatures and votes. The genesis pin came from this local installation. |
| [Four-server exercise](evidence/servers07.json) | Historical 0.7.0 exercise with four separately initialized servers on one machine. Three votes during the outage, four matching tips after recovery. The 96 distinct timed payments across six sequential batches measured 60.431 TPS including signing. This single local run cannot predict public throughput. The 0.6 performance records remain historical. |
| [Explorer](evidence/explorer.json), [controls](evidence/assets.json), [media](evidence/media-ui.json), [identity](evidence/identity.json) | The isolated suites exercised real transactions, the ranking formula, authorization, QR and browser flows, signature and digest rejection, session revocation and rollback. They use disposable ledgers with independent test counts. |
| [Layout report](evidence/layout09.json) and [visual checks](evidence/polish.json) | 122 app views and 19 reader views at five widths, 705 renders and 173 additional interaction states. The targeted suite checked 15 search states, 40 FAQ interactions and 860 visible button and link instances. These are instances across layouts. |
| [Guides](evidence/guides.json), [browser smoke](evidence/browser.json) and [motion](evidence/motion.json) | 51 guides, 208 sections and 130 displayed snippets. Guide tests verify rendering and copy behavior. Selected SDK examples were executed separately. Browser widths simulate phones and tablets on desktop Chrome. |
| [Release rehearsal](evidence/readiness.json) | Disposable reviewer identities and a synthetic issue record. The exercise passed locally and continues to deny public activation. |

Run from a separate copy after installing the development dependencies. Use a separate port for a new ledger and keep your original genesis pin and wallet backups separate.

```sh
npm ci
npm test
npm run test:docs
npm run test:media
npm run test:identity
npm run test:assets
npm run test:explorer
npm run test:servers
npm run test:wallet
npm run test:pool
npm run review
npm run release:check
cargo test --manifest-path rust/Cargo.toml --locked
```

With an existing 0.9.0 preview running, `npm run test:polish` reads the site at port 19748 or `OTH_PORT`. The optional command `npm run review -- --registry-check` consults the configured npm advisory registry. The release inventory and dependency results are snapshots. Repeat them after any source or dependency change.

## Public release requirements

Keep real funds and private media out of the prototype. Obtain an independent protocol, implementation and wallet review. Validate multiple independently controlled hosts, long-running storage and recovery, resource pricing, secure distribution, key loss handling and a governance-approved migration procedure. Validate hardware-backed integrations with the intended devices. Confidential computation, shielded settlements and full interoperability with other networks remain outside this release. See [comparison](COMPARISON.md), [release checklist](release/CHECKLIST.md) and [API](API.md).
