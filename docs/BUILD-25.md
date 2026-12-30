# Orethium Build 25 · Local Devnet

Build 25 is a development candidate. Use test assets and disposable wallets. The independent Rust service and the compatibility app have different genesis blocks and ledgers. Verify the network before sending anything. Nobody should request your seed or signing keys.

## Unified local preview

The Rust site now embeds the same browser application, original landing artwork, navigation, styles and fonts as the compatibility site. Rust handles HTTP, live head notifications, verified state, explorer queries, sign-in proofs, simulation, submission, invoices, community records and paired mining jobs. Browser code is still TypeScript compiled to JavaScript. The native site never forwards wallet requests to the compatibility node. Each port is a different browser origin, so an existing encrypted backup must be imported explicitly. Check the chain and recipient before sending.

On the four-seat private Devnet only, pass `-EnableLocalFaucet` to enable the browser faucet for that run. The local Rust process unlocks the private test treasury through the supervised input pipe. It can only issue fixed test payments to valid destinations. Leave the switch off to keep the site process separate from the treasury. Any user with access to this computer and port can request test coins. Keep this service on loopback. The seven-seat site never opens this treasury.

The native site requires the current tip for browser payments, an exact same-origin browser request and the local request token. The wallet signs on the user's device. A first-party signed transaction is checked by the Rust executor. The general application RPC keeps its narrower action list. After validator key rotation the Rust replay engine verifies the transition. The browser pauses signing and mining when it cannot independently validate the new roster. Use the native verifier to inspect the transition. Do not discard a continuity warning or replace a previously pinned genesis.

The operations pages show recorded test results. Run isolated server and throughput tests from the source checkout. The browser cannot stop a validator, generate empty blocks or start shell commands. Historical release results and previously signed download packages refer to their original builds.

## Run the native website

Use a trusted Windows x64 download and PowerShell 7.4 or later. Check the signed manifest and its digest independently, then extract the complete Rust ZIP. The package contains the pinned executable. In a source checkout the launcher expects rust/target/release/oth.exe instead. The packaged server, verified explorer and wallet pages work without Node.js.

~~~powershell
./Start-Rust.ps1 -Initialize
# On subsequent starts reuse the same data and ports
./Start-Rust.ps1
~~~

Open http://127.0.0.1:20025/ on this PC. The default four local seats start at port 24800. Pass -Seats 7 on initialization and each restart for a seven-seat committee. The default enrollment is under LocalAppData/Orethium/private-devnet-25. The operator secret is protected under your Windows profile. Keep the original user account, recorded genesis and roster pin, full stopped network backup and separate encrypted wallet backups. Never run two copies of one active signing identity. For Linux or a separately built Rust binary use the [native node instructions](BUILD-23.md) and a trusted build digest.

In another terminal fund a test account after checking the exact mixed-case address and next treasury sequence.

~~~powershell
./Start-Rust.ps1 -Fund ADDRESS -Sequence 1
~~~

One request moves 1,000 test OTH from the existing treasury. After an uncertain receipt, reconcile its original transaction ID before retrying. For a separate source build, follow the locked Cargo instructions in [the Rust guide](../rust/README.md). The compatibility website and TypeScript tests use Node.js 24.21 or later. Keep both kinds of RPC on loopback.

## Native wallet and applications

The standalone portal and general RPC expose the 47 signed application actions advertised by /api/capabilities. The integrated site also supports additional signed wallet policies, guardian approvals, key rotation, sponsorships and protected savings. Select an operation, fill its typed inputs and inspect every field in the proposed transaction. A review can be canceled. Approval signs with both algorithms on the device. The client requests simulation and submits the same signed envelope only if the simulation succeeds. A new head, expiry or changed balances can still prevent finalization. Check the receipt before assuming success. Mining is separately authorized and stops on revocation.

The /apps directory links to verified state views. They include NFTs, contracts, governance, pool reserves, settled invoices, market orders, payment streams, milestones, escrows, names, published certificates and proposed changes. Use /tokens for the token registry. The display omits arbitrary contract code, asset payloads, private invoice references and holder maps. A settled invoice identifies its payment. Do not publish confidential material in any on-chain field.

Use /api/records/pools for the first page. Follow /api/records/pools/CURSOR with the exact returned cursor. An obsolete or mismatched cursor is rejected. Restart from page one after the tip changes. A sparse page can contain no rows and still have a next cursor. The JSON-RPC equivalent is oth_listRecords with [collection, cursor, limit]. Request 1–100 records and use an empty string for the first cursor.

## Verify and mirror the development downloads

The complete download folder contains 15 catalog entries and Orethium-0.11.0-Builds.json. Obtain the exact lowercase manifest SHA-256 using a trusted channel independent of the mirror. A digest copied from the untrusted mirror itself cannot protect against a replayed catalog.

~~~powershell
./oth.exe catalog DIRECTORY MANIFEST_SHA256
./Start-Rust.ps1 -Downloads DIRECTORY -ManifestSHA256 MANIFEST_SHA256
~~~

For initialization include -Initialize. For the standalone site process set OTH_SITE_DOWNLOADS and OTH_SITE_CATALOG_SHA256 together. Both are optional. The site refuses a partial or invalid configuration and starts without downloads if neither is set. The publisher public key is pinned. The Rust server verifies both signature components, the complete file allowlist, exact sizes and SHA-256 digests before startup. Files are checked again on each request. GET and HEAD are supported on /api/downloads and /api/downloads/ID. Downloaded HTML is served as an attachment. A catalog signature is distinct from an OS publisher certificate. Android packages use debug signing. iOS packages include buildable project sources and require Apple tooling and provisioning.

## Prospective validator workflow

A new operator may prepare its own application independently. Enrollment requires an existing certified committee and a private network address. Never place a signing key or a raw vault password in a command argument. Read-OperatorSecret below represents your local secret manager supplying a strong passphrase through standard input. Use a new unpredictable 32-byte challenge encoded as 64 lowercase hexadecimal characters. Authenticate the active genesis, roster commitment and challenge separately.

~~~powershell
Read-OperatorSecret | oth validators apply NEW_DIRECTORY SEAT PRIVATE_IPV4 GENESIS ROSTER_PIN CHALLENGE
oth validators review CURRENT_ROSTER ROSTER_PIN CHALLENGE NEW_MANIFEST APPLICATION_FILE
oth node replace NEW_ROSTER CURRENT_ROSTER ROSTER_PIN NEW_MANIFEST
~~~

Share only application.json through an authenticated channel. It contains the proposed private endpoint, seat, public keys and proofs. Keep enrollment.oth and registration.json on the originating machine. The review command accepts up to six separate application files. It verifies both the original registration and the signed application for the current roster, seat, genesis, challenge and a 24-hour time window. It rejects duplicates, invalid replacements and proposals replacing every incumbent. Use synchronized clocks and issue a fresh challenge per round. The output is a public-input manifest, never voting authority. Follow the [governed admission process](ADMISSION-23.md) with the verified target commitment and parent. An administrator on this computer still controls the local seats.

## Worker self-enrollment

The [pool protocol](POOL-23.md) retains operator-authorized settlement. The default is an explicit worker roster. For a fresh self-enrollment pool set enrollment in the pool configuration to a new 64-character lowercase hexadecimal identifier. Bind it to the intended claimant and genesis through a trusted announcement. In this mode workers may initially be an empty array. Existing journals are bound to the exact configuration. Never edit an active configuration or discard a pending claim to switch modes.

1. The enrolling worker creates a separate, random 32-byte bearer using oth pool credential NEW_FILE. Keep the resulting file private. The command prints the SHA-256 digest of the ASCII token.
2. Use orethium_local::pool::worker_registration with a distinct payout signing key, genesis, claimant, enrollment identifier, credential digest and a share difficulty of 13 through 16. The signed message is domain-separated from payment and validator signatures.
3. Send the returned JSON to the pool's loopback POST /rpc with Content-Type application/json and Authorization Bearer followed by the worker token. Confirm the assigned payout and name. If a response is lost, request status with the original credential before repeating anything.
4. Use job and submit with this credential. A worker cannot request settlement orders or authorize payments. Accepted registrations are persisted and their signatures rechecked during journal replay. The roster is limited to 64 workers. Admission proves control of a payout key and does not prove a unique person.

This is a local integration interface. It has no public Internet listener, abuse-resistant identity service or production transport termination. Do not expose a plaintext bearer service publicly. An operator must still authorize the exact paired claim and distribution before settlement.

## Archive and performance

See [incremental snapshot recovery](ARCHIVE-25.md). Retain the independently verified base and both expected digests. Missing or damaged bases prevent reconstruction. Keep all live journals. Older readers cannot safely open Build 24 or later compact seals. Never downgrade a live validator or erase its reservation history.

The validator optimizes duplicate processing only for an exact match with a prepared proposal. A changed byte, altered signature or stale head cannot reuse that approval. Suite 04 still requires ML-DSA-65 and SLH-DSA-SHA2-192f for every wallet payment and validator vote. Quorums remain 3/4 and 5/7. See [benchmark methodology](../PERFORMANCE.md). Local timing excludes final independent replay and includes signing, confirmation and balance checks.

Run npm run storage:budget -- 6 before a new build. Use one reusable toolchain, a bounded build scratch directory and separate signing storage. The [Build 24 storage guide](BUILD-24.md) covers the protected cleanup scope and limits.

## Public launch remains disabled

The release gate can verify a local rehearsal only. Independent protocol and wallet audits, separately controlled physical servers, public peer and pool defenses, long-running geographic tests, live journal pruning with recovery guarantees, physical device checks, production publisher credentials, public economics approval and public network authorization remain outstanding. No external deployment or automatic governance activation occurs here.
