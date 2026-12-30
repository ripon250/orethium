# Build 32 · Verified journal storage and recovery

These commands apply only to a private Rust Devnet. Keep test balances, operator directories and secret storage isolated. A validator's `votes.oth` contains its own durable voting history. Treat that file, the staged active file and all private archival data as sensitive. Public snapshots contain only finalized blocks and certificates.

## Choose the storage operation

| Goal | Command | Effect |
|---|---|---|
| Estimate journal growth | `oth capacity` | Replays a stopped seat and extrapolates from its recorded transactions |
| Reduce the active disk footprint | `oth storage stage` | Copies finalized history to a separate volume and prepares a new active file |
| Recombine storage | `oth storage restore` | Writes one complete journal to a new file |
| Distribute public history | `oth node snapshot-compact` | Writes a public archive for verified bootstrap |
| Verify public history | `oth archive verify` | Checks a public archive against trusted pins and replays its contents |

**Keep the cold volume online while the seat runs.** Moving the verified prefix to a lower-cost disk frees space on the active volume only after the operator has installed the staged file and moved the previous journal to protected backup storage. The network still retains every original signature, vote and reservation. Total history remains unbounded. Copying the prefix to a directory on the same disk cannot free disk space. Plan additional temporary space for staging, backups and a possible rollback.

## Build 32 live format

New entries use V6 when it saves space. Each record can pack common keys, canonical Base64 values, exact uppercase and lowercase hexadecimal IDs, repeated values, shared binary suffixes and equal 192-byte spans within the same record. A span must match a previously reconstructed value at the same offset. A short index is used only to find candidates. The encoder checks the actual bytes before using a reference. Hash collisions can reduce compression. The decoder rejects invalid span maps, incomplete literals, forward references, padded source spans, unknown markers and excessive expansion. Both encoded and reconstructed records are limited to 4 MiB.

The reader accepts raw JSON and V1 through V6. Compatibility with older public archives is preserved. `snapshot-packed` still writes Snapshot 28 with V2 encoding. `snapshot-compact` still writes Snapshot 31 with V5 encoding. Legacy `snapshot` writes Snapshot 18. An older executable cannot read V6 entries or the new cold marker. Retain an offline backup and a compatible reader. Never reactivate old signing history after the seat has advanced.

Suite 04 still checks both ML-DSA-65 and SLH-DSA-SHA2-192f. One complete Suite 04 signature requires 38,974 raw bytes. Individual transactions or voter signatures can contain few repeated bytes. Measure representative workloads before choosing a volume.

## Stop and pin a validator

Stop the selected seat cleanly and inspect the original directory. The examples use PowerShell 7.4 or later. As in [native enrollment](NATIVE-23.md), replace `Read-OperatorSecret` with an existing trusted secret manager command that writes a single passphrase line directly to standard input. Set `$commitment` to the independently verified enrollment commitment. Never put passphrases in command arguments or logs.

~~~powershell
$inspection = Read-OperatorSecret seat1 | oth node inspect seat1 $commitment | ConvertFrom-Json
if ($LASTEXITCODE -ne 0 -or $inspection.journalPin -cnotmatch '^[a-f0-9]{64}$') {
    throw 'Stop and check the original journal.'
}
$inspection | Select-Object journalPin, active, reserved, handoff, head
~~~

Check the expected genesis, height and tip with independent operators. Store the latest `journalPin` together with that context, seat number and reservation status in separate, authenticated storage under your control. Update the saved value after each clean maintenance stop.

The optional environment variables `OTH_JOURNAL_PIN_1` through `OTH_JOURNAL_PIN_7` specify a previously trusted SHA3-256 journal checkpoint for the corresponding seat. Use a separate shell or service configuration per network. For seat 1, read the pin independently from protected storage and apply it in the process that starts the validator.

~~~powershell
$trustedPin = (Get-Content -LiteralPath $trustedCheckpointPath -Raw).Trim()
if ($trustedPin -cnotmatch '^[a-f0-9]{64}$') { throw 'Invalid trusted checkpoint.' }
$env:OTH_JOURNAL_PIN_1 = $trustedPin
Read-OperatorSecret seat1 | oth node inspect seat1 $commitment
if ($LASTEXITCODE -ne 0) { throw 'Do not start this seat.' }
Read-OperatorSecret seat1 | oth node serve seat1 $commitment
~~~

Each open verifies the seat-bound journal header and replays the entire journal. The checkpoint must match the exact header or one record boundary on the verified chain. This accepts later appends and catches rollback behind a pinned reservation, including removal of complete records. A malformed pin, a missing checkpoint or any invalid record prevents startup. An unset variable leaves ordinary replay in effect on a single-file journal. Tiered journals always require an independent checkpoint.

**Limits.** A checkpoint protects only the prefix it covers. An old checkpoint cannot detect removal of newer records. Someone able to replace both the pin and the journal could bypass this external comparison. Protect the service configuration and the independent pin store. Never overwrite a current pin from a suspect backup. If history is missing or ambiguous, stop the seat and preserve the full directory. Follow the [operator replacement procedure](OPERATORS-23.md) if the original signing history cannot be established. Never clone a voting identity onto a second active machine.

## Stage a read-only journal prefix

Stop the seat and keep it stopped throughout the procedure. Check its latest height and tip with independent operators and use the **exact latest** journal pin from trusted storage. The pin includes all reservations. A prior checkpoint accepted for ordinary startup is insufficient to authorize staging. The command rejects a genesis-only seat, inactive operator, outstanding reservation, unresolved handoff, stale pin or locked journal.

Choose a new `.oth` output path and an existing empty directory on an operator-controlled cold volume. Use absolute paths, restrict permissions to the operator and avoid links, alternate data streams and shared writable directories. The output file should be separate from the cold directory. The following example assumes `$seat` names the stopped seat directory and each parent directory is protected. Replace the example output paths with your own.

~~~powershell
$cold = 'D:\OrethiumPrivate\seat1-generation1'
$hot = 'C:\OrethiumPrivate\staging\seat1-next.oth'
$staged = Read-OperatorSecret seat1 | oth storage stage $seat $commitment $trustedPin $hot $cold | ConvertFrom-Json
if ($LASTEXITCODE -ne 0 -or $staged.format -cne 'OTH-STORAGE-32' -or
    $staged.journalPin -cne $trustedPin -or $staged.seat -ne 1 -or $staged.installed -ne $false) {
    throw 'Keep the original seat stopped. Do not install staged files.'
}
$staged | Select-Object seat, journalPin, head, journalBytes, hotBytes, coldBytes
~~~

The command streams the entire original logical journal into a file named `<journalPin>.oth` in the cold directory. It checks the copied history by replaying it from genesis. The active file contains the original seat header and a marker that records the prefix length and exact chain checksum. The staged pair undergoes a second combined replay. The source journal remains locked for the duration and untouched on disk. No command overwrites an existing output. An interrupted export can leave incomplete output. Quarantine it, choose fresh output paths and retry against the original stopped seat.

1. Save the staged pin, head, seat identity and cold volume location in independent protected storage. Make the cold file read-only for the running validator. Verify durable backups of the original seat directory and latest journal pin before switching.
2. While every process for that seat remains stopped, move the original `votes.oth` to protected offline backup storage and install the verified active file as `votes.oth` under the original seat identity. Never run the backup as another validator. A stale backup can cause contradictory votes.
3. Configure the per-seat cold root and checkpoint in the validator service and every maintenance shell. Use `OTH_COLD_STORE_1` and `OTH_JOURNAL_PIN_1` for seat 1. Use the corresponding suffix for each additional seat.
4. Inspect the installed seat and compare the complete head, network, identity and pin with the saved values before serving. Keep the seat stopped on any mismatch.

~~~powershell
$env:OTH_COLD_STORE_1 = $cold
$env:OTH_JOURNAL_PIN_1 = $trustedPin
$check = Read-OperatorSecret seat1 | oth node inspect $seat $commitment | ConvertFrom-Json
if ($LASTEXITCODE -ne 0 -or $check.journalPin -cne $trustedPin -or
    $check.head.height -ne $staged.head.height -or $check.head.tip -cne $staged.head.tip -or
    $check.head.genesis -cne $staged.head.genesis) {
    throw 'Stop and investigate the installed journal.'
}
~~~

Both environment values are required for tiered startup. The independent checkpoint must identify the split or a later record. The reader locks the cold file for shared reading, validates its seat header, checks the exact split boundary, replays both parts and requires the trusted pin on this chain. Only the active file receives new records. The reader rejects unrecognized markers and refuses to start on incomplete history. A successful inspection cannot protect against later media failures. Monitor the volume, stop on failures and retain independent backups.

Update the external checkpoint after each clean maintenance stop. Repeat staging with a new empty cold directory to move a newer prefix. The new generation contains a single flattened copy of the complete logical history. Retain the earlier cold file together with its matching active suffix until the new generation and backups are verified.

## Restore one complete file

Stop the seat and retain both configured environment variables while restoring. Inspect and authenticate its latest journal pin, including any appends since the split. Set `$latestPin` to that exact independently verified value. Use a fresh destination with capacity for the complete journal.

~~~powershell
$full = 'D:\OrethiumPrivate\recovery\seat1-full.oth'
$result = Read-OperatorSecret seat1 | oth storage restore $seat $commitment $latestPin $full | ConvertFrom-Json
if ($LASTEXITCODE -ne 0 -or $result.journalPin -cne $latestPin -or $result.coldBytes -cne '0') {
    throw 'Keep the current pair. Do not install this export.'
}
~~~

The reconstructed file contains the original bytes followed by all active appends, without the marker. It undergoes a complete replay. Retain a protected backup of both tier files. Install the new file as `votes.oth` only while the seat is stopped. Remove the cold-root setting for this seat, retain the latest trusted journal checkpoint and repeat the independent inspection before serving.

## Measure history growth

~~~powershell
Read-OperatorSecret seat1 | oth capacity $seat $commitment 100 30
~~~

The byte count represents one complete logical journal, including its original header. It excludes the extra active marker, indexes, snapshots and backups. The estimate uses the observed transaction count and user-supplied rate and duration. A sample with no transactions yields no projection. The split only changes disk placement. The active suffix grows with each verified append.

## Export and validate a packed snapshot

Build 32 accepts all three public snapshot formats. Run with the source seat stopped. Choose a new output path and verify against the public enrollment directory. Compare the SHA3-256 digest, genesis and tip using an independent authenticated channel before importing a file from another host.

~~~powershell
$export = Read-OperatorSecret seat1 | oth node snapshot-compact seat1 $commitment .\history32.oth | ConvertFrom-Json
if ($LASTEXITCODE -ne 0 -or $export.digest -cnotmatch '^[a-f0-9]{64}$') {
    throw 'Snapshot export failed.'
}
oth archive verify roster $commitment .\history32.oth $export.digest
~~~

For an already enrolled, stopped incoming seat, use the target enrollment commitment and a separately authenticated snapshot digest. The import verifies the complete archive, both signature components on payments and votes, committee transitions, quorum and the local prefix before writing. Each stored frame is hashed during verification and checked again during append.

~~~powershell
Read-OperatorSecret incoming1 | oth node bootstrap incoming1 $target .\history32.oth $snapshotDigest
if ($LASTEXITCODE -ne 0) { throw 'Preserve the directory for inspection.' }
Read-OperatorSecret incoming1 | oth node inspect incoming1 $target
~~~

All three snapshot formats support [split, join and incremental distribution](ARCHIVE-25.md). A delta requires a byte-identical historical prefix, including the encoding. Use a packed base with a packed successor, or a legacy base with a legacy successor. Each encoding has its own digest. Retain approved backups. Earlier readers cannot open a packed snapshot or new V6 journal frames. Upgrade the reader before using these formats.

## Reproduce the checks

~~~powershell
cargo test --release --locked --manifest-path rust/Cargo.toml --lib -- journal:: archive:: node::recovery::
~~~

The tests exercise old records, malformed markers, binary collisions, whole-record rollback, interrupted writes, independent signature damage, packed bootstrap and exact delta expansion.
