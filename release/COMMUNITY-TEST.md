# Community test · First payment and restore

**Goal** — Check that a new user can receive, send, verify and recover access to local OTH. Each tester runs a separate installation. Two wallets must use the same running node to see the same transfer.

## Set up two disposable wallets

1. Start `node server.mjs`. Open [Wallet](http://127.0.0.1:19748/wallet) in two separate browser profiles on this computer. Call the profiles A and B.
2. Create a new wallet in each. Use the default suite 04 (192f) in one profile and suite 03 (128s) in the other to check both profiles. Verify each wallet requires both signatures. Use unique test passwords. Save each encrypted backup privately and keep its password separately. Never import a wallet containing real assets.
3. Compare the addresses. Each has `OTH` followed by 58 case-sensitive characters. Copy the complete address of B. Preserve the exact case.

## Run the payment

| Step | Expected result on a fresh installation |
| --- | --- |
| Use [Faucet](http://127.0.0.1:19748/faucet) once for A | A receives 1,000 test OTH |
| Review an ordinary transfer of 5 OTH to B, then cancel before signing | No payment receipt. Balances stay unchanged |
| Repeat the transfer, confirm the recipient and sign once | A holds 995 OTH. B holds 5 OTH |
| Find the transaction in [Explorer](http://127.0.0.1:19748/explorer) | Recipient, amount and transaction ID match the payment |
| Restore B from its backup in another clean browser profile on this same origin | The same B address and 5 OTH balance appear |

If confirmation stalls, check Explorer and [Network](http://127.0.0.1:19748/network) before retrying. A second signed payment can move funds twice. Keep both original profiles until the restore succeeds.

## Optional work exercise

1. Open [Mining](http://127.0.0.1:19748/mining) with an unlocked disposable wallet. This exercise can change the balances used above. Begin only when you want to spend CPU or GPU time. Work uses electricity and can heat a device.
2. Choose **CPU** or **GPU**, verify the full reward wallet and press **Start**. Keep the page visible. The wallet signs eligible claims automatically. Check that **Stop**, a tab switch, leaving Mining and an explicit wallet lock each end work. Returning to Mining requires a fresh start. Ten minutes of inactivity locks spending while an authorized mining worker can continue.
3. For automatic phone claims, follow [device pairing](../LOCAL-NETWORK.md#pair-a-test-device). Choose **Pair miner**, then load the private `OTH-PAIR-1` code by QR, JSON file or paste on the test device. Verify the address on both screens and press **Start**. The signing wallet stays visible. For disconnected use, transfer a public `OTH-WORK-1` job instead. Manually return its solution to the wallet for review and signing.
4. Check each claim ID and the recipient balance in Explorer. A missing or uncertain receipt stops automatic work. Reconcile the ID and account nonce before restarting. A changed nonce or epoch requires a fresh job.
5. The first slot allows up to 3,802.570652 OTH. Once the released budget is empty, check that work pauses and waits for the next unlock. Review [the schedule](GENESIS.md) and compare the current slot and maximum reward with the full node’s `/api/status` response. Slots open about ten minutes apart. Check the exact next boundary using `emission.nextUnlockAt`. Earlier unused funds carry forward.

## Optional token exercise

1. Open [Tokens](http://127.0.0.1:19748/tokens) in profile A and enter a new name, an unused symbol and a positive initial supply. Choose only artwork you can share. Token metadata is public within this installation.
2. Add a logo, banner, description and HTTPS links. Use a separate disposable project. Review a 1% creator fee before signing. Verify that the issued units belong to A and the native OTH issuance stays unchanged.
3. Initialize a local market and use profile B to buy with 1 OTH. The creator receives 0.01 OTH for this buy. Check both balances and the receipt. A direct token transfer has no creator fee. Record a discrepancy using only disposable data.

For a separate test, issue another token with tiered fees. Review the pre-swap rate, ceiling and net output. With holder routing, establish a snapshot at the next ten-block boundary and maintain balances until the following boundary. Verify the OTH distribution and retained rounding remainder against [the payment rules](../ledger/token-design.md).

## Check permissions and public records

1. In [Token controls](http://127.0.0.1:19748/tokens/controls), have A approve a small allowance for B. Use B to transfer part of it, then verify the remainder and revoke it from A. Confirm that the original approval left both balances unchanged.
2. Lock a small amount of a disposable token and release it with a new signature after maturity. Verify supply is unchanged. Only test a burn with units you intend to destroy permanently. The new supply should fall by the exact amount burned.
3. In [Media studio](http://127.0.0.1:19748/media), post a harmless test message and tag B. Open it from either profile and check the digest. Anyone with access to the ledger can read it.
4. Create a portable proof with a small sample file. Export the JSON to B and verify it on the same site and network using the original file. A different file must fail. Publishing a post and signing a proof are separate actions.
5. Review and sign a [wallet challenge](http://127.0.0.1:19748/security/sign-in), check the local session, then sign out. Repeat the exercise and lock the wallet instead. Verify the session ends in both cases.

## Optional savings and checkpoint exercise

1. In [Protected savings](http://127.0.0.1:19748/security/safe), create an encrypted key with a distinct password and save it separately. Lock 1 test OTH after verifying the file. Confirm that the wallet's liquid balance decreases by 1 OTH.
2. Reopen the vault. Sign a withdrawal to the second wallet with the additional key and authorize the account payment. Verify the recipient and remaining balance. Losing the additional key or password can strand the locked OTH.
3. Run the [checkpoint rotation drill](http://127.0.0.1:19748/security/agility), export its public record and verify it while the tip remains unchanged. The drill uses disposable identities and leaves both balances untouched.

## Record feedback locally

Open [Community lab](http://127.0.0.1:19748/community). Register a test alias and add a synthetic issue. Use another alias to triage it, request a retest, then mark it resolved or return it for further review. Aliases are unverified. A local record cannot send an external report, authorize a payment or award a bounty. See [the community guide](../release-tools/COMMUNITY.md) for proposal revisions and report exports.

Copy this form for each issue. Use a disposable transaction ID only when the receiving reviewer can access the same test history. Crop screenshots tightly. Keep possible security issues out of general feedback and follow [private reporting](SECURITY.md).

```text
Build and OS / browser version
Step and expected result
Observed result and exact visible error
Reproduced on a fresh test wallet? yes / no / untested
Impact on the user
Redacted screenshot or local receipt reference
Suggested wording or interaction
```
