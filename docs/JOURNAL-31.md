# Build 31 · Journal recovery and packed snapshots

Use a private Rust Devnet, test identities and disposable balances. The live validator keeps its own authenticated vote history in `votes.oth`. A public snapshot contains finalized blocks and certificates. A snapshot excludes the validator's private key, handoff permits and outstanding vote reservations. Keep operator directories private.

## Build 31 live format

New journal entries use the V5 encoding when it saves space. It encodes common JSON field names and small references using short numeric tags. A field marker expands to one exact quoted key and its separator. The decoder refuses invalid indexes, oversized expansion, truncated records and cross-version markers. No state is shared between records. Every signature is recovered byte for byte and verified during replay.

Read compatibility includes raw JSON, V1, V2, V3 and V4 journals. Keep an offline copy of the old data. Older executables cannot read V5 entries. Public packed exports retain the deterministic V2 encoding and Snapshot 28 identifier, which keeps existing archive pins usable. Never copy an active private vote journal to another signer or replace it with a public archive.

V5 may reference a previous quoted value or an exact repeated binary suffix within the same record. References are bounded, backward only and expanded before historical verification. No recovery operation depends on a guessed byte or on an earlier frame. Unrelated senders can have fewer repeated bytes than a batch from a single wallet. Measure both cases before sizing a host.

The V5 encoder considers up to 48 earlier matching candidates and can reuse identical suffixes at whole Base64 quartet boundaries. The signed data must be reconstructed exactly. All size limits, pin checks and dual signatures still apply.

The optional `oth node snapshot-compact DIR COMMITMENT NEW_FILE` command writes a deterministic OTH/SNAPSHOT/31 archive. Use the same normal verify and bootstrap operations, retaining a separately authenticated digest. Only use deltas between matching snapshot formats. The older snapshot-packed export stays available for readers that support OTH/SNAPSHOT/28. Never assume that two formats share an archive digest.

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

Each open verifies the seat-bound journal header and replays the entire journal. The checkpoint must match the exact header or one record boundary on the verified chain. This accepts later appends and catches rollback behind a pinned reservation, including removal of complete records. A malformed pin, a missing checkpoint or any invalid record prevents startup. An unset variable leaves ordinary replay in effect.

**Limits.** A checkpoint protects only the prefix it covers. An old checkpoint cannot detect removal of newer records. Someone able to replace both the pin and the journal could bypass this external comparison. Protect the service configuration and the independent pin store. Never overwrite a current pin from a suspect backup. If history is missing or ambiguous, stop the seat and preserve the full directory. Follow the [operator replacement procedure](OPERATORS-23.md) if the original signing history cannot be established. Never clone a voting identity onto a second active machine.

## Export and validate a packed snapshot

Build 31 accepts the legacy `snapshot` command and adds `snapshot-packed`. Run with the source seat stopped. Choose a new output path and verify against the public enrollment directory. Compare the SHA3-256 digest, genesis and tip using an independent authenticated channel before importing a file from another host.

~~~powershell
$export = Read-OperatorSecret seat1 | oth node snapshot-packed seat1 $commitment .\history29.oth | ConvertFrom-Json
if ($LASTEXITCODE -ne 0 -or $export.digest -cnotmatch '^[a-f0-9]{64}$') {
    throw 'Snapshot export failed.'
}
oth archive verify roster $commitment .\history29.oth $export.digest
~~~

For an already enrolled, stopped incoming seat, use the target enrollment commitment and a separately authenticated snapshot digest. The import verifies the complete archive, both signature components on payments and votes, committee transitions, quorum and the local prefix before writing. Each stored frame is hashed during verification and checked again during append.

~~~powershell
Read-OperatorSecret incoming1 | oth node bootstrap incoming1 $target .\history29.oth $snapshotDigest
if ($LASTEXITCODE -ne 0) { throw 'Preserve the directory for inspection.' }
Read-OperatorSecret incoming1 | oth node inspect incoming1 $target
~~~

Both snapshot formats support [split, join and incremental distribution](ARCHIVE-25.md). A delta requires a byte-identical historical prefix, including the encoding. Use a packed base with a packed successor, or a legacy base with a legacy successor. Each encoding has its own digest. Retain approved backups. Earlier readers cannot open a packed snapshot or new V2 journal frames. Upgrade the reader before using these formats.

## Storage and integrity

- Raw JSON and Build 27 V1 records remain readable in place. V2 records keep a per-frame dictionary of up to 4,096 entries. They store canonical Base64 data as bytes, lowercase 64-character digests as 32 bytes, and repeated short text and public keys as backward references. Compression is used only when the frame shrinks.
- Reference substitution requires exact byte equality. A short lookup prefix on large fields never substitutes for the equality check. The decoder bounds both stored and expanded records at 4 MiB. Packed snapshots require canonical encoding after reconstruction and at most one million blocks.
- Each reservation still reaches durable storage before signing. The journal links stored frames with SHA3-256. Full replay checks every certificate and transaction using the existing consensus rules. Snapshot contents cannot grant voting permission to an unqualified seat.
- A Suite 04 signature still requires 38,974 raw bytes. Most storage savings from packing Base64 apply to portable JSON snapshots. Existing V1 journals already packed those signatures, so journal savings come mainly from repeated metadata. Measure actual growth on the target workload. The format preserves the full signed history and imposes no total disk cap on an active validator.

## Reproduce the checks

~~~powershell
cargo test --release --locked --manifest-path rust/Cargo.toml --lib -- journal:: archive:: node::recovery::
~~~

The tests exercise old records, malformed markers, binary collisions, whole-record rollback, interrupted writes, independent signature damage, packed bootstrap and exact delta expansion.
