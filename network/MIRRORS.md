# Run an independent Orethium mirror

A mirror is a read-only node with its own SQLite history, account state, address index, explorer and JSON-RPC endpoint. It needs no wallet, operator password, validator keys, founder service, faucet or signing process. It can start from a complete community snapshot, a live provider, or its own verified database.

All modes support the original suite 04 committee for the four-validator devnet and seven-validator isolated testnet. A full mirror can also replay an approved replacement using a pinned operator source. Both profiles are test networks. An observer cannot vote, replace an unavailable quorum or finalize transactions. See the [operator ceremony](HANDOFF.md) and [restart procedure](../NETWORK-20.md#restart-after-a-committee-replacement).

## First start on Windows

Use Node.js 24.21 or newer with the project dependencies installed. Run the following in PowerShell from the project root. Obtain the 64-character lowercase genesis block hash independently through the network enrollment process. A provider's own reported hash alone cannot establish the identity of the chain.

```powershell
$env:OTH_GENESIS = Read-Host 'Independent genesis block hash'
$env:OTH_MIRROR_DIR = Join-Path $HOME 'OrethiumMirror'
$env:OTH_MIRROR_MODE = 'full'
$env:OTH_MIRROR_PORT = '19759'
$env:OTH_MIRROR_SOURCES = 'http://127.0.0.1:19748,http://127.0.0.1:19749'
node tools/mirror.mjs serve
```

Replace the example URLs with origins run by the chosen operators. Open [the explorer](http://127.0.0.1:19759/explorer) and check [status](http://127.0.0.1:19759/api/status). Keep one mirror process per data directory. Stop it with Ctrl+C before running a standalone command on that directory. The running service can also supply snapshots over HTTP.

### Providers

* Supply up to twelve distinct comma-separated origins. A public read service must use HTTPS. Local HTTP requires `127.0.0.1` with an explicit port. Credentials, path prefixes, redirects and discovery from peer-supplied URLs are excluded. The mirror uses only the configured origins.
* A standard provider serves `/api/committee`, `/api/status` and `/api/compact/{height}`. A node, reader, gateway or another mirror can serve these reads. At least one provider must hold every missing block in the requested range. A client missing a pruned prefix can bootstrap from a complete snapshot or a full peer.
* A local operator source uses `http://127.0.0.1:PORT#PLAN_PIN`. Obtain the plan pin independently. The client checks generation, suite, operator identity, ready status, recent synchronization and quorum links. It uses `/committee`, `/status`, `/block/{height}` and, for a replacement, `/lineage`. Keep operator APIs on loopback. Protect the full mirror database because the signed lineage includes network routes. Rotated history requires a complete operator archive for backup. Community snapshots, pruned mirrors and archive mode currently support generation zero only.
* The explorer, RPC and events listener binds to loopback. To share certified reads across machines, use a separately administered authenticated tunnel or HTTPS reverse proxy. Restrict the proxy to the mirror's public GET routes, preserve the expected loopback Host header, and limit response sizes and request rates. Never forward validator or wallet control endpoints.

The two loopback examples may depend on the same writer. Select operators on separate hosts and networks to remove that shared failure. Distinct URLs cannot prove independent ownership.

## Retention

| Mode | Data kept | Appropriate use |
| --- | --- | --- |
| `full` | Genesis, every signed block, index and current replayed state | Independent verification, complete receipts and serving snapshots |
| `archive` | All full-node data plus a state copy after every block | Historical balances and state-root queries. Budget for a growing state copy at every height |
| `pruned` | Genesis, recent signed blocks and their states, recent index and a compact height-to-hash record for older blocks | Current balances and recent activity on a smaller disk |

Set `OTH_MIRROR_RETAIN` before the first pruned start. The default is 128 non-genesis blocks and the allowed range is 1 to 100,000. The mode, genesis and pruned window are fixed for a database. Use a fresh directory to change them. Pruning bounds full block retention. The ledger state and historical hash index can still grow, and SQLite reuses freed pages.

Pruned observers first replay the complete supplied history. On subsequent restarts the oldest retained block is the boundary. The mirror checks its pinned committee certificate, body, transaction signatures, previous checkpoint hash, network, supply and state commitment, then executes every remaining retained block. An independent replay of discarded bodies requires a fresh full history. Compact hash records let an explorer compare its prior saved checkpoint. They contain no transaction or balance proof.

## Community snapshots

Only distribute the exported JSON. Never share a node home, SQLite directory, operator plan secrets, key files or wallet data.

```powershell
node tools/mirror.mjs sync
node tools/mirror.mjs export .\community.json
node tools/mirror.mjs verify .\community.json
$env:OTH_MIRROR_DIR = Join-Path $HOME 'OrethiumObserver'
$env:OTH_MIRROR_MODE = 'pruned'
$env:OTH_MIRROR_RETAIN = '64'
node tools/mirror.mjs import .\community.json
node tools/mirror.mjs status
node tools/mirror.mjs serve
```

The `verify` and `import` commands also accept a direct HTTPS snapshot URL or a loopback URL such as `http://127.0.0.1:19759/api/snapshot`. Verification works without opening a database. Import replays the entire `OTH-SNAPSHOT-3` history from the independent pin. It compares the deterministic genesis allocation, distinct validator keys, every vote, parent hash, signed transaction and state transition through the advertised tip. It checks the resulting state and supply against the export. An existing mirror accepts an extension only if the snapshot includes its current certified head. Failed imports roll back the entire update. Export creates a new file and refuses to overwrite an existing one.

The JSON file limit is 256 MiB. Use incremental block sync for larger histories. A pruned node cannot export a complete snapshot after it drops a block. No remote import or settings command is exposed through HTTP.

## Synchronization and recovery

Providers are probed concurrently. The mirror tries the highest compatible head first and prefetches up to four blocks at a time. Verification runs sequentially under the pinned keys, requiring three distinct valid votes out of four, or five out of seven. It rejects a wrong network, regression, conflicting tip, invalid signature or inconsistent execution result and retries from the last committed head with another provider. An entire candidate range, its indexes and its tip become visible in one database commit.

The default poll interval is 3 seconds. Set `OTH_MIRROR_POLL_MS` between 250 and 60000 to change it. When all providers are offline, the last verified data remains readable and `connected` is false. With a verified local database or imported snapshot you can clear `OTH_MIRROR_SOURCES` to operate offline. Check `height`, `tip`, `lastSync`, `connected` and the zero-based `sourceIndex` before relying on freshness. A valid snapshot alone cannot establish that its tip is the newest one.

If a restart detects corrupt history, preserve the directory for inspection. Start a new directory with the same independent genesis pin and resync from a complete source. Do not edit recorded tips or replace validator keys to bypass an error.

## Read interfaces

The standard [read APIs](../API.md) include the explorer, account and transaction lookups, block and compact block endpoints, WebSocket events and read-only JSON-RPC. The mirror rejects submit, simulate, session and administrative methods. The following additional GET routes use the same origin restrictions.

| Route | Result |
| --- | --- |
| `/api/index/address/{address}?limit=25&offset=0` | Newest retained references to a sender, owner, recipient or batch payee. Use certified credits for settled deposits |
| `/api/archive/state/{height}` | State, block hash and state root. Full and pruned modes expose genesis and the current tip here |
| `/api/checkpoint/{height}` | Network, genesis and recorded block hash, including older pruned heights |
| `/api/snapshot` | Complete signed JSON if the history is retained |

Pruned block requests by height return HTTP 410. The explorer labels its retained range and omits full-history market metrics. Credits that need discarded payment parts require a full peer. Account balances still reflect every verified transition.

## Local verification

```powershell
node --test test/mirror.test.mjs
npm run test:mirror-ui
```

These tests use disposable data and loopback services. The browser check uses installed Chrome at mobile and desktop viewport sizes. They do not establish availability on independently administered hardware or a public network.
