# Independent operator onboarding

**Current exercise** — Reproduce the four-peer network on your own machine. Every fresh run directory has its own validator identities and genesis. This release has no remote join endpoint. Never expose the local API or peer ports.

Use [standalone servers](../network/SERVERS.md) for separately generated encrypted identities, a signed public configuration and direct fixed-port connections. The earlier [operator exercise](../network/OPERATORS.md) uses one initializer and a shared discovery folder. The steps below cover the web preview, which manages the four workers automatically.

The website launched with `node server.mjs` and the standalone validators use **suite 04**. Each voter and peer must supply both ML-DSA-65 and SLH-DSA-SHA2-192f signatures. Three distinct voters certify a block. The website treasury uses suite 04. All signed transactions require suite 04 or suite 03 (ML-DSA-65 plus SLH-DSA-SHA2-128s), subject to the account’s policy. Use `start({hybridValidators:4})` for the same setup when embedding. Library calls that omit the option still create single-signature test fixtures. Keep every installation in a separate directory and browser origin.

## Prepare a dedicated environment

Use a trusted OS account, current browser, Node.js 24.21+ with ML-DSA-65, SLH-DSA-SHA2-192f, SLH-DSA-SHA2-128s, TLS 1.3 hybrid group `X25519MLKEM768` and built-in SQLite support. Allow child processes and local TCP sockets. Reserve private writable storage for four growing journals and backups. Hardware minima for sustained traffic remain unmeasured.

On Windows, open PowerShell in the project folder. Use an unused directory and port for a fresh drill. If port 19748 hosts the preview, choose an unused port in both PowerShell windows.

```powershell
node -p "process.version + ' / OpenSSL ' + process.versions.openssl"
$env:OTH_DATA = Join-Path $env:LOCALAPPDATA 'Orethium\Lab-060'
$env:OTH_PORT = '19748'
node server.mjs
```

In a second PowerShell window in the same project, record the first trusted block-zero hash privately. Retrieving the initial pin from a local installation assumes that installation was trustworthy. A third-party operator would need a separately authenticated pin.

```powershell
$url = 'http://127.0.0.1:19748'
$pin = (Invoke-RestMethod "$url/api/block/0").hash
$pin
node tools/monitor.mjs $url --once
node tools/verify.mjs $url $pin
```

## Qualify the installation

1. Confirm four peers at the same height, six reciprocal links, one next leader and a connected quorum. Record the installation ID and genesis pin separately.
2. Use the [community exercise](COMMUNITY-TEST.md) on port 19748. Replay again with the saved pin.
3. Stop the server with Ctrl+C. After all workers exit, make an encrypted backup of the **complete** data directory. Restart with the same environment. Confirm the prior payment, original genesis pin and a successful replay.
4. Run `node network/mesh-check.mjs` for a separate disposable fault drill. Review [mesh behavior](../network/MESH.md) and [monitoring](MONITORING.md). For development tests, run `npm ci` followed by `npm test`.

The supervised node stores AES-256-GCM protected keys in `faucet.oth` and `network/validator-N.oth`. Keep `vault.oth` and the entire stopped directory together. A new Windows vault uses the current user profile unless a passphrase was selected during setup. Outside Windows set `OTH_KEY_PASSWORD` with at least 16 characters before first launch. Use the original passphrase or Windows profile on restart. A lost profile or passphrase can make backups unusable. Preserve earlier installations separately. Never share it, run a second signer from a backup or reset a vote lock to resume service. Browser wallet backups and passwords require separate custody.

## Requirements before independent peers can join

An operator pilot needs separately administered machines and keys, approved network exposure, authenticated enrollment, independently distributed genesis and release hashes, remote peer discovery or pinned endpoints, and tested peer removal. Each operator should rehearse catch-up, incident escalation, signer fencing and recovery without access to any other operator's keys. Record storage growth, bandwidth, latency and downtime before publishing sizing guidance.
