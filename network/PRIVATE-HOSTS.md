# Four validators on a private network

This optional mode gives four operators individual validator homes, signing keys, SQLite histories and signed network endpoints. Three distinct validator votes finalize a block. All four operators must approve the initial configuration. This is a permissioned experiment with test assets. The [committee handoff](HANDOFF.md) can replace all four signers during maintenance. Public enrollment, external peer discovery and mainnet activation remain disabled.

The [web preview](MESH.md) and [standard server commands](SERVERS.md) still run on loopback. Their data directories and keys remain separate. A private deployment starts its own network with a new genesis. Never copy a running preview identity or database into this setup.

## Check the software locally

Use Node.js 24.21.x with built-in SQLite, hybrid TLS group X25519MLKEM768, ML-KEM-768, ML-DSA-65 and SLH-DSA-SHA2-192f. From the project root run

```sh
node --test network/tests/private-hosts.test.mjs network/tests/operator-reader.test.mjs
node network/server-check.mjs --private-rehearsal
```

The first command verifies enrollment for four distinct private addresses as data only. The drill uses freshly generated identities, four separate OS processes and eight fixed ports bound to 127.0.0.1. It exercises signed endpoints, explicit startup pins, six authenticated links, loss of one leader, a three-vote certificate, catch-up after restart and a separate verifying Explorer. Its timing is a one-host measurement. No external address is used for the rehearsal. The drill deletes only its own temporary installation.

## Plan the four hosts

Use a dedicated private test LAN or a routed private overlay with stable IPv4 addresses. Run each validator in a distinct protected OS account on a host under its operator's control. Synchronize clocks. Live proposals have a 30-second skew check. Verify that each system has the same reviewed source and compatible runtime. Keep the operator's passphrase and backups apart.

The following addresses are examples for a planned network. Replace them with the actual addresses assigned to the respective private interfaces. Supply all four hosts as IPv4 literals in 10.0.0.0/8, 172.16.0.0/12 or 192.168.0.0/16. The endpoint policy excludes addresses ending in .0 or .255, host names, public addresses, wildcard binds and mixed loopback/private configurations. Assign distinct addresses and eight distinct ports between 1024 and 65535. Four explicit 127.0.0.1 endpoints select a local rehearsal.

| ID | Example private address | Peer TCP port | Incoming peer IDs | HTTP API on 127.0.0.1 |
| --- | --- | ---: | --- | ---: |
| 1 | 10.24.1.11 | 28101 | None | 28201 |
| 2 | 10.24.1.12 | 28102 | 1 | 28202 |
| 3 | 10.24.1.13 | 28103 | 1, 2 | 28203 |
| 4 | 10.24.1.14 | 28104 | 1, 2, 3 | 28204 |

The lower ID initiates each connection to the higher ID's peer port. Both directions can exchange authenticated messages across that connection. Restrict each peer port to the listed source addresses on the private interface. Do not use source address translation, a public port forward or a proxy. The peer listener and client both check the signed IP addresses. The operator HTTP API and Explorer bind only to 127.0.0.1. Never expose them to other machines. No command changes firewall policy.

## Enrollment and startup

Run examples in PowerShell from the project root. Use one private directory outside the source tree per operator. In the examples a separate exchange directory holds only copies of the designated exchange files. Transfer those copies through an authenticated channel between the four operators. Do not share any directory or private credentials.

### 1. Create your own identity

Each operator runs only the matching initialization on their own host. Set the three values here for your row. The validator prompts for a passphrase without echoing it. Use a unique strong passphrase of at least 14 UTF-8 bytes. The home directory must be new. The test treasury operator must separately control a compatible hybrid wallet.

```powershell
$id = 1
$ip = '10.24.1.11'
$base = Join-Path $env:LOCALAPPDATA 'Orethium-Private-Trial'
$homeDir = Join-Path $base "validator-$id"
$exchange = Join-Path $base 'exchange'
New-Item -ItemType Directory -Path $exchange -ErrorAction Stop
node network/server.mjs init-private $homeDir $id $ip (28100+$id) (28200+$id)
if ($LASTEXITCODE) { throw 'Enrollment failed' }
Copy-Item -LiteralPath "$homeDir/enrollment.json" -Destination "$exchange/card-$id.json"
```

Record the printed identity fingerprint, ID and both ports. Exchange the four card files. No private keys, passphrases, encrypted vaults, journals or approval secrets should leave their owner. The exchange files reveal private network addresses and operator metadata. Keep them inside the operator group.

### 2. Build and independently compare the plan

Once all four cards are present, each operator independently creates a plan. Use the same mixed-case public OTH address for the test treasury. Confirm control of it before approval.

```powershell
$treasury = Read-Host 'Verified test treasury address'
$cards = 1..4 | ForEach-Object { Join-Path $exchange "card-$_.json" }
node network/server.mjs plan $treasury "$exchange/plan.json" @cards
```

Compare all four identities, peer addresses, peer and API ports, treasury, scope, network, genesis and configuration pin over an independent authenticated channel. A private network should display scope **private**. A **rehearsal** scope uses loopback. Record the configuration pin and genesis hash separately. Each is a distinct 64-character lowercase hexadecimal value. Do not accept a pin obtained only from the service you plan to check.

### 3. Approve and install

After agreement, approve once per validator. Exchange the four signed approval files. Only the listed approval file leaves its validator home. Keep the full local directory private.

```powershell
$pin = Read-Host 'Independently verified configuration pin'
node network/server.mjs approve $homeDir "$exchange/plan.json" $pin
if ($LASTEXITCODE) { throw 'Approval failed' }
Copy-Item -LiteralPath "$homeDir/approval.json" -Destination "$exchange/approval-$id.json"
```

Once all four approvals arrive, run

```powershell
$approvals = 1..4 | ForEach-Object { Join-Path $exchange "approval-$_.json" }
node network/server.mjs install $homeDir @approvals
```

Installation checks all four signed approvals. Startup checks the locally encrypted identity records and the configuration pin. A changed network endpoint invalidates the approved configuration. This version requires a fresh test network for a different signed endpoint plan. Retain the earlier installation separately.

### 4. Start each validator

Each operator uses only their own home and the independently recorded pin.

```powershell
node network/server.mjs serve-private $homeDir $pin
```

This command opens the approved private peer listener and a local-only HTTP listener. The plain serve command rejects a private installation. The private command rejects the older loopback enrollment format. There is no automatic fallback. The optional key service follows [the QKD setup guide](../transport/QKD.md). A configured home requires the additional --qkd-endpoint argument and its matching service.

Use a second local terminal with your validator's own API port. For validator 1 the checks are

```powershell
Invoke-RestMethod http://127.0.0.1:28201/health
Invoke-RestMethod http://127.0.0.1:28201/status
```

Before first use, confirm each operator sees ready, suite 4, the correct pin, the same network, height and hash, and all three links. Cross-check all four reports. A local ready flag alone cannot prove operator independence or agreement. For a test payment, follow [the signed transfer example](SERVERS.md#send-a-test-payment) with the correct local API port for each operator. Check the receipt through a different operator before considering the exercise complete.

## Run a verifying Explorer for your own validator

Run a second process on the same host as the validator. It needs only the local operator API port, the approved configuration pin and the trusted genesis hash. Keep signing directories completely inaccessible to the reader. Use a free port for the reader, default 19750.

```powershell
$pin = Read-Host 'Trusted configuration pin'
$genesis = Read-Host 'Trusted genesis hash'
node network/operator-reader.mjs 28201 $pin $genesis 19750
```

Open [Explorer](http://127.0.0.1:19750/explorer), [read-only API](http://127.0.0.1:19750/api/openapi.json) or [status](http://127.0.0.1:19750/api/status) on that computer. The reader requests the committee, lineage, status and numbered blocks. It verifies the allocation, genesis, committee keys, transition approvals, certificates, transaction execution, supply and tip before publishing a new range. It does not relay writes, expose sessions or share operator controls.

The source must have a current quorum when the reader starts. After startup, if the source loses quorum, its last successful sync becomes more than 45 seconds old, or verification fails, the reader retains the last trusted view with connected set to false. Pause deposit processing on stale data. A source can withhold newer blocks. Confirm a second operator's independent tip before relying on a checkpoint. Reader state is recreated in memory at each startup. See [developer integration](../INTEGRATION.md) for compatible read methods, asset handling, WebSocket signals and signed deposit scanning.

## Security and recovery

- The signed configuration commits to validator addresses under orethium-private-servers/1. Both ML-DSA-65 and SLH-DSA-SHA2-192f authorize every enrollment, approval, TLS channel identity and validator vote.
- The six ML-KEM-768 pair secrets remain private. The transport uses a per-connection salt, approved plan pin, genesis and peer identities when deriving its TLS pre-shared keys. TLS 1.3 uses X25519MLKEM768 and ChaCha20-Poly1305. Both signing algorithms authenticate the channel binding. The transport rejects the wrong source, peer identity, port or plan.
- Stop an operator with Ctrl+C. Back up the complete stopped installation privately. Reopen the original home using the same verified pin and password. A restored validator checks missed certificates and replays missing blocks. Never run duplicate copies of one signer, discard vote locks or resume a stale backup without checking for later votes.
- Three available validators can finalize. Two cannot. Conflicting pending locks, a divergent certified tip or a lost signing home require operator review. Stop submissions, preserve records and compare verified checkpoints. There is no automatic membership replacement in this release.
- Rehearsals on one computer do not validate independent custody, physical routing, multi-site latency, sustained load, disaster recovery or adversarial availability. Use synthetic test assets throughout. The public release gate remains closed.

