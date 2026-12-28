# Optional KME integration for standalone validators

The [QKD client](qkd.mjs) uses the key delivery API in [ETSI GS QKD 014 V1.1.1, sections 5 and 6](https://www.etsi.org/deliver/etsi_gs/QKD/001_099/014/01.01.01_60/gs_QKD014v010101p.pdf). Each standalone validator acts as a secure application entity (SAE) and talks to its authorized key management entity (KME). The local test uses a **software KME simulator**. It exercises API compatibility and the connection protocol only. There is no physical quantum link or hardware qualification in this build.

## Try it locally

From the project root run `node --test transport/qkd.test.mjs`. The [test](qkd.test.mjs) uses PowerShell 7.4+ (`pwsh`, .NET 8+) to generate temporary test certificates. It starts a loopback KME with mutual TLS, checks the client and launches four isolated suite 04 validators. Six links consume six paired secrets. The exercise restarts a validator, verifies that KME outage and inconsistent keys prevent it from linking, restores service and checks a suite 04 payment and a suite 03 return payment after three new keys. It verifies the signed transactions and both four-vote certificates independently. The test never needs a provider account.

The website's supervised mesh and the standard server benchmark run without this integration.

## Configure an authorized installation

Complete steps 1–4 of [v0.7.0 standalone enrollment](../network/SERVERS.md) with fresh suite 04 identities. Each connection requires ML-DSA-65 and SLH-DSA-SHA2-192f signatures from both validators. This applies even when KME delivery succeeds. Before step 5, place the following private configuration in **each** installed validator directory. Obtain credentials, SAE assignments and the KME pin through a separately authenticated provisioning process. Use a distinct SAE certificate per validator.

| File | Required content |
| --- | --- |
| `qkd-ca.pem` | Trust chain for this validator's KME |
| `qkd-cert.pem` | Local client certificate and any needed intermediate certificates |
| `qkd-key.pem` | Matching private key in PEM format. It is outside the node vault and must be protected separately with strict OS file permissions |
| `qkd.json` | One distinct SAE ID per committee seat in order, plus this server's KME leaf certificate fingerprint |

The example covers four seats. For the [seven-seat pilot](../network/COMMITTEE.md), supply seven distinct SAE IDs. Startup rejects a roster whose length differs from the signed plan. Replace the illustrative values below. The fingerprint is SHA-256 over the DER certificate, encoded as 64 hex characters without separators. All validators must agree on the order of SAE IDs. The KME must authenticate each client certificate and authorize the corresponding SAE and peer relationships.

```json
{
  "saes": ["sae-1", "sae-2", "sae-3", "sae-4"],
  "kmeSHA256": "<replace with the 64-character verified fingerprint>"
}
```

Use the following syntax for each server, substituting its private directory and a KME HTTPS origin you control. The example port is illustrative. Paths, query strings, credentials and fragments are disallowed.

```sh
node network/server.mjs serve "<private-validator-directory>" --qkd-endpoint https://127.0.0.1:29400
```

Once `qkd.json` or `qkd-consumed.sqlite` exists, starting that home without the flag fails. Check `GET /status` on the local validator API for `qkd.required`, successful key deliveries and receipts (`delivered`, `received`), `failures` and actual links. Counts restart with the process and count key requests, so always verify the link count independently.

## How a link opens

1. The enrolled pair opens an authenticated control connection with the ordinary ML-KEM-768 bootstrap secret, a fresh salt, hybrid TLS 1.3 and suite 04 dual-signature peer proofs. This channel cannot carry ledger RPC.
2. The initiator checks the partner and pool with `GET /api/v1/keys/{slave_SAE_ID}/status`. It then requests one 256-bit secret with `POST /api/v1/keys/{slave_SAE_ID}/enc_keys` and `{"number":1,"size":256}`. Only the UUID crosses the peer control link.
3. The receiving validator submits `{"key_IDs":[{"key_ID":"<uuid>"}]}` to its own KME at `POST /api/v1/keys/{master_SAE_ID}/dec_keys`. Each response must supply exactly one UUID and a canonical Base64 encoding of 32 bytes. Calls require TLS 1.3 mutual authentication, a valid hostname, configured CA and matching leaf pin. Redirects are refused. Each call is limited to three seconds and 16 KiB of JSON.
4. Both sides use HKDF-SHA256 to combine the bootstrap secret and the KME secret. The derivation binds the TLS exporter, genesis, both validator IDs, key ID and a one-use ticket valid for five seconds. The [mesh](mesh.mjs) opens a **second TLS 1.3 connection** with this new pre-shared key, X25519MLKEM768, ChaCha20-Poly1305 and independent channel-bound suite 04 dual-signature proofs. Only this link carries validator messages.
5. Reconnecting requires a fresh secret. Each server records digests of consumed UUIDs and key bytes in SQLite before use. Repeated UUIDs or repeated material fail even after restart. Keep this database private and current. Do not delete or roll it back when restoring a server.

## Limits and recovery

On a failure, verify the endpoint, peer roster, client certificates, KME pin, clock and available key pool. Coordinate pin replacement before certificate renewal. The link stays down on failed key delivery, inconsistent secrets, certificate errors or a mode mismatch. Existing healthy connections can continue. Three connected voters can still finalize blocks. Keys refresh on reconnect, with no periodic refresh inside a long-running session.

Operators must trust the KME, credential storage, host and endpoint software. The test certificates use conventional authentication. No claims are made about photon delivery, source entropy, distance, physical isolation, resistance to a compromised operator or complete memory erasure. Review KME access controls, key exhaustion, replay database retention, failover and certificate rotation independently before considering any deployment.
