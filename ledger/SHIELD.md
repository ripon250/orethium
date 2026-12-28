# Wallet Shield

Open [Wallet Shield](http://127.0.0.1:19748/security/shield) with a disposable test wallet on the full node. The page uses the regular local transaction review, wallet signer and validator network. No new key or password goes to the node. Contacts, standby addresses, amounts and all policy changes are public on this test ledger.

## Try a protected send

1. Fund a hybrid wallet using the test faucet. Enter a different OTH address, an amount and a cancellation window. Choose a preset or enter 30 to 2,592,000 seconds.
2. Check the full recipient in the review dialog. Signing reserves the amount immediately and debits the daily limit once. The recipient cannot spend this amount yet.
3. To change your mind, select **Cancel send** and confirm before the window closes. A cancellation must reach a block before the deadline. The refund restores the liquid balance. It leaves the daily debit recorded.
4. To finish after the deadline, either wallet can select **Release** and sign. The recipient is fixed. Funds remain reserved until settlement. Releasing does not debit the sender a second time.

All timers use the accepted block timestamp. The page estimates eligibility using device time and the latest observed block. Refresh status when a deadline arrives. Allow time for block creation and finalization. A device clock change cannot change a validator's decision.

## Set a recipient policy

Add up to 32 addresses. Each addition takes 24 hours to activate. Removal is immediate. Enable contact-only mode once a contact is active. The mode applies to direct transfers, named payments, payment requests, all batch recipients, protected sends, token and NFT sends, savings withdrawals, grants, escrow funding, streams and milestones. A delegated spender must also respect the debited owner's active contacts.

The restriction blocks actions such as swaps, pool creation, new token approvals, fee sponsorships, shared-vault funding and contract calls. It leaves already funded commitments intact. Staking, deposits to your own savings, permission revocation and control changes remain available. A key replacement clears contacts and any pending exit while keeping the restriction enabled. Add fresh contacts or start a new exit.

Select **Request exit**, wait at least 24 hours, then confirm **Disable restriction**. The restriction stays active until the second confirmation. Cancel the request at any point before acceptance. Wallet health shows daily caps, guardian quorum, standby status and active on-chain agent grants, fee budgets and token allowances. Revoke any unwanted permissions before lifting a restriction. Health cannot verify an offline backup or identify all external dApp sessions.

## Enroll an independent standby key

This is an opt-in account recovery path. It gives a nominated key the ability to request a temporary payment suspension and eventually assume control of the original address. Use a separate independently backed-up suite 04 wallet you control. A person with access to that standby key can take over the account during the claim window if no veto reaches the chain. Keys on one device share its risks.

1. In the original wallet, review and sign a nomination. Check the full standby address. The standby key must differ from the owner and current controller and be outside the guardian list.
2. In the standby wallet open Wallet Shield, check the nominated account under **Your standby role**, then accept within 24 hours. This key must sign as its own account. Enrollment activates after another 24 hours.
3. From that standby wallet, **Suspend & request control** starts a single 48-hour incident. New spending, delegated OTH debits, delegated token debits, sponsored fees and ordinary controller transfers are suspended. Pending cap increases, rotation requests, guardian recovery and contact-only exit requests are cleared. The owner can still veto, revoke permissions, remove contacts and cancel eligible pending payments.
4. The original controller can **Veto recovery** until a successful handover. A veto blocks the takeover and preserves the remaining suspension. After 24 hours but before 48 hours, the standby key can claim control if the incident remains unopposed. Once a claim is finalized, the old controller cannot veto it.
5. In the new controller's wallet use **Sign for** to select the original address. The balance stays at that address. Its controller changes. The handover retires the nomination, clears contacts and guardian settings, and revokes outgoing spender approvals, agent grants and sponsorships. A separate savings key is still required for existing protected savings.
6. If no handover occurs before expiry, control stays with the existing controller. Retire the used nomination and enroll again to authorize another incident. The owner can retire a nomination whenever an incident is inactive.

A compromised owner can retire an unused nomination or veto a recovery. Separately funded obligations, incoming payments and other accounts remain outside this suspension. The standby key must retain direct signing access to its own address. Rotating that key's account or making it a guardian can make it ineligible. Replace its nomination if its status changes. This feature moves control between supported hybrid keys. A future cryptographic algorithm migration still requires a reviewed network upgrade.

## Signed actions

Sign using the current installation network ID, controller and next nonce. All Shield actions require a hybrid signature. Standby acceptance, suspension and takeover require the suite 04 key directly. Each ID below is an uppercase 64-character transaction ID.

| Action | Fields | Signer |
| --- | --- | --- |
| `shieldSend` | `to`, `amount` in atomic units, `delayMs` as an integer from 30,000 through 2,592,000,000 | Sender |
| `shieldCancel` | `id` of protected send | Sender before release |
| `shieldRelease` | `id` of protected send | Sender or recipient at or after release |
| `shieldAdd`, `shieldRemove` | `to` | Owner |
| `shieldTrusted` | `mode` of `enable` or `schedule` | Owner |
| `shieldTrusted` | `mode` of `cancel` or `disable` plus `id` of exit request | Owner |
| `shieldNominate` | `backup` address | Owner |
| `shieldEnroll`, `shieldFreeze` | `owner`, `id` of nomination | Nominated key |
| `shieldRecover` | `owner`, `id` of suspension | Nominated key |
| `shieldVeto` | `id` of suspension | Owner |
| `shieldRetire` | `id` of nomination | Owner |

Read `state.shieldSends[id]` and `state.accounts[address].shield` from the state response. Both are optional on earlier snapshots. A pending send's ID is distinct from its eventual settlement ID. Credit a recipient only after confirming a released record against certified state. The original reservation alone does not establish a completed payment.

## Reproduce the checks

Run from the project root with Node.js 24.21 or newer. The browser check needs the development dependencies and local Chrome.

```sh
node --test ledger/shield.test.mjs
node tools/shield-ui.mjs
```

The ledger checks use synthetic block timestamps for 24-hour and 48-hour boundaries. The interoperability test signs an actual suite 03 reservation with the browser library under Node, verifies it natively under a suite 04 committee, releases the funds, replays the full snapshot against a precomputed genesis pin and verifies the final certificate with the browser library. It rejects either altered signature, a wrong pin, altered state and insufficient votes.

The Chrome check uses two disposable encrypted suite 04 wallets and four fresh validators. It creates and cancels a reservation, adds and removes a contact, accepts and retires the standby role, verifies the final snapshot from genesis and checks five viewport widths. It uses no existing preview credentials, funds or history.
