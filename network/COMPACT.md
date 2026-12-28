# Compact block reads and failover

Orethium 0.10 includes two read paths. The verified Explorer reconstructs state from genesis, while the light SDK checks a single historical block. Both require an independently obtained genesis hash and a four-member suite 04 committee. There are no credentials, signing requests, retries of writes or account mutations on either path.

## Check one confirmed payment

Choose the fixed genesis hash from an independent installation record. Keep it separate from any untrusted API response. This command checks height 1 against the read-only replica first and retries the full node if needed.

```powershell
$pin = Read-Host 'Trusted genesis hash'
node tools/light10.mjs $pin 1 http://127.0.0.1:19749 http://127.0.0.1:19748
```

Check the network and transaction ID and compare verified transaction data with your order. Apps can read a block directly and inspect the complete transaction.

```js
import { certifiedBlock } from './sdk/light10.mjs';

const result = await certifiedBlock({
  origins: ['http://127.0.0.1:19749', 'http://127.0.0.1:19748'],
  pin: process.env.OTH_GENESIS,
  height: 1
});
const tx = result.block.txs.find(t => t.id === process.env.OTH_RECEIPT_ID);
if (!tx) throw Error('Receipt absent from this block');
console.log(result.block.hash, tx.from, tx.action);
```

Pass an additional trusted `expectedHash` or `previousHash` for a pinned block or predecessor, when available. The result includes `frame` and `committeeData` for an offline check using `verifyArchive({pin,height,committeeData,frame})`. Save the bytes as a binary buffer and the public committee metadata as JSON. Always supply the genesis pin independently.

The light check reconstructs the pinned genesis, verifies three or four distinct hybrid votes over the certified block hash, recomputes the block commitment and authenticates each transaction's hybrid signature and installation binding. Height zero must be exactly the pinned genesis. Each new source restarts the certificate check. A previously voted block can remain available during a later network outage.

**Scope.** This verifies historical inclusion assuming an honest quorum of the pinned static committee. It retrieves the complete requested block. No sub-block Merkle path exists in the current consensus format. The light checker does not independently replay state, balances, controller changes, nonce history or issuance. It makes no claim about the latest tip or data withheld by all sources. For accounting, use the [fully replayed reader](../services/reader.mjs) and the [deposit journal](../exchange/README.md).

## Configure a separate verifying reader

Use distinct trusted local endpoints which expose the same installation, such as a full node and a separate [operator reader](PRIVATE-HOSTS.md). This example starts a third reader on port 19751. Only list backup services that are actually available and have independent upstreams. Avoid cycles between readers.

```powershell
$env:OTH_GENESIS = Read-Host 'Trusted genesis hash'
$env:OTH_UPSTREAM = 'http://127.0.0.1:19748'
$env:OTH_READ_FALLBACKS = 'http://127.0.0.1:19750'
$env:OTH_READER_PORT = '19751'
node services/reader.mjs
```

One primary and up to four comma-separated backup origins are accepted on explicit IPv4 loopback ports. Every source must expose the current compact read protocol. The basic preview uses a single local upstream by default. The separate operator reader still enforces its preconfigured validator and operator plan.

The reader polls sources together, discards disconnected or stale reports, then tries the highest advertised height first. Equal heights favor configuration order. It prefetches at most four blocks per batch. Replay remains strictly ordered. Each block must pass quorum, signature, execution, state commitment and supply checks before the range becomes visible. Each failed range is discarded and another source is tried. If all fail, the previously verified snapshot stays available with `connected=false`. Poll `GET /api/status` for `sourceCount` and zero-based `sourceIndex`. A disconnected reader has a null index. Multiple readers on the same computer still share an administrative trust boundary.

## Wire format

`GET /api/compact/{height}` returns `application/vnd.orethium.block-v1` on the full node and read-only Explorer. Use an unsigned decimal height without leading zeros. Responses are bounded at 4 MiB. The full decoded JSON representation must also fit within 4 MiB. The existing suite 04 transaction-array cap remains 3 MiB.

| Segment | Encoding |
| --- | --- |
| Magic | Four ASCII bytes OCB1 |
| Metadata length | Four bytes unsigned big-endian |
| Metadata | UTF-8 JSON in the encoder's exact property order |
| Transaction bytes | Each transaction's public key when first seen, then its complete signature |
| Vote bytes | One complete signature per vote in recorded order |

Metadata mirrors the original block. A positive length replaces each base64 public key or signature and specifies its raw byte count. A negative key value refers to an earlier distinct public key in the same frame. The first unique key is referenced as -1. Every signature remains present. Metadata and lengths must be exact. Reject forward references, duplicate raw public keys, malformed bytes, truncated data and trailing data.

The codec restores the original block before verification and preserves transaction signing and consensus. OCB1 covers the historical read path. The [separate OCP1 transport](MESH.md) in 0.11 uses the same transaction encoding for live validator proposals. Measure savings against JSON on the same record. The CLI prints both sizes for a historical read.

Run `node --test sdk/light10.test.mjs test/integration08.test.mjs network/tests/operator-reader.test.mjs` for tamper, archive, failover, replay and offline coverage.
