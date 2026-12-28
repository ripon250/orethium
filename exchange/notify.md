# Signed merchant notifications

This optional Node.js integration connects the [certified deposit journal](README.md) to a merchant process on the same computer. Only explicit inbound payments from outside the configured custody addresses are eligible. The sample receiver records deliveries in SQLite. It cannot authorize withdrawals, mark an invoice paid or trigger fulfillment. The site launcher does not open a notification port.

## Setup

Use a merchant [journal policy](README.md) with an independently checked network, genesis hash, recipient address, approved assets and confirmation count. Create the journal before connecting the relay. Run applications from the project root with Node.js 24.21 or newer. Keep the source and inbox files separate and private.

Provision **two dedicated suite 04 key pairs** using protected storage. Exchange the public bundles independently and pin them on the opposite side. Use unfunded service identities separate from the merchant account, validator signers, pool and faucet. The interface requires each side's local signing object and a remote base64 public bundle. Signing objects must be supplied in memory by the caller. Do not include secrets in source code, command lines, event records or logs.

The following fragments illustrate separate local processes. The receiving address, network and symbol list must match on both sides. The sending process needs write access to the journal. Only one process should scan that journal at a time.

### Merchant process

```js
import {openMerchantInbox, listenMerchant} from './exchange/notify.mjs';
const inbox = openMerchantInbox({
  file:'./private/merchant-inbox.sqlite', network, recipient, symbols:['OTH'],
  local:receiverKey, remote:senderPublicKey
});
const listener = await listenMerchant(inbox, {port:19856});
const rows = inbox.history({after:0,limit:25});
// Upon shutdown
// await listener.close();
// inbox.close();
```

### Relay process

```js
import {Orethium} from './sdk/index.mjs';
import {openIndex} from './exchange/index.mjs';
import {merchantRelay} from './exchange/notify.mjs';

const reader = new Orethium('http://127.0.0.1:19749');
const index = openIndex('./private/deposits.sqlite', journalPolicy);
const relay = merchantRelay({
  index,reader,port:19856,network,recipient,symbols:['OTH'],
  local:senderKey,remote:receiverPublicKey
});
const stop = new AbortController();
process.once('SIGINT',()=>stop.abort());
try {
  await relay.run({
    signal:stop.signal, interval:3000,
    onError:()=>console.warn('Delivery paused. Check the reader, policy and merchant service.')
  });
} finally { index.close(); }
```

For a single pass, call `await relay.flush()`. It syncs up to 32 new blocks, loads up to 50 journal entries, verifies the saved prefix against the reader on nonempty pages, and returns `accepted, duplicates, skipped, after, more`. Overlapping calls fail. Continuous operation retries failed passes with bounded backoff, keeping the failed leg pending. Cancellation stops after any in-flight pass completes.

## Delivery and reconciliation

- The only endpoint is POST `http://127.0.0.1:PORT/oth/events`. The transport is unencrypted IPv4 loopback. There are no redirects, external URLs or browser credentials. The listener rejects browser-origin requests, oversized bodies, noncanonical JSON and incorrect host headers. A local system administrator remains trusted.
- The channel binds both public keys, format, network, recipient and sorted asset list. Each delivery covers the full payment leg, a fresh 32-byte nonce and a one-minute timestamp window. The reply signs a different purpose, the event ID, nonce, channel, delivery digest and whether a new row was stored. Both signatures on each side must verify.
- A stable event ID combines network, transaction ID and recipient index. Retries can produce different signed requests for the same delivery. A unique SQLite constraint coalesces duplicates. A conflicting payload with the same ID is rejected. If a receipt is lost, a verified retry can acknowledge the stored record.
- History reads and duplicate acknowledgements check the stored event against its original signed delivery, including both signatures. A mismatch stops the read or acknowledgement. Reconcile against the certified deposit journal before continuing. The arrival time and page sequence are local metadata. A valid signature alone cannot establish that every row is present.
- The outbound scan position is in memory. On restart the relay replays the journal from entry zero. Keep the merchant inbox intact across restarts. Each inbox row has a local `seq` for pagination. Use the stable event ID for downstream reconciliation, including across a rebuild.
- The relay verifies the saved prefix in full whenever it sends new rows. This favors local verification over high-volume performance. Merchant signatures authenticate the relay and receipt. Before fulfillment, independently reconcile amount, destination, asset, confirmation policy and invoice reference, including duplicate orders, against approved records. Avoid rendering memos as HTML.
- An operator changing the network, address, symbols or either public key must create a new inbox and reconcile existing records. Never reset the merchant ledger as a substitute for this process.

Run `node --test exchange/notify.test.mjs` for a disposable signed payment, confirmation window, independent reader, authenticated local receipt, lost acknowledgements, restart, duplicate handling, custody filtering and rejection checks.
