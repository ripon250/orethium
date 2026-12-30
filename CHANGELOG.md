# Orethium changelog

## 0.11.0-dev.36 · Local Devnet

- Return a single stopped validator to its live local peers. Confirm a new vote from each active seat and a final cold replay.
- Exchange compact forwarded responses with supporting peers. Reconstruct the exact signed rows and verify the certificate. Legacy peers retain full responses.
- Stage a journal according to an active-storage budget. Preserve the complete archive, verify restoration and keep the original file. V10 readers can open older records. Preserve recoverable copies before upgrading.
- Prepare field and panel messages in Rust. Rehearse a change of both components with independent old and new key pins. No automatic trust changes.
- Add Linux x86-64 node tools, service templates, automated release tests and a paired performance check. The download catalog contains 16 entries plus its signed descriptor.
- Improve Android release preflight with independent signed package checks.

## 0.11.0-dev.35

See the [previous release](https://github.com/ripon250/orethium/releases/tag/v0.11.0-dev.35) for adaptive batching, V9 retention and the original recovery rehearsal. Operational instructions remain versioned under docs.
