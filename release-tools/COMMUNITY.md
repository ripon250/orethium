# Community review desk

Open **Community** on the local node. The desk starts empty. It records work supplied by the operator in SQLite, grouped by network ID. It does not import the release rehearsal fixtures. Entries survive restarts with the same data directory and network.

The log assumes a trusted single host. Every alias is a label. Anyone with access to the node can read the log and use any alias. A different alias can document a second review, but does not establish the identity or independence of the reviewer. Store only non-sensitive summaries. Keep key material, personal information and private vulnerability evidence elsewhere.

## Record a test

1. In **Testers**, add one alias for the author and another for review. Choose a testing focus. No account or invitation is created.
2. In **Findings**, select the author. Record a reproducible issue, its impact and the initial severity.
3. Open **Record review**. Select another alias, choose the next step and enter the reasoning. Severity and bounty screening can change with a review. A candidate is a label for follow-up. No budget is reserved and no bounty can be paid.
4. Move a triaged finding to **Retest**. Mark a successful check **Resolved** or return a failed check to **Triaged**. Declined findings require an ineligible bounty status. Both declined and resolved findings can be reopened.

## Draft a proposal

- **Grants** require a milestone, rationale and a whole test amount from 1 to 1,000 OTH.
- **Upgrades** require a three-part version, positive target block height, rationale and rollback plan. The height is a planning field and can be historical.
- A second alias moves a draft into review. The reviewer can recommend, decline or request changes. Editing a draft after a change request starts a new draft and retains the prior text in the exported history.

A recommendation has no authority over the ledger. The desk cannot transfer funds, execute an upgrade, issue governance votes or sign a release.

## Keep a local report

**Export JSON** downloads the entire loaded revision across all tabs, including prior draft text and review notes. Click **Refresh** before exporting to include any revisions saved from another tab. Copy unsaved review notes before refreshing. Protect the resulting file like the source log. This export is unsigned and has no automatic import or publishing action.

## API and verification

`GET /api/community` returns `network`, `revision`, `scope`, `testers`, `findings`, `grants` and `upgrades`. The server enforces its usual local origin and token checks for `POST /api/community`. Send the last observed network and revision with each mutation. The service checks these values inside a write transaction and rejects stale writes. Success returns the updated board. A record's `moves` array lists the permitted next review states.

| Operation | Additional fields |
| --- | --- |
| `tester` | `alias`, `focus` from wallet, network, contracts, apps or review |
| `finding` | `testerId`, `title`, `details`, `severity` from low, medium, high or critical |
| `grant` | `testerId`, `title`, `details`, `amountOTH`, `milestone` |
| `upgrade` | `testerId`, `title`, `details`, `version`, `height`, `rollback` |
| `review` | `id`, `reviewerId`, `status`, `note`. Findings also require `severity` and `bounty` from pending, candidate or ineligible |
| `revise` | `id` and the full proposed grant or upgrade fields except `testerId` |

Each network supports up to 80 tester aliases, 200 records in each other category and 40 updates per record. Run `node --test test/community.test.mjs` for disposable persistence, isolation, stale-write and workflow tests.
