# Dual-signature OTH savings vault

The optional vault holds native test OTH separately from all wallet balances, grants, escrow, sponsorships, staking, multisignature groups and pools. Normal transfers keep their original rules. Vault creation and withdrawals each require two separate approvals. On the v0.7.0 network, the account controller uses a [hybrid wallet](ENVELOPES.md) with both signatures, suite 04 or an eligible suite 03 account. A separate custody key uses SLH-DSA-SHA2-128s. Both keys may be on the same device, so compromise of that device remains a risk. This local implementation has not received an independent audit.

## What to keep

Keep the encrypted custody backup and its password separate from the ordinary test wallet. Losing the SLH key permanently locks any remaining amount. Guardian recovery or controller rotation only changes which compatible controller may act for the account. Neither can replace the vault key or reuse an approval intended for the previous signer.

## Transaction format

The outer hybrid wallet envelope covers the complete action with its installation network and the SLH proof. Each amount is a positive safe integer in micro-OTH. One OTH equals 1,000,000 units. Unknown action fields are rejected.

| Action | Fields in addition to type and network |
| --- | --- |
| `createSafe` | `amount`, `key` as 64 lowercase hexadecimal characters, `proof` as 15,712 lowercase hexadecimal characters |
| `withdrawSafe` | `id` as the uppercase creation transaction ID, `to` as a checksummed OTH address, `amount`, `proof` in the same format |

The ledger records `safes[id]` with `id`, `owner`, immutable public `key`, initial `amount`, remaining `balance` and UTC millisecond `createdAt`. The map first appears on deposit. A withdrawal may pay the owner or another account. Partial withdrawals are allowed. The supply check includes each remaining balance once. Both deposits and withdrawals count toward the owner's daily limit, including a return to the owner. Fees and proof rewards do not draw from this balance.

## Approval bytes

Use [safeIntent](../web/safe-intent.js) for the exact text shown and signed. It encodes UTF-8 lines with one LF separator and no trailing newline. The initial lines bind `OTH/SAFE/1`, chain, signature suite, network digest, owner account, current signer address, next account nonce, action type and amount. Deposits additionally bind the custody public key. Withdrawals bind the creation transaction ID and destination. Never normalize address case. The signed ID identifies one immutable key.

The [browser signer](../client/safe-crypto.js) uses Noble. The [ledger](protected.mjs) imports the raw 32-byte public key and verifies its 7,856-byte signature with Node crypto. Use Node 24.21 or newer with support for all selected algorithms. See [the Rust guide](../rust/README.md) for the supported verification formats. Full ledger replay is required to validate controller authority, SLH approval and balances. The action payload cap is 20 KiB. A block carrying a safe transaction must fit the 3 MiB transaction-list cap.

## Test and build

```powershell
node --test ledger/protected.test.mjs
.\node_modules\.bin\esbuild.cmd client/safe-crypto.js --bundle --minify --format=esm --outfile=web/safe-crypto.js
```

The tests exercise browser and native registration, withdrawals, partial and full release, both daily debits, exact intent matching, cross-network and cross-vault replay rejection, guardian recovery, invalid encodings, supply reconciliation and block rollback.

The two signing schemes are specified in [FIPS 204](https://csrc.nist.gov/pubs/fips/204/final) and [FIPS 205](https://csrc.nist.gov/pubs/fips/205/final). See [Node's crypto API](https://nodejs.org/docs/latest-v24.x/api/crypto.html) and [Noble post-quantum](https://github.com/paulmillr/noble-post-quantum) for implementation details.
