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
