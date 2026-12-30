# Development roadmap

## Acceptance criteria for the next network rehearsal

1. Measure four and seven validators with mixed senders and two outages. Record all failed attempts and separate signing, transport, confirmation and full replay time.
2. Complete 48-hour trials and record evidence at the final wall time. Repeat on independent machines with independent key owners and different network providers.
3. Run a permanent founder-host outage, live catch-up and independently pinned restore. Verify the balances, certificate history and new votes.
4. Inventory remaining compatibility APIs. Preserve historical datasets separately. Require state and signature equivalence fixtures before migrating any legacy data.
5. Verify publisher signatures and recovery on physical devices. Obtain independent protocol, wallet, custody and economic reviews with remediation retests.
6. Review the public genesis, upgrade authority, governance and incident response. No local readiness result grants launch authority.

[Build guide](docs/BUILD-40.md) · [Operator procedures](docs/OPERATORS-40.md) · [Storage recovery](docs/JOURNAL-40.md) · [Release decision](release/MAINNET.md)
