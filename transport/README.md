# Orethium local transport · v0.7.0

Two loopback protocols use Node.js TLS 1.3. The CLI website and standalone validators require both ML-DSA-65 and SLH-DSA-SHA2-192f identity proofs. The isolated demonstration and the default test mesh use ML-DSA-65. The [validator mesh](../network/MESH.md) runs with the application. The [payment demonstration](demo.mjs) creates two temporary peers and an in-memory test ledger.

| Property | Active validator links | Isolated payment test |
| --- | --- | --- |
| Implementation | [mesh.mjs](mesh.mjs) | [demo.mjs](demo.mjs) and [receiver.mjs](receiver.mjs) |
| Application protocol | `oth-validator-mesh/1` | `oth-pq-probe/1` |
| Identities | Four dual-signature identities pinned at genesis | Fresh sender and receiver keys exchanged over local IPC |
| Lifetime | Up to six persistent, bidirectional connections | One connection for one signed test payment |
| Payload | Forwarded transactions, proposals, votes, certificates, history and lock queries | Signed destination, transfer and receipt |
| Frame limits | 64 KiB authentication frame, 8 MiB peer request or response | 64 KiB per message |

The separate [standalone server mode](../network/SERVERS.md) provisions ML-KEM-768 bootstrap secrets during enrollment. See [optional QKD key delivery](QKD.md) for the mutually authenticated KME client and one-time traffic keys. The supervised network uses its existing per-pair secrets.

## Start and check

Use Node.js 24.21+ with built-in SQLite and support for ML-DSA-65, SLH-DSA-SHA2-192f, SLH-DSA-SHA2-128s, `X25519MLKEM768` and `TLS_CHACHA20_POLY1305_SHA256`. The reference setup used Node.js 24.21.0 and OpenSSL 3.5.8. Run commands from the project root.

```sh
node -p "process.version + ' / OpenSSL ' + process.versions.openssl"
node --test network/tests/mesh-transport.test.mjs transport/transport.test.mjs
node transport/demo.mjs
node network/mesh-check.mjs
```

The checks use temporary peers. See [local startup](../LOCAL-NETWORK.md) to run the application. If the TLS configuration is unavailable or the selected parameters differ, check the runtime build. There is no classical-only fallback.

## How a validator link opens

1. On startup the local supervisor generates a fresh 32-byte random pre-shared key for each validator pair. It distributes pair secrets, allowed IDs and ephemeral loopback ports through child-process IPC.
2. The lower-numbered validator opens a TCP connection to its peer on `127.0.0.1`. [Shared TLS settings](session.mjs) restrict the protocol version, hybrid group and cipher. Both peers check the loopback addresses, TLS version, cipher and application protocol. The client checks authorization and the negotiated group.
3. Each validator signs the mesh protocol name, genesis hash, TLS exporter binding and ordered sender and receiver IDs with each of its enrolled signing keys. The other validator verifies the proof against the committee before accepting application requests.
4. Length-prefixed JSON requests and responses flow in both directions. A forwarding peer can receive a vote request on the same connection. The implementation limits each direction to 32 pending or active requests. A 30-second pending request timeout closes the link.
5. A returning validator reconnects and verifies missing certificates and ledger transitions. See [the network guide](../network/README.md) for quorum, restart and recovery rules.

The mesh transport tests cover simultaneous large messages across TLS fragments, removing an allowed peer and rejecting a mismatched signing identity even with the correct pair secret.

## What the payment demonstration proves

The sender and receiver create ephemeral peer identities and a one-use shared key. Their ML-DSA proofs bind the protocol, channel, ordered public-key fingerprints, stage and payload. The receiver signs its destination before the sender transmits an independently wallet-signed transfer of one test OTH. The sender replays the result and checks the signed transaction ID and state commitment.

This fixture uses `createGenesis` in memory. It has no development committee, installation-bound action or validator certificate. The receiver exits after one exchange. The demonstration never connects to the preview or accesses its wallets. The tests check fresh identities, altered envelopes, channel and stage mismatches, fragmentation and size limits.

## Trust boundary

OpenSSL handles key exchange and authenticated encryption. Pre-shared keys authenticate the TLS handshake. Channel-bound application signatures bind enrolled identities to that channel. The bootstrap process and host are trusted. This experimental framing has no public peer discovery, certificate authority or independent security review. The browser uses loopback HTTP. The validator TLS layer does not protect browser requests or private keys on disk.

## References

- [Node.js TLS and exporter APIs](https://nodejs.org/api/tls.html)
- [OpenSSL supported group configuration](https://docs.openssl.org/3.5/man3/SSL_CTX_set1_curves/)
- [RFC 9266 TLS exporter channel binding](https://www.rfc-editor.org/rfc/rfc9266.html#section-2)
- [Node.js cryptographic keys and signatures](https://nodejs.org/api/crypto.html)
