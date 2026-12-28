# Validator history and recovery

The [supervised devnet](MESH.md) keeps eight recent signed blocks plus genesis in each validator and the supervisor by default. **Pruning is off by default.** Each journal retains every block until you enable it.

## Try a separate Windows devnet

Run these commands from the project root in a fresh PowerShell window. The unique directory keeps the experiment separate from your existing installation. Record the printed directory if you want to resume it. Use a free port and a fresh browser origin.

```powershell
$env:OTH_DATA = Join-Path $env:LOCALAPPDATA ("Orethium\History-" + [guid]::NewGuid())
$env:OTH_PORT = "19769"
$env:OTH_HOT_BLOCKS = "8"
$env:OTH_PRUNE_EVERY = "100"
Write-Output $env:OTH_DATA
node server.mjs
```

In another window, inspect the node after it has committed some blocks.

```powershell
(Invoke-RestMethod "http://127.0.0.1:19769/api/status").history | ConvertTo-Json -Depth 5
```

| Setting | Scope and effect |
| --- | --- |
| `OTH_HOT_BLOCKS` | Integer from 1 to 1024. Controls recent signed block bodies per process on the devnet and [standalone validators](SERVERS.md). Earlier bodies load from SQLite as needed. |
| `OTH_PRUNE_EVERY` | Nonnegative safe integer. On the devnet, a positive value sets the minimum number of new blocks between local checkpoints. Zero stops further pruning. Standalone validators ignore this setting and keep complete archives for independent replay and handoff. |

The devnet reports the configured limits, supervisor cache size and archive IDs. Each validator reports its last known `cachedBlocks`, `checkpointHeight`, `retainedFrom` and `replayedBlocks`. The last count measures execution at startup. Later peer catch-up appears under `traffic.pulled` in validator status. Standalone operators can inspect `storage` at `GET /status`.

## What survives pruning

- Validators 1 and 2 keep full devnet archives. The optional seven-seat `openMesh` harness keeps 1, 2 and 3. Pruning waits for all designated archives to reach the same certified tip. The supervisor checks the segment on disk against the verified hashes and votes before allowing removal.
- Each eligible validator atomically stores the current state and certified anchor, then removes older block bodies and transaction lists. It keeps prior block hashes for divergence checks. A pending vote prevents that validator from pruning. New opt-in journals reclaim free pages incrementally. Existing journals reuse free pages and can retain their previous file size.
- On restart, archive validators replay from genesis. A pruned validator verifies its local certificate, block commitment and state root, then replays the retained tail. Before reconnecting it, the supervisor checks its anchor against verified history. Missing blocks arrive in order from peers and undergo certificate and execution checks. The supervisor still replays the complete chain on startup.
- Compact SQLite records preserve every signature. This version reads legacy JSON and binary records together. Keep older software away from updated journals. Setting the interval back to zero leaves existing checkpoints in place and preserves future blocks.

**Back up the complete installation** with all processes stopped before enabling pruning. Preserve the vault credentials, all validator directories, committee records and SQLite sidecars as described in [local operations](../LOCAL-NETWORK.md). A local checkpoint depends on the enrolled archives. If a check fails, preserve the files and investigate the mismatch before restarting. A pruning error can follow a successful commit, so inspect the certified height and receipt before resubmitting.

The memory limit applies to signed block history. Ledger state, indexes, the current proposal and explicit full exports can consume more memory. Library users can pass `history: {hotBlocks: 8, pruneEvery: 100}` to `openMesh` and stream copies with `net.iterateBlocks(from, through)` using inclusive heights. `net.blocks()` materializes the entire chain.

Run `node --test test/history.test.mjs` for disposable recovery, archive outage, corruption and hybrid certificate tests.
