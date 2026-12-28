# External wallet and Kit review pack

**Draft requests · Unsent · No integration or endorsement claimed**

Orethium has its own transaction bytes, ML-DSA-65 and SLH-DSA-SHA2-192f or SLH-DSA-SHA2-128s signature formats, address syntax and installation identifier. No Solana RPC compatibility, Kit adapter or third-party wallet support is established by this release.

Distinguish the v0.7.0 [web wallet](http://127.0.0.1:19748/wallet) from the v0.6.0 [offline clients](../wallets/README.md). New wallets default to suite 04. Verify both signatures on each transfer. Check a compatible suite 03 restore separately and ensure a legacy single-key payment cannot finalize here. Use [Handoff](http://127.0.0.1:19748/handoff) to move a signed transfer back for review and submission. Note the exact build, browser, device and origin tested. Neither an Android package inspection nor iOS source establishes successful on-device signing.

## Draft for an independent wallet team

> Would you review our local first-payment flow with two disposable addresses? We want to know whether an unfamiliar chain is clearly identified before signing, whether the confirmation shows the exact recipient, amount and authority granted, and whether the backup restores the same account. Please flag any point where a user might confuse a test payment with real funds. A redacted observation and your browser version are enough. Please keep keys and backups private.

Use the [community test](COMMUNITY-TEST.md). Capture one row per finding using the following criteria.

| Review surface | Acceptance question |
| --- | --- |
| Identity | Can the user distinguish the active installation, account and destination? |
| Signing | Are amount, sponsor terms and any persistent permissions understandable before approval? |
| Cancellation | Does declining leave balances and permissions unchanged? |
| Recovery | Does a fresh profile restore the same case-sensitive address and history? |
| Accessibility | Can keyboard users inspect the full recipient, cancel and read confirmation? |

## Draft for Solana Kit maintainers

> We are exploring a separate, optional developer example for reviewing unfamiliar signing requests. Would a standalone TypeScript fixture set for network separation, clear signing and rejection behavior be useful to Kit users? Which interface boundaries and test conventions should we study before preparing a proposal? We have no Kit integration today and would appreciate feedback on whether this belongs outside the project.

## Review materials to prepare

1. Identify the reviewed version, exact archive digest and local test instructions. Include [SDK types](../sdk/index.d.mts), [client implementation](../sdk/index.mjs) and [signature handling](../ledger/signatures.mjs).
2. Describe one successful payment and one cancelled approval. Use synthetic addresses, public transaction data and cropped screenshots. Include the relevant test names and environment from [the evidence index](README.md).
3. Record reviewer role, date, finding, severity, expected behavior, owner and retest result. Obtain permission separately before attribution or distribution. Keep unanswered questions marked pending.
