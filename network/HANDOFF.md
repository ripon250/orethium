# Replacing the standalone validator committee

Version 0.11 supports a scheduled **maintenance handoff** between two sets of four validators. The replacement signers may be new operators or the same operators using new homes, credentials, signing keys, KEM keys and endpoints. All four incoming operators approve the new configuration. At least three retiring operators certify it. An optional [stake mandate](#stake-mandate) gives delegators a binding approval role that subsequent committees cannot remove.

This is a permissioned experiment with disposable assets. Admission remains subject to approval by the previous committee. The four fixed seats keep their stake, delegations, penalties and reward beneficiaries. Replacing a signer does not transfer a bond or change a payout address. The web preview does not use these commands. Public discovery, live permissionless admission, new signature algorithms and independent hosting remain separate work.

## Run the disposable check

Run from the project root with Node.js 24.21 and the algorithms listed in [SERVERS.md](SERVERS.md).

```powershell
node --test network/tests/handoff.test.mjs network/tests/operator-reader.test.mjs
node network/server-check.mjs --handoff
```

For a longer local exercise, request an outage interval in seconds. The process creates and removes its own temporary installation, uses IPv4 loopback exclusively and leaves the web preview untouched. The timed part begins after the initial deployment, payments, retirement and replacement. It stops after the first complete round beyond the interval or after 200 rounds.

```powershell
$env:OTH_SOAK_SECONDS = '120'
try { node network/server-check.mjs --handoff }
finally { Remove-Item Env:OTH_SOAK_SECONDS -ErrorAction SilentlyContinue }
```

The [recorded run](../evidence/handoff11.json) distinguishes the initial payment benchmark from the subsequent outage exercise. The test deploys four encrypted, separately scoped servers with signed endpoints, confirms 133 transfers and reaches height 10. It then replaces the full roster, checks both components of the retirement signatures independently, rejects duplicate votes, rejects reactivation of a retired signer, and checks the original genesis. Each outage round stops two operators, checks refusal to finalize, restores a third, commits two transfers with three votes, restores the fourth from its own history, checks the missing blocks, commits another transfer and verifies the Explorer tip. The observer checks transaction receipts and credits on each side of activation. All eight homes are on **one physical host**.

## Authorization rules

1. The last finalized block must close a fresh ten-block staking epoch. All active journals must agree on its hash. Pending proposals block the export and retirement commands.
2. A successor plan commits to the original configuration pin, initial keys, current plan pin, genesis, network, height, block hash and next sequence. The scope cannot change between loopback, private rehearsal and private hosts. Signing components and KEM keys cannot be reused. Each card has a suite 04 proof.
3. Four incoming approval signatures commit to the plan including signed enrollment cards and endpoint choices. The existing ceremony sets up six new ML-KEM-768 pair secrets. Every retiring operator checks those approvals and replays its own journal before signing a domain-separated commitment to the successor pin and full approval list.
4. Before a retirement signature can leave an operator, a synchronous SQLite transaction records the authorized commitment. The server refuses a retired journal on restart. SQLite triggers also refuse new reservations and commits on that journal. A retry may reproduce approval for the identical commitment only.
5. Each new operator independently verifies the genesis, transaction execution, state roots, old block certificates, prior handoffs, current retirement quorum and incoming approvals, then imports the certified history atomically. The first subsequent block commits to the new signer set, previous signer heights and approved plan pin. Every new certificate still needs three unique suite 04 votes. Both ML-DSA-65 and SLH-DSA-SHA2-192f remain required.
6. The network identifier, existing transaction signatures, balances, nonces, supply and original genesis are unchanged by the handoff. Double-vote evidence selects keys by the signed block height. A new signer cannot supply the evidence signatures for an old height.

## Operator procedure

Use the automated drill first. For a manual exercise, use only newly provisioned [standalone](SERVERS.md) or [private](PRIVATE-HOSTS.md) test homes. Back up each complete stopped home privately. Never run a backup signer, erase a vote reservation, restore a retired key to service or exchange a private home. This exercise assumes the operating system and disk prevent malicious rollback or cloning. It does not provide hardware rollback protection.

The following examples run from the project root. Each operator sets its own paths and ID. Run only the commands for that operator's role. Exchange designated public records through a separately authenticated channel. Keep the exchange folder private because the records reveal the test network addresses and full public transaction history. Use new filenames for each export.

```powershell
$exchange = Read-Host 'Path to this round of public records'
$oldPin = Read-Host 'Trusted current configuration pin'
$archive = Join-Path $exchange 'history.json'
$next = Join-Path $exchange 'successor.json'
$cards = 1..4 | ForEach-Object { Join-Path $exchange "card-$_.json" }
$approvals = 1..4 | ForEach-Object { Join-Path $exchange "approval-$_.json" }
$votes = 1..4 | ForEach-Object { Join-Path $exchange "retirement-$_.json" }
```

### Stake mandate

Plan this step **before** freezing the final checkpoint. Skip it only for a committee that has never activated stake approval and intends to retain operator-only selection. After the first stake-approved rotation, every successor needs its own approved mandate. A vote by itself never authorizes key replacement.

1. Collect four fresh enrollment cards as described below. During a brief pause on one synchronized server, export a snapshot named `before-ballot.json` using the snapshot command below, then restart that validator. This snapshot can be taken at any height. Keep the network running for the vote.
2. Derive the proposal action and a reproducible file containing the network, current configuration fingerprint, sequence and exact signed enrollment cards. Compare the listed endpoints and identities independently. Only share it within the test group.

```powershell
$before = Join-Path $exchange 'before-ballot.json'
$spec = Join-Path $exchange 'mandate.json'
$request = node network/server.mjs mandate $before $oldPin $spec @cards | ConvertFrom-Json
if ($LASTEXITCODE) { throw 'Cannot create mandate' }
$request.action
(Get-FileHash -LiteralPath $spec -Algorithm SHA256).Hash.ToLowerInvariant()
```

3. Check that the file digest matches the action digest exactly. Submit the printed `proposeChange` action with its exact title, public summary, protocol category and digest. Include the printed network ID in the signed action. Use a funded hybrid wallet with a fresh nonce on **this standalone network** as in [the signing example](SERVERS.md#send-a-test-payment). Record the uppercase transaction ID. The CLI leaves signing to the wallet. Active delegation must already exist before proposal creation.
4. Delegators sign `voteChange` actions for that proposal within seven ledger days. Affirmative votes must represent at least two thirds of **all** snapshot stake. After voting, wait two additional ledger days for review. The ordinary recommendation threshold alone does not suffice. Funded grants and mining parameter votes are excluded.
5. Freeze at a new staking epoch boundary after review. Export a **fresh** archive. Use this command in place of the ordinary `successor` command for the next plan.

```powershell
$proposalId = Read-Host 'Approved uppercase proposal transaction ID'
node network/server.mjs elected $archive $oldPin $proposalId $next @cards
```

Each former operator, new operator, restarting server and verifying reader replays the ledger vote before accepting the transition. The action binds the current plan and generation, preventing reuse in later elections. The unit test advances a disposable ledger clock explicitly to cover the nine-day review, declined ballot, changed digest, successful activation and attempted downgrade. The shorter multi-server drill exercises the operator-only path.

### Freeze and verify the checkpoint

Pause submissions. Compare all four status reports for the same finalized tip, no pending proposal and a positive height divisible by ten. Stop servers and readers. One outgoing operator exports a snapshot. Each participant checks it against their existing trusted configuration pin and independently confirmed height and tip.

```powershell
$oldHome = Read-Host 'Path to this outgoing validator home'
node network/server.mjs snapshot $oldHome $archive
node network/server.mjs audit $archive $oldPin
```

### Approve new operators

Each incoming validator runs the original initialization command with a **fresh** home and its assigned seat number. Match the original transport scope. Copy only the new public enrollment cards to the exchange as card-1.json through card-4.json. One participant creates the proposed transition. Every participant independently verifies the new identities, endpoints, treasury, height, tip, previous plan pin, genesis, suite and successor fingerprint. Independently regenerate the proposal in a separate file when comparing fingerprints.

```powershell
node network/server.mjs successor $archive $oldPin $next @cards
$id = [int](Read-Host 'This incoming seat number')
$newHome = Read-Host 'Path to this newly initialized validator home'
$newPin = Read-Host 'Verified successor fingerprint'
node network/server.mjs approve $newHome $next $newPin
Copy-Item -LiteralPath (Join-Path $newHome 'approval.json') -Destination $approvals[$id-1]
```

### Retire the outgoing signers

**Retirement permanently stops this journal from voting.** Proceed only when the four incoming homes and approval files are backed up, verified and ready. A lost quorum during the change can leave the rehearsal unavailable. Each outgoing operator uses the same independently verified successor pin, proposal and four public approvals. Set the ID to the outgoing seat number.

```powershell
$id = [int](Read-Host 'This outgoing seat number')
$newPin = Read-Host 'Verified successor fingerprint'
node network/server.mjs retire $oldHome $next $newPin $votes[$id-1] @approvals
```

Retire all four normally. Each admission requires three or four unique retirement records. If writing a record failed after the durable retirement, repeat the same authorization with a new output filename. Never attempt to undo a retirement. A home configured to require a QKD endpoint refuses this procedure until a dedicated key-service migration exists.

### Activate and observe

Incoming operators collect the same approval records and three or four retirement votes. Use `adopt` for this operation. The regular `install` command refuses a successor plan.

```powershell
node network/server.mjs adopt $newHome $archive @approvals @votes
node network/server.mjs serve-private $newHome $newPin
```

For a standard loopback enrollment use `node network/server.mjs serve $newHome`. Confirm that every server reports the original network, same certified tip, updated pin, increased generation, three peer links and intended identity. Before opening submissions, start the reader with the original genesis and new pin. The example uses local validator API port 28201.

```powershell
$genesis = Read-Host 'Original trusted genesis hash'
node network/operator-reader.mjs 28201 $newPin $genesis 19750
```

The reader verifies the signed plan and transition records from `GET /lineage`, replays all historical certificates under the correct keys, and selects the active committee for subsequent blocks. A reader must restart with the newly approved plan pin at each change. The reader exposes rotated history at `GET /api/lineage`. Older fixed-committee clients are incompatible with rotated chains. The local archive bound is 256 MiB, and the reader limits transition metadata to 16 MiB and the certified handoff prefix to 10,000 blocks. Retirement requires an additional 1 MiB of free space within both byte bounds. Use another operator's independently verified tip to detect stale source data.
