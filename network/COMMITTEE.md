# Running a seven-validator testnet

The pilot has seven fixed seats. Five distinct votes finalize a block. All seven operators approve the original plan and the incoming plan at each handoff. The four-seat local network keeps its original three-vote threshold and genesis format.

| Property | Existing local network | Isolated testnet |
| --- | ---: | ---: |
| Enrolled validators | 4 | 7 |
| Initial approvals | 4 | 7 |
| Votes needed per certificate | 3 | 5 |
| Retirement signatures for an approved replacement | 3 | 5 |
| Pairwise authenticated links in a complete mesh | 6 | 21 |
| Peer and local API ports | 8 | 14 |
| Total initial validator bonds from the premine | 40,000 OTH | 70,000 OTH |

The seven-seat genesis sets `profile` to `testnet`. It derives the network ID from the economic domain with the suffix `/testnet/7/v1`, the treasury address and all seven ordered public keys. The wallet signs that ID in each action. The chain ID and signature encoding remain unchanged. Every validator uses suite 04 and must provide both ML-DSA-65 and SLH-DSA-SHA2-192f signatures. Duplicate identities, reused signing components and repeated KEM identities fail enrollment.

Each signed testnet payout instruction initially allows 512 recipients, including each part of an atomic payout. The `upgradePayouts` ballot needs at least two thirds of snapshot stake in favor. After the review interval, `executeChange` schedules the 2,048-recipient limit for the following block. The execution block still uses 512. The four-seat ledger retains its original 2,048 limit throughout.

## Reproduce the outage drill

Run these commands from the project root with Node.js 24.21 or newer and the algorithms in [SERVERS.md](SERVERS.md).

```powershell
node tools/committee-pilot.mjs
node --test --test-concurrency=1 test/committee.test.mjs test/committee-handoff.test.mjs
```

The first command creates seven fresh encrypted homes, reserves fourteen loopback ports and launches seven separate validator processes. Node filesystem permissions restrict each running validator to its own data directory and the required program files. The drill checks all 21 links and submits a signed funding instruction. It stops validator 1, the designated founder and first proposer, then stops the next elected proposer. It checks finality with six and five signers. With only four online, the payment fails without advancing the tip or leaving a reservation. A fifth validator returns and the identical payment succeeds. The founder catches up from its peers. The drill compares all seven tips, replays certificates and transactions, verifies supply and audits an exported history. It removes only its temporary installation.

The second command also tests signer replacement at a ten-block epoch boundary. It checks that four retiring signatures and duplicate signatures fail, five distinct signatures suffice, and the replacement preserves the original ledger and historical signer roster.

This is one machine running disposable test assets. The launcher supplies the rehearsal passwords. Multiple processes and distinct keys do not establish separate organizational control, separate physical failure domains or public network availability. The pilot does not activate a mainnet, open public admission or test physical QKD hardware.

## Enroll separately controlled validators

Use fresh homes outside the source tree. Each operator runs the commands for one seat only. Keep the signing passphrase, encrypted key files, SQLite databases and backups under that operator's control. The prompts read the passphrase on standard input. Use a different strong passphrase of at least 14 UTF-8 bytes for every home.

For a single-machine rehearsal, assign IDs from 1 through 7 and use the loopback endpoint below for every operator. For a separately hosted private test, use the network restrictions in [PRIVATE-HOSTS.md](PRIVATE-HOSTS.md) and a distinct approved private IPv4 address per seat. Every peer and API port must be unique across the plan. The operator HTTP API stays on loopback. Lower IDs initiate connections to higher IDs.

```powershell
$id = 1
$peerAddress = '127.0.0.1'
$base = Join-Path $env:LOCALAPPDATA 'Orethium-Committee-Trial'
$validatorHome = Join-Path $base "validator-$id"
$exchange = Join-Path $base "exchange-$id"
New-Item -ItemType Directory -Path $exchange -ErrorAction Stop
node network/server.mjs init-private $validatorHome $id $peerAddress (29100+$id) (29200+$id) --testnet
if ($LASTEXITCODE) { throw 'Enrollment failed' }
Copy-Item -LiteralPath "$validatorHome/enrollment.json" -Destination "$exchange/card-$id.json"
```

Exchange only the seven public enrollment cards over an independently authenticated channel. Place a copy of each card in the local exchange directory. Each operator builds the same plan using the public address of a separately controlled hybrid treasury wallet.

```powershell
$treasury = Read-Host 'Verified test treasury address'
$cards = 1..7 | ForEach-Object { Join-Path $exchange "card-$_.json" }
$plan = Join-Path $exchange 'plan.json'
node network/server.mjs plan $treasury $plan @cards
```

Compare the seven identities, endpoints, treasury, network ID, genesis hash, quorum and plan fingerprint directly with the other operators. Check that the scope is `rehearsal` for all-loopback addresses or `private` for distinct private hosts. Keep the agreed genesis hash and plan pin independently. The `--testnet` flag belongs only to initial enrollment. The profile is signed into the card. A four-seat plan cannot use testnet cards.

```powershell
$pin = Read-Host 'Independently checked configuration pin'
node network/server.mjs approve $validatorHome $plan $pin
if ($LASTEXITCODE) { throw 'Approval failed' }
Copy-Item -LiteralPath "$validatorHome/approval.json" -Destination "$exchange/approval-$id.json"
```

Exchange only the signed public approvals. After collecting all seven, install and start each operator from its own home.

```powershell
$approvals = 1..7 | ForEach-Object { Join-Path $exchange "approval-$_.json" }
node network/server.mjs install $validatorHome @approvals
if ($LASTEXITCODE) { throw 'Installation failed' }
node network/server.mjs serve-private $validatorHome $pin
```

Use `serve-private` with the same home and verified pin after a restart. Skip enrollment and installation on restart. A configured [QKD client](../transport/QKD.md) also requires a matching seven-entry SAE roster and its authenticated endpoint.

In another terminal on the same host, check the local API. Replace the example ID with your seat.

```powershell
$id = 1
$api = "http://127.0.0.1:$(29200+$id)"
Invoke-RestMethod "$api/status"
Invoke-RestMethod "$api/health"
```

At initial convergence, expect `validatorCount=7`, `quorum=5`, six links per operator, identical genesis hashes and the agreed plan pin. A node without four live peer links reports unavailable. Review signed blocks and compare their hashes across operators before treating a payment as final. A local health response describes observed connectivity only.

## Recovery and replacement

The standalone node stores new certified blocks in compact form and reads earlier JSON records. Startup replays every certificate and state transition from SQLite and retains the genesis block and a recent suffix in memory. It serves older blocks from its full journal. Offline snapshot export and handoff still materialize the archive and enforce a 256 MiB limit. Preserve complete, stopped homes for backup. Avoid running another copy of an enrolled signer.

Follow the [maintenance handoff](HANDOFF.md) procedure with seven fresh `--testnet` cards, seven incoming approvals, and five to seven outgoing retirement files. The CLI accepts those counts for `mandate`, `successor`, `elected`, `retire` and `adopt`. A transition preserves the committee size, genesis, network, scope, existing delegations, payout beneficiaries and penalties. Stake approval, once activated, remains required. A signed retirement permanently disables that outgoing journal. A change between four and seven seats requires a fresh installation and a separate network ID.

The local experiment assumes honest storage and synchronized clocks. An operator may need to reconcile divergent pending locks. The outage drill exercises stopped processes and restart recovery. It does not establish liveness under arbitrary hostile peers, partitions or disk rollback.
