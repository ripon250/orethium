# Monitoring and recovery runbook

**Scope** — One local node installation. Run these commands from the project root in a second PowerShell window. Set the port to the one used by your server.

```powershell
$url = 'http://127.0.0.1:19748'
node tools/monitor.mjs $url --once
node tools/monitor.mjs $url --interval 5
```

The continuous command prints one JSON object every five seconds. Stop it with Ctrl+C. A single poll exits 0 when healthy and 1 for a failed health check. The monitor reads the homepage and status. It cannot prove the reported ledger is valid.

| Signal | Interpretation and action |
| --- | --- |
| `healthy` | Four peers at tip, six links, expected supply, hybrid transport, hybrid validator votes, leader and connected quorum. Record the baseline |
| `degraded` | Check the web page, offline IDs and peer heights. Restore the missing worker through Network, allow catch-up and recheck |
| `critical` | Pause submissions. Check quorum, leader, hybrid transport, hybrid validator suite and supply. Preserve the run before making changes |
| `unavailable` | Check the configured port, local process, startup errors and API response. Keep the service bound to loopback |
| Unexpected installation change | Stop signing. Verify the data directory, trusted genesis pin and release identity before resuming |

Four live processes can split into two disconnected pairs. Check `connectedQuorum` as well as the count. An unchanged height can be normal when no blocks are requested. If a submitted transfer stalls, check for its receipt before retrying.

## Run the isolated server drill

[Server tests](http://127.0.0.1:19748/operations) launches the [standalone server check](../network/server-check.mjs) after confirmation. It uses new credentials and journals and can temporarily consume significant CPU and memory. The preview ledger stays separate. Save the resulting report before restarting the preview.

- `GET /api/drill` returns `running`, `started` and `last`. The last completed result is held in memory. Check `last.passed` and the capture time before using it.
- `POST /api/drill` accepts exactly `{"confirm":"local-servers"}` with the website's local write token and JSON content type. The endpoint permits one active drill and a 30-second interval between starts. Poll the read endpoint for the final result.
- A failed drill does not update [the packaged evidence](../evidence/servers.json). Run `node network/server-check.mjs` directly for diagnostics. Review the stopped leader, replacement, three votes during the outage, fetched block and matching tips.

## Verify and rehearse recovery

Use a previously saved trusted genesis hash. Use new paths for each drill. The snapshot contains public history and can reveal transaction details. Keep it private.

```powershell
$pin = Read-Host 'Previously recorded genesis hash'
node tools/verify.mjs $url $pin
node tools/snapshot.mjs export .\drill.json $pin $url
node tools/snapshot.mjs verify .\drill.json $pin
node tools/snapshot.mjs restore .\drill.json $pin .\drill.sqlite
```

Check each result before continuing. Restore builds a read-only history replica. It cannot recover signing keys, vote locks, local merchant data or a browser wallet.

On verification failure, stop the installation, secure a complete offline copy and escalate to the release owner. Never edit journals or run duplicate signers. For recovery, fence all previous processes, use a known-good complete backup and confirm no newer votes could have been signed. If uncertain, keep those keys offline. Resume only after pinned replay, peer convergence and a successful test payment.

Record time, build, network ID, height and tip, peer states, incident owner, actions, recovery time and remaining risks. Redact sensitive data before distributing an incident summary.
