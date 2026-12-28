# Token profiles and creator payments

Orethium local 0.7.0 • Single issuance • Six decimal places

## Creation

Use **Tokens** to issue the entire supply to your wallet. Use **Launchpad** to issue and open an OTH market in one batch. The launch fails atomically if either action fails. Pool deposits are permanent in this local build.

Every validator checks the signed name, symbol, supply, image data, description, links and creator fee. Only the issuer can open the first pool. Once confirmed, the profile and fee cannot be edited. There is no follow-up mint operation. Holders may burn their own liquid units permanently, reducing the supply used for tiered fees. Time locks leave the supply unchanged. See [token controls](ASSET-RULES.md). These actions leave OTH issuance unchanged.

Only upload artwork and links you intend to share. Every validator retains a copy of the signed transaction. A link can point to a site whose content later changes. The local network does not verify site ownership or endorse linked material.

## Fields

| Field | Rule |
| --- | --- |
| `symbol` | 2–12 uppercase ASCII letters and digits, starting with a letter. `OTH` is reserved. |
| `name` | Plain text, 1–40 UTF-16 units. |
| `supply` | Positive safe integer in token atomic units. One displayed token equals 1,000,000 atomic units. |
| `creatorFeeBps` | Optional integer from 0 to 500. Defaults to 0. Each basis point equals 0.01%. |
| `tiered` | Optional boolean. When true, omit `creatorFeeBps` or set it to zero. The pool applies valuation bands. |
| `feePolicy` | Optional assignment of the trading fee. The default pays the creator. The rate and destination become final at issuance. |
| `profile.description` | Up to 280 UTF-16 units of plain text. Use LF for line breaks. |
| `profile.website` | HTTPS URL on a named domain. |
| `profile.x` | HTTPS profile on x.com or twitter.com. |
| `profile.telegram` | HTTPS profile or invite on t.me or telegram.me. |
| `profile.discord` | HTTPS channel or invite on discord.gg or discord.com. |
| `profile.logo` | Static WebP data URL, at most 24 KiB decoded and 512 × 512 pixels. |
| `profile.banner` | Static WebP data URL, at most 72 KiB decoded and 1600 × 900 pixels. |

The profile and its individual fields are optional. Blank strings are omitted from stored profiles. Each URL is limited to 240 printable ASCII characters. The ledger rejects credentials, explicit ports and literal IP addresses. Social links require a path. A leading `www.` is accepted. The UI can turn bare hostnames and X or Telegram handles into full links.

The browser accepts PNG, JPEG and WebP sources up to 8 MB each. It crops the center to 1∶1 for logos and 3∶1 for banners before compressing. SDK callers supply the final `data:image/webp;base64,` values directly. The ledger checks canonical base64, static RIFF structure, dimensions and bounds. Pixel decoding is left to the browser. Container checks alone cannot guarantee that an arbitrary SDK-supplied compressed image will render. [WebP container specification](https://developers.google.com/speed/webp/docs/riff_container)

The signed payload limit is 140 KiB for token creation, 8 KiB for ordinary messages, 20 KiB for protected savings, 256 KiB for payout lists, 768 KiB for double-vote evidence and 2,064 KiB for a public media record. A suite 04 block is limited to 3 MiB of serialized signed transaction arrays, including co-batched actions. Keep batches smaller than the HTTP endpoint limit after adding the JSON wrapper. The supervised web node accepts up to 3 MiB on submit, simulate and JSON-RPC. The individual validator server accepts up to 1 MiB. Each evidence record can include up to 384 KiB for the full body and selected vote, subject to the combined signed message limit.

## Payment rules

Token swaps and filled limit orders can collect a creator fee. It is deducted from the OTH side of the trade. Creating a token, transferring OTH or transferring an issued token directly is free of this charge. The fee never changes OTH issuance. No claim operation is required.

| Operation | Payment calculation |
| --- | --- |
| Direct token transfer or opening a pool | No creator fee. |
| Buy | Deduct the signed fee from gross OTH input. The remainder enters the pool. |
| Sell | Deduct the fee from gross OTH output. The minimum received applies to the seller’s net payout. |
| Filled limit order | Both counterparties cap the creator rate. The fee comes from the seller’s gross OTH proceeds at the rate in effect at execution. The separate pool input fee applies only to swaps. |

Creator payments round down to the nearest micro-OTH. A 1.25% buy fee on 100 OTH credits the issuer 1.25 OTH and sends 98.75 OTH into the pool. A seller receiving 100 OTH gross would receive 98.75 OTH net. The pool separately retains its existing 0.30% input charge. A buy counts the full authorized input toward the wallet's OTH spending limit. The signed minimum protects the net amount received.

Call `quoteDetails(pool, side, amount)` from `ledger/index.mjs` for `poolIn`, `poolOut`, `creatorFee`, `feeMilliPct` and net `out`. The existing `quote` returns that net output. Integer multiplication and division use BigInt. Cumulative payments cannot exceed the safe integer range. A trade that would overflow fails before the block commits.

### Tiered rate

The 25 numerical thresholds and creator percentages in [tiers.js](../web/tiers.js) adapt the SOL market schedule in the December 7, 2026 reference. Orethium applies those thresholds in test OTH. It uses its own 0.30% pool charge and no additional platform charge. There is no SOL conversion, bonding curve or platform integration. [Pump fee schedule](https://pump.fun/docs/fees)

Immediately before a swap, the ledger computes the fully diluted valuation of the current unburned supply using the local reserve ratio. It selects the highest inclusive lower bound at or below `floor(token.supply × pool.oth / (pool.token × 1,000,000))` in whole OTH. These values depend entirely on the local pool. Thin liquidity or a preceding trade can move the valuation across a band. The number is unsuitable for external pricing.

The unit for `feeMilliPct` is 0.001%. A value of 300 means 0.300%, 950 means 0.950% and 275 means 0.275%. Below 420 OTH the rate is 0.300%. At 420 OTH it becomes 0.950%. Rates then step down to 0.050% from 98,240 OTH. A pool with 500 tokens, 200 OTH and a total supply of 1,000 tokens starts at 400 OTH valuation.

Tiered swaps require an integer `maxCreatorFeeMilliPct` between 0 and 950. Sign the quoted rate to reject any increase. A lower rate stays eligible if the signed net minimum and expiry still pass. The validator recalculates the fee before each trade, including trades in the same batch. Omit this field for fixed rates. A rejected trade rolls back its entire batch.

### Fee destinations

The signed `feePolicy` chooses one route. The automatic payout idea follows the [holder rewards reference](https://github.com/pump-fun/pump-public-docs/blob/main/docs/HOLDER_REWARDS_README.md). Orethium defines its own settlement and eligibility rules below.

| Mode | Additional fields | Result |
| --- | --- | --- |
| `creator` | None | Credit the issuer's OTH account immediately. |
| `charity` | `charity` and optional `name` | Credit a valid OTH address other than the issuer. The optional plain-text name has a 64-character limit. An address and label do not prove organizational identity. Test OTH has no donation value. |
| `split` | `shares` | Pay 2–8 distinct OTH wallets immediately. Each entry has an `address` and a positive integer `bps`. The sum must equal 10,000. Include the issuer explicitly for an issuer share. |
| `holders` | None | Deposit the fee into this token's OTH vault. Every tenth block settles eligible wallets automatically. No separate claim is needed. |

Splits round each share down, then assign remaining micro-OTH to the largest fractional remainders. A tie favors the earlier recipient in the signed list. The entire amount is credited, even when a small fee leaves some recipients with zero.

Holder settlement runs after all transactions in each tenth block. The first boundary records liquid wallet balances and retains collected fees. At each later boundary a wallet's weight is the lesser of its last snapshot balance and current balance. The pool, treasury, locked units, zero balances and wallets missing from either snapshot have no weight. The issuer can participate on the same terms as other wallets. This measures two observations and cannot establish continuous ownership between them.

Each eligible holder receives `floor(vault × walletWeight / sumOfWeights)` from the same pre-distribution vault total. Dust remains available next time. When nobody qualifies, the entire balance carries over. Settlement requires new blocks. No funds can leave the vault by a creator withdrawal.

### Reconcile a token

Read `state.tokens[symbol]`. Amounts are cumulative micro-OTH unless otherwise stated.

| Field | Meaning |
| --- | --- |
| `creatorFees` | Total collected from swaps and filled orders, across any destination. |
| `feePaid[address]` | Amount paid to that recipient. Missing entries count as zero. |
| `feeVault` | Native OTH held for automated distribution. This value counts toward the supply invariant. |
| `holderSnapshot` | Positive eligible token balances from the last completed boundary, in token units. |
| `lastFee` | Latest positive charge with height, transaction ID, amount and fee rate, or null. |
| `lastPayout` | Latest positive distribution with height, paid total and number of recipients, or null. Immediate payments also identify the swap transaction. |

The ledger verifies `creatorFees = sum(feePaid) + feeVault`. Cumulative paid amounts are history. Current spendable balances may differ after subsequent transactions.

## Local SDK example

Run this example from the project root with a disposable account and a running development server. It spends 500 test OTH and locks the opening reserves permanently. Pick a new symbol for each run.

```js
import { Orethium, generateEnvelopeWallet, amount } from './sdk/index.mjs'
import { quoteDetails } from './ledger/index.mjs'

const node = new Orethium()
const issuer = generateEnvelopeWallet(4)
const symbol = 'LUMA'
await node.faucet(issuer.address)
await node.send(issuer,
  {
    type: 'createToken', symbol, name: 'Luma', supply: amount('1000000'),
    creatorFeeBps: 125,
    profile: { description: 'Local launch example', website: 'https://example.org/' }
  },
  { type: 'createPool', symbol, token: amount('100000'), oth: amount('500') }
)
const state = await node.state()
console.log(quoteDetails(state.pools[symbol], 'buy', amount('100')))
```

## Verification

Run `node --test ledger/token-profile.test.mjs ledger/fee-policy.test.mjs` for signed profile replay, invalid media and link rejection, every fee tier boundary, split rounding, holder snapshots, charity routing, price guards and supply accounting. The tests include a four-validator restart with signed split receipts. Use a disposable node for integration tests. Never include test private keys in release evidence.
