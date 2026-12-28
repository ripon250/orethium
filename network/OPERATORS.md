# Independent local operator processes · Legacy v0.3.0 exercise

This older ML-only fixture uses a shared initializer. Follow the [current standalone enrollment](SERVERS.md) to test independent suite 04 identities, two signatures per vote and a public approval ceremony. Keep the two exercises in separate directories.

**Optional single-host exercise.** Run four separate command shells. Each shell owns exactly one [validator worker](mesh-validator.mjs), private directory and journal. They have no common runtime supervisor. Each validator discovers its peers through local port advertisements and exchanges proposals, votes, certificates and missed blocks over [the same authenticated TLS protocol](../transport/README.md) used by the web preview.

One trusted initializer provisions all keys and link secrets. The shells share a host, filesystem, clock and operating-system trust boundary. This exercise demonstrates separate process lifecycles. Independent organizations, remote hosts and production key custody remain outside its scope. All endpoints use IPv4 loopback. No HTTP service is launched.

## Run the automated drill

From the project root with Node.js 24.21.0 or a compatible build supporting the [required algorithms](../transport/README.md), run the following command.

```sh
node network/operator-check.mjs
```

The [test client](operator-check.mjs) creates a temporary network and launches four shells. It communicates through their standard input and output. It submits signed payments and checks certified blocks without collecting individual votes. It abruptly terminates the shell responsible for the next proposal, confirms its child exits, submits another payment with three operators, restarts the missing operator and checks catch-up. The final empty block restores four votes. It replays the complete history, verifies certificates and reconciles balances and supply before closing the processes and removing its temporary directory.

The [recorded run](../evidence/operators.json) contains the vote counts, recovery result and verified tip. Each run creates fresh identities and a new ledger. The test accepts `OTH_TEST_TMP` for an existing private scratch directory.

## Start a separate network manually

Use a new private directory outside the application source, default network and browser data. On Windows, run this **once** from the project folder in PowerShell. Initialization refuses an existing path.

```powershell
node network/operator.mjs init "$env:LOCALAPPDATA\Orethium-Operators-030"
```

Save the reported genesis hash and installation ID privately. Open four PowerShell windows in the project directory and run one command per window. Keep each window open.

```powershell
node network/operator.mjs run "$env:LOCALAPPDATA\Orethium-Operators-030" 1
node network/operator.mjs run "$env:LOCALAPPDATA\Orethium-Operators-030" 2
node network/operator.mjs run "$env:LOCALAPPDATA\Orethium-Operators-030" 3
node network/operator.mjs run "$env:LOCALAPPDATA\Orethium-Operators-030" 4
```

The initial `ready` message indicates a listening worker. Allow a few seconds for discovery. Enter one line at a time. Each response is a JSON object.

| Command | Result |
| --- | --- |
| `status` | Local height, tip hash, live links, process ID, next proposer, pending lock and counters |
| `sync` | Refresh endpoint discovery and request verified catch-up immediately |
| `block` or `block 0` | Read the latest full block or a specific committed height |
| `checkpoint` | Submit an empty block through the elected proposer |
| `submit` followed by a space and a one-line JSON array | Forward 1–64 signed transactions containing this installation's `action.network` |
| `resume` | Ask the proposer to complete a consistent pending proposal |
| `quit` | Close this operator and worker. The other shells keep running |

For a manual outage drill, wait for three links per operator and matching hashes. Enter `checkpoint` once. Find `nextLeader` in the new status, enter `quit` in that operator's window, then submit another checkpoint from a remaining shell. Restart the closed operator using the same run command. Verify that `traffic.pulled` increased and all four heights and hashes match. Close each operator with `quit`.

## Recovery and custody

- `manifest.json` holds public enrollment and genesis information. `ports/` holds replaceable public ID, network and loopback port announcements. The lower-numbered peer initiates each connection. Operators periodically refresh missing connections and pull certified history.
- `operator-N/` contains that operator's **unencrypted** signing key, pair secrets in `links.json`, a SQLite journal and an ownership lock. `treasury.json` is a separate unencrypted development wallet. Operators need no access to its private key for normal operation. Protect all these files. Do not share the directory.
- Wait for convergence before submitting, and submit one batch at a time. Two reachable voters cannot commit. Check block history and nonces after a timeout before retrying. A consistent pending proposal can be resumed. Conflicting locks require review. Never delete a journal or run a second signer from a backup.
- Stop every process before taking an encrypted backup. Keep this directory separate from the default [application mesh](MESH.md). The two launch modes have different provisioning layouts and separate genesis identities.
