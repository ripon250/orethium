# Four standalone validator servers · v0.11.0

See [certified committee replacement](HANDOFF.md) to admit new operators, retire the previous signers and carry verified history across an epoch boundary.

**One physical host, four permissioned processes, eight fixed loopback ports.** Each process holds one validator identity, encrypted local key files and an individual SQLite journal. Validators submit proposals, collect votes and retrieve missing blocks directly from each other. There is no running supervisor or shared discovery directory. The separate [web preview](MESH.md) and [operator shell exercise](OPERATORS.md) use different bootstrap procedures and data layouts.

For one operator per physical host, use [signed private endpoints](PRIVATE-HOSTS.md) with a separate enrollment. Both standalone modes support the [verifying Explorer and read-only RPC](PRIVATE-HOSTS.md#run-a-verifying-explorer-for-your-own-validator). The instructions below keep the original loopback-only setup.

Use a compatible Node.js build with SQLite, ML-DSA-65, SLH-DSA-SHA2-192f, SLH-DSA-SHA2-128s, ML-KEM-768 encapsulation and the TLS group `X25519MLKEM768`. The recorded exercise used Node.js 24.21.0 on Windows. All commands below run from the project root. Use disposable identities only.

## Required signing suites

The original standalone protocol is `orethium-loopback-servers/2`. Start with fresh directories. Preserve older enrollments and their matching software separately. The service rejects earlier single-key credentials and proposals from a different ceremony version.

Each validator holds one identity made from both an ML-DSA-65 key and an SLH-DSA-SHA2-192f key. **Both signatures are required** on each enrollment, plan approval, peer identity proof and vote. Suite 04 puts the ML-DSA component first. The tagged public bundle occupies 2,001 bytes and the signature bundle occupies 38,974 bytes before Base64 encoding. A certificate still needs three distinct validators. Enrollment and the public plan both commit to `validatorSuite: 4`.

Clients can submit transactions signed with suite 04 or suite 03 (ML-DSA-65 plus SLH-DSA-SHA2-128s), subject to account policy. An existing suite 04 controller cannot be replaced by a suite 03 controller. The transaction API and validator ledger both reject single-signature payments. The treasury plan records only an address. Verify that its operator holds a compatible dual-signature wallet **before** signing the plan. A recipient address alone does not establish that its owner can authorize a subsequent payment on this network.

## Verify before operating

```sh
node --test network/tests/servers.test.mjs
node network/server-check.mjs
```

The [process drill](server-check.mjs) reserves eight local ports, initializes four private directories and exchanges only signed public files. It removes the exchange directory before startup. Each server runs with Node filesystem permissions for the project source and its own directory. The test confirms each process lacks permission for the common parent directory. Node's permission checks are a guard against accidental access. Worker threads are enabled for ledger execution. This exercise provides no operating-system sandbox or independent organizational custody.

The drill tests a wrong password, modified configuration and signatures, cross-origin requests, wrong network and altered payment. It checks that changing either signature component or submitting an ML-only payment prevents acceptance. It funds four senders, abruptly terminates the next proposer, finalizes a sale with the three remaining voters and restarts the missing server. It checks the recovered identity, missed block, six restored links, matching tips, balances, nonces and certificates by replay. Temporary data is removed after the run.

## Manual ceremony

These PowerShell examples use four private directories under a new test folder. Each `init` command generates keys separately. In a real separation exercise each operator should run only their own private commands and exchange copies of `enrollment.json` and `approval.json`. The public plan contains only public records. Keep every other file private.

1. In a separate terminal run `node` and enter the following in its interactive prompt. Keep this terminal open. The test treasury exists only in memory. Copy the displayed address without quotation marks. Never print either wallet object.

```js
const ledger = await import('./ledger/index.mjs')
const { FAST } = await import('./ledger/envelope.mjs')
const treasury = ledger.generateEnvelopeWallet(FAST)
const recipient = ledger.generateEnvelopeWallet(FAST)
treasury.address
```

2. In PowerShell choose eight unused ports. Each command that accesses a private key reads one hidden line. Use a distinct strong passphrase per server, at least 14 UTF-8 bytes. Save each password separately. There is no reset.

```powershell
$root = Join-Path $env:LOCALAPPDATA 'Orethium-Servers-060'
New-Item -ItemType Directory -Path $root -ErrorAction Stop
node network/server.mjs init "$root\1" 1 28101 28201
node network/server.mjs init "$root\2" 2 28102 28202
node network/server.mjs init "$root\3" 3 28103 28203
node network/server.mjs init "$root\4" 4 28104 28204
```

3. Assemble the public plan. Compare the four public fingerprints and ports with each enrollment output. Check the treasury and genesis. Each participant should independently confirm the same configuration pin before signing. A copied pin from an untrusted source cannot authenticate a plan.

```powershell
$treasury = Read-Host 'Public OTH treasury address'
$cards = 1..4 | ForEach-Object { Join-Path "$root\$_" 'enrollment.json' }
node network/server.mjs plan $treasury "$root\plan.json" @cards
```

4. Approve once per server. Installation requires four distinct verified approvals. An already enrolled private directory cannot be reinitialized. Stop on any error and retain the files for inspection.

```powershell
$pin = Read-Host 'Independently verified configuration pin'
foreach ($id in 1..4) {
  node network/server.mjs approve "$root\$id" "$root\plan.json" $pin
  if ($LASTEXITCODE) { throw "Approval failed at server $id" }
}
$approvals = 1..4 | ForEach-Object { Join-Path "$root\$_" 'approval.json' }
foreach ($id in 1..4) {
  node network/server.mjs install "$root\$id" @approvals
  if ($LASTEXITCODE) { throw "Install failed at server $id" }
}
```

5. Open four terminals in the project. Run one command per terminal. Servers can start in any order. Each loads only its own installation. Wait for three links on each server before the first payment.

```powershell
node network/server.mjs serve "$env:LOCALAPPDATA\Orethium-Servers-060\1"
node network/server.mjs serve "$env:LOCALAPPDATA\Orethium-Servers-060\2"
node network/server.mjs serve "$env:LOCALAPPDATA\Orethium-Servers-060\3"
node network/server.mjs serve "$env:LOCALAPPDATA\Orethium-Servers-060\4"
```

### Optional key delivery service

For a separate test with an authorized key management service, follow [ETSI QKD key delivery](../transport/QKD.md) **before step 5**. Configure all four homes and start each with `--qkd-endpoint`. The flag requires mutual TLS, a pinned certificate and one fresh paired key per new link. The local integration test uses a software service. It cannot validate quantum hardware or physical key distribution.

## Send a test payment

Return to the Node prompt from step 1. Verify the reported pin and installation ID against the approved plan. Expect suite 4, three links and a ready server. This example assumes the first treasury transaction on a fresh network.

```js
const url = 'http://127.0.0.1:28201'
const view = await (await fetch(url + '/status')).json()
console.log(view.ready, view.links, view.validatorSuite, view.pin, view.network)
const payment = ledger.signTx(treasury, 1, {type:'transfer', network:view.network, to:recipient.address, amount:5 * ledger.UNIT})
const response = await fetch(url + '/submit', {method:'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify({txs:[payment]})})
const receipt = await response.json()
console.log(response.status, receipt)
```

After a 200 response, read the block from a different server and compare its hash and transaction ID.

```js
const block = await (await fetch('http://127.0.0.1:28204/block/' + receipt.height)).json()
console.log(block.hash === receipt.hash, block.txs[0].id === payment.id, block.votes.length)
```

## Optional signed check-ins

Upgrade every replica and replay client before opting in. On the first run with `--participate`, the operator authorizes a signed vote for the [staking policy](../ledger/README.md#signed-check-ins). A quorum in one epoch activates the policy permanently starting next epoch. Servers launched with the flag then submit a signed check-in each epoch. To combine this with QKD, place `--participate` before `--qkd-endpoint`. The private mode still requires its approved pin.

```powershell
node network/server.mjs serve .\operator-home --participate
node network/server.mjs serve-private .\private-home $pin --participate
```

The server signs only its own check-in with its enrolled suite 04 key. It submits through normal consensus and retries after synchronization. Each accepted check-in consumes one account nonce and one transaction. A busy network can delay inclusion past the ninth block of an epoch. Avoid competing manual transactions using the same account nonce. A pending atomic batch, controller change or wallet suspension can prevent check-in. This flag grants no remote signing access.

Inspect `GET /status` and look at `participation`. The `automatic` field reports the local flag. The `start` field gives the first gated epoch or null while awaiting quorum. Compare `members` to the enrolled seat IDs for the current `epoch`. After activation a missed seat and its delegates earn zero for that epoch. The server can still vote normally with the flag off. Check-ins attest signing activity once per epoch and cannot measure continuous uptime.

## Local API and recovery

Use a non-browser client on the same computer. The API binds only to `127.0.0.1`, checks the Host header and rejects browser-origin requests. There is no remote administration or unsigned faucet. Other local software can read data and relay already signed payments.

| Route | Response |
| --- | --- |
| `GET /health` | Local readiness, ID, height and links. HTTP 503 means the local readiness checks failed. A ready server alone cannot establish quorum |
| `GET /status` | Pin, installation ID, validator suite, identity, tip, pending lock, links, proposer IDs, transport settings, QKD requirement and key request counters |
| `GET /committee` | Validator suite, public keys and genesis for verification against a saved trusted pin |
| `GET /lineage` | Signed enrollment and transitions for replay of certificates across validator changes |
| `GET /block/N` | Full block at height N, including transactions and certificate. Height zero is genesis |
| `POST /submit` | JSON object with `txs` containing 1–64 dual-signed transactions, at most 1 MiB for the entire request. The 16-payment suite 04 batches in the recorded exercise fit this byte limit. Returns committed `height` and `hash` |

On an uncertain result check committed history and transaction IDs before retrying. The explicit busy 503 response means submission was skipped. Stop a server with Ctrl+C. Restart it with the same directory, password and assigned ports. Peers retry fixed endpoints and retrieve missing certified blocks. Two voters cannot finalize. Conflicting pending locks need review. Never erase vote history or run duplicate signers. Back up each complete stopped server privately and preserve the agreed pins.

## Cryptographic and performance boundaries

[The ceremony](server-ceremony.mjs) uses scrypt with N 65,536, r 8 and p 2 and AES-256-GCM for local secret records. Each server encrypts both signing keys and the ML-KEM private key in `keys.enc.json`. The signed enrollment is authenticated by the encrypted record. Each server checks the two signatures on every enrollment and every approval before accepting the committee. The lower-numbered member encapsulates an ML-KEM-768 secret for each higher-numbered peer. Only ciphertexts travel in signed approvals. The sender retains its secret in an encrypted record. [The transport](../transport/mesh.mjs) uses HKDF-SHA256 with a fresh client salt to derive a TLS pre-shared key per connection. TLS 1.3 negotiates hybrid X25519MLKEM768. Both signature components bind each enrolled identity to the TLS exporter, genesis, peer IDs and protocol. The optional [key delivery client](../transport/QKD.md) also requires a fresh service-delivered secret for every new data connection.

### Reading the HTTP benchmark

[The recorded 0.6.0 benchmark](../evidence/servers.json) uses suite 04 for treasury funding, ordinary payments, validator votes and peer authentication. The optional KME integration is disabled. After two warm-up batches, four payer and merchant pairs make **96 timed transfers** in six sequential batches of 16. The client submits each batch to a different member in rotation.

| Measurement | Included work |
| --- | --- |
| `endToEndTps` | Prepare and sign the payments, encode the HTTP request, submit, execute, certify and receive the commit response |
| `commitOnlyTps` | Submit already signed payments through the same HTTP, execution and commit path |
| `timedBatches` | Signing, submission and combined milliseconds for each measured batch |
| `p95BatchMs` | The nearest-rank 95th percentile for six whole batches. With six observations it equals the slowest batch |

Startup, enrollment, the failure drill, warm-up, post-run replay, browser UI and wide-area links are excluded. Replay checks all 133 payments and 39 votes. These totals include four funding payments, one payment during the outage, 32 warm-up payments and ten certified blocks, including the three-vote outage block. The test also verifies spending totals, unique measured transaction IDs and nonces. The development ledger has a one-billion OTH cap and 200 million OTH issued in this exercise.

Use `node network/server-check.mjs` to repeat the drill. Report the measured suite, workload and physical host count with any result. A short run on one host cannot establish sustained public-network capacity or independent operator custody.
