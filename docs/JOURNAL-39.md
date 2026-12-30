# Build 39 · Verified journal storage and recovery

These commands apply only to a private Rust Devnet. Keep test balances, operator directories and secret storage isolated. A validator's `votes.oth` contains its own durable voting history. Treat that file, the staged active file and all private archival data as sensitive. Public snapshots contain only finalized blocks and certificates.

The reference Devnet uses site port 20039, base port 27200 and reader port 27219. The separate pilot uses site port 20139, base port 27300 and reader port 27319. Use separate seat directories, credentials, commitments, archives and trusted checkpoints for each network. These offline commands operate on the seat directory and open no network ports.

## Choose the storage operation

| Goal | Command | Effect |
|---|---|---|
| Estimate journal growth | `oth capacity` | Replays a stopped seat and extrapolates from its recorded transactions |
| Reduce the active disk footprint | `oth storage stage` | Copies finalized history to a separate volume and prepares a new active file |
| Share matching private history | `oth storage share` | Preserves each seat and reservation in a separate index and reuses identical frame payloads |
| Keep a recent window on the active disk | `oth storage retain` | Verifies a private archive and stages the requested number of recent finalized blocks |
| Plan by active file size | `oth storage auto-plan` | Finds the largest recent window that fits a byte budget |
| Stage that window | `oth storage auto-stage` | Recomputes the plan and verifies the new files against the original |
| Bound the active journal and rotate new data on another volume | `oth storage stream` | Stages a fixed marker and size-limited segments with verified replay |
| Recombine storage | `oth storage restore` | Writes one complete journal to a new file |
| Distribute public history | `oth node snapshot-compact` | Writes a public archive for verified bootstrap |
| Verify public history | `oth archive verify` | Checks a public archive against trusted pins and replays its contents |

**Keep the cold volume online while the seat runs.** Moving the verified prefix to a lower-cost disk frees space on the active volume only after the operator has installed the staged file and moved the previous journal to protected backup storage. The network still retains every original signature, vote and reservation. Total history remains unbounded. The separate-file mode cannot free space by copying the prefix within the same disk. The shared mode can reduce duplicate file content when multiple seats or generations store identical bytes. Plan additional temporary space for staging, backups and a possible rollback.

## Live journal format through V11

No operator setting is needed. The first independent payment record can seed a dictionary for the next 16 dependent payment records. The writer then stores an independent record again. Existing full records, including imports from older builds, can start a new window. Empty batches clear the dictionary. A matching reservation and its vote seal count once. The dictionary contains public transaction data from an independent reservation or complete certificate. The first dependent record may add one more set of public values. Later records cannot extend the dictionary again.

| Property | Behavior |
|---|---|
| V7 and earlier | Independent records keep their original encoding, checksums and pins |
| V8 | A dependent record can reuse an exact public key or matching 96-byte spans at the same position in a previously stored binary value |
| V9 | A matching binary suffix can refer directly to the same independent source when this strictly reduces the V8 payload |
| V10 | Exact binary ranges can reference the current record or its single authenticated source. Independent seals can encode a canonical 32-byte reservation checksum directly. |
| V11 | Exact matching suffixes can refer to the first dependent record as well as the primary source |
| Dictionary size | Two sets of up to 64 public key and signature pairs in transaction order and one shared 65,536-entry lookup table |
| Lifespan | At most 16 dependent records per independent source |
| Record limit | 4 MiB for each stored record and for its expanded bytes |
| Random access | One additional source read for V8 through V10, at most two for V11 |
| Recovery | Full replay from genesis, including all reservations, votes and signature checks |

The lookup table selects candidates. The encoder compares the full bytes before using a reference. A collision can reduce compression. A mismatched, missing, expired, out-of-range or malformed reference stops decoding or subsequent authentication. The last partial span stays literal for tiled data. A V9 suffix instead preserves the exact terminal bytes from an independently verified value. The writer compares complete Base64 quartets and retains the existing V8 representation on a tie. Unchanged V7 records still use 192-byte spans inside one record. These formats retain canonical Base64, exact field names and punctuation, repeated-value references and hexadecimal IDs. Every reconstructed payment and vote still passes the same Suite 04 rules. The checksum covers the preceding authenticated head and the exact stored bytes. Each vote reservation still syncs to disk before signature generation.

A full 64-row primary dictionary uses at most 3,627,776 bytes for Base64 payloads and the lookup table. The second set of values can increase this to 7,124,480 bytes. Both amounts exclude allocation and index overhead. Consecutive identical public keys share storage. Encoding, replay and historical reads can allocate additional temporary buffers. A historical lookup verifies the original source bytes against the recorded checksum even when the decoded dictionary is cached. A cold prefix can supply a later active record. Keep every prefix and all referenced objects available. Removing an independent record breaks recovery.

V10 stores a maximum of 64 ordered, nonoverlapping ranges per binary value. Each reference records the start and end byte positions and a source identifier. The writer uses ranges only on a strict size improvement. The decoder rejects missing labels, invalid sources, unaligned positions, overlapping ranges and expansion past the record limit. A compact reservation checksum expands to the original decimal JSON array before validation.

A V11 frame begins with a V11 tag and the original suffix or range mode. The writer compares matching bytes against the original source first. A new suffix must improve that candidate after including the extra version byte. V11 can first help on the third qualifying payment record in a window. A block with unrelated payment keys and no shared data may see no gain. The 16-record rotation limit stays unchanged.

The reader derives each source location from the locked journal. A V11 reference needs a successfully decoded first dependent record whose own source is the original independent record. A V11 row cannot become a source. A V11 historical read checks both source checksums against the authenticated positions before using cached values. A V11 frame without a secondary reference fails validation. Older V8 through V10 frames retain access only to their original single dictionary. A split archive may contain either or both sources. Keep all objects online.

The reader accepts raw JSON and V1 through V11. Snapshot 18 stays available. `snapshot-packed` still writes Snapshot 28 with V2 encoding. `snapshot-compact` still writes Snapshot 31 with V5 encoding. V11 applies only to private live journals. Public snapshots keep the same encoding, digests and bootstrap checks for identical signed histories. Build 37 and earlier cannot read V11 entries. Upgrade all readers of the same private journal before enabling a V11 writer. Keep a compatible binary, protected backup and authenticated pin. Never reactivate stale signing history after a seat has advanced.

Suite 04 still checks both ML-DSA-65 and SLH-DSA-SHA2-192f. One complete Suite 04 signature requires 38,974 raw bytes. Savings depend on actual matching data. A first independent block offers no cross-record savings. Public-key reuse across batches and recurring binary data can reduce subsequent per-seat growth. This saving is separate from optional multi-seat archive sharing.

## Replay and startup checks

For a journal with an active file or combined cold history of at least 512 KiB, one reader thread checks frame boundaries and rolling checksums and expands records in order. A queue with capacity for one decoded record connects it to the validation thread. This overlaps storage work with state, signature and certificate validation. Smaller journals use a sequential loop. Both paths enforce the same roster, transaction, vote, handoff, height, checkpoint and storage-boundary checks. Startup succeeds only after the reader has finished and the validator has accepted every record. A read failure, a failed validation or a missing checkpoint stops startup. No signatures or checksums are trusted from a previous replay.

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

Each open verifies the seat-bound journal header and replays the entire journal. The checkpoint must match the exact header or one record boundary on the verified chain. This accepts later appends and catches rollback behind a pinned reservation, including removal of complete records. A malformed pin, a missing checkpoint or any invalid record prevents startup. An unset variable leaves ordinary replay in effect on a single-file journal. All layouts using a second volume require an independent checkpoint.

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

## Share exact payloads across private archives

Use this optional mode only for stopped seats or retained checkpoints in the **same private administrative domain**. A shared disk introduces a common failure dependency. Independent operators should keep separate stores and independent backups. Restrict write access to offline maintenance. Never expose this directory through an explorer, public snapshot service or RPC endpoint. Full replay still needs the archive online and can be slower on media with high file-open latency.

The same pin, operator, clean shutdown and authorization checks as `oth storage stage` apply. The existing, private, absolute archive directory can contain earlier shared checkpoints. Use a different active directory and a new output file for each seat and generation. Example for seat 1 follows.

~~~powershell
$cold = 'D:\OrethiumPrivate\shared'
$hot = 'C:\OrethiumPrivate\staging\seat1-shared.oth'
$staged = Read-OperatorSecret seat1 | oth storage share $seat $commitment $trustedPin $hot $cold | ConvertFrom-Json
if ($LASTEXITCODE -ne 0 -or $staged.format -cne 'OTH-STORAGE-33' -or
    $staged.journalPin -cne $trustedPin -or $staged.seat -ne 1 -or $staged.installed -ne $false) {
    throw 'Keep the original seat stopped. Do not install staged files.'
}
$staged | Select-Object seat, journalPin, head, journalBytes, hotBytes, coldIndexBytes,
    newObjectBytes, reusedObjectBytes, objectsWritten, objectsReused, splitRows, addedBytes
~~~

The index keeps a seat-specific header, logical end offset, split pin and fixed 334-byte rows. Every row preserves its original frame length, offset and rolling checksum. Digests in the index refer to objects in the same archive directory. The names are lowercase SHA3-256 values with `.idx` and `.obj` extensions. A transaction cannot choose a path.

### What changes when a validator catches up

A validator that voted normally records a proposal followed by a vote seal. A validator that was offline can record the same finalized block in a single certificate. Earlier shared archives stored the whole certificate separately, even when its signed transactions appeared in the voting seats' proposals. Build 38 can store the matching byte ranges once while retaining each seat's exact wrapper, checkpoint and vote history. The original journals and public snapshot formats stay unchanged.

`storage share`, `storage retain` and `storage auto-stage` use this automatically. The `splitRows` count reports how many archived rows use the new representation. Measure file sizes separately. An imported certificate can refer to two objects. To measure actual new file contents use `addedBytes` from each successful export into a new archive directory. Identical rows, separate stores, differing compression dictionaries and differing vote arrays can produce very different savings.

| Row | Stored contents |
|---|---|
| Original | One object digest and up to 256 literal prefix bytes |
| Split | One or two object digests, the first object length and up to 217 literal bytes divided among the beginning, separator and ending |

A split row uses `0xffff` in the original literal-length slot. Each object contains at least 4 KiB. A reader reconstructs the frame in a bounded buffer without following any additional references. It checks sizes, zero padding, both object digests when present, the original byte boundaries and the rolling journal checksum. Split hints never establish equality. Before sharing an existing object the writer compares every stored byte. Full replay still verifies every payment signature, vote signature, state transition, reservation and certificate under the existing rules. A missing or altered object prevents startup.

**Upgrade before sharing.** Build 39 can read existing archives. Older readers reject the split marker. Use Build 39 readers for every seat that will use a new shared or retained generation. Back up earlier complete generations and their pins first. The writer reuses an existing matching whole object when available. It never rewrites previous rows. To measure the new representation independently, start with a new private archive directory, keep the originals and budget for both copies. If the active seat has advanced, restore the current authenticated generation before considering a change of reader.

Use the same offline installation, inspection and checkpoint steps as for the separate prefix. Point the cold-root setting at the directory containing the index and objects. Make the archive read-only to the running seat. After a clean stop and further confirmed blocks, update the independent pin and run `storage share` with a fresh active filename and the same archive directory. Earlier objects remain available. Reusing the exact same seat and split pin in the same directory is refused. Moving the corresponding active file alone is insufficient to restore the seat.

An interrupted export can leave incomplete files. Keep the original seat and all older generations intact. Quarantine incomplete output and use a fresh directory for a retry if necessary. **Never delete objects based on a single index.** Other seats or generations can reference them. No automatic installation, garbage collection or pruning runs. Budget space for indexes, allocations, backups and growth in addition to file lengths.

## Keep recent finalized blocks on the active disk

Use `oth storage retain` to prepare a smaller active journal with a chosen number of recent blocks. Earlier records, including superseded reservations and handoff data, remain available in a separately verified private archive. The command never replaces the live file, deletes old data or switches the validator automatically. Keeping the archive on the same disk initially uses more space. To reduce active disk usage, use a different volume for the archive and a separate protected backup location.

1. Stop the seat. Authenticate its latest head and exact journal pin using the procedure above. Keep the current service configuration in the maintenance shell if the source is already split.
2. Choose an existing private archive directory outside the seat directory. Keep both the seat and the new hot file outside the archive. Use absolute paths for the archive and output and a new `.oth` filename. Choose a positive number of blocks smaller than the finalized height.
3. Run the command. This example leaves the latest 128 finalized blocks on the active volume. It requires at least 129 finalized blocks.

~~~powershell
$cold = 'D:\OrethiumPrivate\seat1-archive'
$hot = 'C:\OrethiumPrivate\staging\seat1-recent.oth'
$keep = 128
$staged = Read-OperatorSecret seat1 | oth storage retain $seat $commitment $trustedPin $hot $cold $keep | ConvertFrom-Json
if ($LASTEXITCODE -ne 0 -or $staged.format -cne 'OTH-STORAGE-35' -or
    $staged.journalPin -cne $trustedPin -or $staged.seat -ne 1 -or
    $staged.keepBlocks -ne $keep -or $staged.installed -ne $false -or
    ($staged.archiveHeight + $keep) -ne $staged.head.height -or
    $staged.archivePin -cnotmatch '^[a-f0-9]{64}$') {
    throw 'Keep the original seat stopped and quarantine the staged files.'
}
$staged | Select-Object head, journalPin, archivePin, archiveHeight, keepBlocks,
    journalBytes, hotBytes, coldBytes, coldIndexBytes, newIndexBytes,
    newObjectBytes, reusedObjectBytes, addedBytes
~~~

The split is the exact end of the certificate at `archiveHeight`. The new active file contains the seat header, a storage marker and all later records. The marker binds both the archive boundary and the minimum retained tip. The verifier replays the entire pair from genesis, compares the authenticated pin, head, logical length and pending state and refuses missing or inconsistent data. An existing private archive for this exact prefix can be reused only after comparing each payload and rolling checksum with the locked source. A new active name is still required. A repeat export keeps all previous generations intact.

**Use the full journal pin.** Save both pins, the independently authenticated head and the archive location. The `archivePin` identifies the older boundary. It cannot replace the independently protected `journalPin`. Installation follows the same offline steps as the separate prefix. Back up the original seat, verify the backup, keep the archive available read-only to the validator, install the verified hot file as `votes.oth` and set the corresponding `OTH_COLD_STORE_1` and `OTH_JOURNAL_PIN_1` in the service. Inspect the installed seat and compare the full head and pin before starting. A checkpoint earlier than the staged tip is rejected. Update the external checkpoint after every clean stop.

This is a one-time placement decision. New blocks append to the active file. To move the boundary again, repeat the stopped-seat procedure with a fresh trusted pin and output filename. A recent block can refer to an older archived dictionary, so every archived frame remains necessary. Loss of the archive, an altered object or truncation of the retained suffix prevents safe recovery. Preserve the entire generation and use the restore procedure below. Once the validator has signed again, the old backup alone is stale.

## Choose a retention window from a byte budget

Use `oth storage auto-plan` to check a stopped validator’s actual journal against a byte ceiling. Use `oth storage auto-stage` to prepare a new retained generation when the current active file is over budget. Both commands require the exact current trusted journal pin, authenticated enrollment and an unlocked, fully finalized seat. Neither command installs an output or removes any data. There is no background job. Run the check at each planned maintenance stop.

The calculation includes the active header, retained marker, reservations, certificates, checksums and all intervening records. It finds the earliest finalized cutoff that fits the budget, keeping as many recent blocks as possible while respecting the minimum. The budget applies to the active file at staging time. Reserve extra space for future appends, the archive, temporary files and backups.

The example checks an active file limit of 256 MiB and keeps at least 128 blocks. Choose values appropriate to the installed seat. Supply positive whole numbers without units or leading zeros.

~~~powershell
$budget = 268435456
$minimum = 128
$plan = Read-OperatorSecret seat1 | oth storage auto-plan $seat $commitment $trustedPin $budget $minimum | ConvertFrom-Json
if ($LASTEXITCODE -ne 0 -or $plan.format -cne 'OTH-RETENTION-36' -or
    $plan.journalPin -cne $trustedPin -or $plan.seat -ne 1) {
    throw 'Keep the seat stopped and check the authenticated journal.'
}
$plan | Select-Object status, activeBytes, minimumHotBytes, budgetBytes, hotBytes,
    keepBlocks, archiveHeight, archivePin
~~~

| Status | Meaning and action |
|---|---|
| `ready` | A smaller active file can meet both constraints. Check the plan before staging. |
| `within-budget` | The active file already fits. No output is created. |
| `insufficient-budget` | The minimum window exceeds the ceiling. Check `minimumHotBytes` and revise the budget. |
| `too-few-blocks` | The entire chain is shorter than the minimum. Wait for sufficient history. |
| `window-too-short` | The active file already holds fewer blocks than requested. Use manual retention or full restore to increase it. |
| `staged` | The new generation passed full replay and exact restoration checks. It awaits offline installation. |

If the plan reports `ready`, use an existing private archive directory and a new active filename under a different directory. The same separation and pin requirements apply as for `storage retain`.

~~~powershell
$cold = 'D:\OrethiumPrivate\seat1-archive'
$hot = 'C:\OrethiumPrivate\staging\seat1-budget.oth'
if ($plan.status -eq 'ready') {
    $staged = Read-OperatorSecret seat1 | oth storage auto-stage $seat $commitment $trustedPin $budget $minimum $hot $cold | ConvertFrom-Json
    if ($LASTEXITCODE -ne 0 -or $staged.status -cne 'staged' -or
        $staged.staged -ne $true -or $staged.restoreVerified -ne $true -or
        $staged.installed -ne $false -or $staged.seat -ne 1 -or
        $staged.journalPin -cne $trustedPin -or $staged.archivePin -cne $plan.archivePin -or
        $staged.keepBlocks -ne $plan.keepBlocks -or [uint64]$staged.hotBytes -gt $budget) {
        throw 'Preserve the original files. Do not install this generation.'
    }
}
~~~

The command recalculates the plan under an exclusive journal lock. It never trusts a previous plan as authorization. Inspect `status` and `staged` even after a successful exit. Only `staged` creates an installable pair. Keep the verified full tip pin in independent protected storage and follow the manual offline installation steps above.

Every storage export, including `storage restore`, undergoes a fresh replay and a second comparison against the locked source. The comparison reconstructs the logical journal as a stream and compares the seat header, each record’s position, payload, rolling checksum and the final length. A successful `restoreVerified` result describes that comparison at the time of export. It does not create another full backup or guarantee future media availability. A failed operation can leave incomplete output. Preserve all previous generations and quarantine any new files until the cause is resolved.

## Limit the active journal with automatic rollover

Choose `oth storage stream` when the validator has little space on its main drive and a reliable, writable second volume. After one stopped-seat installation, the regular vote and commit paths rotate storage automatically. The active `votes.oth` file stays at **142 bytes** for the current one-digit seat identifiers. The second volume holds the original prefix, every new journal record and a small commit log. The limit applies to each new data segment. **Total storage and the number of files still grow.** Setting a small limit increases file count and sync operations. Additional storage latency can slow voting.

### Prepare a new generation

1. Follow [Stop and pin a validator](#stop-and-pin-a-validator). Keep the seat stopped. Verify the latest pin independently. Finish any pending vote or handoff through the ordinary protocol before migration. Use a Build 39 reader for the new marker.
2. Prepare an empty private directory on a separate local volume. Keep it outside the seat and staging directories. Restrict access to the validator operator. Use a filesystem with reliable file locks and durable writes, with no links or concurrent writers. Avoid network mounts and synchronized folders.
3. Choose a new absolute `.oth` path outside the stream root. Pass a decimal segment limit from 65,536 to 1,073,741,824 bytes. This example uses 64 MiB.

~~~powershell
$cold = 'D:\OrethiumPrivate\seat1-stream1'
$hot = 'C:\OrethiumPrivate\staging\seat1-stream1.oth'
$limit = '67108864'
$staged = Read-OperatorSecret seat1 | oth storage stream $seat $commitment $trustedPin $hot $cold $limit | ConvertFrom-Json
if ($LASTEXITCODE -ne 0 -or $staged.format -cne 'OTH-STORAGE-39' -or
    $staged.seat -ne 1 -or $staged.journalPin -cne $trustedPin -or
    $staged.archivePin -cne $trustedPin -or $staged.segmentLimitBytes -cne $limit -or
    $staged.restoreVerified -ne $true -or $staged.installed -ne $false) {
    throw 'Keep the seat stopped and quarantine any new output.'
}
$staged | Select-Object head, journalPin, hotBytes, coldBytes, addedBytes, commitBytes, segmentLimitBytes
~~~

The command replays the locked source, writes only new files, replays the staged result and compares every logical frame against the source. Inspect the head against independently known good values. Preserve the original seat and verify backups. Install the new marker offline using the four steps in [Stage a read-only journal prefix](#stage-a-read-only-journal-prefix), with one difference. Keep the prefix index and objects read-only **and allow this validator to write inside `<archivePin>.stream`**. Set `OTH_COLD_STORE_1` to the parent `$cold` and `OTH_JOURNAL_PIN_1` to the latest trusted journal pin. Inspect the installed seat again before starting it.

### What receives new records

* The marker binds the seat identity, original prefix length and checksum, and segment limit. The prefix uses the existing indexed archive. Startup locks both the marker and the matching `commits` file. A second process cannot reuse a copy of the marker against the same active stream.
* Each new frame retains its full encoded bytes, including the length and rolling SHA3-256 checksum. Files named `0000000000000000.part`, `0000000000000001.part` and so on use hexadecimal sequence numbers. A large frame may cross multiple files. A full segment receives no further appends.
* The writer syncs each affected segment, then appends and syncs one 40-byte entry in `commits` after its 142-byte identity header. Each entry carries a big-endian eight-byte end offset relative to the start of the stream and the 32-byte rolling checksum. On Unix, the writer also syncs the directory after creating new files. The voter releases its signature only after the complete reservation succeeds. A failed append disables further signing in that process.
* Every restart replays the prefix and every appended frame from genesis under the normal hybrid verification and execution rules. An inconsistent cursor, extra or missing part, torn write, wrong identity or missing trusted checkpoint stops startup. An external checkpoint protects only through its covered record. Keep the newest trusted pin separate from the data files.

### Operate and recover

Check `oth capacity` for `placement.mode` equal to `stream`. Read `hotBytes` for the fixed marker, `coldLogicalBytes` for the initial prefix, `streamBytes` for the exact new data, `commitBytes` for the cursor file and `segments` for the part count. `segmentLimitBytes` controls future parts. `referencedBytes` includes all these physical file lengths with prefix objects counted per reference. The staging report includes the initial cursor header once in `addedBytes`.

Monitor space on the second volume and protect the entire generation. Back up the stopped seat, its immutable prefix, all parts, `commits` and the matching external checkpoint together. Never trim a torn tail or reset a cursor to force startup. Quarantine inconsistent files and establish the exact signed history with the latest trusted checkpoint before resuming. If that history cannot be established, follow the operator replacement procedure. A complete, finalized stream supports [restore to a single file](#restore-one-complete-file). To change the limit, stage a new generation in fresh locations from the current authenticated stopped seat. The offline `auto-plan` and `auto-stage` commands decline streams because the active file already has a fixed size.

### Verify rollover and recovery locally

~~~powershell
cargo test --manifest-path rust/Cargo.toml --release --locked --lib journal::tests::stream_rollover_replays_pending_votes_and_restores_exact_bytes -- --nocapture
~~~

The fixture places one finalized block in the prefix and appends four more across 64 KiB segments. It restarts with a pending reservation, verifies random reads and compares the restored bytes with a separate single-file writer using the same signed certificates. It also tests invalid limits, stale or missing pins, duplicate markers, damaged cursors and data, truncated appends and refusal to sign after an unexpected tail. This exercise uses a local temporary directory. Physical power-loss testing and media redundancy require separate operator tests.

## Restore one complete file

Stop the seat and retain both configured environment variables while restoring. Inspect and authenticate its latest journal pin, including any appends since the split. Set `$latestPin` to that exact independently verified value. Use a fresh destination with capacity for the complete journal.

~~~powershell
$full = 'D:\OrethiumPrivate\recovery\seat1-full.oth'
$result = Read-OperatorSecret seat1 | oth storage restore $seat $commitment $latestPin $full | ConvertFrom-Json
if ($LASTEXITCODE -ne 0 -or $result.journalPin -cne $latestPin -or $result.coldBytes -cne '0') {
    throw 'Keep the current pair. Do not install this export.'
}
~~~

The reconstructed file contains the original bytes followed by all active appends, without the marker. It undergoes a complete replay. Retain a protected backup of the active file and the complete cold volume, including all indexes and objects for shared archives. Install the new file as `votes.oth` only while the seat is stopped. Remove the cold-root setting for this seat, retain the latest trusted journal checkpoint and repeat the independent inspection before serving.

## Measure history growth

~~~powershell
Read-OperatorSecret seat1 | oth capacity $seat $commitment 100 30
~~~

The byte count represents one complete logical journal, including its original header. It excludes the extra active marker, indexes, snapshots and backups. The estimate uses the observed transaction count and user-supplied rate and duration. A sample with no transactions yields no projection. The separate split only changes disk placement. The active suffix grows with each verified append unless stream mode places it on the second volume.

The `placement` field shows the current layout as `full`, `tiered`, `shared`, `retained` or `stream`. The `logicalBytes` value measures the original complete journal. The `hotBytes` value includes any active marker. The `coldLogicalBytes` value counts the original bytes through the split. The `coldIndexBytes` and `coldObjectReferenceBytes` values describe this shared prefix. The `referencedBytes` value counts every reference for this seat and can double-count matching objects across indexes. Avoid summing it to estimate unique storage.

On successful `storage share`, `storage retain` and staged `storage auto-stage` operations, `journalBytes` and `coldBytes` are the logical journal and prefix sizes. The `addedBytes` value is the sum of the new active file, any new immutable index and the lengths of newly written unique objects. The `newIndexBytes` field excludes existing indexes. Reused indexes and objects add zero bytes. Sum `addedBytes` only for successful, uninterrupted exports starting with an empty store. Compare with direct file measurements for existing stores. These counts exclude filesystem overhead, block rounding, original files and backups. Total space used during migration initially increases.

## Export and validate a packed snapshot

Build 39 accepts all three public snapshot formats. Run with the source seat stopped. Choose a new output path and verify against the public enrollment directory. Compare the SHA3-256 digest, genesis and tip using an independent authenticated channel before importing a file from another host.

~~~powershell
$export = Read-OperatorSecret seat1 | oth node snapshot-compact seat1 $commitment .\history39.oth | ConvertFrom-Json
if ($LASTEXITCODE -ne 0 -or $export.digest -cnotmatch '^[a-f0-9]{64}$') {
    throw 'Snapshot export failed.'
}
oth archive verify roster $commitment .\history39.oth $export.digest
~~~

For an already enrolled, stopped incoming seat, use the target enrollment commitment and a separately authenticated snapshot digest. The import verifies the complete archive, both signature components on payments and votes, committee transitions, quorum and the local prefix before writing. Each stored frame is hashed during verification and checked again during append.

~~~powershell
Read-OperatorSecret incoming1 | oth node bootstrap incoming1 $target .\history39.oth $snapshotDigest
if ($LASTEXITCODE -ne 0) { throw 'Preserve the directory for inspection.' }
Read-OperatorSecret incoming1 | oth node inspect incoming1 $target
~~~

All three snapshot formats support [split, join and incremental distribution](ARCHIVE-25.md). A delta requires a byte-identical historical prefix, including the encoding. Use a packed base with a packed successor, or a legacy base with a legacy successor. Each encoding has its own digest. Retain approved backups. Choose a compatible reader for each snapshot format and the V11 live journal. Upgrade the reader before using these formats.

## Reproduce the checks

~~~powershell
cargo test --release --locked --manifest-path rust/Cargo.toml --lib -- journal:: archive:: node::recovery:: frames:: --nocapture
~~~

The tests exercise old records, malformed markers, binary collisions, whole-record rollback, interrupted writes, independent signature damage, packed bootstrap and exact delta expansion. Shared-history tests cover independent pins, multi-generation reuse, random access, modified rows, missing and damaged objects and byte-for-byte restoration of four individually authorized seats after a 32-payment block.

The tests mix independent and dependent reservations and full certificates, rotate the source, restart with an unresolved reservation, read in reverse order, reject forged references and verify both components of damaged transactions. A separate test measures three consecutive blocks with 32 payments each and another three with 48 each. Each block has three validator votes. The test tracks separate V7, V8, V9 and Build 37 V10 checksum chains over the same transactions and certificates, compares complete frame lengths including checksums, then reopens the live file with its exact pin and compares retrieved certificates. Randomly generated keys and signature bytes change the totals between runs. These measurements describe single-seat file growth, excluding backups and filesystem allocation overhead.

The same fixture compares sequential and pipelined startup on the exact same file. For an isolated run, use the command below. The test prints individual replay times and alternating encoder timings in microseconds. The encoding sample measures packing the same serialized payment record using an already constructed dictionary. It excludes signing, disk sync, consensus, dictionary construction and JSON serialization. Compare medians under similar CPU and storage load. These timings include signature checks and can vary with scheduling and filesystem caching.

~~~powershell
cargo test --release --locked --manifest-path rust/Cargo.toml --lib -- --exact journal::tests::v10_measures_complete_live_records_on_the_same_signed_batches --nocapture
~~~

The retention fixture creates six finalized blocks, stages the last block on the active disk, verifies random reads across the split and restores the full source byte for byte. It also checks exact archive reuse, damaged indexes, failed reader shutdown, stale pins, a truncated hot suffix and recovery after a later append.

Automatic retention tests check exact budget boundaries, one-byte shortfalls, stale checkpoints, minimum window constraints, no-op outcomes, refused overwrites, archive reads and byte-identical recovery. The V11 test checks that a second source cannot be extended, substituted or omitted. The V10 tests cover mixed sources, unaligned or overlapping references, truncation, missing dictionaries and exact reservation spelling.


### Historical Build 38 results for the live journal

Three optimized runs used newly generated keys and signatures. Each run compared the previous encoder with Build 38 using identical payment and vote bytes. Each complete total sums the file lengths of three separate three-block histories for one validator. The third-block columns sum only the first blocks able to use both sources. The first two blocks in each case occupied the same number of bytes under both encoders.

| Payments per block | Build 37 complete bytes | Build 38 complete bytes | Complete reduction | Build 37 third-block bytes | Build 38 third-block bytes | Third-block reduction |
|---|---:|---:|---:|---:|---:|---:|
| 32 | 11,772,180 | 11,742,303 | 0.254% | 3,899,826 | 3,869,949 | 0.766% |
| 48 | 17,035,776 | 16,981,752 | 0.317% | 5,633,190 | 5,579,166 | 0.959% |

This is a modest live-journal reduction for repeated payments from one signer. Other traffic can produce different results. The encoder did more work to find matches. Across 36 alternating timing pairs per batch size on the third block, the median paired change in elapsed packing time was +24 microseconds for 32 payments and +79 microseconds for 48 payments. These timings include scheduler noise. Measure finalization throughput separately on the intended hardware.

### Reproduce the mixed-seat storage measurement

Run against disposable, randomly generated test fixtures.

~~~powershell
cargo test --release --locked --manifest-path rust/Cargo.toml --lib -- --exact journal::tests::mixed_voters_and_catchup_share_complete_signed_history --nocapture
~~~

The fixture signs three consecutive 32-payment blocks. Three seats reserve and vote, while a fourth stores the same certified blocks without voting. All four export their complete history. The test creates an older whole-object archive and a Build 38 archive from those identical journals, replays each under its exact trusted pin, requests blocks out of order and compares the restored bytes with the original files. It also checks altered row fields, a missing second object and a modified second object.

The printed `originalBytes` counts all four complete original journals. `classicBytes` and `sharedBytes` count all index files, unique objects and active markers for the respective generations. File lengths exclude filesystem allocation, backups, temporary copies, keys and unrelated application data. This comparison describes stopped seats sharing a private store. Independently operated validators need their own history and backups.

The focused release test restored all 4 original journals byte for byte. Their combined length was 15,664,834 bytes. The earlier whole-object layout occupied 7,839,496 bytes and the shared archive with split rows occupied 3,923,699 bytes. Both totals include all indexes and 536 bytes of active markers. Split rows were introduced in Build 37. This archive comparison is separate from the live storage change above.
