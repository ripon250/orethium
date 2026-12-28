# Orethium · Local release notes

## Current development network

Use a new installation for `OTH/EMISSION/3`. Its [reward schedule](GENESIS.md) contains 25 two-year eras of 105,192 slots. The first slot opens immediately at block 1. Each block can include at most one mining claim. The full node documents 54 API paths including two [local mining endpoints](../INTEGRATION.md).

The web wallet and [Windows miner](../desktop/README.md) support foreground CPU or WebGPU mining with automatic signed claims after **Start**. [Pair a device](../LOCAL-NETWORK.md#pair-a-test-device) for wallet-assisted claims, or return a public job manually. Pool operators can authorize [automatic settlement](../pool/README.md#automatic-settlement) in a dedicated terminal. Mining and settlement remain opt-in.

## New in 0.10.0

See the [fourteen-area release map](../FEATURES-10.md). Open Network Pulse at /suite. Update all readers and validators together before using the new ledger actions. Hybrid authorization is mandatory on the preview.

**Workspace preview** · [Open preview on port 19748](http://127.0.0.1:19748/). The standalone package uses the same default. Keep older installations and wallet backups separate.

**Local web client and validator experiments. Public testnet closed. Mainnet disabled.** The browser extension, standalone wallet, Android debug build and iOS source use the offline wallet. See [wallet scope](../wallets/README.md) for setup and limitations.

## Added in 0.9.0

Run [Start-Preview.cmd](../Start-Preview.cmd) on Windows to start the [three services](../README.md#start-the-local-preview). [Operations](http://127.0.0.1:19748/operations) compares the full node and reader. A [pool dashboard](../pool/README.md) shows accepted shares and finalized payout references. No mining starts automatically.

The [private operator mode](../network/PRIVATE-HOSTS.md) and standalone operator reader can run separately from the preview. The [SQLite deposit journal](../exchange/README.md) saves certified payment legs and a per-block checkpoint atomically. The [developer hub](http://127.0.0.1:19748/developers) includes setup, API and signing guides.

Keep historical preview installations with their matching software. The new domain requires new node and pool directories. Windows builds bundle the updated web client. External launch approvals remain outstanding.

## Before first launch

Run `node server.mjs` from the project root with Node.js 24.21+ and the [required crypto support](../LOCAL-NETWORK.md). Open the URL printed by the server, normally [http://127.0.0.1:19748](http://127.0.0.1:19748). On Windows a new node defaults to CurrentUser DPAPI. A private `OTH_KEY_PASSWORD` of 16 or more characters selects scrypt at first launch and is required outside Windows. Preserve the original profile or passphrase.

Fresh data goes to `../../work/orethium-run-v12` under the workspace layout or `data-local-v12` for a standalone install. Check any `OTH_DATA` override. Keep older keys, data and backups untouched. This release does not perform an in-place migration. Follow [local operations](../LOCAL-NETWORK.md) for backup and restart.

## What changed in 0.8.0

- The [wallet](../wallets/README.md) adds 12 and 24 word recovery, local encrypted backups, explicit hybrid signing seed import and export, and balance snapshots for offline use. The web client shows finalized OTH and token changes. The [Android portfolio viewer](../companion/README.md) is a separate, read-only application.
- The [Windows x64 apps](../desktop/README.md) open the wallet and mining console in separate profiles. The [pool](../pool/README.md) supports operator enrollment, optional authenticated TLS, checked tickets, shares, reviewable claims and proportional payments.
- The [new RPC and SDK guide](../INTEGRATION.md) covers the independent reader, asset directory, portfolios, certified transfer indexing, signed withdrawals and market quotes. Existing external wallets and exchanges must implement their own integrations.
- The [responsive check](../evidence/layout08.json) covers five widths. The original homepage hero is preserved including its v0.7 label. See [the updated review](../REVIEW.md) before use.

## Ledger and application features

- **Explorer and compact layout.** The [explorer](http://127.0.0.1:19748/explorer) separates recent issues, popularity, blocks, transactions, accounts and a local watchlist. Filter and export tables, inspect balances and locks, then follow receipts back to signed activity. The layout uses lighter type and responsive controls. Addresses retain their exact mixed case.
- **Token controls.** A holder can [set or revoke a spending cap](http://127.0.0.1:19748/tokens/controls), transfer under an allowance, lock units until a deadline or permanently burn liquid units. Spending checks the latest allowance revision. Releasing a matured lock requires a new signature. Burns reduce the created token’s supply, leaving OTH issuance unchanged. See [asset rules](../ledger/ASSET-RULES.md).
- **Public records.** [Media studio](http://127.0.0.1:19748/media) accepts a text post, an image up to 384 KiB or a short video up to 1.5 MiB. Review the public storage warning, remove personal metadata and check any address tag. Tagged posts are visible to everyone with the ledger. Open the post to verify its digest and download the original. The compact feed omits binary content.
- **Portable proofs.** Choose **Sign proof** to sign a statement and an optional file commitment, then export JSON without broadcasting a transaction. Verify against the same origin and network with the original file if one was included. A proof discloses the statement and public key. It cannot authorize a payment or sign-in.
- **Wallet sign-in.** Confirm the site and network on the [sign-in screen](http://127.0.0.1:19748/security/sign-in). A one-use, two-minute challenge produces an identity-only session for up to ten minutes. Check the session or revoke it by signing out or locking the wallet. This feature uses a separate signing purpose from portable proofs.
- **Integration.** Consult the [API reference](../API.md) and [local OpenAPI document](http://127.0.0.1:19748/api/openapi.json) for catalog queries, receipt lookup, publication reads, sign-in and request limits. Review the [feature comparison](../COMPARISON.md) and [source review](../REVIEW.md) for scope and limitations.

## Network and compatibility

The website launched with `node server.mjs` and the standalone validators use **suite 04**. Each voter and peer must supply both ML-DSA-65 and SLH-DSA-SHA2-192f signatures. Three distinct voters certify a block. The website treasury uses suite 04. All signed transactions require suite 04 or suite 03 (ML-DSA-65 plus SLH-DSA-SHA2-128s), subject to the account’s policy. Use `start({hybridValidators:4})` for the same setup when embedding. Library calls that omit the option still create single-signature test fixtures. Keep every installation in a separate directory and browser origin.

- **Issuance.** The [genesis allocation](GENESIS.md) issues 200 million OTH. The remaining 800 million require signed work claims. Each eligible proof initially earns up to 3,802.570652 OTH. The maximum decreases as successive eras halve the budget weight. Unclaimed funds carry forward until the scheduled cutoff.
- **Wallets.** New [browser wallets](http://127.0.0.1:19748/wallet) default to suite 04. The network also accepts eligible suite 03 transactions. Earlier single-key backups cannot authorize payments here. [Protected savings](http://127.0.0.1:19748/security/safe) requires a separate encrypted signing file in addition to account authorization. Preserve this file and password independently. The browser checks its remembered history on reload. The [checkpoint drill](http://127.0.0.1:19748/security/agility) rehearses key replacement with disposable identities.
- **Markets.** Sign a logo, banner, description and links for a new token. Choose a fixed or tiered trading fee and pay the creator, a charity address, split recipients or qualifying holders. [Token rules](../ledger/token-design.md) cover signed rate caps, permanent liquidity and ten-block holder settlement. Ordinary transfers stay free of creator charges.
- **Payment tools.** A [multiTransfer](../ledger/README.md#one-signed-payout-list) authorizes up to 2,048 distinct recipients in one atomic transaction. Try [batch payments](http://127.0.0.1:19748/payments/batch) or [timed escrow](http://127.0.0.1:19748/payments/escrow). An expired unclaimed balance needs a refund action.
- **Integration tests.** The optional [standalone key delivery client](../transport/QKD.md) uses mutual TLS with a pinned KME and requires fresh keys for new links. Tests use a software simulator. The [confidential job interfaces](../runtime/CONFIDENTIAL.md) have no active encryption or proof provider.
- **Server operation.** Four [standalone validators](../network/SERVERS.md) can generate separate encrypted keys and collectively approve fixed endpoints with public files. [Server tests](http://127.0.0.1:19748/operations) launches a temporary network on request, interrupts its next proposer, checks a three-vote commit, reconnects the server and replays the ledger.
- **Throughput.** The [performance report](../PERFORMANCE.md) documents historical 0.6.0 runs, including [short trials](../evidence/performance.json) and [individual HTTP transfers](../evidence/servers.json). A payout list counts once toward transaction throughput, with recipient credits reported separately. Use `npm run benchmark` to measure the current checkout on your hardware.
- **Web client.** [Mining](http://127.0.0.1:19748/mining) offers continuous foreground mining, a private pairing for device work and a public offline job that requires manual return. [Community lab](http://127.0.0.1:19748/community) records local tester aliases, findings and grant or upgrade proposals.
- **Release review.** [Readiness](http://127.0.0.1:19748/operations/release) shows the saved rehearsal and public blockers. The [release CLI](../release-tools/README.md) verifies selected source and artifact hashes, genesis inputs and synthetic advisory ballots.

## How to assess the build

Run these commands from a development checkout with Node.js 24.21 or later, Google Chrome and the locked dependencies installed through `npm ci`. The four browser checks create disposable networks. The final command performs the local source and specification checks described in [the review guide](../REVIEW.md).

```sh
npm run test:explorer
npm run test:assets
npm run test:media
npm run test:identity
npm run review
```

With the preview running, use `npm run test:polish` to check compact headers, search and help at five [desktop Chrome viewport widths](../evidence/polish.json). Set `OTH_PORT` if you changed the default.

Review the [explorer](../evidence/explorer.json), [token controls](../evidence/assets.json), [media and proofs](../evidence/media-ui.json) and [sign-in](../evidence/identity.json) results. Browser viewport tests leave physical phone behavior unverified. The offline clients and [phone miner](../miners/README.md) have separate Android emulator evidence. iOS requires Xcode and a supported device.

Use the [implementation checklist](CHECKLIST.md), [evidence index](README.md), [community walkthrough](COMMUNITY-TEST.md) and [release decision](MAINNET.md). The validators still share a physical machine and a fixed committee. Hardware and browser tests cover only the environments recorded in each report. No public faucet, independent audit, public wallet distribution, funded bounty or external endorsement is claimed.
