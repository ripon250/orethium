# Orethium 0.8.0 · Local release rehearsal

This kit exercises release review, advisory votes and failure recovery on one machine. It has no deployment or payment command. The validators run real local code. The reviewers, grant, bounty tickets and upgrade are synthetic exercises. The rehearsal uses suite 04 for validator identities, peer proofs, block votes, the treasury transfer and advisory approvals. Each signature envelope requires both ML-DSA-65 and SLH-DSA-SHA2-192f.

Run the commands from the project root with Node.js 24.21 or newer in the 24.x series. Use a build with ML-DSA-65, both SLH-DSA-SHA2-192f and SLH-DSA-SHA2-128s, and X25519MLKEM768 support. The kit uses Node built-ins and the checked-in local protocol modules. It never contacts a preview server.

## Rehearse a release

```sh
node --test release-tools/release.test.mjs
node release-tools/cli.mjs rehearse
node release-tools/cli.mjs rehearse --save
node release-tools/cli.mjs gate
node release-tools/cli.mjs gate --public
```

The first rehearsal prints JSON. The second replaces [the local evidence snapshot](../evidence/readiness.json) only after every check passes. Each exercise uses fresh disposable keys. A failed run leaves any previous snapshot in place, so check the process exit status and capture time before citing a run.

| Command | Expected result |
| --- | --- |
| `rehearse` | Exit 0, two certificates verified, one test transfer preserved and zero grant or bounty payments |
| `gate` | Exit 0 if the saved summary, fixture and current source digest agree |
| `gate path/to/report.json` | Check a specific summary with the same rules |
| `gate --public` | Exit 2 for a readable summary, with `publicLaunch` always false |
| Invalid input or failed local check | Exit 1 with the failed check or error |

A passing local check covers the supplied summary and current files. The JSON summary is unsigned. For fresh evidence, run the exercise yourself. Independent audit, multi-host operation, public genesis and funding decisions all remain open. This tool cannot clear those blockers.

## Check recovery

The release rehearsal starts four validator processes in a new temporary directory. A fresh random password protects the test vault. Each validator uses its own encrypted key file. The password stays in memory for the restart. All peer connections use loopback. The fixture has its own treasury, network ID and validator journals. The default parent is the OS temporary directory. Set `OTH_TEST_TMP` to an existing local directory to choose another parent.

1. Verify that all four validators can reach one another. Validate the starting balances and enrolled public keys.
2. Stop validator 4 and commit a signed transfer of 1 test OTH with three votes.
3. Stop validator 3. Confirm that an attempted block fails for lack of quorum and the tip stays unchanged.
4. Resume validator 3, commit another block, then resume validator 4. Check that validator 4 retrieves both missing blocks.
5. Close all four workers and the vault. Reopen the vault, the four sealed identities and their journals. Check the public keys, tip, state and peer links. Replay both certificates from genesis. Verify the 12 component signatures in six votes and check the exact signed transfer, nonce and supply.
6. Verify two advisory ballots, confirm that they leave the ledger unchanged, then close the workers and remove the disposable directory.

This exercise uses controlled process stops. Power loss, disk damage, network-wide failures and geographically independent operators require separate trials. See the [archived 0.6.0 suite 04 measurements](../evidence/performance.json) and [standalone server exercise](../evidence/servers.json) for other local test conditions.

## Check sources and distributed files

```sh
node release-tools/cli.mjs manifest candidate.json
node release-tools/cli.mjs verify candidate.json
node release-tools/cli.mjs artifacts ../Orethium-0.8.0-SHA256.txt
```

The source manifest covers selected protocol, runtime, network, transport, SDK, gateway, browser, performance and release-tool files. See [the allowlist](checks.mjs). Each record has a relative path, byte count and SHA-256 digest. Records are sorted by path before hashing their canonical JSON envelope. Verification enumerates the local allowlist in reverse and compares every field. The reproducibility flag covers repeatable hashing of the selected bytes. It says nothing about rebuilding the whole distribution, APK, or platform binaries. Line-ending changes affect the raw-byte digest.

After changing an input, run `node release-tools/cli.mjs rehearse --save`, then `node tools/report.mjs` to refresh the browser report, then `node release-tools/cli.mjs gate`. The generated files under `evidence/` and `web/results.js` consume the digest and are excluded from its inputs.

Use `artifacts` with a checksum listing and its sibling files. Each line contains a SHA-256 digest, two spaces and a flat `Orethium-` filename. The verifier streams each listed file, rejects directory components, duplicate names, links and mismatches, and never opens archives or runs executables. Only listed artifacts are checked. Compare the checksum list itself against a trusted copy before relying on it. The source manifest and distribution checksum list serve different purposes.

## Check a genesis export

```sh
node release-tools/cli.mjs genesis
node release-tools/cli.mjs genesis committee.json
node release-tools/cli.mjs genesis standalone-committee.json
```

With no path, the tool creates a disposable identity set. Supply a complete height-zero state, a saved public `GET /api/committee` response from the web node or the generation-zero `GET /committee` response from a standalone validator. The last format includes the suite number and a configuration pin. Older responses without a generation field still work. Use the original roster after a committee rotation. The checker validates the pin format only. Use the [standalone installation ceremony](../network/SERVERS.md) to authenticate the complete configuration. Keep private wallets, operator keys and link secrets out of the input.

Every validator must present a distinct suite 04 public key with no shared component. The alternate `{treasury, publicKeys, network, hash}` manifest format follows the same policy. Older ML-only operator fixtures and suite 03 committees fail this release check. A treasury address alone cannot attest the treasury key type. The recovery drill checks a signed suite 04 treasury transfer.

The tool rebuilds the canonical state from the ordered public keys and treasury address, compares the supplied data, checks the ledger accounting and reports both the network ID and genesis block hash. Compare both identifiers with independently recorded values for the intended installation. The allocation check requires 149,960,000 OTH in the local treasury, 50,000,000 OTH in the staking reserve and four bonds of 10,000 OTH each. These allocations total 200,000,000 OTH issued at genesis. Another 800,000,000 OTH are reserved for proof-based issuance. The [50-year reward schedule](../release/GENESIS.md) enforces a cap of 1,000,000,000 OTH with six decimal places. Rehearse it with `node tools/emission-simulation.mjs`.

## Exercise advisory governance

```sh
node release-tools/cli.mjs ballot ballot.json
node release-tools/cli.mjs check-ballot ballot.json
```

The exporter creates a fresh four-member suite 04 panel in memory. It writes the public roster, context, proposals and signatures to a new JSON file. The exporter refuses to overwrite an existing file. Private signing keys stay in process memory. Each approval binds the reviewer ID and proposal to the domain `OTH/LOCAL-RELEASE-REHEARSAL/2` followed by a zero byte. Each proposal includes the release version, signature suite, network, source digest, ordered roster digest, opening height and exclusive expiry.

The sample opens at height 2 and expires at height 12. Four reviewers approve a simulated upgrade scheduled for height 22. Three approve a sample 250 OTH grant for a test milestone. Each ballot needs at least three distinct reviewers. Both component signatures must verify for every submitted approval. The example verifies 14 component signatures in seven approvals. The exercise limits grants to whole amounts from 1 to 1,000 OTH. The 250 OTH amount is a proposal only. Zero OTH leaves the ledger through either ballot. Rechecking a packet has no side effects.

`check-ballot` verifies internal consistency at height 2 and compares the current source digest. The packet supplies its own panel and network, so it cannot establish an external authority. When building a test harness, pass an independently retained `{network, roster, height, manifestSHA256}` context to `verifyBallot(packet, context)` from [checks.mjs](checks.mjs). This separates the expected identities and height from the submitted ballot.

## Replay a review queue

```sh
node release-tools/cli.mjs review
node release-tools/cli.mjs review my-review-events.json
```

The default [event file](review.json) contains synthetic test records. Its digest fields refer to sample strings. One critical fixture passes retesting and one low-severity ticket awaits retesting. These records indicate test coverage only. They make no claim about actual vulnerabilities, completed audits or bounty awards.

To exercise another queue, copy the event file to a new location. Supply a JSON array in event order. Every event needs an `id` such as `R-5`, a lowercase actor label in `by` and one `op`.

| Operation | Additional field | State change |
| --- | --- | --- |
| `open` | `severity` set to critical, high, medium or low | New report |
| `triage` | None | Accept a report from another actor |
| `fix` | `patch` with a new 64-character lowercase SHA-256 hex digest | Move an accepted report to retest |
| `fail` | `test` with a new retest digest | Require another patch |
| `pass` | `test` with a new retest digest | Resolve the report |

The reporter, triager, contributors and retesters must have distinct role labels within each ticket. The checker validates ordering, label separation and digest syntax. It cannot authenticate people or validate the underlying evidence files. Reports can contain sensitive information. Keep the underlying material private and separate from this exercise. The queue tracks unresolved work and always reports zero bounty payments.

The bundled gate checks the bundled fixture only. For a separate queue, inspect `criticalOpen`, `highOpen` and `backlog` directly. A successful replay means the event sequence is valid even if tickets remain open.
