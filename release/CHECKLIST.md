# Orethium v0.10.0 · Review checklist

Open the [v0.10.0 roadmap](http://127.0.0.1:19748/roadmap). The workspace preview and standalone package both use port 19748 by default. Keep earlier network directories separate.

The 80 rows follow [the site’s roadmap data](../web/phases.js). The table links use the standalone package default. A destination can be an application, a technical guide, an inactive proposal or a release decision. A working page provides no external authorization or assurance of production readiness.

## How to read the evidence

- [Suite 04 performance](../evidence/performance.json) separates signed transactions from individual recipient credits. The [standalone HTTP exercise](../evidence/servers.json) uses a separate installation. Both are local exercises on one computer. Each suite 04 vote requires both signatures. [Mesh recovery](../evidence/mesh.json) and the [operator drill](../evidence/operators.json) cover different process arrangements.
- [Ledger scenarios](../evidence/economics.json), [browser checks](../evidence/browser.json), [wallet flows](../evidence/upgrade.json) and [client verification](../evidence/wallets.json) have distinct fixtures. Check each report's date and scope.
- Review [Node tests](../evidence/tests.txt), [Rust interoperability](../evidence/rust-interop.txt), [developer help checks](../evidence/guides.json) and [readiness evidence](../evidence/readiness.json) before drawing release conclusions. Public launch remains disabled.

## 1. Blockchain foundation

A payment starts in a wallet and ends in a block signed by at least three local peers.

| # | Open on the local network | Current scope |
| ---: | --- | --- |
| 1 | [Technical specification](http://127.0.0.1:19748/developers/architecture) | Local implementation |
| 2 | [Cryptocurrency protocol](http://127.0.0.1:19748/developers/signatures) | Local implementation |
| 3 | [Genesis block](http://127.0.0.1:19748/explorer/block/0) | Local implementation |
| 4 | [Native coin](http://127.0.0.1:19748/learn) | Local implementation |
| 5 | [Address format](http://127.0.0.1:19748/developers/addresses) | Local implementation |
| 6 | [Post-quantum key generation](http://127.0.0.1:19748/wallet) | Local implementation |
| 7 | [Transaction signing and verification](http://127.0.0.1:19748/developers/transactions) | Local implementation |
| 8 | [Blockchain database](http://127.0.0.1:19748/developers/snapshots) | Local implementation |
| 9 | [Peer-to-peer networking](http://127.0.0.1:19748/network) | Local implementation |
| 10 | [Consensus engine](http://127.0.0.1:19748/developers/peers) | Local implementation |
| 11 | [Four-validator local network](http://127.0.0.1:19748/network) | Local implementation |
| 12 | [Test coin faucet](http://127.0.0.1:19748/faucet) | Local implementation |
| 13 | [Wallet](http://127.0.0.1:19748/wallet) | Local implementation |
| 14 | [Blockchain explorer](http://127.0.0.1:19748/explorer) | Local implementation |

## 2. Security and smart wallets

Separate payment approvals, replace a key and delegate narrowly scoped access.

| # | Open on the local network | Current scope |
| ---: | --- | --- |
| 15 | [Post-quantum validator authorization](http://127.0.0.1:19748/developers/peers) | Local implementation |
| 16 | [Encrypted wallet storage](http://127.0.0.1:19748/wallet) | Local implementation |
| 17 | [Account recovery](http://127.0.0.1:19748/security) | Local implementation |
| 18 | [Multisignature](http://127.0.0.1:19748/multisig) | Local implementation |
| 19 | [Spending limits](http://127.0.0.1:19748/security) | Local implementation |
| 20 | [Key rotation](http://127.0.0.1:19748/keys) | Local implementation |
| 21 | [Temporary permissions](http://127.0.0.1:19748/agents) | Local implementation |
| 22 | [Transaction simulation](http://127.0.0.1:19748/developers/transactions) | Local implementation |
| 23 | [Fee sponsorship](http://127.0.0.1:19748/sponsors) | Local implementation |
| 24 | [Wallet security dashboard](http://127.0.0.1:19748/security) | Local implementation |

## 3. Smart contracts and developers

Build against a local node and verify exactly which bytecode was deployed.

| # | Open on the local network | Current scope |
| ---: | --- | --- |
| 25 | [WebAssembly virtual machine](http://127.0.0.1:19748/contracts) | Local implementation |
| 26 | [Native token standard](http://127.0.0.1:19748/tokens) | Local implementation |
| 27 | [NFT standard](http://127.0.0.1:19748/tokens/collectibles) | Local implementation |
| 28 | [Rust SDK](http://127.0.0.1:19748/developers/rust) | Local implementation |
| 29 | [JavaScript and TypeScript SDK](http://127.0.0.1:19748/developers/sdk) | Local implementation |
| 30 | [Deployment tools](http://127.0.0.1:19748/developers/wasm-deploy) | Local implementation |
| 31 | [Contract verification](http://127.0.0.1:19748/contracts) | Local implementation |
| 32 | [Developer documentation](http://127.0.0.1:19748/developers) | Local implementation |
| 33 | [Local contract tests](http://127.0.0.1:19748/developers/program-check) | Local implementation |
| 34 | [RPC and WebSocket APIs](http://127.0.0.1:19748/developers/events) | Local implementation |

## 4. Performance and decentralization

Stake affects the order of block proposals. Membership remains limited to four enrolled identities on one host.

| # | Open on the local network | Current scope |
| ---: | --- | --- |
| 35 | [Parallel execution](http://127.0.0.1:19748/lab) | Local implementation |
| 36 | [Performance optimization](http://127.0.0.1:19748/operations/speed) | Local implementation |
| 37 | [Validator staking](http://127.0.0.1:19748/staking) | Local implementation |
| 38 | [Delegation](http://127.0.0.1:19748/staking) | Local implementation |
| 39 | [Validator rotation](http://127.0.0.1:19748/network) | Proposers |
| 40 | [Slashing rules](http://127.0.0.1:19748/network) | Local implementation |
| 41 | [Network synchronization](http://127.0.0.1:19748/developers/peers) | Local implementation |
| 42 | [Snapshot support](http://127.0.0.1:19748/developers/snapshots) | Local implementation |
| 43 | [Multi-server benchmark](http://127.0.0.1:19748/operations) | 4 on 1 host |
| 44 | [Network failure and recovery testing](http://127.0.0.1:19748/operations) | Local implementation |

## 5. Applications and wallets

Test the products locally. Device distribution and store publication are separate release decisions.

| # | Open on the local network | Current scope |
| ---: | --- | --- |
| 45 | [Official website](http://127.0.0.1:19748/) | Local implementation |
| 46 | [Advanced blockchain explorer](http://127.0.0.1:19748/explorer) | Local implementation |
| 47 | [Browser extension wallet](http://127.0.0.1:19748/handoff) | Unpacked |
| 48 | [Android wallet](http://127.0.0.1:19748/developers/wallet-clients) | Debug APK |
| 49 | [iOS wallet](http://127.0.0.1:19748/developers/wallet-clients) | Source only |
| 50 | [Validator dashboard](http://127.0.0.1:19748/network) | Local implementation |
| 51 | [Staking dashboard](http://127.0.0.1:19748/staking) | Local implementation |
| 52 | [Token creation platform](http://127.0.0.1:19748/tokens) | Local implementation |
| 53 | [Meme coin launchpad](http://127.0.0.1:19748/launchpad) | Local implementation |
| 54 | [Payment gateway](http://127.0.0.1:19748/payments) | Local implementation |
| 55 | [Merchant dashboard](http://127.0.0.1:19748/merchant) | Local implementation |
| 56 | [Decentralized exchange](http://127.0.0.1:19748/swap) | Local pool |
| 57 | [Developer portal](http://127.0.0.1:19748/developers) | Local implementation |

## 6. Public testnet

This machine runs an isolated rehearsal. No validator ports are published and no public faucet is active.

| # | Open on the local network | Current scope |
| ---: | --- | --- |
| 58 | [Public validator participation](http://127.0.0.1:19748/network) | Closed |
| 59 | [Community testing](http://127.0.0.1:19748/community) | Local intake |
| 60 | [Independent infrastructure operators](http://127.0.0.1:19748/developers/servers) | Local servers |
| 61 | [Public test coins](http://127.0.0.1:19748/faucet) | Local only |
| 62 | [Security reviews](http://127.0.0.1:19748/developers/release) | Internal checks |
| 63 | [Economic simulations](http://127.0.0.1:19748/developers/economics) | Local model |
| 64 | [Bug bounty program](http://127.0.0.1:19748/community) | Unfunded |
| 65 | [Performance reports](http://127.0.0.1:19748/lab) | Single host |
| 66 | [Independent security audits](http://127.0.0.1:19748/developers/release) | External |
| 67 | [Mainnet readiness](http://127.0.0.1:19748/operations/release) | No-go |

## 7. Mainnet

Production launch is blocked pending independent operational, economic and security evidence.

| # | Open on the local network | Current scope |
| ---: | --- | --- |
| 68 | [Final tokenomics](http://127.0.0.1:19748/developers/economics) | Proposal |
| 69 | [Final genesis allocation](http://127.0.0.1:19748/learn) | Devnet only |
| 70 | [Audited software releases](http://127.0.0.1:19748/operations/release) | External |
| 71 | [Independent validators](http://127.0.0.1:19748/operations) | Local only |
| 72 | [Mainnet activation](http://127.0.0.1:19748/developers/release) | Disabled |
| 73 | [Public wallet distribution](http://127.0.0.1:19748/handoff) | Unpublished |
| 74 | [Ecosystem grants](http://127.0.0.1:19748/community) | Drafts |
| 75 | [Long-term governance](http://127.0.0.1:19748/governance) | Advisory |
| 76 | [Continuous monitoring and maintenance](http://127.0.0.1:19748/network) | Local monitor |

## 8. External coordination

Local preparation only. Orethium is independent and does not claim Solana Kit compatibility, endorsement or grant eligibility.

| # | Open on the local network | Current scope |
| ---: | --- | --- |
| 77 | [Share evidence with Kit maintainers](http://127.0.0.1:19748/developers/release) | Unsent |
| 78 | [Publish a versioned GitHub release](http://127.0.0.1:19748/developers/release) | Local archive |
| 79 | [Independent wallet developer feedback](http://127.0.0.1:19748/developers/release) | Review brief |
| 80 | [Solana Foundation grant application](http://127.0.0.1:19748/developers/release) | Unsubmitted |

## Supplementary work rewards

Open [Mining](http://127.0.0.1:19748/mining) to authorize repeated CPU or WebGPU mining and hybrid claims, pair a device or export a public job for manual return. Genesis issues 200 million OTH for the treasury, staking reserve and self-bonds. Certified mining claims can issue up to 800 million additional OTH. The schedule lasts exactly 50 UTC calendar years. Each of its 25 eras has 105,192 slots lasting about ten minutes. The initial maximum is 3,802.570652 OTH per valid proof. Three enrolled validators still certify each block. Inspect [the simulation](../evidence/emission.json).

See [the exercise](COMMUNITY-TEST.md), [the supply reference](GENESIS.md) and [the WebGPU test](../evidence/gpu.json). The shader test uses a fixed synthetic challenge. The [offline miner test](../evidence/phone.json) checks job import and the solution in a browser. The separate [web client rehearsal](../evidence/field.json) checks signed claims and a payment from mining proceeds on a disposable ledger. Physical phone behavior, operating costs and public network throughput remain unverified.

## Token creator review

Open [Tokens](http://127.0.0.1:19748/tokens) to check signed artwork, description, HTTPS social links and creator fees. Follow [the two-wallet exercise](COMMUNITY-TEST.md#optional-token-exercise) to compare creator receipts with direct transfers. The token supply and OTH issuance are separate. Check [tier ceilings and fee destinations](../ledger/token-design.md), including holder snapshots, charity recipients and split accounting.

A [multi-recipient payment](../ledger/README.md#one-signed-payout-list) covers 1–2,048 recipients under one signed transaction. Review the combined amount and every destination. Check every credited wallet after finality.

## Additional 0.7.0 checks

- [Inspect an asset](http://127.0.0.1:19748/explorer/tokens) and compare liquid units, locks and pool reserves with the unburned supply. Use the [two-wallet exercise](COMMUNITY-TEST.md#check-permissions-and-public-records) to test approvals and revocation.
- [Publish a harmless fixture](http://127.0.0.1:19748/media) and verify the downloaded bytes. Create a separate proof without submitting another transaction. Verification should reject a mismatched attachment.
- [Sign in](http://127.0.0.1:19748/security/sign-in), check the wallet session and confirm that signing out revokes it. Read the [test boundaries](../REVIEW.md) before interpreting local results.

## Additional security exercises

- [Protected savings](http://127.0.0.1:19748/security/safe) and the [rotation drill](http://127.0.0.1:19748/security/agility) use separate signing keys. The rotation drill does not change live validator membership.
- [KME key delivery](../transport/QKD.md) runs against a software simulator on the same machine. Physical quantum hardware remains untested.
- [Confidential execution interfaces](../runtime/CONFIDENTIAL.md) expose a bounded local job queue with no bundled engine or prover. Transactions and balances remain visible.
