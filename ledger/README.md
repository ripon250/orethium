# Orethium local ledger

The ledger applies a proposed block to a copy of the preceding state. Every transaction must pass authentication, authorization, action and balance checks in the supplied order. Any failure discards the entire copy. A block is only finalized by the separate validator network.

## Money and time

Orethium caps issuance at **1,000,000,000 OTH**. Genesis issues **200,000,000 OTH**, exactly 20% of the cap. This premine funds the local treasury and faucet with 149,960,000 OTH, a separate staking reserve with 50,000,000 OTH and four validator self-bonds of 10,000 OTH each. The other **800,000,000 OTH** remain unissued until eligible mining proofs are finalized.

One OTH contains 1,000,000 atomic units. Every amount, nonce and balance is a safe integer. Use atomic units on the wire. An ordinary payment has no fee. A sponsored relay charges 0.001 OTH to the authorized sponsor.

The ledger stores the cap in `supply` and the actual issued amount in `issued`. Each block reconciles liquid and bonded accounts, pool reserves, time-locked escrows, protected savings, holder fee vaults, multisig escrow, validator self-bonds, unclaimed staking earnings and the remaining staking reserve to `issued`. The second invariant is `issued = 200,000,000 × 1,000,000 + economy.mined`. Issuer-created tokens reconcile separately across liquid balances, locks and pool reserves. Their current supply plus cumulative burns must equal the original issue. The isolated `createGenesis` fixture assigns the same 20% premine to one test account without activating staking or mining. Use `createDevGenesis` for a validator installation.

Block timestamps are integer Unix milliseconds. The signed header controls spending days, deadlines, recovery, grants and mining eligibility. The deterministic ledger never reads the local clock. For fresh proposals the validator mesh allows 30 seconds of clock skew in either direction. An older interrupted proposal can resume only with two matching durable locks from validators at the parent tip. Certified history replays with its original timestamps. A single stale lock requires operator review. The local mesh shares one host clock, so these checks do not establish a trusted external time source.

## Identity and signing

Wallet addresses contain the uppercase prefix `OTH`, a 52-character mixed-case Base32 encoding of a SHA3-256 commitment to the entire tagged public key bundle or legacy ML-DSA-65 DER key, and six checksum characters. All 61 characters are case-sensitive. The alphabet uses A–Z, a–z and digits 2–7. Start the first letter after the prefix in uppercase and alternate letter case, skipping digits. Compute the checksum over the exact prefix and mixed-case body. Take the first six Base32 characters of its digest and restart the same alternating pattern from uppercase. Both letter cases must appear after the prefix. Never apply display casing or case-insensitive comparisons to addresses.

Only the canonical format is valid on the ledger. For earlier uppercase local backups, `legacyAddress(publicKey)` in `ledger/signatures.mjs` or `client/browser.js` derives the original address from a padded Base64 SPKI DER key. `upgradeAddress(value)` validates the original checksum and returns the new spelling, or passes through a valid current address. The browser unlocks a legacy wallet only when its address matches the restored key. The returned address uses the new format. This restores access to signing keys without moving or rewriting any history from an older network.

See [signature suites](ENVELOPES.md) for the wire formats. New browser accounts default to suite 04 (ML-DSA-65 and SLH-DSA-SHA2-192f). Suite 03 (ML-DSA-65 and SLH-DSA-SHA2-128s) is also supported on the current development network. Both signatures must verify. A suite 04 account requires a suite 04 replacement key. Single-key formats remain available for legacy fixtures and cannot authorize a transaction on a suite 04 committee.

The signed envelope commits to the local chain ID, sender, next sender nonce, complete action and public key. Canonical JSON sorts object keys and preserves array order. The ledger rejects unexpected action fields. The transaction ID commits to the signed message and excludes randomized signature bytes. The address, checksum, signed transaction and ID each have a separate domain prefix. See [signatures.mjs](./signatures.mjs) for byte-level encoding.

Use `verifyTx(tx)` to check that the enclosed key signed the envelope. `applyBlock` also checks the installation, controlling key, nonce, balances and permissions. Include `action.network` before signing. Its value is the lowercase SHA3-256 hex digest of the UTF-8 JSON array `["OTH/EMISSION/3", treasury, ...validatorKeys]` in committee order. Obtain it from `/api/status` and compare it with your trusted installation. Cloned installations with identical genesis credentials share this identifier.

Run this example from the project root with Node 24.21 or a compatible later version. It creates throwaway keys in memory and leaves the running preview untouched.

```js
import { generateEnvelopeWallet, createDevGenesis, signTx, applyBlock, UNIT } from './ledger/index.mjs'
import { FAST } from './ledger/envelope.mjs'

const source = generateEnvelopeWallet(FAST)
const recipient = generateEnvelopeWallet(FAST)
const keys = Array.from({length: 4}, () => generateEnvelopeWallet(FAST).publicKey)
const genesis = createDevGenesis(source.address, keys)
const tx = signTx(source, 1, {
  network: genesis.network,
  type: 'transfer', to: recipient.address, amount: 20 * UNIT, memo: 'Local checkout',
})
const next = applyBlock(genesis, [tx], 1, Date.now())
console.log(next.accounts[recipient.address].balance / UNIT)
```

## Signed actions

Each development network action has `type`, `network` and the indicated fields. Optional fields have a question mark. Addresses are checksummed OTH account addresses. Use the creating transaction’s ID for a proposal, grant, collectible, multisig vault, multisig payment, sponsorship, token lock, escrow or savings vault.

| Type | Fields | Rule |
|---|---|---|
| `transfer` | to, amount, memo? | Positive OTH payment. Public memo up to 120 characters. |
| `multiTransfer` | payments, memo? | One signed OTH payment list with 1–2,048 distinct recipients, one nonce and a shared public memo. |
| `createEscrow` | to, amount, unlockAt, expiresAt | Lock native OTH for one other account, with a future claim window ending within 365 days. |
| `claimEscrow` | id | Only the recipient can claim from unlock through the instant before expiry. |
| `refundEscrow` | id | Only the sender can request a refund at or after expiry. The lock remains until settlement. |
| `createSafe` | amount, key, proof | Deposit OTH with an independent SLH-DSA key and proof of control. |
| `withdrawSafe` | id, to, amount, proof | Release up to the locked balance with account and savings signatures. |
| `stake`, `unstake` | amount, validator? | Delegate to or release from validator 1–4. The default is 1. |
| `claimRewards` | none | Move both validator self-bond earnings and delegation earnings for the controlled account into its liquid balance. |
| `participate` | `validator`, `epoch`, `policy`, `anchor` | Sign an opt-in or epoch check-in from the matching enrolled suite 04 validator key. |
| `mine` | epoch, solution | Submit a signed work proof for the parent epoch. An accepted proof issues the current reward to the signing account, subject to the unlocked mining budget. |
| `reportDoubleVote` | validator, first, second | Submit two signed blocks as JSON strings. Each must contain a different vote by this validator at the same prior height. |
| `createMultisig` | members, threshold, amount | Deposit into a vault with 2–8 distinct members including the creator, and a threshold from two to the member count. |
| `fundMultisig` | id, amount | Transfer funds into an existing vault. Membership stays unchanged. |
| `proposePayment` | vault, to, amount | Propose an exact vault payment. The proposing member gives the first approval. |
| `approvePayment` | id | Add a distinct member and key signature. Approval at the threshold pays atomically. |
| `cancelPayment` | id | The proposer cancels a pending payment. Each request expires after seven days. |
| `rotate` | newKey | Nominate a new controlling key by address. The previous key remains valid until acceptance. |
| `acceptRotation` | owner | The nominated key accepts control of the original account within 24 hours. |
| `cancelRotation` | none | The current controller cancels a pending change. |
| `sponsor` | beneficiary, amount, expiresAt | Authorize a distinct sender to use a fee budget until an absolute expiry within 365 days. |
| `relay` | id, to, amount, memo? | The beneficiary sends OTH from their own account. The sponsor pays 1,000 atomic units to the treasury. |
| `revokeSponsor` | id | The fee payer closes a sponsorship. |
| `limit` | amount | Set an OTH debit limit per UTC day. A lower cap is immediate. Raising or removing a cap takes 24 hours. Zero disables the cap. |
| `createToken` | symbol, name, supply, profile?, creatorFeeBps?, tiered?, feePolicy? | Issue token units once to the signer. Use 2–12 uppercase letters or digits, starting with a letter. OTH is reserved. [Artwork, social links and creator payments](token-design.md) are fixed at issue. |
| `sendToken` | symbol, to, amount | Transfer issued units from the signer without a creator fee. |
| `approveToken` | symbol, spender, amount, expiresAt, expected | Authorize spending up to a cap within 365 days. The allowance reserves no funds. |
| `revokeToken` | symbol, spender, expected | Revoke the current allowance. |
| `transferFromToken` | symbol, owner, to, amount, expected | The spender signs a transfer within the unexpired allowance and available balance. |
| `burnToken` | symbol, amount | Destroy liquid units owned by the signer and reduce supply permanently. |
| `lockToken` | symbol, amount, unlockAt | Set aside liquid units until a future time within 365 days. |
| `unlockToken` | symbol, id | Only the owner can release this lock when it matures. |
| `publish` | kind, title, caption, mime, digest, size, data, recipient? | Publish a permanent public post with a hybrid signature. An optional address tag provides no privacy. |
| `issueNft` | name, uri? | Create a unique ownership record. An optional HTTPS or IPFS string is public metadata. The ledger never downloads the target. |
| `transferNft` | id, to | Change ownership while preserving the creator and metadata. |
| `createPool` | symbol, oth, token | Only the issuer can commit initial reserves. Each symbol has one pool with one million original position units permanently locked. |
| `addLiquidity` | symbol, shares, oth, token, expiresAt | Mint position units. Both inputs round up and cannot exceed the signed maxima. |
| `removeLiquidity` | symbol, shares, oth, token, expiresAt | Burn unlocked position units owned by the signer. Both outputs round down and must meet the signed minima. |
| `placeOrder` | symbol, side, token, oth, expiresAt, maxCreatorFeeMilliPct | Reserve the buyer's OTH or seller's tokens. The gross OTH price applies to the whole quantity. |
| `fillOrder` | id, symbol, side, token, oth, expiresAt, maxCreatorFeeMilliPct | Match the maker's side, quantity and price exactly. Both parties cap the fee deducted from the seller's gross OTH. |
| `cancelOrder` | id | Return escrow to the maker. Only the maker may cancel before expiry. |
| `swap` | symbol, side, amount, minOut, expiresAt, maxCreatorFeeMilliPct? | Buy tokens with OTH or sell tokens for OTH. Input and minimum output are positive atomic amounts. The fee cap is mandatory only for tiered pools. |
| `propose` | title | Open a seven-day advisory poll from a funded account. |
| `vote` | id, yes | One boolean vote per funded account. The poll does not execute decisions and offers no Sybil resistance. |
| `proposeChange` | title, summary, category, digest | Open a stake-weighted ballot with a public specification commitment. |
| `fundProposal` | title, summary, to, amount | Reserve a grant from the sponsor's own balance. |
| `proposeTarget` | title, summary | Propose adaptive mining difficulty. Approval requires two thirds of all snapshot stake. |
| `voteChange` | id, yes | Cast one vote weighted by active delegation at proposal creation. Voting lasts seven days. |
| `executeChange` | id | After two additional review days, settle a grant or process a mining policy decision once. |
| `grant` | agent, to, amount, expiresAt, periodMs? | Permit one agent to debit the signer for one fixed recipient. Lifetime at most 365 days. |
| `spend` | id, amount | The named agent requests a payment. The owner's OTH daily cap and grant budget both apply. |
| `revoke` | id | Permanently disable the signer's grant. |
| `guardians` | guardians, threshold | Configure two to eight distinct guardian accounts and a quorum of at least two. Empty list and zero remove guardians. |
| `recover` | owner, newKey | A guardian endorses a new key's address. Before quorum, each guardian may change their own vote. |
| `cancelRecovery` | none | The current controller cancels pending recovery. |
| `claim` | owner | The approved key signs after a 24-hour wait from quorum. The address and balances persist. Existing outgoing grants and guardian permissions are cleared. |
| `deploy` | name, code | Submit a bounded WebAssembly program in canonical padded Base64. |
| `call` | id, input | Call a deployed program with a signed 32-bit integer. See [runtime](../runtime/index.mjs). |

See [Wallet Shield](SHIELD.md) for protected payments, contact policies and standby recovery. See [commerce](COMMERCE.md) for streams, milestone payments and two-pool swaps. Open orders, reserved grants, pending Shield payments, streams and milestones all participate in supply reconciliation.

### Allowances and public records

For each owner, spender and symbol, `expected` is the current allowance revision or zero for a new pair. A successful approval, spend or revocation advances the revision. Fetch the latest state before preparing another transaction. See [asset controls](ASSET-RULES.md).

A publication carries a title of up to 80 UTF-16 code units and a caption of up to 1,600. For `text`, use the message as the caption with `mime` set to `text/plain` and `data` set to the empty string. For `image`, use PNG, JPEG or WebP up to 384 KiB. For `video`, use MP4 or WebM up to 1.5 MiB. Encode files as standard padded Base64. Compute `size` in bytes and `digest` in lowercase SHA-256 hex from the original file or UTF-8 text caption.

Each account can publish up to 64 records and 8 MiB of content per aligned 256-block window, starting at heights 1–256. The compact feed omits file bytes. Full signed transactions preserve them. A matching digest confirms the bytes, with no guarantee of safe playback or truthful content. Portable statements and sign-in challenges use separate off-chain signing formats. See [the API guide](../API.md).

### One signed payout list

A `multiTransfer` pays several accounts from one sender. Each list item must have exactly `to` and `amount` fields. Use positive integer micro-OTH. The ledger rejects repeated addresses, self-payments, an overdrawn total and a cumulative debit beyond the daily limit. All credits settle together. Use the [JavaScript SDK](../sdk/index.mjs) with a disposable local installation. This example moves 2.5 test OTH to two newly generated test accounts. The keys exist only for the duration of the example.

```js
import { Orethium, generateFastWallet } from './sdk/index.mjs'

const node = new Orethium()
const sender = generateFastWallet()
const first = generateFastWallet()
const second = generateFastWallet()
await node.faucet(sender.address)
const block = await node.payMany(sender, [
  { to: first.address, amount: 2_000_000 },
  { to: second.address, amount: 500_000 }
], 'Local test distribution')
console.log(block.height, block.txs[0].id)
```

The signed message has a 256 KiB limit. A block allows up to 4,096 payout entries summed across lists. On suite 04 committees the serialized signed transaction array, including all co-batched actions, must fit in 3 MiB. HTTP payload limits also include the request wrapper. Count each finalized list as **one transaction**, regardless of recipient count. Report credited recipients separately from transactions per second.

### Atomic streams

For **individually signed transfers**, `node.streamTransfers(wallet, actions, {batchSize:16, pin})` accepts 1–4,096 ordinary `transfer` actions and batch sizes of 1–48. Each instruction has its own nonce and two signatures. Replies distinguish staged instructions from settled payments. On cancellation before the last submission, no recipient is paid.

For **mass payouts** use the Node SDK with a previously trusted suite 04 genesis hash. This is a write operation on local test assets. Review the amounts in micro-OTH, recipient list and total before calling.

```js
const receipts = await node.streamPayouts(sender, payments, {
  pin: process.env.OTH_GENESIS,
  memo: 'Test distribution',
  onBlock(receipt) {
    console.log(receipt.height, receipt.txs.map(tx => tx.id))
  }
})
```

Supply 1–65,536 distinct `{to,amount}` entries. Each amount must be a positive integer in micro-OTH. The SDK checks for duplicate or self payments, balance, limits, contacts and valid memos before signing. Each group of up to 2,048 recipients has its own pair of signatures. A block carries at most 4,096 new payout rows. The final part can settle up to 32 previously linked groups together. The SDK verifies the pinned committee, certificate, signed transactions and IDs for each submitted block.

The [ledger implementation](atomic.mjs) uses `atomicTransfer` and `atomicPayout` for plans with more than one instruction. Each signature binds an SHA3-256 digest of the whole ordered list, part index, count, expiry, previous part height, network, nonce and actual payment fields. A zero previous height indicates the first part or another part in this block. Consecutive nonces, one signer, one signing suite and one plan are mandatory. The sender holds at most one prefix. The SDK sets a 30-minute deadline. Consensus allows at most one hour from the first part. Only one plan can settle per block.

A prefix moves no funds and gives no merchant credit. The last part verifies the digest and rechecks all contacts, balance, spending limits and invoice claims in one candidate state. Failure discards the entire proposed settlement. Expiry, controller handoff, a replacement plan or another signed action from the sender abandons an unfinished prefix. Its already finalized nonces remain used. An in-flight submission can finish after disconnection. Check the [settlement receipt](../API.md#settlement-receipts) before signing again.

### Invoice matching

The first settled payment owns the exact recipient, micro-OTH amount and case-sensitive reference on this network. This applies to portable requests and to reserved invoice memos across transfers, relays and payouts. Reserved formats are `OTH-<uuid>`, `INV-<uuid>` with an optional label and hyphen, and old wallet labels ending in a hyphen followed by eight lowercase hex digits. Keep ordinary recurring memos outside those formats. A wrong amount cannot close or reserve the actual invoice. An ordinary transfer with a different memo or amount is still a transfer. Only fulfill an invoice after checking its exact settled receipt.

Upgrade validators, readers and SDKs together. Old clients submitting independent ordinary payments cannot acquire plan semantics retroactively. Before upgrading any separate local history, replay a copy with the updated node. Earlier histories containing recognized invoice payments or controller changes can have different state commitments under these rules. Preserve the original history and software if replay fails.

### Compatibility of delegated token and multisig checks

Two cases require particular attention when upgrading an older local chain.

- An earlier `transferFromToken` may fail replay if the spender signed below the owner's required suite. This includes a suite 03 spender for a suite 04 owner, and single-signature spending for a hybrid owner on a compatibility committee. The rule now applies even if the owner never used Shield.
- An earlier `acceptRotation`, `claim` or `shieldRecover` may produce a different state root if the outgoing account had already approved a pending, unexpired multisig payment. The proposer is the first approver. A handoff now cancels the affected proposal.

If either case prevents replay, keep that chain pinned to its prior software and history. A continuing chain needs a coordinated, versioned transition with an agreed activation height. This release does not migrate old blocks, replace past approvals, or relax state-root checks. A separate disposable devnet can start with the new rules from genesis.

### Account limits and authorization

The OTH spending limit covers transfers, agent debits, OTH deposits into pools or vaults, token purchases, relayed transfers and sponsorship fees. It does not restrict issued tokens, collectible transfers or moving OTH between liquid and bonded balances. Pending limit changes and UTC spending resets materialize when an account is next touched. Evaluate effective dates when displaying idle accounts.

Each multisig approval records the member account and actual signing key. An account rotation cannot let the same key sign twice for a pending request. Proposals do not reserve funds. The final approval fails atomically if the vault can no longer pay. Vault membership is fixed and there is no administrator withdrawal. Only deposit test OTH for which enough participants have access.

When a controller change completes, the vault cancels pending, unexpired payments that this account already approved. Members can submit a fresh proposal for review. Executed payments, vault balances and proposals the account has yet to approve stay unchanged.

A sponsorship authorizes future fees and leaves funds liquid. A failed relay consumes neither the sponsor allowance nor the sender nonce. Rotating or recovering an account revokes its outgoing agent grants and sponsorships and clears pending policy changes. A voluntary rotation keeps guardians in place. A guardian claim clears guardians.

## Opt-in mining rewards

The first finalized block anchors the issuance clock in `economy.startedAt`. Before block 1, the API shows an estimate anchored to the query time. A proof can be included in block 1. A fresh address needs no faucet balance to earn OTH. The treasury cannot mine. Each accepted solution must also be signed by the controlling wallet and finalized by a validator quorum.

### Reward slots and halvings

The first finalized block opens slot 1 and sets the original UTC date and time. The schedule lasts exactly **50 calendar years**, comprising 25 two-year eras and 2,629,800 slots. Each era opens 105,192 slots over either 730 or 731 days. Each anniversary is calculated from the original date. A February 29 anchor uses February 28 in years without a leap day and returns to February 29 when possible. A block can include at most one mining claim. A payment block does not advance the clock by a slot.

| Era | First slot | Maximum OTH per valid proof |
| ---: | ---: | ---: |
| 1 | 1 | 3,802.570652 |
| 2 | 105,193 | 1,901.285326 |
| 3 | 210,385 | 950.642663 |
| 24 | 2,419,417 | 0.000454 |
| 25 | 2,524,609 | 0.000227 |

For the active era `[start, end)`, use UTC milliseconds and let `D = end − start` and `N = 105192`. The count of open slots is `j = min(N, 1 + floor((asOf − start) × N / D))`. Boundary `k` occurs at `start + ceil(k × D / N)`. The current `slotMs` is the difference between boundaries `j` and `j − 1`. It ranges from 599,589 to 600,411 milliseconds. Use the reported next unlock time instead of counting fixed ten-minute intervals.

Let `M = 800,000,000,000,000` micro-OTH. For one-based era `n`, the cumulative target is `C(n) = floor(M × (2^25 − 2^(25 − n)) / (2^25 − 1))`. Set `C(0) = 0`. The era budget is `B = C(n) − C(n − 1)`. The geometric weights halve at each boundary. Integer arithmetic ensures all budgets sum to exactly `M`.

At the current slot `j`, the cumulative unlocked amount is `C(n − 1) + ceil(B × j / N)`. Unclaimed amounts carry forward. The maximum per proof is `ceil(B / N)`, and the actual reward is the lesser of that maximum and the available amount. The final cutoff is exclusive. Only a certified claim issues OTH.

Inspect `emission` at `/api/status`. The fields `slot`, `era`, `nextUnlockAt` and `nextHalvingAt` locate the current slot. `unlocked` is the cumulative budget released by time, `available` is claimable now and `remaining` includes future units. `reward` estimates what the next eligible proof can earn. Wait when `canMine` is false. A competing proof or a new slot may change settlement.

Run `node tools/emission-simulation.mjs` for the [schedule model](../release/GENESIS.md#simulate-the-schedule). The calculation uses [emission.mjs](emission.mjs) and does no proof searches.

### Prepare and submit a proof

The CPU, GPU and offline phone clients share the same work format. Work does not select a proposer, adjust voting power or replace finality. The test target starts at 18 bits. The [council policy](../FEATURES-11.md#governance-and-mining) can enable epoch adjustments within 18–22 bits.

1. Read the installation’s lowercase network digest and current epoch, then obtain the next nonce of the account in `from`. The challenge is SHA-256 of the UTF-8 text below. Replace the four placeholders, use decimal integers without padding and separate lines with a single LF. Omit a trailing newline.

```text
OTH/MINE/1
<network>
<from>
<nonce>
<epoch>
```

2. Append the candidate solution as four unsigned big-endian bytes to the 32 raw bytes of that digest. SHA-256 of the resulting 36 bytes must have at least the current target number of leading zero bits. Read `mining.bits` from `/api/network` for the same tip. The [mining helpers](mining.mjs) export `miningChallenge(network, from, nonce, epoch)` as lowercase hex and `validProof(challenge, solution, bits)` as a boolean. The solution range is 0 through 4,294,967,295 inclusive.
3. Sign the action `{type:'mine', network, epoch, solution}` with the same sender and nonce. Submit the signed envelope. A change to the network, sender, nonce or epoch changes the challenge. Recheck the tip and account before signing. If confirmation is uncertain, look up the transaction ID before retrying.

The epoch used for proof validity comes from the previous finalized state. An epoch 0 proof can land in block 10. Block 11 requires epoch 1. Staking settles before the transactions in block 10 and uses its own independent reserve.

Each payout increases `account.balance`, `account.mined`, `economy.mined` and `issued` by exactly the same number of atomic units. An absent account mining counter means zero. The signed mining action credits the account directly. Every block verifies that account mining totals sum to `economy.mined` and `reserve + distributed` reconciles to the original staking reserve.

Run `node --test ledger/mining.test.mjs` for fixed proof vectors, tamper checks, every halving boundary, partial awards, cutoff, final-unit and reserve tests. The fixtures use synthetic timestamps and precomputed solutions.

## Epochs and penalties

Every tenth block settles up to 25 OTH from the reserve in proportion to active stake. Integer division rounds each share down and leaves the remainder in reserve. At the end of that block the ledger activates current delegations for the next epoch. A stake recorded at height 1 activates at 10 and first earns at 20. Withdrawals are immediate and first release pending stake. Withdrawing active principal before settlement forfeits its current epoch earnings. Re-depositing does not restore that eligibility mid-epoch.

The proposer schedule uses smooth weighted round robin over self-bonds plus active delegations. Each validator receives its weight in scheduling credits for the next block. The scheduled proposer loses the sum of all four weights, with ties broken by validator ID. If a scheduled proposer is unavailable, an eligible peer may take its turn. All four validators still have one vote each, and three votes are required to finalize. Each suite 04 vote includes two signatures.

### Signed check-ins

The default policy pays active stake regardless of uptime. Existing histories replay unchanged. After upgrading all replicas, operators can opt in with [the standalone server flag](../network/SERVERS.md#optional-signed-check-ins). Each seat signs an ordinary network-bound transaction using its current enrolled suite 04 key, the account nonce and policy `checkin-v1`. Only blocks 1 through 9 of a ten-block epoch accept these transactions. One seat can check in once per epoch.

The first round uses the installation digest as its anchor. Three distinct approvals out of four or five out of seven in the same epoch activate the policy permanently from the following epoch. Partial rounds expire at the boundary. The activation boundary still settles the previous stake-only epoch. Later check-ins include the new anchor in `economy.participation.anchor`. Each anchor is the state digest at the start of the boundary block after scheduling, before settling the closing epoch or applying transactions. The ordered transaction bodies commit to every check-in. Peer connectivity and the subset of votes bundled with a block have no role in computing balances.

Once active, each seat must check in during each earning epoch. For a missing seat, both its self-bond and its delegations earn zero that epoch. Their shares remain in the reserve. The denominator still includes all active stake. A missed check-in never reduces principal or previously earned amounts. A check-in demonstrates that a validator key signed for the epoch. It does not establish continuous uptime or participation in every vote.

### Double-vote evidence

Submit complete JSON strings for two block bodies including their hashes and the validator’s votes. The browser accepts JSON files up to 4 MiB each. It retains every transaction and the selected vote and discards unrelated certificate votes. Each resulting record can be at most 384 KiB. The signed report can be at most 768 KiB including escaped JSON and signing metadata. Normal signing messages remain capped at 8 KiB. The ledger recomputes each block hash to authenticate its height and checks each vote against the enrolled validator’s full signing suite at that height. Distinct hashes at one past height incur a 10% self-bond penalty rounded down in atomic units, transferred to the treasury once per validator and height. Delegated funds stay intact. This rule requires proof of conflicting signatures. Offline time alone has no slashing penalty.

For a subscription, set `periodMs` to a positive duration. Grants use consecutive windows anchored to the grant block. Each new window starts with zero spent. Unused allowances expire. A missing or zero period gives a fixed lifetime allowance. A grant does not initiate a transfer on its own. The authorized agent must submit each spend.

The pool retains 30 basis points of its input. A token may route a fixed or tiered fee to the creator, a charity address, multiple wallets or a holder vault. The `quote` helper returns net output. Use `quoteDetails` for reserve changes, the OTH fee and the rate in thousandths of one percent. Sign a positive minimum output, exclusive deadline and, for tiered markets, `maxCreatorFeeMilliPct`. Pool prices reflect only local reserves. See [token payment rules](token-design.md#payment-rules).

Artwork is part of the signed `createToken` message, which has a 140 KiB limit. Transaction lists containing an issuance are capped at 3 MiB including signatures. The separate double-vote evidence size limit still applies and can exclude large batches.

Recovery is optional. Register guardians before losing access. Each guardian must use a distinct signing key, separate from the owner, standby and replacement keys. The ledger checks the actual controlling key for each registered account when it accepts a list, a ballot or a claim. Choose different people or devices for those keys. The protocol cannot tell who holds each secret.

When a guardian account changes controllers through rotation, guardian recovery or Shield, that account loses its guardian roles and outstanding votes. Other guardians keep their votes. If quorum is lost, a new quorum starts a fresh 24-hour wait. The threshold never falls automatically. If fewer guardians remain than required, recovery is unavailable until the owner registers a sufficient set. Review the list after handoffs and consider enrolling more guardians than the minimum. A standby that changes controllers loses its nomination. During an active incident the claim is vetoed and the freeze runs to its original expiry.

After a successful claim, sign future transactions with the replacement key, the original account's address in `from` and its next nonce. Configure fresh guardians after recovery. A party that already controls the spending key can cancel recovery or change guardians. This feature addresses key loss and cannot guarantee protection against an active key thief.

## Verification

Run `node --test ledger/*.test.mjs` from the project root after installing the project dependencies. Tests use disposable keys and in-memory states. The economy suite covers cross-installation replay, epoch activation and payout, capped reserves, proposer frequency, signed penalties, escrow approvals, key replacement, sponsorship and parallel execution. This is experimental local software for test balances only.

## Compare delegation scenarios

Run `node tools/economic-simulation.mjs` from the project root to reproduce the [scenario data](../evidence/economics.json). The script creates three independent in-memory local ledgers. Each run uses fresh validator and wallet keys, signs transactions and applies 110 blocks. The report omits keys, signatures, timestamps and hashes so the aggregate output stays reproducible.

Each validator starts with a 10,000 OTH self-bond. Four wallets receive 20,000 test OTH each at height 1. In the active scenarios, each delegates 10,000 OTH at height 2. This stake activates after block 10. The script counts scheduled proposals for heights 11 through 90 inclusive. All delegators withdraw at height 90 after epoch settlement. Participants claim accrued rewards at heights 40 and 110.

| Scenario | Delegation per validator in OTH | Scheduled turns by validator | Delegator claims in OTH | Validator claims in OTH |
| --- | --- | --- | ---: | ---: |
| Inactive | 0, 0, 0, 0 | 20, 20, 20, 20 | 0 | 275 |
| Spread | 10,000 each | 20, 20, 20, 20 | 100 | 175 |
| Concentrated | 40,000, 0, 0, 0 | 50, 10, 10, 10 | 100 | 175 |

Concentrating the same principal changes validator 1’s scheduled share from 25% to 62.5%. Each validator retains one vote. Both active scenarios return the full 40,000 OTH of delegated principal. In every scenario, 275 OTH moves from the reserve into rewards, leaving 49,999,725 OTH in reserve. These weights divide each epoch budget exactly.

The script checks validator membership, reward balances, reserve flows, principal, the 1 billion OTH cap and the unchanged issuance of 200 million OTH at genesis and after every block, for 333 checks across three scenarios. To chart the results, use `scenarios[].epochs[].height` for the horizontal axis and `reserveOth`, `claimedOth` or `unclaimedOth` for the vertical axis. Validator arrays follow ID order from 1 through 4. The model counts scheduled turns. Live elections, failover, missed votes and market prices are outside the simulation.

## Read local mesh health

Run these commands from the project root while a local node is running. The first samples once. The second continues until Ctrl+C.

```sh
node tools/monitor.mjs http://127.0.0.1:19748 --once
node tools/monitor.mjs http://127.0.0.1:19748 --interval 5
```

Only HTTP origins on `127.0.0.1` or `localhost` are accepted. Both use the IPv4 loopback address. The default origin is `http://127.0.0.1:19748`. Poll intervals range from 1 to 3,600 seconds and default to 5. The monitor reads only `/` and `/api/status`, ignores redirects and never needs a wallet or write token.

Each JSON line reports a timestamp, health and events. A successful status read includes the installation ID, tip hash, height, epoch, cap, issued amount, mining totals, current era, reported leader, online validator count, per-validator heights and reciprocal link count. `initial` marks the first sample. Later samples list observed changes such as `tip`, `leader`, `mesh` or `health`. A quiet interval emits `heartbeat`.

| Health | Meaning |
| --- | --- |
| `healthy` | The homepage responds, all four validators match the reported height, all six links are present and the critical checks pass. |
| `degraded` | The homepage check fails, a validator is offline or behind, or a link is missing. The critical checks still pass. |
| `critical` | Fewer than three validators at the reported height form a connected trio, the leader is missing or ambiguous, the cap or issuance checks fail, an online peer reports unexpected TLS settings, or the validator suite does not require hybrid votes. |
| `unavailable` | The status endpoint fails or returns an invalid response. |

The one-shot command exits with 0 for healthy, 1 for other health states and 2 for invalid arguments. `supplyMatches` checks the hard cap. `issuanceMatches` recomputes the projected schedule from the reported start, timestamp, issued total and mined amount. `hybrid` checks reported TLS 1.3 and X25519MLKEM768 settings. `hybridVotesRequired` checks that the node reports validator suite 03 or 04. For independent verification of ledger balances, use replay or the ledger checks above. A health sample alone cannot prove finality or verify a TLS handshake.

## Batch signing and verification

Use `await signBatch(requests)` to sign multiple messages locally in Node.js. Each entry contains the wallet, next nonce and full action. Reserve consecutive nonces separately for each account. The result is an array of ordinary signed transactions in request order. Only send the resulting transactions to the node. The requests contain private keys.

```js
import assert from 'node:assert/strict'
import {
  generateEnvelopeWallet, createDevGenesis, signBatch, applyBlock, applyBlockAsync, UNIT
} from './ledger/index.mjs'

const bank = generateEnvelopeWallet(4)
const alice = generateEnvelopeWallet(4)
const keys = Array.from({length: 4}, () => generateEnvelopeWallet(4).publicKey)
const initial = createDevGenesis(bank.address, keys)
const pay = (to, amount) => ({type: 'transfer', network: initial.network, to, amount})
const txs = await signBatch([
  {wallet: bank, nonce: 1, action: pay(alice.address, 3 * UNIT)},
  {wallet: alice, nonce: 1, action: pay(bank.address, UNIT)},
])
const after = await applyBlockAsync(initial, txs, 1, 1)
assert.deepEqual(after, applyBlock(initial, txs, 1, 1))
assert.equal(after.accounts[alice.address].balance, 2 * UNIT)
```

The example runs entirely in memory. Alice spends a credit received earlier in the same block. Signing and verification use Node’s native worker pool with up to 128 transaction operations per group. Each suite 04 transaction requires independent ML-DSA-65 and SLH-DSA-SHA2-192f signatures. The ledger checks authority, nonces and balances in order. A rejected signature or invalid action rejects the entire block. The asynchronous path can report a bad signature before an earlier balance error. Both paths leave the prior state unchanged.

The signing call reuses parsed private keys within that request only. Each ledger process or worker retains up to 256 parsed canonical public keys and 4,096 successfully validated addresses, matched on the complete case-sensitive encoding. The ledger never caches signature decisions, nonces, balances or authority. The ledger functions accept up to 4,096 transactions per block. Transport and HTTP limits apply separately.

Run `node --test ledger/batch.test.mjs` to check canonical message bytes, altered signatures after cache hits, controller changes within a block and caller edits while asynchronous work is pending.

## Parallel transfer execution

During live voting, a receiving validator can use the [transfer executor](./parallel.mjs) for proposals containing at least eight transfers and no other actions. Transactions sharing a sender or receiver form connected groups, including indirect overlaps. A single connected group, such as many payments to one merchant, uses concurrent signature checks followed by one ordered sequence of balance updates. The first block with multiple independent groups starts two worker threads per participating follower. Subsequent eligible blocks reuse the threads.

Each group runs in its original order on one thread. The workers execute disjoint groups against private copies of the same prior snapshot. A worker with eight or more transfers also uses the process’s shared native pool for signature verification. Each validator checks for overlap, combines changed accounts and rechecks supply. A failed batch produces no vote. The proposing validator computes the expected result with concurrent signature checks and ordered state changes. The supervisor independently verifies certified blocks for its read-only mirror. Catch-up and journal replay use the synchronous ledger.

Run `node --test ledger/parallel.test.mjs` for equivalence and rollback checks. Run `node --no-warnings --test network/tests/parallel-vote.test.mjs` to exercise real validator votes and verify fallback, disagreement handling, catch-up and restart. Run `node ledger/parallel-benchmark.mjs 512` on an isolated ML-only fixture to compare standalone serial and worker execution on a disposable batch of 512 signed payments over 32 independent pairs. The benchmark warms both paths, alternates measurement order, compares their states in each of five measured rounds and reports median elapsed time. The input count may range from 16 to 4,096.

The standalone benchmark uses up to four ledger worker threads. Live validators each use two for disjoint transfers. These figures include signature verification and worker communication. They exclude signing, worker startup, networking, consensus, persistence and finality. The executor copies full snapshots per worker, so costs vary with state size, hardware and account contention. See the [network benchmark](../network/README.md) for the separate finalized-payment workload.
