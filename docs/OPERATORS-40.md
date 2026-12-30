# Build 40 · Operator trials

Use fresh test identities and private networks only. Keep your older Devnet directories separate. Suite 04 requires both ML-DSA-65 and SLH-DSA-SHA2-192f on each standalone transfer and each vote. Three distinct votes finalize a four-seat block. Five finalize a seven-seat block. No test below changes the public launch setting.

## Run a Rust-only outage drill

The Windows kit can run this test without Node.js. Use a protected parent directory and an unused local port range. Read-OperatorSecret represents your private passphrase provider. It must supply a single line of 20 to 1,024 bytes. Keep the passphrase for offline inspection.

```powershell
Read-OperatorSecret | ./oth.exe cluster exercise ./drill-short 4 27600 8 4 0
Read-OperatorSecret | ./oth.exe cluster exercise ./drill-long 7 27700 128 32 172800
```

The arguments are the unused directory, seat count, base port, block count, payments per block and minimum duration in seconds. Use four or seven seats, 8 to 1,024 blocks in multiples of eight, 1 to 48 payments and 0 to 604,800 seconds. Keep the process and machine running throughout the test. The first payment group starts immediately. Later groups follow a monotonic clock. Each payment moves one micro-OTH from the new test treasury to a disposable test address. This address has no retained spending key.

The exercise stops the first validator from one eighth to three eighths of the run, then the last from five eighths to seven eighths. It restarts just the missing seat, checks that every surviving process retains its ID and requires a fresh signed vote from each active seat on the next block. Each surviving RPC must match the independently replayed receipt, transaction count, balances, nonce and state root. During long waits the process checks child liveness and periodically rechecks the last verified state. A final cold restart rebuilds every replica from genesis.

Save the complete JSON lines output privately. The first record carries the commitment for later checks. Only a successful process exit with a final `complete` record counts as completion. A file named `stop` in the exercise directory requests an orderly interruption. Use another unused directory for a new test. Preserve the encrypted vaults and journals for diagnosis. No cleanup or replacement of older networks occurs. A stopped or incomplete test cannot prove an outage was survived.

To rehearse authenticated hot retention, stop every writer after a successful test and follow the [journal recovery guide](JOURNAL-40.md). Check both storage tiers on independent media before rotating backups. The archive must be readable for full replay. The local drill cannot establish independence of machines or operators.

## Record one round in Rust

```powershell
./oth.exe trial begin ./private-trial 172800 4 RUNNER_SHA256
Get-Content -Raw ./stages.json | ./oth.exe trial append ./private-trial PREVIOUS_ANCHOR RUNNER_SHA256 ELAPSED_MS
./oth.exe trial verify ./private-trial NEW_ANCHOR
```

Start in a new private directory. Supply the independent lowercase SHA-256 of the approved operator driver. The plan binds a random challenge, executable digest, runner digest, seat count and target duration. Record each returned anchor off the machine. Use the original binary, the last trusted anchor and a measured positive elapsed time in milliseconds on every append. Feed one compact JSON array of the four original load and recovery stage reports in order. The full round including its wrapper must fit in 8,192 bytes. The existing TypeScript trial driver and this Rust CLI can read the same records. Use only one writer.

The recorder checks measurements and refuses mismatched inputs or an existing filename. It cannot prove that the nominated driver actually ran or that the elapsed time was honestly measured. Preserve evidence after any interruption. Verify the last known anchor before resuming and investigate any unexplained file. A fresh trial starts its own clock. No local fixture can replace independent testing.

## Native checks on an enrolled local network

Use the Rust kit with an independently saved enrollment commitment. The monitor takes a bounded sample count from 1 to 604800 and a delay in milliseconds from 250 to 3600000. Nominal delays may total at most seven days. Each sample includes the verified chain head, the matching seat IDs, lagging IDs, unavailable or unverified IDs and issuance in integer micro-OTH. The process exits with an error if it cannot establish the latest common quorum. Logs contain public commitments only. Keep any operational data private and rotate long-running logs.

~~~powershell
./oth.exe cluster monitor ./private-validator-data COMMITMENT 12 5000
~~~

To retain an observation window without a JavaScript runtime, use `oth cluster observe DIRECTORY COMMITMENT 60 1000 NEW_FILE`. Its output contains an anchor to store independently. Recheck the local file with `oth cluster inspect DIRECTORY COMMITMENT FILE ANCHOR`. The file may contain public network commitments and operational timing information. Keep it private. Count and interval are bounded to a seven-day nominal window. Each interval starts after the prior observation, so real wall time may be longer.

The command verifies local RPC paths. It cannot establish physical host diversity. Use the separate-host procedure below for operator evidence. Quorum observations never authorize a signature.

## One computer

From the verified source tree use Node.js 24.21 or newer and install locked dependencies with `npm ci --ignore-scripts`. Use a separately verified release binary. PowerShell examples assume Windows x64.

~~~powershell
$exe = (Resolve-Path 'rust/target/release/oth.exe').Path
node rust/operator-interop.mjs $exe --founder-off
node rust/operator-interop.mjs $exe --founder-off --seven
~~~

Each rehearsal creates fresh, isolated vaults and a disposable treasury. The harness rotates the full signing committee, tests a single replacement and tries an invalid snapshot. It submits a valid payment below quorum, checks that the journals and account balances stayed unchanged, and then tests recovery. The approving voters exclude the first eligible leader on the single-seat transition.

For the **founder outage** phase, seat 1 stands in for the original operator. Seat 1 stays offline for the remainder of this test. A new wallet mines a valid reward through seat 2. All remaining validators stop at once, restart from their own journals and confirm the credit. The wallet spends half the reward through a different RPC. Each survivor compares the receipt, balance, nonce and state root, and independently replays the certified history. A duplicate claim and a duplicate transfer must both fail. The test ends by comparing the stopped validator's journal byte for byte. This demonstrates survival through an outage and a cold restart on one computer. Physical failure domains, long-term liveness and network partitions need separate trials.

## Two ways to measure long runs

### Keep one enrollment alive

~~~powershell
node rust/operator-interop.mjs $exe --stake --soak --window=172800
~~~

The 48-hour example spreads 128 batches of 32 independent transfers over the requested interval. It probes active peers' balances, nonces and certified tips during idle time at roughly 15-second intervals. Seat 1 is absent for batches 25 through 40. The final seat, or seats 6 and 7 on the larger committee, is absent for batches 81 through 112. Returning voters must catch up before the next transfer. The final replay on every seat is timed separately. Use this mode to observe a long-lived enrollment with light traffic. The wall rate includes intentional waits. Omit `--window` for a throughput measurement. The allowed interval is 1 to 604,800 seconds. Hardware or scheduling delays can extend the trial.

### Repeat full-speed tests with bounded retention

Obtain the executable SHA-256 through an independent trusted channel. Set `$pin` to that lowercase value. Use a new report directory outside the checkout. Leave the verified checkout and release files unchanged during the trial.

~~~powershell
node tools/operator-trial.mts run ../trial28 172800 $exe $pin --seven
~~~

Omit `--seven` for four seats. Each round performs fresh registration, committee changes, minority refusal, stake, claim and unstake, then 4,096 signed payments across two outages, recovery and replay. The next round creates a new enrollment. This exercises repeated setup, shutdown and heavy load. It cannot measure growth of a single continuous ledger. Each child reserves space before writing and removes only its own temporary data after normal completion. The registered run limit is seven days or 16,384 complete rounds. Each persisted round uses at most 8 KiB. The 128 MiB ceiling on round content excludes filesystem metadata, plan, temporary journals and any console capture. Clear the project's disk budget checks before starting. Allow time for one entire extra round.

The first JSON line reports an initial `anchor`. Save it separately and replace it with the new value after **every** completed round. Press Ctrl+C once to finish the active round, close all validators and preserve a resumable checkpoint. A cooperative interruption before the target has exit code 130. An external forced shutdown may leave an unfinished scratch directory. Never place operator secrets or live validator data in scratch. Resume only after checking that earlier processes have stopped.

~~~powershell
node tools/operator-trial.mts verify ../trial28 $anchor
node tools/operator-trial.mts resume ../trial28 $anchor $exe $pin
~~~

Both commands read the plan and every numbered record from the beginning and reject a missing, altered or out-of-order record, a wrong anchor, an unsupported quorum or a failed phase. The resume command also checks the executable and interop driver digests. Interrupted or failed rounds get no credit. If a report is corrupt or its anchor is lost, preserve it for investigation and start in a fresh directory. Never invent a replacement anchor. The hash chain detects changes relative to a separately trusted anchor. Anyone who controls both the anchors and the computer can fabricate local evidence.

`measuredMs` totals completed child lifetimes including rotation and final replay, excluding time between rounds. `loadMs` counts just the signed transfer windows with balance checks and recovery. `loadTps` is total finalized load payments divided by total load time. Compare like modes and equivalent hosts.

## Separate physical operators

1. Arrange four or seven independent machines and administrators on an authorized private IPv4 network. Require an independent operator for each private signing vault, plus a separate treasury custodian. Confirm compatible Build 40 binaries through trusted channels. Enroll using the [standalone registration procedure](NATIVE-23.md#enrollment-and-trust) with this release on every machine. Keep each RPC bound to loopback. Allow peer traffic only between the agreed addresses. Record the genesis, network ID, ordered roster, commitment and binary digests independently.
2. Select a fresh challenge, a stable committee and a single-payment trial transaction signed by a separate wallet. Agree on the parent block, next height and exact transaction ID before the test. Pause unrelated submissions. Prepare the [field evidence context](../tools/field-evidence.mts) with the Build 40 source digest, expiry, reviewers, independently pinned artifacts and Suite 04 public keys. Use a fresh enrollment for destructive tests.
3. On each host configure the [local RPC helper](NATIVE-23.md#local-rpc-and-websocket-heads) for its own port. Compare `oth_getHead`, `oth_getOperators` and `oth_getPeerHealth` through an independent channel. Check all voting identities and confirm no pending handoff or vote reservation. Stop on a mismatch.
4. Shut down the original operator, including any gateway or reader it operates. Submit the agreed signed transaction through a survivor's local RPC. Capture the certified block before sending other transactions. Verify its ID, parent, height, votes, both signatures, state root and recipient credit. Repeat a mining claim, spend the credited test funds and verify each surviving ledger independently. Cold-restart survivors only in an isolated lab with explicit operator coordination. Keep the original operator offline throughout these checks.
5. Test the minority boundary separately. On a fresh synchronized enrollment, arrange two groups of 2 and 2 or 4 and 3 using an approved network partition in the lab. Neither side can reach quorum. Compare tips before and after trying the same pre-approved signed payment. Restore connectivity. Inspect reservations before recovery. Reconcile the transaction ID and nonce before any explicit resubmission. Confirm one final receipt. A plain shutdown simulates unavailable validators and cannot establish symmetric partition behavior.
6. For a rejoin trial, restore the original seat using its own current vault and vote journal. Never restore a stale signing journal. Call `oth_sync` until caught up, compare finalized tips and balances, then run `oth validate` against the independently pinned genesis at every operator. A permanent replacement uses the [seat handoff procedure](OPERATORS-23.md) with all participants on Build 40. Do not clone signing keys.
7. Collect independent reports over the same pinned block. Follow [Build 40 qualification](BUILD-40.md) and the detached report procedures. A host may attest only after observing isolation, outage, quorum progress, rejoin and matching tips. A physical phone reviewer must personally verify cold launch, review, cancellation, tamper rejection and a signed payment. Keep reports, public evidence and artifact checksums separate from private keys. Neither the local trial runner nor the field verifier can establish physical independence by itself.

## Transport and submission

Compatible peers can negotiate compact proposal frames over authenticated non-loopback links. Legacy peers retain JSON. Both modes restore the same proposal and require both signatures for every payment and vote. The signed gateway checks independent grouped transfers against one immutable tip with up to four parallel lanes. Results retain request order. The combined block is executed again before submission. Reconcile the original transaction identifier on any uncertain response.

## Offline Rust trial verification

Save the last anchor emitted by the operator trial driver outside its working directory. On another machine the standalone Rust binary verifies the plan, index chain and terminal pin over the exact compact bytes. Avoid reformatting the files. A valid prefix can be incomplete. Inspect the complete flag, verified round count, scheduled duration and elapsed time before relying on the report.

~~~powershell
./oth.exe trial verify ./operator-trial EXTERNAL_ANCHOR
~~~

The command consumes the OTH-TRIAL-28 local harness format. Every round represents a separate 4,096-payment test. A single spread-out endurance run and a signed multi-host field evidence packet have their own distinct formats. Only the independent review panel can supply its own signed evidence. A local trial cannot activate a public network.

## Single-seat return

Use a private initialized local enrollment. Stop submissions during catch-up and keep the surviving quorum online. Confirm the target process has actually stopped. Pass its existing passphrase through a private pipe and substitute the original commitment and one-based seat ID.

~~~text
SECRET_PROVIDER | oth cluster rejoin DIRECTORY COMMITMENT SEAT
~~~

The command starts one process and waits for certified history to match all live members. Leave the terminal open. The separate recovery process owns only the replacement child. Stop the replacement before a later cold restart of the full local supervisor. No transfer is resubmitted. On a remote roster, each administrator uses the individual node service with a separately verified enrollment. This local command does not accept a remote roster.

## Offline message preparation

Use the Build 40 panel or field context described in BUILD-40.md. Authenticate the source, enrollment and evidence pins independently. Work on an offline machine with an unused output path. No private key enters either command. The output is the exact message for one external signer. Verify it with your own implementation before signing.

~~~text
oth prepare-review SOURCE_SHA256 CONTEXT PIN GENESIS CATALOG REPORTS ID NEW_FILE
oth prepare-field SOURCE_SHA256 CONTEXT PIN BLOCK REPORTS ID ARTIFACT NEW_FILE
~~~

The commands enforce the same public context as the respective verification path. The selected report must be present. Signing and checking all detached signatures remain separate steps. Any error invalidates the attempt. Discard incomplete output files.

## Rehearse a two-key change

Create a JSON object containing build 40, suite 4, network, previous, next, source, challenge, issuedAt and expiresAt. The five string fields are distinct lowercase 64-character hex values. Supply the trusted network and source hashes and the SHA-256 digest of each raw 2,001-byte public key. Generate a fresh random 32-byte challenge per ceremony. Keep a separate record of consumed challenges. Times are Unix milliseconds, with a maximum validity of one day.

~~~text
oth rotation prepare CONTEXT NETWORK OLD_PIN NEXT_PIN SOURCE CHALLENGE NEW_MESSAGE
oth rotation verify CONTEXT NETWORK OLD_PIN NEXT_PIN SOURCE CHALLENGE OLD_KEY OLD_SIG NEW_KEY NEW_SIG
~~~

Both independent signers sign the same domain-separated message offline. Use raw Suite 04 key and signature files. The verifier requires different ML and SLH components, validates both signatures under both pins and checks the time window. It has no authority to install trust, change the roster, authorize a release or retire an old key. A single machine cannot establish independent custody. The rehearsal covers key changes with the existing algorithm set only.

## Upgrading

See [compatibility and replay](COMPATIBILITY-40.md) for native migration, operator failover, published archives and the limits of the cross-host tests.

## Check a running trial

Read the complete log through the last flushed record. If the writer is partway through a line, wait for it to finish and retry. Record the row count and digest on a separate trusted system. On the next inspection pass both saved values to check for changes to the previous prefix.

```
oth cluster progress DIRECTORY COMMITMENT LOG
oth cluster progress DIRECTORY COMMITMENT LOG PREVIOUS_ROWS PREVIOUS_SHA256
```

The verifier checks the event sequence and committee participation and hashes the normalized lines. Progress is provisional. A prefix digest detects changes relative to a trusted earlier observation. It cannot authenticate the original writer, prove wall time or establish separate hosts. Retain the final transcript and use the complete evidence procedure after the scheduled run finishes.

## Detect repeated ceremonies and stalled trials

Use an independently checked Rust binary and one dedicated, private, backed-up directory shared by the people conducting a local ceremony. Never place a secret key in these arguments. OLD_KEY and NEW_KEY are public files.

    python tools/verify-operator.py OTH_BINARY --record-rotation RECEIPTS CONTEXT NETWORK OLD_PIN NEXT_PIN SOURCE CHALLENGE OLD_KEY OLD_SIG NEW_KEY NEW_SIG

The tool verifies the complete two-key proof before exclusively creating a receipt for that challenge. A concurrent second attempt, a repeated challenge or a partial receipt fails closed. Keep incomplete receipts and generate a fresh challenge. Protect the record directory from deletion and rollback. Other directories and machines have separate records. This command never changes active trust or approves a deployment.

    python tools/verify-operator.py OTH_BINARY --progress DIRECTORY COMMITMENT LOG --maximum-age 120
    python tools/verify-operator.py OTH_BINARY --progress DIRECTORY COMMITMENT LOG --prior ROWS SHA256 --maximum-age 120

Save rows and sha256 independently after a successful read. The second form rechecks the prior prefix. An incomplete stale log or a future timestamp returns exit status 2. A failed verification or I/O error returns a nonzero exit status. Schedule the check separately and alert on any nonzero exit. A recent file timestamp cannot establish liveness, healthy finality, independent ownership or a completed soak. Always verify the final evidence separately.

## Corroborate a field packet against independent records

Use this additional check after the field trial. It needs the trusted Build 40 Rust executable, a separately authenticated roster and the real files each reviewer says they tested. A local enrollment or a collection of matching status pages cannot replace signed field evidence.

1. Before the trial, authenticate the source manifest SHA-256 and the SHA-256 of the exact compact `OTH-FIELD-1` context file, including its final line ending. Check the ordered validator roster, network, challenge, expected payment, reviewer public keys, assigned roles and artifact digests against your own enrollment records. Keep both pins separately. The context digest binds this roster.
2. Arrange at least three host reviewers for four seats or five host reviewers for seven seats. Include at least one additional physical device reviewer. Keep administrative control of host identities separate. The native verifier requires distinct key components for the committee, payment signer and reviewers.
3. Observe the common finalized block hash independently through the surviving operators. Record that exact hash as `TIP`. Preserve the compact block file and all detached reports. In `REPORTS`, supply each reviewer's `rNN.json` and `rNN.sig`. In `ARTIFACTS`, place the corresponding binary or package under `rNN.artifact` for every reviewer. Each artifact is limited to 128 MiB. Files are read and hashed without execution. Keep the input directories private and stable throughout verification.
4. Use a dedicated existing receipt directory protected against modification and rollback. Run the command with real paths and independently saved lowercase pins. Never obtain the expected tip from the very packet being checked.

~~~text
python tools/verify-operator.py OTH_BINARY --corroborate SOURCE_SHA256 CONTEXT CONTEXT_SHA256 BLOCK REPORTS ARTIFACTS TIP RECEIPTS --maximum-age 3600
~~~

The Rust verifier authenticates the signed block, roster, trial transaction, challenge and every detached report. The additional policy checks the host report count, measured artifact bytes, expected tip and age of the signed block timestamp. The maximum age defaults to 120 seconds and can range from 1 to 86,400 seconds. Choose the limit before the exercise and synchronize the verifier clock. The context must remain unexpired throughout the check.

Success writes one exclusive challenge receipt, then prints public JSON with the context and source pins, block hash, observed age and per-reviewer artifact digests. A repeated challenge, mismatched artifact, incomplete report, future or stale block, wrong pin or invalid signature fails the check. Retain incomplete receipts after interruptions. Never overwrite a receipt to reuse a challenge.

The result authenticates signed observations. It cannot establish host ownership, actual deployment of a measured file, physical separation, current network liveness or honest timestamps. The host review threshold counts distinct reviewer keys and does not assign each reviewer to a particular validator seat. Physical independence and release approval remain separate checks. This tool never changes the release gate or activates a network.
