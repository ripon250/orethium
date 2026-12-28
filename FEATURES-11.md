# Orethium 0.11.0 · Local test release

[Download center](http://127.0.0.1:19748/downloads) · [Developer guides](http://127.0.0.1:19748/developers/distribution) · [Operations](http://127.0.0.1:19748/operations/speed) · [Prior scope](FEATURES-10.md)

The working network has four validators on a single host. Use disposable test accounts. Public deployment, production credentials and real deposits are outside this release. There is no background mining. The homepage hero retains its original v0.7 label. The current running version appears at /api/status.

## Downloads and installation

The Windows wallet and miner are separate unsigned x64 builds. Extract the whole package and use the matching trusted full node at port 19748. Keep the WebView2 support files with the EXE. Android offers three debug APKs for wallet signing, mining and portfolio tracking. The wallet and miner for iOS are Xcode projects. The browser extension is unpacked, the offline wallet is a ZIP and the phone miner is a standalone HTML file. Only the portfolio client is intended as an Android balance viewer. See the [desktop](desktop/README.md), [wallet](wallets/README.md) and [miner](miners/README.md) guides.

The SDK contains its own setup guide, exchange tools, reader clients, types and API schema. The full source archive runs the independent RPC, explorer and test network. For offline reading, extract the guide collection and open its index. The website exposes these 13 packages and two verification files.

1. Obtain the genuine source and release fingerprint over a trusted channel. A file and a checksum obtained from a single compromised site could both change.
2. Place the original files and Orethium-0.11.0-Builds.json in a folder beside the extracted orethium folder. The default download directory is the parent of the project. OTH_DOWNLOADS overrides it. A source-only installation without these separate artifacts displays an empty catalog.
3. Run the verifier from the trusted source directory. With no filename, all 15 items must be present. For an individual verification, supply the exact package name.
4. Start the preview. A public mirror has not been activated.

~~~powershell
node tools/verify-downloads.mjs .. Orethium-Wallet-0.11.0-Windows-x64.zip
node tools/preview.mjs --pool
~~~

The verification key is separate from wallet, pool and validator identities. The public key commitment is in services/build-pin.mjs. Its SHA-256 fingerprint is c0a3252914c8767085dfa0f89bae79d9f55a04df06f39ed1df26aa2f8d0a1d2a. Both signature components authenticate the development file list. The list excludes its own hash. The direct download handler accepts only catalog IDs, checks the manifest and verifies every file immediately before serving the same bytes. An altered package is blocked. This is a local build signature. A production release still needs separate operators, publisher signing, review, revocation and the three-of-four approval process.

## Active changes and limits

| Priority | What runs locally | What remains open |
|---|---|---|
| Critical · Committee membership | [Standalone validator handoff](network/HANDOFF.md) rotates all four signers at a maintenance boundary. Retiring and incoming actors sign with both components. Stake mandate mode requires two thirds of total snapshot weight and a completed review. A separate reader checks the full lineage. | Continuous permissionless admission, independent hosting, unbounded history, heterogeneous operators and dynamic seat count. The web preview retains its original committee. |
| Critical · Recovery | The [local drill](evidence/handoff11.json) used two successive groups of four operator homes. During 122 seconds after rotation it refused all 35 two-voter attempts, recovered 70 missing blocks and finalized 105 payments. | Long-running, geographically distributed fault tests, independent replay and independent security audit. |
| Critical · Cryptography | Hybrid signing remains mandatory on the preview. Validators require suite 04. Both signatures are checked on committee changes. Existing suite 03 hybrid accounts retain their original profile. Release file integrity has a separate suite 04 identity. | Live migration to a future algorithm, independent distribution witnesses and recovery from simultaneous failure of both primitives. |
| Critical · Mining | Stake-approved epoch retarget, continuous opt-in CPU and WebGPU sessions, signed automatic claims, adaptive pool shares, attended pool payouts, paired device and offline jobs, thermal pauses and low-CPU settings. | Physical phone and graphics device measurements, hardware appliances, public pool economics and independent miners. There is no Bitcoin ASIC compatibility claim. |
| High · Devices | [Device evidence](evidence/devices11.json) covers Windows startup, Android emulator, extension, offline signing and mining test vectors. The Android wallet offers opt-in biometric wrapping on supported hardware. | Physical biometric and thermal tests, iOS builds and distribution, browser passkeys, hardware wallet signing and complete mobile parity. |
| High · Throughput | [Compact proposals and durable storage](PERFORMANCE.md) reduce repeated bytes and add a larger stream profile. The SDK also supports pinned bulk distributions. | Public workload throughput, cross-host performance, a native execution engine and independently repeated tests. |
| High · Confidentiality | Private statement export from [Point of sale](http://127.0.0.1:19748/checkout) encrypts selected records locally with a one-time viewing key. Existing notes use separate one-time keys. | Transfers, addresses and balances remain public. No shielded balances, confidential contract proofs or private on-chain settlement. |
| High · Trading | [Limit orders](http://127.0.0.1:19748/orderbook), maker escrow, protected taker settlement and [liquidity positions](http://127.0.0.1:19748/liquidity). | External exchange support, price oracles, automatic crossing, partial fills, concentrated liquidity and cross-chain bridges. |
| High · Commerce and voting | Invoice quantity, checkout QR, private exports, verified merchant deliveries and a [binding council queue](http://127.0.0.1:19748/decisions). | Production stores, independent payment providers, public treasury approval and real-world governance. |

## Economic rules

### Markets

An order signs an entire quantity of one issued token and a gross price in micro-OTH. Amounts are positive integers in millionths. Buyers lock OTH and sellers lock tokens. The maker may cancel early. After expiry anyone can return escrow to its owner. A taker signs the same order ID, side, token, quantity and gross price with an explicit deadline. The issuer charge is computed from the current pool and cannot exceed either signed ceiling. It is deducted from the seller's gross OTH, then routed through the token's fee policy. Direct OTH payments carry no creator charge.

A pool starts with one million permanently locked position units. Later contributions mint proportional units and round both deposit quantities up. Redemption burns position units owned by the caller, rounding both quantities down. These position units are not transferable. A one-minute signed maximum deposit or minimum withdrawal protects both legs. Supply validation includes the book escrows, outside grants, pool reserves and existing balances.

### Governance and mining

A funded proposal reserves the sponsor's own OTH. Voting takes seven days starting from the block timestamp. After two additional review days a separate signed settlement releases the escrow when at least one third of snapshot stake participated and more weight voted yes than no. Otherwise the sponsor is refunded. The outcome cannot be settled twice. No general-purpose upgrade execution or arbitrary treasury access is available.

The local target stays at 18 bits until an adaptive mining proposal receives two thirds of all snapshot stake, finishes review and is executed. A new schedule starts at the next epoch. After each full epoch, more than one claim per five seconds increases the target by one bit. Fewer than one per 20 seconds decreases it by one bit. Bounds are 18 to 22 bits. The work target is constant within each epoch, including the closing block. Worker share difficulty is separately weighted between 13 and 16 bits. The [issuance schedule](release/GENESIS.md) opens 105,192 slots per two-year era across exactly 50 UTC calendar years, independent of the work target. Each slot lasts about ten minutes. The 20% premine and 1 billion OTH cap are unchanged. This bounded devnet policy has not been calibrated for a public economy.

### Data access

GET /api/orderbook/{symbol} and RPC oth_orderbook return outstanding orders, expiry flags, pool reserves and total position units. Displayed expiry uses the later of the current clock and the latest block timestamp. Escrow stays locked until a confirmed fill or cancellation. Pagination uses offset and limit. The native portfolio reports orderEscrow separately. GET /api/downloads returns the verified local catalog and GET /api/downloads/{id} returns attachment bytes. Read-only followers offer the book without the download server. The full node schema lists 43 paths including the merchant gateway and node-only `/api/mining/session` and `/api/mining/worker`. See [device pairing](LOCAL-NETWORK.md#pair-a-test-device) before using the proof relay.

Private statements support 1 to 500 rows and at most one MiB of plaintext. Network and recipient are authenticated as additional data. Anyone who gets the one-time viewing key can decrypt that file. Never send both over the same channel. Decryption checks the file context and integrity. Check settlement independently against the ledger before shipping.

## Upgrade and verification

Back up all stopped data and retain the original key protection. Upgrade all processes and readers together. Old clients cannot read the new large journal entries or interpret new actions. Do not run a backup concurrently or downgrade an upgraded ledger.

~~~powershell
npm test
node tools/desk-ui.mjs
npm run test:docs
npm run review -- --registry-check
npm run release:check
~~~

Local validation evidence includes [tests](evidence/tests11.txt), [desk flows](evidence/desk11.json), [layout](evidence/layout11.json), [unchanged hero](evidence/hero11.json), [guide checks](evidence/guides11.json), [SDK](evidence/sdk11-verified.json), [review](evidence/review.json), [preview replay](evidence/verified11.json) and [launch gates](evidence/readiness.json).
