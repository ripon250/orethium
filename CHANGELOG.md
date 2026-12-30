# Orethium changelog

## 0.11.0-dev.40 · Local Devnet

- Add an opt-in dense Rust payment queue and a matching SDK call with explicit byte and count limits. Keep default batch sizes and all individual signatures.
- Improve journal range matching and serialization. Keep the V11 decoder and verify older archives before relying on them.
- Run the opt-in encrypted addition queue, prover and verifier as Rust processes. Add a 16-bit client path. The local worker cannot spend coins.
- Verify evidence against a separately trusted tip, recorded artifacts and a fresh challenge. Refuse stale or reused packets.
- Reject stale wallet refreshes, verify mining credits before adding them to local totals and tighten device qualification.
- Rebuild local clients and regenerate checksums and development signatures. No public launch is authorized.

## 0.11.0-dev.39.1 · Portable verification

- Provision a fresh random passphrase for each disposable proof-queue test on every platform. The initial Build 39 candidate relied on Windows key storage in two tests. The release verification links point to this revision. No validator binary or ledger change is required.

## 0.11.0-dev.39 · Local Devnet

- Check mining settlements independently, sign mining claims through the wallet handoff and verify backups before use.
- Start a separate pilot faucet only with explicit consent. Read pinned pilot data, export short histories and batch read requests at one tip.
- Move live journal growth onto capped archive segments, retaining the complete replay history. Reduce temporary signature result allocations and tighten the paired performance check.
- Test encrypted two-bit addition using a separate Rust process, a transparent arithmetic proof and independent client checks. Experimental only.
- Regenerate evidence for Build 39. Earlier review contexts are rejected. Local tests do not qualify a public launch.

## 0.11.0-dev.38 · Local Devnet

- Check the source tree, running binary and signed download set together with the Rust CLI. Use new challenges for Build 38 operator evidence.
- Fetch a verified public history through separate archive connections and check a running trial against a recorded prefix.
- Reduce repeated decoding work during hybrid verification. Reuse selected public data across journal frames. Upgrade all readers before writing V11 records.
- Refresh the device kits and limit stale connection reuse on local compatibility reads. Public activation remains disabled.

## 0.11.0-dev.37 · Local Devnet

- Verify and convert older public history with the Rust runtime. Recover public chunks from multiple read-only archives with independent pins.
- Reuse verified committee key material and overlap work on authenticated peer links. Both signature components remain mandatory.
- Deduplicate the repeated body of shared private history across voting and catching-up seats. Upgrade all readers before writing a new generation.
- Test the wallet and node protection library updates, native TypeScript compiler, Android signing handoff and Linux to Windows public replay.
- Keep public launch disabled. No token economics, mining schedule, genesis allocation or committee quorum changes.

## 0.11.0-dev.36 · Local Devnet

- Return a single stopped validator to its live local peers. Confirm a new vote from each active seat and a final cold replay.
- Exchange compact forwarded responses with supporting peers. Reconstruct the exact signed rows and verify the certificate. Legacy peers retain full responses.
- Stage a journal according to an active-storage budget. Preserve the complete archive, verify restoration and keep the original file. V10 readers can open older records. Preserve recoverable copies before upgrading.
- Prepare field and panel messages in Rust. Rehearse a change of both components with independent old and new key pins. No automatic trust changes.
- Add Linux x86-64 node tools, service templates, automated release tests and a paired performance check. The download catalog contains 16 entries plus its signed descriptor.
- Improve Android release preflight with independent signed package checks.

## 0.11.0-dev.35

See the [previous release](https://github.com/ripon250/orethium/releases/tag/v0.11.0-dev.35) for adaptive batching, V9 retention and the original recovery rehearsal. Operational instructions remain versioned under docs.
