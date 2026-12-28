# Token controls · Local network v0.7

Open [Token controls](http://127.0.0.1:19748/tokens/controls) or choose **Assets → Controls**. Select an issued token to see the selected account's liquid balance and locked amount next to the token's current supply and total burned since issue. A wallet can hold tokens without being the issuer. The native OTH supply, mining schedule, staking balances and collectibles are outside these controls.

## Try the four controls

1. **Approve.** Sign as a holder. Enter the exact mixed-case spender address, an amount up to your available balance and a future local date and time. The spender can choose where to send units, including their own address. No funds move at approval. Different spenders have independent caps. Their combined caps can exceed your balance. An unexpired allowance can draw against future incoming units while its cap lasts.
2. **Transfer.** Switch to the approved wallet. Choose an incoming grant, check the owner, then enter a destination and amount. A successful transfer consumes that amount of the cap. The owner can still move liquid tokens independently. If the owner's balance has dropped, the spender may have to lower the amount.
3. **Lock.** Select an amount you hold and a future release time up to 365 days away. The locked units leave your liquid balance immediately and cannot be sold, sent, burned, re-locked or taken by an approved spender. They do not count toward holder fee snapshots. After maturity, select **Release** and sign to credit the full amount back to the original account. The chain does not send a release automatically.
4. **Burn.** Enter an amount, type the exact uppercase ticker, check the remaining supply and sign. A burn permanently retires only your own liquid units. A delegated transfer grant cannot authorize a burn. Reaching zero supply does not make the ticker available again.

**Change a limit** with **Set limit**. This creates a new cap and expiry, replacing the unspent portion. **Revoke** clears the remaining amount. Review history in Explorer before renewing a limit. An already finalized spend stays finalized. A pending authorization can fail if the spender or owner commits another change first. Reload, inspect the latest revision and review the new amount before signing again.

## Signed actions

Every request carries the existing envelope with sender, network ID, nonce, public key, action and signature. Use atomic integer amounts. One token is 1,000,000 units. Time fields are Unix milliseconds. The interface displays local times. Validators use the proposed block timestamp. Creation requires a deadline strictly later than that time and no more than 31,536,000,000 ms ahead.

| Action | Required fields after `type` and `network` | Authorized account |
| --- | --- | --- |
| `approveToken` | `symbol, spender, amount, expiresAt, expected` | Holder |
| `revokeToken` | `symbol, spender, expected` | Holder |
| `transferFromToken` | `symbol, owner, to, amount, expected` | Approved spender |
| `burnToken` | `symbol, amount` | Holder |
| `lockToken` | `symbol, amount, unlockAt` | Holder |
| `unlockToken` | `symbol, id` | Original lock owner |

The lock ID is the full 64-character uppercase transaction ID of the lock. A release accepts no recipient or amount override. At the exact cutoff, a transfer grant has expired and a lock is eligible to release.

The `expected` field is the revision observed for that exact token, holder and spender. Use zero only if no record exists. An approval, partial or full spend, replacement or revocation increments the revision. A revision persists through expiry and exhaustion. An outdated request fails even if the original cap has since been restored. A rejected transaction rolls back its entire proposed block. Verification and application preserve transaction order.

A completed controller rotation or guardian recovery revokes outgoing token allowances for the account and advances those revisions. Locks follow the original address. Its replacement controller may authorize release after maturity. A spender grant identifies an account address, so a change of that spender's controller does not remove the owner's grant. Revoke it if the spender's account is no longer trusted.

The spender must meet the signing requirements of both the spending account and the token owner. For example, an owner using suite 04 requires a suite 04 spender even without Shield. A failed suite check leaves the balance and allowance revision unchanged. Choose a compatible spender before signing the approval. The address alone does not reveal the spender's suite.

### SDK example

Run against a local installation using the [JavaScript SDK](../sdk/index.mjs). This function prepares an approval for 2.5 issued units over the next hour. Supply a funded token holder and a different valid test wallet. Inspect the action and network before submitting.

```js
import {Orethium} from './sdk/index.mjs';

async function prepareAllowance(owner, spenderAddress, symbol) {
  const client = new Orethium('http://127.0.0.1:19748');
  const state = await client.request('state');
  const token = state.tokens[symbol];
  if (!token || (token.balances[owner.address] ?? 0) < 2_500_000)
    throw Error('Check available units');
  const previous = token.allowances?.[owner.address]?.[spenderAddress];
  const action = {
    type: 'approveToken', network: state.network, symbol, spender: spenderAddress,
    amount: 2_500_000, expiresAt: Date.now() + 3_600_000,
    expected: previous?.revision ?? 0,
  };
  return client.prepare(owner, action);
}
```

## State and accounting

`GET /api/state` returns `tokens[symbol]`. Fields below are created lazily. Existing tokens and genesis records need no backfill.

| Field | Meaning |
| --- | --- |
| `balances[address]` | Liquid units only. Default zero. |
| `allowances[owner][spender]` | `{revision, limit, remaining, startsAt, expiresAt, revoked}`. Stored remaining units may be positive after expiry. Check both expiry and revoked status before showing available authority. |
| `locks[lockTxId]` | `{owner, amount, createdAt, unlockAt}`. Held until successful release. A completed release removes the entry. |
| `initialSupply` | Units originally issued. Before the first burn use `supply`. |
| `burned` | Cumulative units retired. Default zero. |
| `supply` | Sum of all liquid balances, outstanding lock amounts and the market's token reserve. |

The [invariants](index.mjs) reconcile token supply at each committed block. Adding cumulative burns to current supply gives the original issuance. Allowances do not count as balances. The OTH reserve and token reserve of a pool stay unchanged by a burn. The pool's supply field follows current supply, so future tiered creator fees can change. Holder payouts still use the lower of the prior epoch's liquid balance and the current liquid balance. A previous snapshot may predate a burn.

## Reference points

- Ethereum's token standard defines `approve`, `allowance` and `transferFrom` and discusses the risks of rewriting a live allowance. Orethium requires a revision comparison and an explicit expiry for every new grant. [ERC-20 specification](https://eips.ethereum.org/EIPS/eip-20)
- Solana token accounts keep one current delegate with a capped amount. A delegate may transfer or burn. Orethium tracks a separate grant per spender and restricts each grant to transfers. [Approve Delegate](https://solana.com/developers/docs/tokens/basics/approve-delegate) and [Revoke Delegate](https://solana.com/developers/docs/tokens/basics/revoke-delegate)
- Solana's token burn reduces the account balance and mint supply together. This local implementation also updates the pool supply used for fee calculations. [Burn Tokens](https://solana.com/developers/docs/tokens/basics/burn-tokens)
- OpenZeppelin documents a time lock as one configuration of its vesting wallet. This ledger implements a single full release to the original holder. [VestingWallet documentation](https://docs.openzeppelin.com/contracts/5.x/api/finance)

These are functional comparisons. The local transactions use Orethium's own wire format and cannot be submitted to those networks.

## Verification

```sh
node --test ledger/asset-rules.test.mjs ledger/fee-policy.test.mjs
node tools/assets-ui.mjs
```

The [browser exercise](../tools/assets-ui.mjs) creates two suite 04 wallets on a fresh four-validator local network. It tests all six actions, confirms balances, verifies the signed chain against its initial genesis, restarts the four validators and compares the restored state. Use `--save` to replace the [saved local result](../evidence/assets.json) after success. Viewport changes emulate small screens in desktop Chrome. Independent hosts, physical phones and public operation remain untested by this exercise.
