# Operating Orethium locally

**One computer, four validators, test assets only.** The HTTP interface, WebSocket stream and validator sockets bind to IPv4 loopback. Local software can read the write token and operate the faucet and validator controls. Host, origin and token checks do not identify users. Keep this service off public and shared networks. Only use a developer loopback connection on a trusted test device you control.

Start the `OTH/EMISSION/3` network with fresh node and pool directories. Older journals carry a different network identity. Retain them with their matching software. See [developer services](INTEGRATION.md) for the independent read replica and [the worker protocol](pool/README.md) for the separate opt-in pool listener. Pool workers use only the worker service.

Use the [group launcher](README.md#start-the-local-preview) for the full preview. [Private host mode](network/PRIVATE-HOSTS.md) uses separate keys, signed addresses and a new genesis. Operator HTTP APIs stay on loopback.

## Rust validator enrollment and recovery

See [Build 35 outage trials](docs/OPERATORS-35.md) and [journal checkpoints](docs/JOURNAL-35.md) before testing recovery. Use the [Rust kit guide](docs/BUILD-35.md) for a supervised preview. For a private operator trial, follow the [independent enrollment steps](docs/NATIVE-23.md#enrollment-and-trust) with the same verified Build 35 executable on each host. Keep RPC on loopback. Each seat needs a different signing key, encrypted directory and transport identity. Compare genesis and roster commitments separately through trusted channels. Moving a directory between machines can create two live signers for one seat.

**Admitting one replacement.** Agree on an unoccupied incoming directory, the seat being replaced, a private network address and a fresh challenge. The following example covers seat 4. Substitute the agreed private address. Set `$genesis` and `$pin` from the verified genesis and current roster. Exchange the challenge before the application. `Read-OperatorSecret` stands for a local secret manager that supplies one private passphrase on standard input. Keep it out of command arguments, reports and shell history.

~~~powershell
$challenge = [Convert]::ToHexString([Security.Cryptography.RandomNumberGenerator]::GetBytes(32)).ToLowerInvariant()
Read-OperatorSecret incoming4 | oth validators apply incoming4 4 10.42.0.24 $genesis $pin $challenge
~~~

Send only the resulting `application.json` to the reviewers. Each reviewer checks the operator and private address independently. On a machine with the pinned public roster, supply the agreed challenge and use fresh output paths.

~~~powershell
$review = oth validators review roster $pin $challenge reviewed.json application.json | ConvertFrom-Json
if ($LASTEXITCODE -ne 0 -or $review.genesis -cne $genesis -or $review.roster -cne $pin -or $review.active -ne $false) { throw 'Review failed' }
$candidate = oth node replace next-roster roster $pin reviewed.json | ConvertFrom-Json
if ($LASTEXITCODE -ne 0 -or $candidate.commitment -cne $review.target -or $candidate.genesis -cne $genesis) { throw 'Target mismatch' }
$candidate.retained
~~~

Only applications less than 24 hours old under the agreed challenge and parent roster qualify. Confirm that the candidate retains exactly the intended seats and that reviewers obtained the same commitment. Review grants no voting authority. Enroll the incoming operator against the agreed target, then use a fresh challenge for the [governance procedure](docs/ADMISSION-23.md). Each approving incumbent calls `authorize-governed` once. The [signed readiness exercise](docs/OPERATORS-23.md#verify-readiness-before-authorizing) uses a separate, less restrictive permit path. Choose one policy for the whole ceremony. After the certified handoff, retained operators adopt the new commitment with their original journals.

**After an outage.** Query `oth_getPeerHealth` on surviving operators. With fewer than three of four or five of seven agreeing seats, pause submissions. Preserve every existing journal. Restart a returning seat with its original identity, journal and approved commitment. Call `oth_sync` and compare the resulting height, tip, state root and active roster with the other seats. Repeat bounded sync while the height advances if the gap exceeds one catch-up pass. If progress stops, the pin differs or reservations conflict, stop and investigate. Never clear pending votes. Reconcile the sender's nonce and receipt before considering a second submission. Only a certified block resolves an uncertain payment.

## Measure storage and failover

From the source checkout with its Node dependencies installed and a verified release binary, run the following exercises one at a time. They create disposable vaults and loopback processes on one computer. They leave the preview alone.

~~~powershell
$env:UV_THREADPOOL_SIZE = '8'
node rust/operator-interop.mjs rust/target/release/oth.exe --stake --soak
node rust/operator-interop.mjs rust/target/release/oth.exe --seven --stake --soak
~~~

Before measurement, the exercise rejects changed signatures and a stale parent, rotates the entire roster and then one seat, and checks that a valid payment below quorum leaves every vote journal byte-for-byte unchanged. A cold restart at quorum must allow the payment to settle once.

| Option | Workload | Planned outages |
| --- | --- | --- |
| `--load` | 64 blocks of 16 separately signed payments, serial signing | Seat 1 offline for 16 blocks |
| `--soak` | 128 blocks of 32 separately signed payments, parallel signing | Seat 1 offline for 16 blocks, then the newest seat and any additional seats needed to leave exactly quorum online for 32 blocks |

Use `observedWallTps` for end-to-end comparisons within the same workload. It includes signing, submission, balance and nonce checks, planned interruptions and restart. `preSignedTps` measures submission through receipt only. Separate full-history replay on every seat must succeed before the last JSON line is printed. `replayMs` measures that extra pass. Each successful recovery checks the missing seat's sync result and balances, then verifies that the whole committee agrees.

The `samples` array records absolute vote-journal lengths every 16 blocks in seat order. `journalGrowth` reports before, after and added bytes per seat. For a rough **one-seat** estimate multiply its measured bytes per transaction by actual average transactions per second and by 86,400 for daily bytes. Use the sum across seats sharing storage when sizing that disk. Allow additional space for archives, snapshots, backups and other workloads. The estimate varies with signatures, batch sizes and transaction contents. Keep raw logs from successful runs. These short local exercises cannot certify separate operators, sustained WAN throughput or launch readiness.

## Pair a test device

Start the full node and open [Mining](http://127.0.0.1:19748/mining) in the signing wallet. The phone miner accepts only `http://127.0.0.1` on the paired port. A phone on the same Wi-Fi network cannot reach the host's loopback address. Use a trusted developer connection or choose offline work.

1. For an Android test device connected to the node host over USB, enable debugging for that host and run `adb reverse tcp:19748 tcp:19748`. If using a different port, substitute it in both positions. A reverse connection allows local device applications to reach the node. Use a disposable node and a device you control.
2. Choose **Pair miner** in the wallet. Transfer only the private `OTH-PAIR-1` pairing by QR, JSON file or paste. In the [miner](miners/README.md), check the installation, wallet and port, then press **Start**. Keep both views in the foreground. The miner returns candidate solutions. The wallet checks the proof and signs each eligible claim.
3. Stop work in both views. Remove the developer connection with `adb reverse --remove tcp:19748`. Discard the pairing copy. If a receipt is uncertain, reconcile it before starting again.

For iOS use a simulator on the node host or a trusted development loopback connection. Without one, use a public `OTH-WORK-1` job and return the solution manually. An offline job cannot submit an automatic claim.

## Start and stop

Use Node.js 24.21 or newer with built-in SQLite, ML-DSA-65, SLH-DSA-SHA2-192f, SLH-DSA-SHA2-128s and the [required TLS algorithms](transport/README.md). The reference environment used Node.js 24.21.0. Choose how to protect the server keys before creating the installation.

- **Windows** uses DPAPI with the CurrentUser scope when `OTH_KEY_PASSWORD` is unset. Keep the original Windows user profile available. A copy of the data directory alone cannot unlock the vault under a different profile.
- **Outside Windows**, set `OTH_KEY_PASSWORD` to a private passphrase of at least 16 characters before first launch. You can also choose this mode on Windows before creating a vault. Supply the same passphrase on every restart. The server derives a wrapping key with scrypt. Save the passphrase separately from the data directory. Avoid storing it in command history or source files.

To supply a passphrase in Bash without placing its value in the command history, run the following in the same shell before launch. Unset the variable after shutdown.

```bash
read -r -s -p "Node vault passphrase " OTH_KEY_PASSWORD
printf '\n'
export OTH_KEY_PASSWORD
```

The [node vault](services/vault.mjs) records its protection method at creation. Setting a different environment value cannot convert an existing vault. This credential is separate from each browser wallet password. Run these commands in the project directory.

```sh
node -p "process.version + ' / OpenSSL ' + process.versions.openssl"
node server.mjs
```

Open the exact URL printed in the terminal, normally [http://127.0.0.1:19748](http://127.0.0.1:19748). The packaged build also supports `npm start`. Development tests require `npm ci`. Press **Ctrl+C** and wait for shutdown before copying data or restarting.

| Setting | Behavior |
| --- | --- |
| `OTH_PORT` | Defaults to `19748`. A different port gives the browser a separate storage origin. |
| `OTH_DATA` | Defaults to `../../work/orethium-run-v12` relative to the project when its parent folder is named `outputs`. Otherwise it defaults to `data-local-v12` inside the project. An explicit relative override resolves from the working directory. |
| Chain ID | Every installation uses `orethium-local-1`. The 64-character lowercase hexadecimal `network` value distinguishes installations by treasury address and ordered validator public keys. Include this value in `action.network` before signing. |
| Genesis pin | The hash of block zero commits to the starting state and committee. Save it independently on first trusted startup for future verification. |
| Addresses and amounts | Preserve the uppercase `OTH` prefix and exact case of the remaining 58 characters. One OTH equals 1,000,000 integer atomic units. |

For an isolated test in PowerShell, choose **both** an unused port and a fresh private directory. Changing only the port still points the server at its existing ledger.

```powershell
$env:OTH_PORT = '19749'
$env:OTH_DATA = Join-Path $env:LOCALAPPDATA 'Orethium\Disposable-070-19749'
node server.mjs
```

Closing the shell clears these overrides. Files persist. Keep all earlier installations and backups separate. The server refuses to create a new vault over an existing treasury, network directory or merchant database. The mesh also refuses a directory containing `coordinator.sqlite`. Never delete files to attempt a conversion. Importing an encrypted browser wallet restores signing access to that key. It does not migrate a ledger, balance or invoice history.

The browser stores the genesis hash, installation ID, height and tip on this origin. When history changes or rolls back, the UI locks signing and asks for a separate verification. Compare the saved pin and expected tip using a trusted copy. Use a fresh origin for a deliberately separate installation. Browser storage alone cannot establish a trusted starting point.

## Inspect the chain

The website launched with `node server.mjs` and the standalone validators use **suite 04**. Each voter and peer must supply both ML-DSA-65 and SLH-DSA-SHA2-192f signatures. Three distinct voters certify a block. The website treasury uses suite 04. All signed transactions require suite 04 or suite 03 (ML-DSA-65 plus SLH-DSA-SHA2-128s), subject to the account’s policy. Use `start({hybridValidators:4})` for the same setup when embedding. Library calls that omit the option still create single-signature test fixtures. Keep every installation in a separate directory and browser origin. Confirm `validatorSuite` is 4 for this preview. Values 3 and 0 identify the earlier hybrid and ML-only fixtures, respectively. Launching with a different suite cannot convert an existing vault.

The [validator mesh](network/MESH.md) exchanges proposals, votes, certificates and catch-up data directly over authenticated TLS. The server manages the processes and maintains a verified read view. Validators rotate proposal duty according to active stake. A certificate needs three distinct signatures from the four enrolled voters. All four keys are under the same host's control.

In a second PowerShell window, use the actual server port. Capture the first pin only when you trust this installation. Keep the value offline. For later checks, set `$pin` from the saved value rather than fetching a fresh one.

```powershell
$url = 'http://127.0.0.1:19748'
$pin = (Invoke-RestMethod "$url/api/block/0").hash
$pin
Invoke-RestMethod "$url/api/status" | Select-Object version, vault, protection, network, height, validatorSuite
node tools/monitor.mjs $url --once
node tools/verify.mjs $url $pin
```

A healthy installation has four validators at tip, six reciprocal links, a connected quorum and one next proposer. Status reports `windows-user` or `scrypt` under `vault` and `AES-256-GCM` under `protection`. The monitor reads reported status. The verifier reconstructs genesis, checks certificates, executes the history and reconciles supply. Without the optional pin, replay trusts the node's initial committee. Genesis issues 200 million OTH. The 1 billion OTH cap includes 800 million units reserved for work across 25 two-year eras of 105,192 slots. Compare issued and mined amounts against [the allocation and cutoff](release/GENESIS.md). The [Rust client](rust/README.md) inspects supported commitments and signatures without executing ledger transitions.

For a signed batch, the Node SDK prepares consecutive nonces and signs concurrently. Direct POST requests to `/api/simulate` and `/api/submit` accept 1–256 signed transactions. These endpoints and `/api/rpc` accept JSON bodies up to 3 MiB. Other POST bodies are limited to 1 MiB. Fetch `/api/session` for the current `token` and send it in `x-oth-local`. Suite 04 signatures occupy 38,974 bytes before Base64 encoding. Size the body after encoding. A [payout list](ledger/README.md#one-signed-payout-list) supports up to 2,048 recipients under one nonce. Simulation executes on a copy. It cannot reserve a nonce or guarantee finality.

On a disposable installation, open [Network](http://127.0.0.1:19748/network), select **Stop** for one validator and **Propose empty block**. The three connected validators can finalize. Select **Start** and confirm all four return to the same height. An empty block can advance the ten-block epoch, activate delegations and distribute rewards. See [the local economic rules](release/GENESIS.md).

After a timeout, check the transaction ID and account nonce before submitting again. A previously locked proposal can finish during reconciliation. A lack of quorum, conflicting locks or failed verification needs investigation. Preserve the data and follow the [monitoring runbook](release/MONITORING.md).

The `x-oth-local` header is a local write token that any client with access to this service can obtain. The [wallet sign-in exercise](http://127.0.0.1:19748/security/sign-in) proves control of a key for a separate short-lived session. It confers no spending privileges. Keep the service on loopback and follow the [API guide](API.md) for signed requests.

## Back up each kind of data

| Material | How to preserve it |
| --- | --- |
| Browser signing wallets | Choose **Backup** for each wallet. Keep the encrypted file and password separately. Test **Import backup** in a fresh browser profile and compare the full address. There is no password reset. |
| Protected savings | Save the additional encrypted SLH-DSA key file and its separate password before depositing. Account recovery cannot recreate this file. |
| Browser records | Site storage contains wallet entries and local invoice records. Wallet backups cover the encrypted seed. Preserve any separately needed invoice details before changing browser profiles or clearing site data. |
| Server installation | Stop all processes and copy the complete `OTH_DATA` directory. Preserve `vault.oth`, `faucet.oth`, `network/`, `merchant.sqlite` and any SQLite sidecar files. Preserve access to the original Windows profile or the separate vault passphrase. |
| Public history | A [verified snapshot](release/MONITORING.md) can rebuild a read-only replica. It contains no signing keys, pending vote locks or merchant database. Treat transaction details as sensitive. |

The supervised server encrypts the treasury and four validator key files with AES-256-GCM using separate role keys. Validator journals use SQLite write-ahead logging with `synchronous=FULL`. Key encryption leaves journals and merchant data readable to anyone with file access. Restrict local permissions and encrypt backup media. A compromised host or process can still access unlocked secrets.

Never distribute the data directory, put it under `web/` or run two copies of a signer. Restore a complete stopped copy only when you can exclude newer votes by those keys. Verify the saved genesis pin, expected tip and peer agreement before resuming. If keys, journals or enrollment disagree, stop and preserve the files for review.

New browser wallets default to suite 04. Suite 03 is available for eligible accounts. A single-key backup cannot authorize a payment on this network. Confirm the recipient has a compatible wallet before funding it. Browser wallets encrypt secret material with AES-256-GCM and a PBKDF2-derived key. After ten minutes of inactivity, spending locks while a previously authorized foreground mining worker can continue. Use **Stop** or explicitly lock the wallet to end mining. For account recovery, configure two to eight distinct guardians in advance. Threshold approval of the same replacement key starts a 24-hour delay. The current controller can cancel. A successful claim changes the controller, clears the guardian set and revokes outgoing grants and sponsorships. Register guardians again. Recovery cannot decrypt an old backup.

## Separate exercises

| Command from project root | What it checks |
| --- | --- |
| `node network/mesh-check.mjs` | Disposable mesh, failover, partition, healing, restart and replay |
| `node tools/performance.mjs` | Suite 04 HTTP payments and recipient credits through four local validators |
| `node tools/benchmark.mjs` | ML-only fixture for signing and mesh commit times in a four-wallet ring |
| `node tools/benchmark.mjs --pipeline` | On the same ML-only fixture, overlap preparation of the next batch with the current commit, keeping one proposal in flight |
| `node tools/economic-simulation.mjs` | Synthetic ledger accounting across epoch boundaries |
| `node transport/demo.mjs` | Two ephemeral peers and a signed payment on an isolated in-memory ledger |
| `node staking/cli.mjs --check` | Separate committee-selection and weighted-voting model |
| `node ledger/parallel-benchmark.mjs 512` | Independent pre-signed transfer groups, excluding consensus |

The optional [independent validator servers](network/SERVERS.md) use separate private directories, operator passphrases and fixed loopback ports. They run separately from the website. The [optional KME connection](transport/QKD.md) adds a fresh service-delivered secret to each new standalone validator link. Preserve the independent mTLS credentials, verified KME pin and current consumption database. The integration test uses a simulator. The [earlier operator lab](network/OPERATORS.md) uses a shared initializer and local discovery. The [legacy IPC fixtures](network/README.md) remain available for regression tests. Keep their installations separate. All measurements are local. Public peer admission, independent remote operators and an external security audit remain open. See the [release decision](release/MAINNET.md).
