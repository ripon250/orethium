<p align="center">
  <img src="web/assets/oth.png" width="104" alt="Orethium coin">
</p>

<h1 align="center">Orethium · OTH</h1>

<p align="center"><strong>A mineable Layer 1 for testing hybrid post-quantum payments</strong></p>
<p align="center">
  <a href="https://x.com/orethium_qt">Follow @orethium_qt</a> ·
  <a href="https://github.com/ripon250/orethium/releases">Downloads</a> ·
  <a href="docs/QUANTUM-SECURITY.md">Quantum security</a> ·
  <a href="API.md">API</a> ·
  <a href="CONTRIBUTING.md">Contribute</a>
</p>

![A view of the Orethium Devnet skyline](web/assets/horizon.png)

**Experimental Devnet · 0.11.0, Build 40 · Test assets only**

[Build 40 downloads](https://github.com/ripon250/orethium/releases/tag/v0.11.0-dev.40) · [Setup](docs/BUILD-40.md) · [Linux](deployment/linux/README.md) · [Operator guide](docs/OPERATORS-40.md) · [API](API.md) · [Performance](PERFORMANCE.md) · [Changes](CHANGELOG.md) · [Roadmap](ROADMAP.md)

## What you can check in Build 40

- [Run the Rust proof queue](docs/BUILD-40.md#native-encrypted-addition). A local client keeps decryption keys and carries. The queue checks both signatures and a separately verified proof for every digit.
- [Send larger groups of individual payments](sdk/CLIENTS.md#opt-in-dense-payments). A dense block can contain up to 56 signed transfers within the 3 MiB limit. The 48-payment default still applies to ordinary calls.
- [Verify operator evidence](docs/OPERATORS-40.md) with a separate tip pin and the files each reviewer signed. Reviewers must use fresh challenges. The local rehearsal does not certify physical independence.

- [Start the Rust site](docs/BUILD-40.md) at http://127.0.0.1:20040/ with a new local directory. Use the [seven-seat pilot](docs/BUILD-40.md#build-40-native-services) at http://127.0.0.1:20140/ for separate test balances. Never reuse a passphrase or trust a genesis pin from a download alone.
- [Check certified mining payments](pool/README.md#independently-check-a-native-payout) against a validator of your choice. The wallet handoff now covers 31 actions including proof claims. Confirm the amount and network on your signing device.
- [Move growing history to bounded segments](docs/JOURNAL-40.md) on another volume. Keep redundant archives. Losing a required segment prevents full replay.
- [Query a single verified head](API.md#build-40-native-apis) with several read calls. The linked site cannot send payments to the pilot.
- [Try encrypted addition](runtime/CONFIDENTIAL.md) in a separate local process. The native worker supports encrypted digit sums. The optional client checks eight proofs and combines them into a 17-bit sum of two unsigned 16-bit inputs. Ledger balances stay public. There is no threshold key service, quantum hardware or production privacy provider here.

## Upgrade an operator

See [Build 40 verification](docs/BUILD-40.md#verify-a-local-release) for the Rust release check, [archive connections](docs/COMPATIBILITY-40.md#fetch-a-public-snapshot) for multi-source recovery and [trial progress](docs/OPERATORS-40.md#check-a-running-trial) to track a long exercise. The seven seats on one computer share a failure domain. Public operation still needs independent hosts, signers and review.

[Compatibility and replay](docs/COMPATIBILITY-40.md) explains how to verify an older public snapshot, convert its encoding with the Rust CLI and recover missing parts from independent copies. Upgrade every reader before creating new shared private archive generations. Neither a release checksum nor a valid replay proves independent operator custody.

## Run the native Devnet

Use the pinned Windows x64 or Linux x86-64 kit. On Windows extract the full archive and start Start-Preview.cmd for a disposable local faucet. On Linux follow the service guide. Record the printed genesis separately before opening http://127.0.0.1:20040/. No Node.js host is needed for the Rust validator, website server, reader or signed payment gateway.

Both ML-DSA-65 and SLH-DSA-SHA2-192f must verify for Suite 04 transactions and votes. A four-seat committee needs three votes. A seven-seat committee needs five. Build 40 restores a single seat during a local recovery rehearsal and verifies that every active seat votes again. Keep independent history backups. Upgrade all readers before writing V11 journal records. Keep a separate, verified backup for rollback.

Read the [security model](docs/QUANTUM-SECURITY.md) and [recovery procedures](docs/JOURNAL-40.md). The software is experimental. Windows binaries are unsigned, Android packages are development builds and iOS is provided as source. Independent audits and physical multi-host trials remain outstanding.

## Previous release and compatibility network

[Rust validator, RPC and mining guide](docs/BUILD-23.md) · [Download and verify](https://github.com/ripon250/orethium/releases/tag/v0.11.0-dev.23)

Build 23 adds a [native Rust wallet portal](docs/PORTAL-23.md) and [private mining pool](docs/POOL-23.md). A single Rust executable serves the local wallet, handles worker pairing, checks work submissions and verifies finalized results. Browser keys stay on the device. A pool settlement combines a claim with its approved distribution. The validator overlaps its own signing and peer work after recording the vote reservation.

The Rust supervisor runs a complete local committee from the Rust executable. Start four or seven separate validators, fund a test wallet, compare replayed archives and open a [read-only native explorer](rust/README.md#read-a-verified-local-explorer). Operators can rehearse a [governed seat replacement](docs/ADMISSION-23.md) with incoming acceptance and incumbent endorsements. The [TypeScript SDK](sdk/CLIENTS.md) reconciles multiple transfer receipts at one certified tip. Both signatures remain mandatory on the Suite 04 path.

The separate full website and its compatibility backend still use Node.js with TypeScript sources. The native portal is a focused client for the Rust ledger. The full website includes additional applications such as contracts, governance, payments and token launches. The [build guide](docs/BUILD-23.md) explains which ledger each launcher opens. Reviewers can check the [exact signed download catalog](docs/REVIEW-23.md#check-the-reviewed-downloads) alongside eight detached review statements. No local test or signature set activates a public network.

**Testing boundary** · Use disposable accounts. Committee sizes remain four and seven. A partition without a safe quorum stops finality. A successful local run does not establish independent operation or qualify a public network. See the [field evidence procedure](release-tools/README.md) for the remaining work.

[Operator rehearsal](docs/NATIVE-23.md) · [TypeScript build](docs/TYPESCRIPT.md) · [Component projects](docs/COMPONENTS.md) · [Security and testing boundaries](docs/BUILD-23.md)

Orethium is an independent blockchain prototype. A developer can create a network on a laptop, send OTH between two wallets, stop a validator and check the resulting history with a second process. The node, validators, wallet clients, mining software, explorer and integration libraries are all in this repository. No existing chain account or hosted RPC subscription is needed.

The project explores a specific question. **What would it take to require two different families of post-quantum signatures for each payment and each validator vote, while keeping a network practical to operate?** The code makes the tradeoffs measurable. You can inspect signature sizes, reproduce a grouped payment, verify individual receipts and compare storage costs.

> [!IMPORTANT]
> This release is for local testing and technical review. No public Mainnet or public Testnet is launched here. OTH in these examples is test currency. Use disposable keys and keep real recovery material away from these applications. The software has not received an independent security audit.

## Source development and the separate compatibility network

Use Node.js 24.21.0 with its bundled crypto support. Git and npm are needed for the development workflow. For the complete test suite, install PowerShell 7.4 or newer and JDK 17 or later. Use a fresh working directory.

```sh
git clone --branch v0.11.0-dev.40 https://github.com/ripon250/orethium.git
cd orethium
node --version
```

On Windows, the launcher uses the current user’s DPAPI protection by default. In Bash on other systems, enter a fresh local passphrase with at least 16 characters before the first run. Store it securely for restarts.

```bash
read -rsp "New local Devnet passphrase " OTH_KEY_PASSWORD
export OTH_KEY_PASSWORD
echo
```

Install the Rust executable first. On Windows x64 verify the signed Build 40 downloads and extract the Rust tools ZIP. From the source checkout run the following command with the path to the extracted file.

```powershell
npm run install:native -- C:\OrethiumTools\oth.exe
```

To build locally on other platforms or Windows use the [source build instructions](docs/BUILD-23.md). Run `npm start` to provision a separate native-only network. The following command runs the separate Node compatibility website on 19748 and its reader on 19749. For the Rust website use the [native startup instructions](docs/BUILD-40.md). The two modes store independent data and have separate genesis hashes.

```sh
npm run preview
```

Open [the local site](http://127.0.0.1:19748/) and [the independent reader](http://127.0.0.1:19749/explorer). These addresses refer to **your computer**. The first startup creates a new ledger and local validator identities. Save the genesis hash separately. Ctrl+C stops the preview. See the [operator guide](LOCAL-NETWORK.md) for settings and restart behavior.

1. Create two fresh [wallets](http://127.0.0.1:19748/wallet) and save their test backups separately. Use the default Suite 04.
2. Fund the first address through the [faucet](http://127.0.0.1:19748/faucet). Send a small amount to the second address.
3. Copy the receipt ID and inspect it in the [explorer](http://127.0.0.1:19748/explorer). Confirm the recipient, amount, block, votes and reader tip.
4. In another terminal, query the local node and start a separate, disposable seven-validator pilot if desired.

```sh
node -e "fetch('http://127.0.0.1:19748/api/status').then(r => r.json()).then(s => console.log(s.height, s.quorum))"
npm run preview:testnet
```

The seven-validator pilot starts with the founding validator offline. Choose **Testnet** on the local Network, Wallet or Explorer screens. Each local installation gets its own genesis. Peers do not join a shared global network simply by cloning this project.

## What protects a payment?

| Layer | What the implementation checks |
| --- | --- |
| **Wallet** | Suite 04 combines ML-DSA-65 and SLH-DSA-SHA2-192f. The wallet signs the same canonical transaction bytes with both keys. The consensus rule requires both components. |
| **Address** | The mixed-case, checksummed `OTH` address commits to the versioned public bundle through domain-separated SHA3-256. Merely receiving OTH does not publish the raw bundle. A signed transaction discloses it. |
| **Transaction** | The signing domain covers the chain ID, sender, nonce, network-bound action and public bundle. The ledger also checks authority, balance and state before applying it. |
| **Validators** | Every voting identity in the default committee must present a valid hybrid vote. One identity counts once. Three distinct votes finalize on the four-seat Devnet. The seven-seat pilot requires five. |
| **History** | A separate reader can replay certified blocks from a trusted genesis. Full mirrors and the gateway verify authorized committee changes against signed history and an independently trusted plan pin. |
| **Recovery** | Wallet backup, controller rotation, spending limits, multiple approvals and the separate savings key protect different operations. A recovery phrase does not restore the independent savings approval file. |

The two signature families use different design principles. ML-DSA is lattice-based and SLH-DSA is hash-based. Under the hybrid policy, acceptance requires both checks on the same message. If only one signature family were compromised, an attacker would still need valid authorization from the other under the assumed verification and key-isolation model. A compromised wallet, stolen backup, faulty verifier or simultaneous failure remains a serious risk.

The standards define the component algorithms. Orethium’s combination, serialization, consensus and key handling are experimental. There is no guarantee against future computing advances. Optional QKD integration, confidential computation interfaces and a key-change rehearsal have narrower scopes than ordinary transaction verification. Read the [security guide](docs/QUANTUM-SECURITY.md), [wire format](ledger/ENVELOPES.md), [wallet policy](ledger/PROTECTED.md) and [transport notes](transport/QKD.md).

A Suite 04 signature occupies **38,974 bytes** before Base64 encoding. That overhead is why the project supports multi-recipient payments. A sender can authorize a list of recipients once. When multiple independent senders share a block, each still signs its own transaction. The [performance notes](PERFORMANCE.md) distinguish payment counts, recipient credits and bytes measured on local hardware.

## Network and currency

| Property | Devnet design |
| --- | --- |
| Native currency | OTH, with six decimal places |
| Maximum supply | 1,000,000,000 OTH |
| Genesis issuance | 200,000,000 OTH across test treasury, staking reserve and validator bonds |
| Mining allocation | Up to 800,000,000 OTH through certified claims |
| Emission schedule | 25 two-year eras across 50 calendar years, starting with the first finalized block |
| First-era maximum | 3,802.570652 OTH per eligible proof, subject to the unlocked amount |
| Consensus | Stake-weighted proposer selection and distinct validator votes |
| Peer communication | Authenticated TLS 1.3 links between validator processes |
| Recovery | Full history replay, checkpoints, reader verification and operator handoff tools |

Mining rewards are issued for eligible proofs. Validators finalize blocks. Running additional miners does not automatically increase throughput. Unused mining capacity can carry forward within the schedule and the final cutoff applies. Staking distributions draw from the reserve. See [emission and reward accounting](ledger/README.md) and [mining pool operations](pool/README.md).

## Where to start building

| Goal | Code and guides |
| --- | --- |
| Run a validator or independent reader | [Standalone servers](network/SERVERS.md) · [Committee](network/COMMITTEE.md) · [Mirrors](network/MIRRORS.md) · [Storage](network/HISTORY.md) |
| Build a wallet or payment integration | [Client examples](sdk/CLIENTS.md) · [API](API.md) · [Exchange deposits](exchange/README.md) · [Integration](INTEGRATION.md) |
| Test the mining flow | [Device miner](miners/README.md) · [Pool](pool/README.md) · [Emission code](ledger/emission.mjs) |
| Issue assets or create an application | [Token policies](ledger/token-design.md) · [Asset rules](ledger/ASSET-RULES.md) · [Commerce](ledger/COMMERCE.md) · [Runtime](runtime/) |
| Investigate network recovery | [Continuity](NETWORK-20.md) · [Committee handoff](network/HANDOFF.md) · [Operator checklist](release/OPERATORS.md) |
| Review release integrity | [Build 15 checks](docs/BUILD-15.md) · [Security reporting](SECURITY.md) · [Release limits](release/MAINNET.md) |

The [Devnet applications](https://github.com/ripon250/orethium/releases) include local Windows clients, Android debug builds, an offline signer, a browser extension and iOS source projects. Windows binaries have no commercial publisher signature. The iOS projects require a local build and signing in Xcode. Check the filenames, hashes and development signing identity before testing.

## Reproduce the checks

```sh
npm ci --ignore-scripts
npm run lint:prepare
npm run lint:verify
npm run typecheck
node tools/portfolio-check.mjs
node --test ledger/envelope.test.mjs ledger/fast.test.mjs
npm test
npm run continuity
npm run release:check
```

The continuity exercise uses disposable validators on one computer. It tests founder loss, loss of quorum, recovery, payments and mining receipts. Physical independence and wide-area reliability require separate operator trials. See [Build 15 evidence](docs/BUILD-15.md) and [the local verification workflow](.github/workflows/README.md).

## Community

If you run the software, a useful first report includes the commit, operating system, Node version, test command and whether the reader and validator histories agree. Please [open a reproducible issue](https://github.com/ripon250/orethium/issues) or [contribute a test](CONTRIBUTING.md). Use the [security policy](SECURITY.md) for sensitive reports.

Follow [**Orethium on X · @orethium_qt**](https://x.com/orethium_qt) for public development updates.

Original code and documentation are distributed under the [Apache License 2.0](LICENSE). See [NOTICE](NOTICE), [third-party credits](THIRD-PARTY.txt), [font terms](web/fonts/OFL.txt) and [artwork notes](ARTWORK.md). Orethium and OTH are working names.

---

## Extended local development manual

The commands below describe the separate Node compatibility environment. Use the [native guide](docs/BUILD-40.md) for the distributed Rust validator.

[Network operating guide](NETWORK-20.md) · [Network continuity](http://127.0.0.1:19748/network#continuity) · [Seven-seat enrollment](network/COMMITTEE.md) · [Standalone explorer](network/MIRRORS.md) · [Storage and pruning](network/HISTORY.md)

Run `npm run preview` to open the site and keep it running. In another terminal, run `npm run preview:testnet` to add the disposable seven-seat pilot. Choose **Testnet** in [Network](http://127.0.0.1:19748/network?net=testnet#continuity), [Wallet](http://127.0.0.1:19748/wallet?net=testnet), [Batch pay](http://127.0.0.1:19748/payments/batch?net=testnet) or [Explorer](http://127.0.0.1:19748/explorer?net=testnet). The founding validator starts offline. The pilot uses a temporary ledger and a dedicated test wallet. See [Testnet and failover](http://127.0.0.1:19748/developers/continuity) for a walkthrough.

[Network Pulse](http://127.0.0.1:19748/suite) · [Downloads](http://127.0.0.1:19748/downloads) · [New release and limits](FEATURES-11.md) · [New developer guides](http://127.0.0.1:19748/developers/distribution)

Start the `OTH/EMISSION/3` development network in a fresh directory. Upgrade readers and validators together. Keep previous installations, keys and complete stopped backups with their original software. A network change requires a new trusted genesis pin.

**Workspace preview** · [Open v0.11.0 on port 19748](http://127.0.0.1:19748/). The standalone package uses the same default. Keep older installations and wallet backups separate.

**Version 0.11.0 · Local development network · Test assets only · Unaudited**

Orethium is a local Layer 1 prototype. Four validator processes maintain separate SQLite histories and exchange proposals, signed votes, certificates and missing blocks directly over six authenticated TLS 1.3 links. A stake-weighted schedule rotates the proposal role. Each validator has one vote and a commit requires three distinct votes. The [network console](http://127.0.0.1:19748/network) shows the running mesh.

Use [release status](http://127.0.0.1:19748/roadmap) to inspect the [80-item checklist](release/CHECKLIST.md) across seven phases and external follow-ups. The [release folder](release/README.md) contains review, operator and grant drafts. Public testnet and mainnet are on hold. No independent audit, funding or endorsement is implied.

## Start the local preview

Open [Start-Preview.cmd](Start-Preview.cmd) on Windows to start the native Rust services. For the separate compatibility environment run the following command with Node.js 24.21 or newer.

```sh
node tools/preview.mjs --pool
```

The launcher starts four validators, the full node, the verifying reader and a read-only pool dashboard. It resumes matching installations of the current emission domain. Stop an older instance before switching launchers. Press Ctrl+C in the launcher window to close the group.

| Service | Open on this computer | Port setting |
| --- | --- | --- |
| Full node | [Wallet](http://127.0.0.1:19748/wallet) and [Operations](http://127.0.0.1:19748/operations) | OTH_PORT |
| Verified reader | [Read-only Explorer](http://127.0.0.1:19749/explorer) | OTH_READER_PORT |
| Pool viewer | [Shares and settlement](http://127.0.0.1:19849/) | OTH_DASH_PORT |

OTH_DATA selects your node directory. To resume a specific installation, set OTH_GENESIS to the independently saved genesis hash. A missing or mismatched record stops startup. The reader verifies the allocation and replays its own view of every signed block. Check both the height and tip in Operations before relying on it.

The first pool launch creates an encrypted test operator account in a separate directory with the suffix -pool. OTH_POOL_DIR can select another dedicated pool directory. Keep both backups private. Outside Windows, set separate private OTH_KEY_PASSWORD and OTH_POOL_PASSWORD values of at least 16 characters before initialization. Supply the original passwords on restart. Windows defaults to the current user profile.

Run npm run preview with OTH_POOL_DIR unset to omit the pool. Use node server.mjs for the original full-node-only command. The launcher does not start a miner, enroll workers, settle rewards or open a public endpoint. Restart the group after investigating a stopped companion.

## Operator and exchange workflows

- [Four private validator hosts](network/PRIVATE-HOSTS.md) covers an opt-in deployment with a separate genesis and four enrolled identities. The [rehearsal](evidence/hosts09.json) exercised signed endpoints, failover and a verifying reader on one host.
- [Exchange deposit index](exchange/README.md) covers the durable SQLite journal. Pin recipients, assets and confirmations before scanning. The totals track deliveries. Use portfolio queries for current holdings.
- [Pool operations](pool/README.md) covers worker enrollment, foreground sessions and settlement. The viewer never receives the pool signing key. Operators can approve each claim and payout manually or authorize a separate [attended automatic signer](pool/README.md#automatic-settlement).

## Explore the applications

1. Launch the [local node](#launch). Use a fresh directory for the new network. The homepage artwork and its original v0.7 badge are preserved. Confirm the installed software version at [status](http://127.0.0.1:19748/api/status).
2. Open [Wallet](http://127.0.0.1:19748/wallet) for available and bonded OTH, issued tokens, live activity, transfers and recovery. Read the [12 or 24 word recovery and private export specification](wallets/README.md) before creating a test account. Never import a key from a real network.
3. Read the [developer integration guide](INTEGRATION.md) to start the separate [Explorer and read-only RPC](http://127.0.0.1:19749/explorer), add native assets to a wallet, and test exchange deposits, withdrawals and swaps. The full and read-only APIs have distinct privileges.
4. See the [Windows wallet and miner](desktop/README.md), [offline clients](wallets/README.md), [Android portfolio viewer](companion/README.md), [mobile miner](miners/README.md) and [pool guide](pool/README.md). The operator authorizes participating workers and payouts. Remote worker connections require explicit configuration.
5. Review [test coverage and outstanding risks](REVIEW.md). The [layout report](evidence/layout11.json) includes the main app, standalone Explorer, developer articles and interactive states. The [hero check](evidence/hero11.json) compares with the 0.7.0 archive.

## Explorer and asset tools

| Goal | Where to start | What to check |
| --- | --- | --- |
| Find an asset | [Explorer](http://127.0.0.1:19748/explorer) | The compact tables separate [new tokens](http://127.0.0.1:19748/explorer/tokens), [popular tokens](http://127.0.0.1:19748/explorer/popular) and a [local watchlist](http://127.0.0.1:19748/explorer/watchlist). Filter records, inspect holders, markets and activity, or export CSV. Rankings reflect local activity only. |
| Set a spending cap | [Token controls](http://127.0.0.1:19748/tokens/controls) | Approve a spender, replace a limit or revoke it. Before expiry, the spender may send up to the cap to any valid address other than the owner, including the spender’s own wallet. Use a separate lock to set units aside until a signed release. Burning permanently reduces that token’s supply. [Full rules](ledger/ASSET-RULES.md) |
| Publish content | [Media studio](http://127.0.0.1:19748/media) | Preview the post, acknowledge public storage and sign. Open a finalized record to verify its digest and download the original. A recipient tag is public. |
| Prove a statement | [Sign proof](http://127.0.0.1:19748/media) | Review the exact text and optional file digest. The resulting JSON stays off-chain. Verify it on the same site origin and network with the original file if one was signed. |
| Sign in | [Wallet sign-in](http://127.0.0.1:19748/security/sign-in) | Review a one-use, two-minute challenge. The read-only session lasts up to ten minutes. Check the session, sign out or lock the wallet. The session grants no permission to spend. |

**Publication is permanent on this ledger.** Use only content you can share. Remove sensitive metadata first. Titles allow 80 UTF-16 code units and messages or captions allow 1,600. Images support PNG, JPEG and WebP up to 384 KiB. Videos support MP4 and WebM up to 1.5 MiB. The sender quota is 64 posts and 8 MiB of content per 256-block window. Browser playback depends on local codecs.

**Portable proofs** can cover an optional file of up to 16 MiB. The proof exposes the message, wallet address, public key, origin, network and any attached file’s digest and size. File contents stay on the signing device. Verification checks a key’s signature and file match. Identity, ownership and independent timestamping require separate evidence.

Read the [API reference](API.md), [feature comparison](COMPARISON.md) and [review scope](REVIEW.md). See the [release notes](release/RELEASE-NOTES.md) for the distinction between current functionality and earlier performance measurements.

## Launch

Use Node.js 24.21 or later with ML-DSA-65, SLH-DSA-SHA2-192f, SLH-DSA-SHA2-128s, SQLite, TLS 1.3, X25519MLKEM768 and ChaCha20-Poly1305 support. The development environment uses Node.js 24.21. On Windows, a fresh installation uses the current Windows profile to protect its node vault. To use a passphrase instead, set `OTH_KEY_PASSWORD` with at least 16 characters before first launch and supply it again on every restart. This is required outside Windows. Run this command in the directory containing `server.mjs`.

```sh
node server.mjs
```

Open [Orethium on this computer](http://127.0.0.1:19748/) and keep the terminal running. The equivalent command is `npm run start:web`. The package includes the compiled browser assets, so neither launch command requires an npm install. Stop the node with **Ctrl+C**. Restarting with the same data directory replays the saved chain.

Windows users can double-click `Start-Preview.cmd` for the Rust website, validators, reader, gateway and test faucet. Use the explicit --compat option for the older pool demo. The homepage shows the current validator group, the latest signed block and a payment walkthrough. Choose the pause button in the header for a still view. This choice is remembered in your current browser. With no override, the site follows the system's reduced motion setting.

Browse the [Developer hub](http://127.0.0.1:19748/developers) for searchable guides, code examples and an interactive read console. Each application includes its own quick guide. The [Network lab](http://127.0.0.1:19748/lab) separates local benchmark results from live network status.

The website launched with `node server.mjs` and the standalone validators use **suite 04**. Each voter and peer must supply both ML-DSA-65 and SLH-DSA-SHA2-192f signatures. Three distinct voters certify a block. The website treasury uses suite 04. All signed transactions require suite 04 or suite 03 (ML-DSA-65 plus SLH-DSA-SHA2-128s), subject to the account’s policy. Use `start({hybridValidators:4})` for the same setup when embedding. Library calls that omit the option still create single-signature test fixtures. Keep every installation in a separate directory and browser origin.

## Make your first transfer

1. Open [Wallet](http://127.0.0.1:19748/wallet), create a wallet and download its encrypted **Backup**. Store the password separately.
2. Select **Faucet** to receive 1,000 test OTH from the local treasury. Copy the full 61-character address. Keep the uppercase `OTH` prefix and the following 58 case-sensitive characters exactly as shown.
3. Create and back up a second wallet. Claim test OTH in that wallet, then send 5 OTH to the first address.
4. Search the address in [Explorer](http://127.0.0.1:19748/explorer). The first wallet should now hold 1,005 OTH if those were its only two payments.

The current node stores its ledger in `../../work/orethium-run-v12` when the project is directly under `outputs`, or `data-local-v12` in a standalone installation. An explicit `OTH_DATA` overrides this choice. Check any environment overrides before launch. Keep all earlier data, keys and wallet backups intact and separate. The browser remembers the installation and previous tip on that origin. Use a new port when creating a fresh ledger. If history changes, pause and independently verify the node before signing. Check the installation ID and balance before signing. The new node does not migrate balances or signers from an earlier network. Signing includes the current installation's `action.network`.

## Choose your wallet and protect savings

New browser wallets default to **ML-DSA-65 plus SLH-DSA-SHA2-192f**. Choose suite 03 for the smaller 128s signature format if needed. Both suites require both signatures. Existing single-key wallets cannot spend on this network. Verify the recipient has a compatible wallet before funding it. Protect each wallet's encrypted backup separately and allow extra time for hash-based signing. The [v0.8.0 offline clients](wallets/README.md) create suite 04 identities.

[Protected savings](http://127.0.0.1:19748/security/safe) requires the account's authorization plus a separate SLH-DSA key file for each deposit and withdrawal. Losing this file or its password can strand the locked OTH. The [checkpoint exercise](http://127.0.0.1:19748/security/agility) signs the current tip with two disposable key pairs to rehearse a rotation. The exercise leaves the live committee and wallets unchanged.

## Pay several recipients

A [payout list](ledger/README.md#one-signed-payout-list) uses one signed `multiTransfer` action for up to **2,048 distinct recipients**. A single nonce authorizes the total. Any invalid entry cancels the whole transaction. Confirm each amount and the combined debit before signing.

The [0.6.0 suite 04 report](evidence/performance.json) separates transaction throughput from recipient credits. A list paying 2,048 addresses counts as one transaction. The [standalone HTTP report](evidence/servers.json) measures individual payments on four independent processes. Both workloads share one physical machine. [Measurement details](PERFORMANCE.md) explain the recorded 0.6.0 timing and scope. Run a fresh benchmark to measure the current build.

## Create an asset

In [Tokens](http://127.0.0.1:19748/tokens), issue an initial supply with a logo, banner, description and HTTPS links to your site, X, Telegram and Discord. No additional mint is available. Holders may burn their own liquid units. Artwork, links and payment settings become permanent public data on this local chain. Use [Launchpad](http://127.0.0.1:19748/launchpad) to open the initial market in the same batch. The opening liquidity stays in the pool.

Choose a fixed fee from 0% to 5% or a tier based on the pre-swap valuation. A tiered trade signs a maximum fee. Route the OTH trading fee to the creator, a designated charity wallet, 2–8 split recipients or an automatic holder distribution. Holder settlement uses the lower of the prior and current ten-block snapshots. Verify destinations yourself. Direct transfers and native OTH issuance are unaffected. See the [token rules and SDK example](ledger/token-design.md).

## Explore the new controls

| Screen | What to try |
| --- | --- |
| [Payments](http://127.0.0.1:19748/payments/batch) | Review a batch or test [timed escrow](http://127.0.0.1:19748/payments/escrow). Check the claim window and submit a refund after expiry if funds remain unclaimed. |
| [Server tests](http://127.0.0.1:19748/operations) | Confirm a temporary four-server drill. Compare the stopped proposer, replacement, vote count, restored tips and HTTP payment times. Save the report before restarting the preview. |
| [Throughput](http://127.0.0.1:19748/operations/speed) | Select a batch size and inspect individual trials, the median rate and batch latency. The separate HTTP exercise measures a different path. |
| [Readiness](http://127.0.0.1:19748/operations/release) | Review local release checks and remaining public launch blockers. Reproduce the evidence with the [release tools](release-tools/README.md). |
| [Mining](http://127.0.0.1:19748/mining) | Start a foreground CPU or WebGPU session, pair a device for automatic claims or export a public job for manual return. |
| [Community lab](http://127.0.0.1:19748/community) | Register test aliases, triage a synthetic finding or review a grant or upgrade draft. Entries stay in the local SQLite log. |

## Mine test OTH

Genesis issues **200 million OTH**. Eligible signed work can issue up to **800 million OTH** more. Slot 1 opens at the first certified block. The schedule runs for exactly 50 UTC calendar years. Each of 25 two-year eras spans 105,192 slots lasting about ten minutes. The first proof can earn up to **3,802.570652 OTH**. Unclaimed funds carry forward until the final cutoff. Only one mining claim can be included per block. See [supply rules](release/GENESIS.md) and the [test walkthrough](release/COMMUNITY-TEST.md).

- **Web and Windows** · Open [Mining](http://127.0.0.1:19748/mining) with an unlocked disposable wallet. Review the full reward address and power settings. Press **Start** to authorize repeated CPU or WebGPU work and automatic hybrid claims. When the available budget runs out, the worker waits for the next unlock. Use **Stop** to end the session. Hiding the page, leaving Mining or explicitly locking the wallet stops work. The ten-minute inactivity lock disables spending while an authorized mining worker can continue. An uncertain receipt stops the session. Locate the transaction in Explorer before restarting.
- **Paired device** · Choose **Pair miner** in the signing wallet. Open the [device miner](miners/README.md), load the private `OTH-PAIR-1` code by QR, JSON or paste, confirm the wallet and start. Leave the signing page visible. Only the wallet signs claims. Use the loopback connection in the [device setup](LOCAL-NETWORK.md#pair-a-test-device).
- **Offline device** · Export an `OTH-WORK-1` job. Return the solution manually to the signing wallet and review it before signing. Never send the wallet backup, seed or password to a miner.
- **Shared pool** · Start the worker service, then type `MINE` at the [worker prompt](pool/README.md#try-the-complete-workflow). The operator can authorize weighted payouts in a separate terminal with `node pool/operator.mjs auto <pool-directory>` and `AUTO PAY`. Ctrl+C stops each session independently.

Mining consumes power and can heat a device. Use test wallets and supervised hardware. A changed nonce or epoch invalidates the old challenge. Mining gives no validator vote.

## Try rewards and validator recovery

1. Use a funded test wallet to delegate 250 OTH to V03 on [Staking](http://127.0.0.1:19748/staking). The wallet shows your liquid and delegated balances separately.
2. Choose **Advance epoch** and confirm, twice. Each operation requests empty blocks up to the next ten-block boundary. The first activates the stake. The second distributes up to 25 test OTH to active participants from the reserve. Review and claim your share.
3. In [Network](http://127.0.0.1:19748/network), stop the next proposer. Finalize a payment with three validators, restart the fourth and check its height. Use `node network/mesh-check.mjs` on temporary state for partition and restart testing.
4. Follow [standalone server enrollment](network/SERVERS.md) to generate four independent sets of encrypted keys and approve a fixed loopback configuration. The [earlier operator exercise](network/OPERATORS.md) uses a shared initializer. Each mode has its own directory layout. All run on one physical host.

**Trust boundary.** Validator links use hybrid X25519MLKEM768 and channel-bound identity proofs. The website and RPC use local HTTP. The [supervised vault](services/vault.mjs) encrypts the treasury and validator signing keys with AES-256-GCM. Local clients can operate validator and faucet controls. Keep the service on loopback. Back up the complete stopped installation, its original protection method and separate browser wallet backups. See [local operations](LOCAL-NETWORK.md). Use disposable credentials and test assets only. There is no independent security audit or end-to-end security guarantee.

Standalone validators can opt into [ETSI QKD key delivery](transport/QKD.md) using `--qkd-endpoint`. A software KME exercises the protocol locally. Physical QKD equipment remains untested. [Confidential job APIs](runtime/CONFIDENTIAL.md) expose provider interfaces only. They report unavailable without an installed engine and verifier. All on-chain payments and balances remain public within the installation.

## Ten workstreams

The [development report](http://127.0.0.1:19748/lab/progress) links to the corresponding screens.

| # | Area | What you can test |
|---|---|---|
| 01 | Post-quantum authorization | Dual signatures for new browser wallets by default and for validators in the CLI preview. Direct hybrid TLS between validator peers. |
| 02 | Transaction finality | Stop a validator, propose a block and restart the validator to verify catch-up. Independent groups of native transfers can execute in parallel. |
| 03 | Wallet protections | Encrypted backups, transaction review, daily OTH limits with delayed increases, shared vault thresholds and signed sponsorship budgets. |
| 04 | Fees and supply | **1,000,000,000 OTH cap**. Genesis funds the treasury (149,960,000), staking reserve (50,000,000) and four self-bonds (10,000 each). Standard transfers are free. Relays charge the sponsor 0.001 OTH. Swaps include a 0.30% pool fee. |
| 05 | Participation | Delegate, withdraw, claim test rewards and submit double-vote evidence. Validator membership remains fixed. Funded accounts can vote in advisory polls. |
| 06 | Developer tools | [Bounded WebAssembly](runtime/README.md), [JavaScript SDK](sdk/index.mjs), [TypeScript declarations](sdk/index.d.mts) and a [Rust verifier with offline hybrid transfer signing](rust/README.md). JSON-RPC, WebSocket events and verified snapshot replay are available. |
| 07 | Tokens and markets | Issue tokens and collectibles or launch a token and pool atomically. Manage allowances, locks and burns. Trade against OTH in local pools. The initial position stays locked. [Liquidity](http://127.0.0.1:19748/liquidity) supports adding and removing later positions. |
| 08 | Merchant payments | Create checkout links and QR codes. Persist order references in the SQLite gateway. Reconcile payments using the recipient, amount and unique reference. |
| 09 | Agent permissions | Authorize one delegate to pay a fixed recipient within a budget, period and expiry. Each payment requires a signed request. |
| 10 | Key lifecycle | Rotate voluntarily with key acceptance or preconfigure guardians and recover the same account with a replacement key after a delay. An account using suite 04 requires a suite 04 replacement and compatible guardians. |

## Web client and offline wallets

The [web wallet](http://127.0.0.1:19748/wallet) is part of v0.11.0. New v0.11.0 offline wallets also require dual signatures. Restoring an older single-key backup cannot change the new committee’s signature requirements. Follow the [wallet guide](wallets/README.md) and use [Handoff](http://127.0.0.1:19748/handoff) to prepare, sign, simulate and submit an offline payment. The browser extension and standalone HTML have Chromium test coverage. Android is a debug package and the iOS project requires Xcode. Check the [wallet evidence](evidence/devices11.json) for recorded environments before assuming device support.

## Development and verification

Run `npm ci` to install the locked development dependencies. The QKD integration tests use PowerShell 7.4+ (`pwsh`, .NET 8+). Use `npm.cmd` in Windows PowerShell if script execution prevents running `npm`.

| Command | Purpose |
|---|---|
| `npm run typecheck` | Check the browser, SDK, backend, paired outputs and compatibility files using the locked TypeScript compiler. Pass `-- --json` for a file list and diagnostics. |
| `npm test` | Run the Node test suite against disposable state. |
| `npm run verify` | Re-execute signed history from the running default node and check commitments and supply. |
| `npm run test:explorer` | Check discovery, rankings, watchlists and record navigation in Chrome. |
| `npm run test:assets` | Test token allowances, transfers, locks, releases and irreversible burns on disposable balances. |
| `npm run test:media` | Publish text, PNG and WebM fixtures, compare downloads, verify portable proofs and replay the signed history. |
| `npm run test:identity` | Review sign-in challenges, confirm session checks and verify revocation through sign-out and wallet lock. |
| `npm run test:polish` | Check header alignment, search, help and links in Chrome at five widths against the already running preview. Set `OTH_PORT` if needed. |
| `npm run review` | Check the source inventory, JavaScript syntax, JSON, dependency lock entries, OpenAPI references and selected release manifest. See [review limits](REVIEW.md). |
| `npm run test:browser` | Exercise the wallet, applications and responsive screens on a disposable node. Requires Google Chrome. |
| `npm run test:upgrade` | Check multi-key payments, rotation, staking, contract verification, merchant settlement, roadmap destinations and signed replay. |
| `npm run test:mesh` and `node network/operator-check.mjs` | Exercise supervised and separately launched peer processes. |
| `npm run test:studio` | Check the token creation and trading flows on disposable state. |
| `node --test transport/qkd.test.mjs` | Check simulated KME delivery, outages and link rekeying across four servers. |
| `node tools/emission-simulation.mjs` | Model all 2,629,800 reward slots across 50 UTC calendar years. |
| `npm run test:economics` | Simulate rewards and delegation with supply assertions. |
| `npm run monitor -- --once` | Read local service health, connectivity, tip and supply. |
| `npm run test:docs` | Check guide routes, displayed code, search and API reads in Chrome. |
| `npm run test:motion` | Check motion preferences, validator changes, walkthrough controls, page layouts and application help in Chrome. |
| `npm run build`, `npm run build:ws` and `npm run build:icons` | Rebuild the browser and WebSocket bundles and icon module after source changes. |
| `node network/server-check.mjs` | Exercise independent server enrollment, signed HTTP payments, abrupt leader loss and catch-up. |
| `node tools/gpu-check.mjs` | Compare a synthetic work vector on Chrome's WebGPU adapter with Node and browser SHA-256. No wallet or claim. |
| `node miners/check.mjs` | Check [offline phone HTML](miners/phone.html) with a mobile browser viewport and synthetic job. |
| `node tools/field-check.mjs` | Exercise local CPU, GPU and offline work claims in Chrome, community records and drill isolation using a disposable installation. |
| `node tools/performance.mjs` | Run the suite 04 workload on the installed code. Preserve the archived 0.6.0 report by omitting `--save`. |
| `node tools/throughput.mjs` | Repeat the archived v0.5 ML-only scenario on a fixture. These figures exclude the hybrid committee, dual-signature wallet and QKD. Use `--save` only to intentionally replace the recorded throughput, trials and featured result. |
| `npm run build:miner` | Rebuild the browser CPU search worker. |
| `node release-tools/cli.mjs gate` | Check the saved local rehearsal against its source manifest. The separate `gate --public` deliberately returns exit 2 for a readable report. |
| `npm run benchmark` | Measure full hybrid transfers and bulk payouts. See [performance notes](PERFORMANCE.md). |
| `node tools/sustained.mjs` | Run at least 60 seconds of suite 04 payments and replay every signed block. |
| `npm run test:payouts` | Check the speed page and CSV payment flows in Chrome, including balances and benchmark isolation. |
| `npm run benchmark:legacy` | Repeat the historical ML-only benchmark on disposable journals. |

[Local network operations](LOCAL-NETWORK.md) describes the separate laboratory tests and release limits. See [the evidence index](release/README.md) for measured values and coverage. The [ledger reference](ledger/README.md) documents signed actions. See [third-party notices](THIRD-PARTY.txt) for bundled software and [the font license](web/fonts/OFL.txt) for the typeface.


## Security and research

Read the [signature format and incident plan](ledger/ENVELOPES.md) and [research comparison](RESEARCH.md). Select **Check block votes** on [Security](http://127.0.0.1:19748/security) to verify the committee and the latest certificate in your browser. The [wallet exercise](evidence/hybrid.json) includes public results only. Run it with `node tools/hybrid-ui.mjs` after installing development dependencies.
