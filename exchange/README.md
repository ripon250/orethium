# Orethium exchange deposit index

Use this tool to track incoming local test OTH and approved issued tokens at receiving addresses you control. It runs on the computer hosting the verified [read-only replica](../INTEGRATION.md). It has no signing keys, submission method, withdrawal authority, public listener or access to an exchange account.

The index tracks **cumulative deliveries**. The totals do not deduct withdrawals, sweep transactions or other outgoing payments. Use the portfolio API for current on-chain holdings. Before integrating with customer accounting, reconcile each event against independent records and apply your own ownership, approval and crediting rules.

For an atomic stream, staged instructions have zero deliveries. Confirmations start at the final settlement block. The event retains the original instruction ID and leg index. A page starting in the middle of a plan verifies the earlier blocks before recording any credits. Keep the complete archive accessible during scans.

## Set up a fresh journal

Use Node.js 24.21 or later with the Orethium node and read-only replica running. Execute these commands from the project directory. The default reader is http://127.0.0.1:19749. Set OTH_EXCHANGE_READER to a different HTTP origin on 127.0.0.1 if your reader uses another port. The tool refuses a full node or a disconnected replica.

Obtain the genesis hash and network digest from an independently verified installation record. Check the full mixed-case receiving address in your wallet. The example tracks one receiving address, accepts OTH, and waits for one successor after the delivery block. The receiving address is public. Keep all private keys, recovery words, signing seeds, passwords and backup files outside this directory.

```powershell
$dir = New-Item -ItemType Directory -Path ../oth-exchange-demo -ErrorAction Stop
$policy = Join-Path $dir.FullName 'policy.json'
$journal = Join-Path $dir.FullName 'deposits.sqlite'
$genesis = Read-Host 'Verified genesis hash'
$network = Read-Host 'Verified network digest'
$recipient = Read-Host 'Owned public receiving address'
@{
  genesis = $genesis
  network = $network
  addresses = @($recipient)
  symbols = @('OTH')
  confirmations = 2
  additionalCustody = @()
} | ConvertTo-Json -Depth 4 | Set-Content -Encoding utf8 $policy
node exchange/cli.mjs init $policy $journal
node exchange/cli.mjs sync $policy $journal 32
node exchange/cli.mjs balances $policy $journal
node exchange/cli.mjs history $policy $journal 0 50
node exchange/cli.mjs verify $policy $journal
```

The CLI writes JSON to standard output. A failed operation exits with a nonzero status. An empty history is expected before a monitored address receives an eligible payment. Every certified block counts towards confirmations, including blocks without matching credits. If the devnet is idle, an incoming payment may remain pending until another block is finalized.

For continuous local indexing, run the following in the same shell after initialization. Press Ctrl+C to stop. A disconnected reader or invalid checkpoint stops the process. Investigate before restarting. Reuse the same two files to resume.

```powershell
node exchange/cli.mjs follow $policy $journal
```

### Policy

| Field | Meaning |
| --- | --- |
| genesis | Trusted lowercase 64-character genesis hash |
| network | Trusted lowercase 64-character installation digest |
| addresses | 1–10,000 distinct checksummed public OTH receiving addresses |
| symbols | 1–256 distinct uppercase asset symbols, including OTH only when explicitly listed |
| confirmations | 1–128 certified blocks including the delivery block |
| additionalCustody | Optional list of up to 10,000 other controlled sender or operator addresses, including treasury or sweep wallets as appropriate |

The journal pins these values at initialization. Reordering lists is allowed. Any change to an address, approved symbol, confirmation depth or network requires a new journal. For a new asset, independently confirm the network, issuer and full asset ID through the asset directory. Build the replacement journal from genesis in a separate directory. Compare records by eventId and reconcile differences before switching. Do not credit previously processed event IDs again.

### Commands

All forms accept the policy path then the SQLite path immediately after the command. These examples use PowerShell variables from the setup above.

| Command | Effect |
| --- | --- |
| `init` | Check the network and reserve a new file exclusively. Refuse to overwrite an existing file. |
| `sync [limit]` | Process one page of 1–100 eligible blocks. The default is 32. Repeat while the page is full. |
| `follow` | Drain pages serially and poll approximately every two seconds once caught up. |
| `balances` | Return cumulative external inbound and internal delivery totals for each touched address and asset. |
| `history [after] [limit]` | Read the next 1–100 delivery records in sequence order. Defaults are 0 and 50. |
| `verify` | Rebuild the saved prefix from a fresh certificate-checked scan and compare each checkpoint, delivery and classification without writing. |

Balances and history can be read offline. They show the saved cursor and may be behind the chain. Totals are exact decimal strings in base units. Each history record has an integer amount. Divide by 1,000,000 for display. The sequence is local to one journal. Continue with nextAfter until it is null. For incremental reads retain the last processed seq, including on the last page. Across rebuilds use the stable eventId for idempotency.

## Settlement boundaries

The [SDK adapter](../sdk/exchange.mjs) checks the committee and genesis, certified block bodies, previous checkpoint, parent links and signed successors before the journal records a page. The separate reader independently executes the ledger. Each SQLite transaction writes one block checkpoint and its delivery rows under a write lock. A duplicate event ID, competing checkpoint or failed insert rolls back that block. Previous successful blocks remain available after restart. Run one active scanner per journal.

Only transfer, multiTransfer, relay, sendName, requestPay, sendToken and transferFromToken instructions produce records. Every multi-transfer leg has its own eventId. A requestPay delivery carries the reference in its memo. Swaps, staking, mining rewards, escrow releases and contract changes have separate semantics and are excluded. The internal flag is set if the owner sending funds or the submitting operator is in either custody list. Review these events separately. A transfer from an omitted custody address may look like an external deposit. A memo is user-supplied text and cannot establish account ownership.

Both offline reports check each returned event against its recorded block hash, indexed fields and custody policy. A mismatch stops the report. Run `verify` with the pinned replica to check the complete recorded prefix against certified history. The deposit adapter supports the original fixed committee. A reader serving a replacement committee requires a client that also verifies the [handoff](../network/HANDOFF.md).

Use a private OS account and a local filesystem with working SQLite locking. The journal contains public addresses linked to your deposit policy and memos in plaintext. Stop writers before backing up the directory. Keep the policy and last independently recorded checkpoint together. Restore to a separate directory, compare the checkpoint with your own record and run verify before resuming. A local administrator can alter an index or restore an old copy. A valid shorter prefix cannot establish freshness by itself. After a mismatch, stop crediting and reindex independently without deleting the original journal.

For an external accounting system, persist the eventId with a uniqueness constraint and update the customer ledger in the same downstream transaction. Validate the receiving account, asset ID, amount and confirmation policy before posting any credit. This demonstration provides no customer accounting, custodial protections, live exchange listing or public-network approval.

## Test with disposable accounts

```sh
node --test exchange/index.test.mjs
```

The suite creates isolated four-validator networks and read-only replicas, exercises CLI restarts and pagination, verifies native and token records, checks the confirmation window and policy pins, and simulates a mid-block write failure, competing scanners and a modified journal. It leaves the preview ledger untouched.
