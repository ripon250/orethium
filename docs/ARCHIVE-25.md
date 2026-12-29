# Incremental public archives for Build 25

Keep one verified full snapshot and store later snapshots as deltas against that base. A delta carries the new snapshot header and the additional certified blocks. The archive commands run offline and require only public data and authenticated pins.

## Create and test a backup

1. Obtain two public snapshots at different heights on the same history. An operator can export a snapshot from a stopped seat using `oth node snapshot SEAT_DIR COMMITMENT NEW_FILE` with the operator secret supplied through standard input. Keep the secret on the operator machine. Keep both full exports through recovery testing. The earlier snapshot must include at least one finalized block.
2. Obtain the roster commitment and the SHA3-256 digest of each full snapshot from trusted independent records. Keep these records separate from the archive files.
3. Substitute your actual paths and hashes for the uppercase names below. Use a private working directory, immutable input files and unused destination paths.

```text
oth archive verify ROSTER COMMITMENT BASE BASE_SHA3
oth archive verify ROSTER COMMITMENT NEWER NEWER_SHA3
oth archive delta ROSTER COMMITMENT NEWER NEWER_SHA3 BASE BASE_SHA3 NEW_DELTA
oth archive check-delta ROSTER COMMITMENT NEW_DELTA NEWER_SHA3 BASE BASE_SHA3
```

`NEWER_SHA3` always identifies the complete later snapshot, including when the input is a delta. `check-delta` verifies the reconstruction in a stream without creating another full copy. The JSON result gives the later head, both digests and the base height.

## Restore and verify

Restore to a **new file** on a machine with room for the complete later snapshot. Supply the same trusted roster and independent pins.

```text
oth archive expand ROSTER COMMITMENT NEW_DELTA NEWER_SHA3 BASE BASE_SHA3 RESTORED
oth archive verify ROSTER COMMITMENT RESTORED NEWER_SHA3
```

Compare the restored digest, height and tip with independently saved records. The restored public snapshot uses the existing format and normal bootstrap verification. Restoration does not recreate private keys, active signing reservations or operator credentials.

Keep the base and at least one independently stored, verified backup. Loss of the base affects every dependent delta. Each delta requires a full base, so recovery never follows a chain of deltas. Periodically switch to a more recent verified base to limit the repeated suffix in successive exports.

## How to interpret storage savings

The JSON fields are byte counts.

| Field | Meaning |
| --- | --- |
| `bytes` | Full later snapshot size |
| `baseBytes` | Existing complete base snapshot size |
| `deltaBytes` | Incremental archive size |
| `savedBytes` | Space avoided by storing the delta in place of a second full archive |

The base must remain available. Keeping both full exports and the delta uses extra space. The commands never delete or prune live journals, snapshots, keys or earlier backups. These savings apply to redundant cold copies only. Live validator retention rules are unchanged.

## Validation and format

The file contains the version marker `OTH/SNAPSHOT/DELTA/25` followed by a NUL byte, the two lowercase 64-character ASCII SHA3-256 digests in base-then-newer order, the complete newer snapshot header and the original length-prefixed frames after the base. It carries no paths or secret material.

The verifier replays the full base and the logical later snapshot from the pinned genesis. It checks canonical frame encoding, both Suite 04 signature components, the quorum, ordered state transitions, the declared tips and both digest pins. It requires an exact base prefix, including vote order. A shorter or identical history, an alternative valid certificate in the shared prefix, a changed byte or trailing data fails verification.

Output creation starts after successful verification. Every copied frame is checked again before writing. The body is synced before installing the header. On an interrupted write, treat the new path as incomplete and retry with another unused path. The procedure assumes a trusted local directory and stable inputs. File locking is cooperative on some filesystems.

## Build 26 market history

The optional native market archive extends the website's token listings, popularity rankings and per-token activity beyond the recent block window. It is a local search index of public events. The separate public snapshots described above remain the recovery backups.

For a Windows site, add `-EnableMarketArchive` to the normal `Start-Rust.ps1` launch. Keep the same data directory, seats and ports when resuming. For direct `oth site` use, set `OTH_MARKET_ARCHIVE=1` and `OTH_SITE_DATA` to a trusted, writable local directory. Leave the flag unset to use only the ordinary in-memory display window.

The site starts at the pinned genesis. It builds this index during the normal certified replay, after both signatures, quorum and state execution are verified. It updates aggregate market statistics, pending orders, token locks and streams incrementally. Each public activity row is written to a temporary file. Positions, row lengths and SHA3-256 digests stay in memory. The archive stores no extra copies of full blocks, wallet credentials, signatures or token artwork. Every returned activity row is checked against its in-memory digest. Summary validation reconciles token supply, fee mode and pool reserves with verified state. The cache is isolated from signing and consensus.

### Query and paginate

Use `GET /api/markets/archive` on the native site to check the current network, tip and archive availability. The enabled response includes `ready`, `indexedHeight`, `events`, `bytes`, `maxEvents` and `maxBytes`. A token route such as a swap between two pools produces a row for each affected market.

```text
GET /api/tokens?sort=popular&offset=0&limit=25
GET /api/token/ORB
GET /api/token/ORB/activity?offset=0&limit=25
GET /api/token/ORB/activity?offset=25&limit=25&tip=VERIFIED_TIP
```

Substitute an issued symbol for `ORB` and the first page's exact lowercase tip for `VERIFIED_TIP`. Limits range from 1 to 100. Activity starts with the newest event. Both the token list and activity accept an optional `tip` query parameter. If the head has advanced, the site rejects the pinned page. Start a fresh scan to prevent missed or duplicated events.

The temporary file is released on process exit and rebuilt on restart. Keep the validator history required for replay. Build 26 stopped at 250,000 events or 128 MiB. Build 27 stores a SHA3 commitment per completed group of 64 row locators per market, then verifies the index page and event when reading. Its disk limits are 8,000,000 events or 4 GiB including index pages. Additional quotas cover 8,192 markets, 250,000 distinct market and trader pairs, and 16,384 outstanding positions. See [Build 27](BUILD-27.md#market-history-and-storage). A discontinuity, a failed write, a detected integrity error or a capacity breach disables the affected history service. The site does not silently substitute partial activity. A restart rebuilds the index after a transient failure. A history exceeding the configured bounds requires a larger reviewed deployment or a separate archival service. Wallet and validator operations remain independent. Individual full block and transaction lookups retain their separate retention limits.
