# Mainnet readiness decision · Build 40 · v0.11.0

**Decision — Hold mainnet and public testnet. Continue isolated local testing.**

The four-seat and seven-seat local exercises share a host, administration and data custody. Single-seat rejoin and cryptographic evidence checks cannot prove independent control. A single machine failure can stop every validator. The local release demonstrates a useful rehearsal environment. Public operation requires separate evidence of independent control, reliability and external review.

| Gate | Evidence required to reconsider | Proposed owner |
| --- | --- | --- |
| Independent operation | Distinct operators controlling their own keys, authenticated enrollment and removal, host-loss drills and repeatable remote recovery | Network lead |
| Consensus and execution | Published protocol and failure assumptions, independent review, long-running partition and recovery tests, consistent replay across implementations | Protocol lead |
| Custody and security | Independent audits with retest results, protected signer storage, secure upgrade and rollback procedures, private reporting and incident exercises | Security lead |
| Performance | Multi-host latency distributions, sustained load, storage growth and behavior under congestion and degraded links | Operations lead |
| Wallet and clients | Independent wallet reviews, accessibility checks, backup recovery and device-specific release validation | Client lead |
| Economics and authority | Approved genesis commitments, custody controls, distribution, reward exhaustion scenarios, governance and applicable legal review | Release council |

The [key delivery exercise](../transport/QKD.md) uses a simulated KME on one computer. The [confidential job interfaces](../runtime/CONFIDENTIAL.md) have no configured encryption engine or proof provider. Deployment would also require reviewed hardware, key lifecycle procedures, independent protocol assessment and sustained multi-host performance evidence for dual-signature payments. [Current tests](../evidence/performance.json) use one computer.

## Reproduce the local decision

Follow the [native readiness procedure](../docs/BUILD-40.md#native-source-and-evidence-review) for the Rust release. The [compatibility dashboard](http://127.0.0.1:19748/operations/release) requires a separately started Node environment. Run these commands in the project root. [The release toolkit](../release-tools/README.md) documents the selected source files and rehearsal fixtures.

```sh
node release-tools/cli.mjs rehearse
node release-tools/cli.mjs gate
node release-tools/cli.mjs gate --public
```

The first command runs a fresh disposable exercise. The local gate checks the [saved summary](../evidence/readiness.json) and current source digest. It can reject stale evidence after a source edit. Add `--save` to a successful rehearsal only when intending to replace the saved report. With a readable report, the public gate deliberately returns exit 2 and `publicLaunch: false`. Reviewers and ballots in the exercise are synthetic. A successful local gate does not authorize deployment or funding.

## How to reopen the decision

1. Assign named reviewers and define acceptance thresholds before any external pilot. Record the build digest and scope for each test.
2. Review unresolved findings with owners and dates. Require explicit evidence for every closure. Keep local benchmarks separate from remote observations.
3. Decide on a limited independent pilot first. Document stop conditions, communication channels and recovery authority. Require a separate mainnet decision after the pilot.

**Decision log template** — Date, release hash, network, participants, evidence links, failed gates, unresolved risks, dissent, decision, authorization and next review trigger. No launch date has been approved.
