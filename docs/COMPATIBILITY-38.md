# Operator upgrade and recovery · Build 38

Use isolated test accounts. Record the approved network commitment and snapshot SHA3-256 separately from all storage providers. Work with a stopped test seat, an empty output path and a private working directory on a local filesystem that supports hard links. Never upload a seat folder, key file or raw vote journal for public replay.

## Convert a public snapshot

The public export uses format 18 for canonical JSON, 28 for packed records and 31 for compact records. The following operations are offline. Replace uppercase path and digest arguments with your own trusted values.

```sh
oth archive verify ROSTER COMMITMENT OLD_FILE OLD_SHA3
oth archive migrate ROSTER COMMITMENT OLD_FILE OLD_SHA3 NEW_FILE
oth archive verify ROSTER COMMITMENT NEW_FILE NEW_SHA3
```

The first replay checks the original roster, vote certificates, transfers, continuity, canonical format and final digest. The conversion rechecks the original digest while writing a temporary compact snapshot. A second replay validates the resulting file and compares its full progress record before publishing the new path. Record the returned digest as NEW_SHA3. Keep the original until another operator has independently verified the new copy. Changing encoding changes the file digest. This does not authorize migration of a different network or conversion of a legacy JavaScript ledger.

## Retrieve from independent archives

```sh
oth archive split ROSTER COMMITMENT NEW_FILE NEW_SHA3 PARTS
oth archive recover ROSTER COMMITMENT FIRST_MOUNT NEW_SHA3 MANIFEST_SHA3 RESTORED SECOND_MOUNT
oth archive verify ROSTER COMMITMENT RESTORED NEW_SHA3
```

Record manifestSha3 from the split result through a separate trusted channel. Distribute only those public parts and manifest.json. Mount two to eight independently retained copies read-only and prefer separate machines or providers. One available manifest must match both pins. Part selection follows argument order. Wrong length, bad digest and missing parts trigger a search of the remaining copies. The recovered bytes must still pass complete Rust replay. partsBySource lists how many parts each location supplied. Never use an untrusted digest from a failing server as the replacement pin.

Active history, private shared storage and public snapshots have different trust boundaries. Private storage sharing reduces repeated bytes on one operator's disks. Preserve an independently recoverable archive elsewhere. [Journal guide](JOURNAL-38.md) gives the measured scope.

## Reproduce an upgrade

In the source checkout run Python 3.11 or later with trusted binaries. The tests create new disposable data and do not use your real deployment.

```sh
python tools/verify-operator.py PATH_TO_BUILD_38 --previous PATH_TO_BUILD_37
python tools/cross-host.py roundtrip PATH_TO_BUILD_38
```

The first test opens a previous release's encrypted validator vault, replays its journal, checks two snapshot encodings against a direct compact export and tests failure of the first archive. The GitHub cross-host workflow creates a short-lived isolated Linux committee and passes only the public committee and snapshot files to a separate Windows runner. The commitment, digest, genesis, tip and state root travel separately. The machines share a CI trust domain. Production operators must establish independent trust, genuinely concurrent remote validators, failure domains, recovery controls and review.

## Compatibility boundaries

The native services and archive commands run without Node.js. The browser, consumer SDK, compatibility daemon, release automation and platform interfaces still have language-specific components. Keep all compatibility-network ledgers isolated. The legacy development environment cannot authorize a real-money deployment.

The dependency update keeps the existing Argon2id settings, AES-256-GCM authenticated data and wallet PBKDF2-HMAC-SHA256 iteration count. Never send a password, backup phrase or signing key to a peer. Both Suite 04 signatures remain required. For source development the pinned TypeScript 7 CLI checks all four projects, while the separate 5.9 compiler API verifies emitted JavaScript and compatibility files. The supported Node.js runtime has not changed.

## Fetch a public snapshot

Generate the public snapshot and parts first. Keep both SHA3-256 digests and the validator commitment outside the providers. Each operator runs the first command on a private loopback port with its own verified copy. Map remote ports through separately authenticated operator tunnels. Restrict access to the intended client. The Rust transport supplies content verification. The operator must supply tunnel encryption and authentication. Do not expose it directly to the internet.

```
oth archive serve ROSTER COMMITMENT PARTS SHA3 MANIFEST_SHA3 29001
oth archive fetch ROSTER COMMITMENT 29001,29002 SHA3 MANIFEST_SHA3 NEW_SNAPSHOT
```

Supply two to eight distinct local ports in provider order. Use an unused destination. Corrupt or missing data can be recovered from another provider only when the expected hashes match. The receiver verifies the reconstructed snapshot and replays history before accepting it. Stop the serving processes after use. Two local processes exercise the protocol but cannot establish that the operators or their infrastructure are independent.
