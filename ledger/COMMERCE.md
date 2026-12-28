# Commerce on the local network

[Open the Commerce desk](http://127.0.0.1:19748/commerce) with disposable test keys. All actions use the existing versioned, network-bound transaction envelope, controller and nonce. The ledger requires hybrid signatures even in local tests with no enrolled committee. No deposits change the native issuance schedule. All times below are Unix milliseconds and all amounts are positive integers in millionths of the asset.

## Funding and settlement

| Signed action | Required fields in addition to type and network | Settlement |
|---|---|---|
| `fundStream` | `to, symbol, amount, reference, startsAt, cliffAt, endsAt` | Immediately debits OTH or issued tokens. The beneficiary is fixed. |
| `claimStream` | `id` | Beneficiary receives the difference between cumulative vested and previously claimed units. |
| `fundMilestone` | `to, amount, reference, stages, expiresAt` | Immediately reserves OTH for one beneficiary and 1 to 24 stages. |
| `releaseMilestone` | `id, stage` | Funder approves exactly the next stage before expiry. The beneficiary receives that stage. |
| `refundMilestone` | `id` | Funder reclaims the unreleased remainder at or after expiry. |

Use the full uppercase transaction ID of the corresponding funding action as `id`. Public references have 1 to 64 JavaScript string units, with no leading or trailing whitespace, control characters or angle brackets. Keep identifying or confidential information off the ledger. Native funding counts against the daily limit. A claim cannot be redirected. The authority at a destination address follows existing controller and recovery rules.

[Streams](http://127.0.0.1:19748/commerce) require a start no earlier than the funding block, a later end within 365 days of funding, and an inclusive cliff between these dates. The UI defaults to a five-minute lead time for review. If you wait too long to sign, choose a new start time. The wallet's machine time is an estimate. Validators use block time.

At or after the cliff, cumulative earned units equal the floor of the total multiplied by elapsed time divided by total duration, capped at the full amount. The clock starts at the scheduled start, including any time spent waiting for the cliff. A cliff set to the end releases the whole amount at once. No claimant, relayer or automated job can collect before the cliff. Unclaimed earnings remain in custody until the beneficiary signs. The funder cannot cancel or refund a stream. Unclaimed token units appear as locked beneficiary holdings in the market projection and do not earn holder fees until liquid.

[Milestones](http://127.0.0.1:19748/commerce?tab=milestone) are sender-approved releases. Confirm terms privately before funding. Both parties can inspect the reference and reserve. The recipient cannot compel a release and no independent arbiter is present. Expiry must be within the next 365 days. The amount must cover at least one atomic unit per stage. Cumulative release after stage n equals floor(total × n ÷ stages). A commitment of 101 units over three stages therefore pays 33, 34 and 34 units. For example, if only the first stage settles before expiry, a subsequent refund returns 68 units.

## Two-market swaps

A [token route](http://127.0.0.1:19748/commerce?tab=swap) exchanges one issued token for another through two distinct funded markets. Both legs execute within the same transaction. A failure discards the whole proposed block, including any changes to fees, nonce and balances. No external exchange or bridge is involved.

| Signed `swapRoute` field | Meaning |
|---|---|
| `symbol, outputSymbol` | Distinct issued asset symbols with OTH pools. |
| `amount` | Exact input units. |
| `minBridge` | Minimum intermediate OTH after the first creator fee. |
| `minOut` | Minimum final token amount after fees. |
| `sellFeeCap, buyFeeCap` | Maximum creator rates in thousandths of a percent. A value of 500 means 0.5%. Both caps are required, including zero. |
| `expiresAt` | Exclusive deadline up to one hour from validation. |

Both pools keep the existing 0.30% input charge. The sale pays the input token's creator distribution from gross OTH. The purchase applies the output token's distribution to the intermediate amount. The purchase counts the full intermediate OTH against the trader's daily spending limit. Creator revenue follows each token's existing policy. Native transfers are unaffected. Explorer token history projects a sell and a buy with one transaction ID. The intermediate amount is not an independent deposit.

## Local SDK example

Run the following from a separate test installation using a funded test wallet and a checked beneficiary address. `rpc.send` prepares the nonce and network binding, simulates and submits the signed transaction. No example key is bundled here.

```js
import {Orethium, amount} from './sdk/index.mjs';
const rpc = new Orethium('http://127.0.0.1:19748');
const start = Date.now() + 300_000;
const block = await rpc.send(funder, {
  type:'fundStream', to:beneficiary.address, symbol:'OTH', amount:amount('12.5'),
  reference:'Studio project 01', startsAt:start,
  cliffAt:start + 86_400_000, endsAt:start + 30 * 86_400_000,
});
const id = block.txs[0].id;
const record = (await rpc.state()).streams[id];
// After enough units have accrued, the beneficiary may submit
// await rpc.send(beneficiary, {type:'claimStream', id});
```

## Read-only routes and portfolio queries

Request `GET /api/route/RED?outputSymbol=BLUE&amount=2500000&slippageBps=50&ttlSeconds=60` from a node with both markets. The equivalent RPC method is `oth_route` with named parameters. Use a slippage value from 0 through 1,000 basis points and a lifetime from 5 to 300 seconds. Lifetime defaults to 60 seconds. Both calculated minimums round up to avoid accepting additional slippage. The response includes a network-bound unsigned action, both creator fees and the per-pool charge in basis points.

```js
import {routeQuote} from './sdk/connect.mjs';
const preview = await routeQuote(rpc, {
  network:independentlyPinnedNetwork,
  symbol:'RED', outputSymbol:'BLUE',
  amount:2_500_000, slippageBps:50, ttlSeconds:60
});
console.log(preview.bridge, preview.out, preview.action);
```

Review the destination asset, amount, both minimums and fee caps before signing. The SDK validates basic response shape, bounds, network and expiry. It does not authenticate current prices or independently verify pool reserves. A read-only node cannot accept submissions.

The `oth_portfolio` view returns unclaimed allocations in each asset's `vesting` field. An issued token includes these units in `locked` and `balance`. For compatibility with existing mobile readers, `native.balance` continues to mean liquid plus bonded OTH. Use `native.balanceWithVesting` to include all unclaimed stream units. Pending milestone approvals are conditional and excluded.

See the separate [merchant delivery guide](../exchange/notify.md) for signed, duplicate-aware notifications of explicit inbound credits.

## Verification

Run `node --test ledger/commerce.test.mjs` for schedule boundaries, hybrid enforcement, aggregate conservation, rollback, market replay and route equivalence. Run `node tools/commerce-ui.mjs` with Chrome and development dependencies for isolated four-validator browser transactions, desktop and phone-width layouts, pinned snapshot verification and restart checks.

The ledger stores all stream and milestone records for the history of this local network. Production use would require storage pricing, retention rules, reviewed time policy, independent operators and security review.
