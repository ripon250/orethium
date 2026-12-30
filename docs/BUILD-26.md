# Orethium 0.11.0 · Build 26

Experimental local Devnet. Work with disposable test assets only. The Rust executable serves the full website, the local JSON interfaces and the four or seven independent validator processes. Browser screens and extensions ship compiled TypeScript. The source tree also includes a Node.js compatibility server, SDK, test harnesses, platform clients and release tooling.

## Start the Windows x64 kit

Check the catalog against a trusted SHA-256 pin and check the executable against the digest in network/release-pin.mjs. Use PowerShell 7.4 or newer. In a source checkout place the verified Windows executable in rust/target/release first. From the extracted kit run the following command once.

```powershell
./Start-Rust.ps1 -Initialize -EnableLocalFaucet -EnableMarketArchive
```

Open http://127.0.0.1:20026/ and save the printed genesis pin independently. The launcher reserves ports 24900 through 24916. Use a separate directory and non-overlapping port ranges for each network. Stop with Ctrl+C. On subsequent starts use the same arguments without -Initialize. Protect the private directory under LocalAppData/Orethium/private-devnet-26. Windows binds the encrypted launcher secret to the current profile. The private validator data, DPAPI file, recovery phrases and keys must never enter packages, reports or version control.

To mount the local catalog add -Downloads DIRECTORY and -ManifestSHA256 DIGEST together. Obtain the exact lowercase digest of Orethium-0.11.0-Builds.json through a trusted channel. From the extracted kit run these commands with real values in place of the capitalized arguments.

```powershell
./oth.exe catalog DIRECTORY DIGEST
./oth.exe reader GENESIS_PIN 24910,24911,24912,24913 24919
```

The second command starts an optional loopback reader. Never expose the local faucet or development RPC directly to the internet. The four-seat faucet is opt-in and moves treasury funds. A new enrollment has its own genesis and balances. Check the network before sending test assets.

## Decisions made before finality

Every standalone payment and vote requires ML-DSA-65 and SLH-DSA-SHA2-192f. Each validator checks both signatures against its enrolled keys, replays the candidate, enforces election and time rules and durably reserves its vote before signing. Three of four or five of seven seats are needed for finality. A short-lived prepared result can be reused only for the same complete ordinary body, including the wallet signatures, parent, timestamp, state root and hash. Certificate verification is mandatory. Handoffs run separately. A storage error blocks publication.

Large batches can serialize the proposal and prepare journal bytes alongside validation. Only verified records reach durable storage. A forwarding validator can return its own most recent certified block directly after durable commit. Historical reads and restarts verify the journal. The benchmark measures separately signed transactions, including wallet signing, submission and receipt checks. Do not count payout recipients as separate transactions.

## Browser trust and history

Verify the genesis pin on first use. The browser checks successive committees against authenticated history before trusting successor votes. Use the current signed state and recheck the final receipt after any disconnect. Stop on a conflicting pin, missing proof or failed signature. The optional market index rebuilds from verified blocks. GET /api/markets/archive reports its status. A tip change invalidates a pinned page. The cache is limited to 250,000 events or 128 MiB of event bytes. See the [archive guide](ARCHIVE-25.md) and [API reference](../API.md).

## Qualification and independent reviews

Use separate hosts and administrators for a field test. Provision a private enrolled network, compare genesis and roster pins offline, shut down the original operator and submit a new signed transfer and mining claim through a surviving operator. Compare the finalized height, block hash, balances and state root on an independent reader. Rejoin from the pinned public archive and check replay. Multiple processes on a single machine provide local recovery evidence only.

The separate field-trial and eight-reviewer evidence tools require build number 26 in their context. Old contexts cannot authorize a new candidate. All local reviewers and simulated operators in tests use temporary keys. The browser can verify up to 64 handoffs and requires the complete signed history at first sync, with a 131,072 block initial verification limit. Rust independently verifies state execution.

For source review, obtain the source manifest digest from npm run review:source in a clean checkout. Obtain the two reviewers' Suite 04 key fingerprints independently. Check each report's SHA-256 against the signed report field. Save the two statement objects in pin order as a JSON array with exactly publicKey, report and signature. Use canonical Base64 for the key and signature. The signed bytes are the UTF-8 domain OTH/OFFLINE-REVIEW/1, a zero byte and the canonical compact JSON object containing report and subject in that order. Both digest values are lowercase hex.

```powershell
./oth.exe reviews MANIFEST_SHA256 REPORTS_JSON PIN1 PIN2
```

This offline verifier rejects duplicate reports, shared component keys, publisher pins and either damaged signature. It cannot establish the reviewers' identities, independence or review quality by itself. It never authorizes public launch. The distribution catalog uses a separate development key. Windows Authenticode, production Android signing, iOS provisioning, physical device validation, external audits and independent operator trials require their own evidence.

## Reproduce the local tests

From the full source tree install locked dependencies, use Node.js 24.21 or newer and a compatible Rust 2024 toolchain, then run the following commands. Browser tests need Chrome. Run performance trials on an idle machine, alternate release order and record all runs with the same flags.

```powershell
cargo test --locked --release --manifest-path rust/Cargo.toml
npm run typecheck
npm test
node tools/site-check.mts --browser
node tools/handoff-check.mts --browser
node tools/native-rate.mjs rust/target/release/oth.exe 32 --size=32 --pipeline
```

Keep a single reusable target directory, disable incremental compilation for release-only builds and use the storage inspection command before cleaning build artifacts. Retain the signed catalog, its complete set of members, your private enrollment and every required journal. See the [previous operations guide](BUILD-25.md) for supplementary commands. Use this build's ports and storage directory.
