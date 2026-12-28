# Reviewing a local software package

Orethium 0.10 adds detached software approvals to the existing [inventory](../release-tools/README.md). Every member signs a release proposal with a dedicated ML-DSA-65 plus SLH-DSA-SHA2-192f key pair. A verifier requires at least three distinct approvals out of a fixed four-member panel. Signatures remain separate and independently verifiable.

This tool performs no installation, update, deployment, payment or publication. It does not unlock the public network. The shipped software uses a local test policy. The example keys are unrelated to wallets, validators or pool operators.

## Start with a disposable rehearsal

Run these commands from the Orethium folder with Node 24.21 or newer.

```sh
node tools/release10.mjs demo
node --test tools/release10.test.mjs
```

The demo creates four test identities, checks one fixture file, obtains three approvals, evaluates the observation period with a simulated clock and removes its temporary workspace. Its output records the reviewed source manifest digest. No actual release package receives a signature in this demo.

## Create separate review identities

Choose a **new restricted directory outside the source tree**. Each reviewer runs this command independently on their own machine. On Windows the default vault belongs to the current user profile. For an encrypted passphrase vault, including on other systems, supply a unique secret of at least 16 characters through `OTH_RELEASE_PASSWORD` before initialization and every approval. Keep passwords out of command arguments and shell history.

```sh
node tools/release10.mjs init ../my-review-keys
```

Keep the entire directory and its history private. Only `public.json` may be shared. It contains a public key and proof of possession. Exchange the public cards through authenticated channels and confirm their order. For this example, reviewers provide four public cards labeled A through D. The coordinator can run the following command.

```sh
node tools/release10.mjs panel ../panel.json ../a.json ../b.json ../c.json ../d.json
```

Each reviewer should independently regenerate the panel from the same ordered cards and compare the printed pin. Record that 64-character lowercase SHA3-256 pin in a separate trusted location. An untrusted bundle cannot designate its own authority. A pin copied from that same bundle offers no independent assurance.

## Review a package

Use the trusted source tree and validator software version you intend to approve. Work in a clean staging directory. The following PowerShell examples use an existing local download folder. All output JSON files must have new names. Select an increasing integer sequence for the panel. Preserve the previous accepted sequence independently.

```powershell
$pin = Read-Host 'Independently confirmed panel pin'
node tools/release10.mjs draft ../panel.json $pin 1 .. ../candidate.json Orethium-0.10.0-local.zip
```

The draft includes the software version, panel pin, sequence, validity times in Unix seconds, selected source inventory hash, sorted artifact names, exact sizes and SHA-256 digests. The command prints an ID over that complete proposal. The signed scope includes **only** listed files. Compare artifact bytes independently. The selected inventory excludes generated evidence and other files outside the publisher's allowlist, so inventory agreement alone does not prove an archive was built from the listed source. Review the contents and build process separately.

Each signer checks the proposal ID, version, artifacts, source and policy before approval. Use your own output filename.

```powershell
$id = Read-Host 'Exact reviewed proposal ID'
node tools/release10.mjs approve ../my-review-keys ../panel.json $pin ../candidate.json $id .. ../vote-a.json
```

Each approval requires a matching local inventory, matching artifact bytes and the correct private vault. An intent record is written before signing. Retrying the same proposal is allowed. Conflicting proposals at that sequence and sequential rollbacks are refused. Run one signer at a time for a given identity. Protect the journal against deletion, backup rollback and cloned identities. This file record cannot protect against a compromised operator account or simultaneously restored copies.

The coordinator assembles three or four approvals.

```powershell
node tools/release10.mjs assemble ../panel.json $pin ../candidate.json ../release-proof.json ../vote-a.json ../vote-b.json ../vote-c.json
```

## Verify a detached bundle

Use independently trusted **matching verifier source**. Never run code from an untrusted archive as its own security check. Keep the upstream pin and accepted sequence floor separately. The verifier reads the listed regular files from the designated directory. It neither extracts nor executes them. It requires the reviewed inventory to match the local selected source tree.

```powershell
node tools/release10.mjs verify ../release-proof.json $pin 1 ..
```

The default draft has a one-hour observation period from the stated creation time and a seven-day lifetime. The verifier checks the local clock, proposal window, sequence floor, roster, approvals, source and artifacts. After acceptance persist the highest accepted sequence and proposal ID independently. A verifier cannot detect rollback if given an obsolete floor. The time window relies on the review panel's stated creation time and the verifier's clock. It provides no trusted timestamp or evidence of when a reviewer first examined the proposal.

The CLI accepts one to 64 case-insensitively distinct filenames matching the Orethium distribution convention. Each regular file must be nonempty and at most 4 GiB. Use a private, stable review directory. Avoid simultaneous writes or directory changes. Run verification again immediately before use. Protect the directory against replacement after verification.

## Boundaries

Panel independence, source review, reproducible binary builds, platform signing, remote distribution and independent audit require separate evidence. A positive verification means the supplied approvals and bytes matched the supplied trust anchors. It does not establish code quality, platform authenticity or security against every future threat.
