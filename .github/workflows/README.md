# Orethium Devnet checks

[Local verification](local.yml) checks the Node.js dependency lock, prepared lint assets, types, regression tests, validator continuity and source integrity on a Windows runner. It uses read-only repository permissions. It neither signs binaries nor promotes a public network.

For local reproduction, use Node.js 24.21.0, npm, JDK 17 or later and PowerShell 7.4 or newer. From the repository root run the following in a disposable checkout.

```sh
npm ci --ignore-scripts
npm run lint:prepare
npm run lint:verify
npm run typecheck
node tools/portfolio-check.mjs
npm test
npm run continuity
npm run release:check
npm run review:source
```

The local readiness check deliberately keeps public launch disabled. See the [contribution guide](../../CONTRIBUTING.md) and [security policy](../../SECURITY.md).

## Code scanning

[CodeQL](codeql.yml) scans pushes and pull requests targeting main, runs every Wednesday at 03:23 UTC and supports manual runs from Actions. The seven jobs report independently to GitHub code scanning. When setting up a fork, use GitHub's advanced setup for this workflow. Default setup blocks uploads from a custom CodeQL workflow.

The Windows job traces both builds in [desktop/build.ps1](../../desktop/build.ps1). That script checks the fixed WebView2 package digest and the Microsoft signatures. The macOS job builds the two iOS simulator targets on Intel without a signing identity. Update the runner label and simulator architecture together when migrating to Apple silicon.

All jobs upload findings and wait for processing. JavaScript and TypeScript skip only the optional database archive upload. In the repository security dashboard, check that each language reports the expected commit. A missing configuration or a failed build leaves coverage incomplete even when no alerts are displayed.

## Build 38 Linux verification

The linux-tests job compiles the locked Rust CLI on Ubuntu, exercises disposable four and seven validator networks, checks selective rejoin and retention, and runs performance gate self-tests. It never starts a public network.

After publishing a candidate, dispatch release-verify.yml at the matching tag with the independently recorded signed catalog SHA-256 as the catalog input. The job rebuilds a verifier from source, checks all 17 public files and the pinned Linux executable, then runs the packaged executable on fresh local networks. A successful pull request check alone cannot demonstrate the downloadable Linux kit works.

Run `python3 tools/performance-gate.py --help` to compare pinned releases on one quiet host. The measured gate runs separately from hosted CI to avoid treating shared runner contention as a performance result. Keep the JSON output and include regressions and timeouts in the report.

## Cross-host snapshot replay

A Linux runner produces an isolated test history. A separate Windows job verifies the public snapshot against independently transported job outputs. The workflow does not upload operator keys or private journals. The Ubuntu local verification job also exercises upgrades and archive failover. See [operator compatibility](../../docs/COMPATIBILITY-38.md).
