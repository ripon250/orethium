# Confidential state and delegated proof interfaces

This local extension exposes asynchronous job management and provider interfaces. **No encryption engine, threshold key ceremony, STARK system or quantum protocol is enabled in the distributed node.** Its default provider state is `unavailable`. There is no development bypass to mark an unverified job successful. The node does not make outbound prover calls, accept prover URLs or change ledger balances through these APIs.

## Why the boundaries matter

A threshold service would hold shares of decryption authority independently of this RPC. TFHE refers to the encryption family. Threshold key management is a separate capability. The [Zama KMS architecture](https://docs.zama.org/protocol/protocol/overview/kms) describes such separation. The local engine interface receives opaque ciphertexts and a key-set identifier. There is no decryption or key-share parameter.

The [STARK paper](https://eprint.iacr.org/2018/046) describes transparent computational proofs. The verifier interface is reserved for a reviewed, hash-based, zero-knowledge STARK profile. A provider must pin a circuit, parameters, transcript and soundness policy. A matching SHA3-256 statement identifier checks message binding only. It never certifies a proof.

[Universal blind quantum computation](https://arxiv.org/abs/0807.4154) describes an interactive quantum protocol. Here the client prepares its private input separately and the verifier sees only a public statement and proof. This is an architectural separation of duties. No BFK implementation, quantum channel, verifiable blindness or privacy guarantee is provided.

## Local RPC

Use the session-protected JSON-RPC endpoint `POST /api/rpc` via the [local JavaScript SDK](../sdk/index.mjs). All methods below require a request ID. Notifications are ignored. Use a safe integer or an alphanumeric ID of 1–32 characters with optional underscores or dashes. Do not put secrets in the ID, the job or any other field. Loopback HTTP, the local server, the host and any installed adapter must all be trusted.

| Method | Named parameters | Return value |
| --- | --- | --- |
| `orethium_blindProofCapabilities` | Empty object | Configuration state, profile labels and limits |
| `orethium_submitBlindProofJob` | Versioned envelope below | Opaque random job ID, queued status and timestamps |
| `orethium_getBlindProofJob` | `{jobId}` | Status and timestamps only |
| `orethium_getBlindProofResult` | `{jobId}` | Public statement, proof and encrypted output only after explicit verification at the current tip |
| `orethium_cancelBlindProofJob` | `{jobId}` | Resulting status. A terminal result cannot be changed by cancellation. |

The node returns a 64-character lowercase hexadecimal job ID. Treat it as a bearer capability within the current local session. No private records, adapter errors or input ciphertexts appear in status responses. The adapter result, if enabled, belongs to that job. It cannot authorize payment or modify the chain.

### Envelope schema

All 10 fields are mandatory and no other fields are accepted. IDs and commitments are exactly 64 lowercase hexadecimal characters. Binary fields use canonical, padded standard Base64 with no whitespace. Each must decode to 1–65,536 bytes.

| Field | Meaning |
| --- | --- |
| `format` | Exact string `OTH-BLIND-1` |
| `network`, `tip` | Current installation and exact block hash |
| `programId`, `keySetId` | Operator-approved circuit and threshold key-set identifiers |
| `nonce` | Fresh client-generated 32-byte request ID, distinct among retained jobs |
| `inputCommitment`, `outputCommitment` | Expected state commitments for the transition |
| `ciphertext` | Encoded encrypted input prepared by a reviewed client |
| `blindedWitness` | Encoded opaque delegation packet prepared by a reviewed client |

**Encoding is not encryption.** The parser cannot tell whether a caller has put plaintext inside a valid Base64 string. The wallet must prepare its blinded representation before crossing the RPC boundary. Raw private keys, unblinded witnesses, balances, addresses, callback URLs and arbitrary options do not belong here. A trusted engine must validate ciphertexts, blinding, commitments and the permitted operation before delegation.

### Exercise the default unavailable path

Run this ES module from the project root. It uses tiny synthetic byte strings with no private meaning and stops if a provider has been configured. Do not replace those byte strings with real wallet data.

```javascript
import {Orethium} from './sdk/index.mjs'
import {randomBytes} from 'node:crypto'
import {setTimeout as wait} from 'node:timers/promises'
const node = new Orethium('http://127.0.0.1:19748')
const caps = await node.rpc('orethium_blindProofCapabilities')
if (caps.configured) throw Error('This example requires an unconfigured node')
const {network,tip} = await node.status()
const id = () => randomBytes(32).toString('hex')
const {jobId} = await node.rpc('orethium_submitBlindProofJob',{
  format:'OTH-BLIND-1', network, tip, programId:id(), keySetId:id(),
  nonce:id(), inputCommitment:id(), outputCommitment:id(),
  ciphertext:'AQI=', blindedWitness:'AwQ='
})
await wait(50)
console.log(await node.rpc('orethium_getBlindProofJob',{jobId}))
```

An unconfigured queue discards the blobs immediately and moves from `queued` to `unavailable`. With an adapter, active states are `queued`, `running` and `verifying`. The terminal outcomes are `verified`, `rejected`, `failed`, `timed_out`, `cancelled`, `stale` and `unavailable`. A previously verified result becomes stale and inaccessible after the tip changes. A fresh submission needs a fresh nonce.

## Adapter contract

The implementation is split between [wire types and provider interfaces](confidential.mjs), the [bounded local queue](../services/blind-jobs.mjs), and [RPC dispatch](../services/rpc.mjs). An administrator can supply a vetted local ES module through the programmatic `start({blindProvider: moduleFileURL})` option. The value must be a local `file:` URL pointing to an existing `.mjs` module. No RPC field selects a module. The module exports three classes with zero-argument constructors.

| Class export | Required behavior |
| --- | --- |
| `Engine extends ConfidentialExecutionEngine` | `validateInput(context,input,blindedWitness)` must return boolean true only after validating the permitted encrypted input, parameters, key policy, authorization and delegation packet. `transition(context,input)` must return an encrypted state matching the requested output commitment. |
| `Prover extends BlindProver` | `prove(statement,input,output,blindedWitness)` returns a hash-based STARK proof bound to the exact public statement. |
| `Verifier extends StarkVerifier` | `verify(statement,proof)` independently checks the pinned program and all statement fields. Only the boolean value true is accepted. The verifier receives a separate worker with no underlying request, encrypted input, encrypted output or witness bytes. |

The `context` consists of all seven identifier fields from the envelope. The state object is `{format:'OTH-ENCRYPTED-1', network, keySetId, commitment, ciphertext}`. The statement is `{format:'OTH-STARK-STATEMENT-1', ...context, inputDigest, outputDigest, delegationDigest}`. Each digest is SHA3-256 over the corresponding canonical Base64 text. The delegation digest binds the blinded packet. It does not hide a predictable witness.

Use the exported `statementId` to identify the canonical statement. The proof object is `{format:'OTH-STARK-1', statementId, proof}` with a Base64 proof of 1–262,144 decoded bytes. The isolated verifier checks the public statement rebuilt by the queue from the original job and candidate output. The verifier must validate the cryptographic relation, including both ciphertext digests and both state commitments. The compact UTF-8 form returned by `serializeJob` is the only byte representation accepted by `deserializeJob`. Normal JSON-RPC accepts named fields in any order and normalizes them through `parseJob`.

## Capacity and trust

The queue holds up to 16 entries including retained results. One job runs at a time. A 30-second deadline includes time in the queue, execution and verification. A terminal entry expires after five minutes. Jobs and results are in memory only. Restarting the node discards them. Nonce checks last only for the retained lifetime, so any future on-chain integration would require its own durable replay checks.

Each stage gets its own Node worker, empty environment, discarded standard output and error streams, a 64 MiB old-generation heap limit, 16 MiB young-generation limit and a 4 MiB stack. Timeouts request worker termination. [Node worker resource controls](https://nodejs.org/docs/latest-v24.x/api/worker_threads.html) govern the JavaScript engine. They cannot constrain all native or external allocations and provide no operating-system isolation. An installed adapter is trusted code with host access. Introducing external delegation would require a separately authorized, isolated and audited provider, secure transport, verifiable client blinding and reviewed proof implementation.

## Checks

```powershell
node --test --test-concurrency=1 test/blind-jobs.test.mjs test/services.test.mjs
```

The [test-only fixture](../test/blind-jobs.test.mjs) creates temporary local adapters without any cryptographic claim. Tests exercise admission, stale tips, statement binding, private-field rejection, redaction, failed verification, queue saturation, cancellation, deadline, expiry, offline availability and unchanged ledger state. No test adapter is selected by the normal server.
