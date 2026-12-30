# Confidential state and delegated proof interfaces

The local Devnet exposes a bounded asynchronous proof queue. By default it reports `unavailable`. An operator can explicitly enable the experimental `OTH-TFHE-ADD-1` profile below. Each job adds two encrypted two-bit digits and checks a transparent STARK. The Rust client also supports unsigned 16-bit addition across eight independently authenticated jobs. The separate `OTH-BLIND-1` interface is reserved for a future reviewed threshold and zero-knowledge provider. Neither profile lets an RPC caller choose a prover URL, change ledger balances or authorize payments.

## Running encrypted addition

Use the source checkout, Node 24.21 or a compatible newer runtime with both signature algorithms, current stable Rust and an installed native linker. Run `npm ci` in the repository root. The [optional Rust package](../privacy/Cargo.toml) has its own lockfile. Build the optimized program and run the [loopback tests](../privacy/provider.test.mjs) from the root.

```powershell
$env:CARGO_TARGET_DIR = Join-Path $env:TEMP 'orethium-private-build'
cargo test --locked --release --manifest-path privacy/Cargo.toml
cargo build --locked --release --manifest-path privacy/Cargo.toml
$env:OTH_PRIVATE_ADD = Join-Path $env:CARGO_TARGET_DIR 'release/orethium-private-add.exe'
node --test privacy/provider.test.mjs
```

On Linux set `OTH_PRIVATE_ADD` to the equivalent absolute executable path without the `.exe` suffix. The tests generate disposable keys, run both valid and invalid requests and remove their test node. The executable path variable selects the test binary only. Deployment requires an explicit path and a **separately verified** lowercase SHA-256 digest. Protect the executable, libraries and parent directories against modification. A hash check cannot isolate a compromised host or close a replacement race.

The operator supplies the authorized client's **public** suite-04 bundle. Provision this key out of band. Use a dedicated Devnet data directory and the normal vault protections. This example assumes a trusted operator has supplied the named configuration variables. Run as a module in the source root.

```js
import { start } from './server.mjs'
import { privateAddition } from './privacy/provider.mjs'

const blindProvider = privateAddition({
  binary: process.env.OTH_PRIVATE_ADD,
  sha256: process.env.OTH_PRIVATE_ADD_SHA256,
  publicKey: process.env.OTH_ADD_AUTHORIZED_PUBLIC_KEY,
})
const app = await start({ port: 0, hybridValidators: 4, blindProvider })
console.log(app.url)
// Use await app.close() to stop the node.
```

On the trusted client use a signer with this enrolled public key. Its `signAsync` method signs the supplied bytes with both ML-DSA-65 and SLH-DSA-SHA2-192f and returns the canonical Base64 envelope. Keep the signing handle on the client. The [client helper](../privacy/provider.mjs) sends only the signed encrypted request to the existing session-protected loopback API.

```js
import { Orethium } from './sdk/index.mjs'
import { clientAdd, submitWith } from './privacy/provider.mjs'

export async function addLocally(url, publicKey, signer) {
  const api = new Orethium(url)
  const { network, tip } = await api.status()
  return clientAdd({
    binary: process.env.OTH_PRIVATE_ADD,
    sha256: process.env.OTH_PRIVATE_ADD_SHA256,
    publicKey, network, tip,
    sign: bytes => signer.signAsync(bytes),
    submit: submitWith(api),
  }, 3, 3)
}
```

### Adding larger values with the Rust client

For two unsigned integers between 0 and 65,535, import `clientAddU16` from the same module. Use the same trusted options as in the previous example. Build the updated Rust client before calling this helper. A client missing the `client-u16` role fails without switching profiles.

```js
import { clientAddU16 } from './privacy/provider.mjs'

export async function addCounters(options) {
  const sum = await clientAddU16(options, 65535, 1)
  if (sum !== 65536) throw Error('Unexpected counter sum')
  return sum
}
```

The Rust client always processes eight base-four digits, including leading zeros. It encrypts each pair under a fresh client key and keeps the corresponding key in the client process. Each job has a new random nonce, fresh ciphertext and its own dual signature. The helper verifies both signatures locally before submission. Every request uses the original network, head, signer and shared 60-second deadline.

The client checks each proof and ciphertext before decrypting that digit's full sum, including its carry. It combines the verified sums locally using their positional weights and returns one integer in the range 0–131,070. For example, 65,535 plus 1 returns 65,536. No intermediate plaintext digit is returned over RPC.

This operation uses eight queue entries. Allow enough free capacity for all eight, including retained results. The queue admits each job separately. A changed tip, cancellation, full queue, invalid proof or failed signature aborts the call without releasing a partial sum. Earlier completed jobs remain subject to the standard retention policy. A manual retry requires a fresh request at the current head. The server can observe the signer, request count and timing. The proofs cover separate ciphertext additions. Carry propagation is local and there is no single public proof of the combined sum.

### What is verified

1. The local [client process](../privacy/src/main.rs) creates a fresh [TFHE-rs short integer](https://docs.rs/tfhe/1.9.0/tfhe/shortint/index.html) key and encrypts two integers in the range 0–3. The fixed parameter set is `V1_9_PARAM_MESSAGE_2_CARRY_2_KS_PBS_TUNIFORM_2M128`. The only operation is a single native-modulus LWE addition with sufficient carry space. This circuit needs no bootstrapping. Both inputs share one client key. The client holds it in memory until the process exits.
2. The client verifies both signatures before submission. The queue verifies them before admission and again on execution. The exact request contains `format, signerId, network, tip, nonce, expires, ciphertext, authorization`. The Base64 ciphertext contains two arrays of 2,049 little-endian 64-bit words. The SHA3-256 request binding covers the operation, authorized signer, chain, head, random nonce, millisecond deadline and ciphertext. The signature lifetime is at most 60 seconds. The queue keeps nonce records for at least this long while running. Restart clears the in-memory replay cache.
3. A separate prover process adds the ciphertexts and uses [Winterfell](https://docs.rs/winterfell/0.13.1/winterfell/) to prove the public coefficient relation. The [constraint system](../privacy/src/air.rs) checks that each integer difference between the sum of the input words and the corresponding output word equals either zero or 2^64. The transcript binds all input and output words and the request binding.
4. A fresh verifier process recomputes every coefficient, checks the fixed proof profile and verifies the STARK. The verified result contains only `format, binding, output, proof`. The client repeats these checks before decrypting. The result from this example is 6. No decryption key or plaintext appears in the job, result or command arguments.

This is experimental encrypted arithmetic on public ciphertexts. It provides no zero-knowledge witness proof, threshold key service, BFK protocol, general smart-contract execution or private OTH transfers. The proof establishes the ciphertext relation only. It does not prove well-formed encryption, hidden input ranges, common key ownership or the identity of the encrypting software. The operator must trust the enrolled client for those properties. The host can observe timing, metadata and local process memory. Treat the native binaries as trusted code. Production deployment would require independent implementation review, including the circuit, parameters, memory controls and replay policy. Review the [TFHE-rs license](https://github.com/zama-ai/tfhe-rs/blob/main/LICENSE) before distribution or commercial use.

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

### OTH-BLIND-1 envelope schema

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

## OTH-BLIND-1 adapter contract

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

Each `OTH-BLIND-1` stage gets its own Node worker, empty environment, discarded standard output and error streams, a 64 MiB old-generation heap limit, 16 MiB young-generation limit and a 4 MiB stack. Timeouts request worker termination. [Node worker resource controls](https://nodejs.org/docs/latest-v24.x/api/worker_threads.html) govern the JavaScript engine. They cannot constrain all native or external allocations and provide no operating-system isolation. The encrypted addition profile uses separate native processes with bounded messages, deadlines and discarded diagnostic streams. An installed adapter is trusted code with host access. Introducing external delegation would require a separately authorized, isolated and audited provider, secure transport, verifiable client blinding and reviewed proof implementation.

## Checks

```powershell
node --test --test-concurrency=1 test/blind-jobs.test.mjs test/services.test.mjs
```

The [test-only fixture](../test/blind-jobs.test.mjs) creates temporary local adapters without any cryptographic claim. Tests exercise admission, stale tips, statement binding, private-field rejection, redaction, failed verification, queue saturation, cancellation, deadline, expiry, offline availability and unchanged ledger state. No test adapter is selected by the normal server.
