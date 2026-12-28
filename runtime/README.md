# Orethium contracts

The local ledger executes small, deterministic WebAssembly functions. A contract starts at zero. Each signed call supplies one signed 32-bit integer and updates the contract's public value and invocation count. All accounts can call these examples. The owner identifies the deployer and does not receive an exclusive right to submit data.

## Try a contract offline

From the project's root, run these commands with Node.js 24.

```sh
node runtime/cli.mjs list
node runtime/cli.mjs run 1 5 7 -2
node runtime/cli.mjs run 2 5 12 4
node runtime/cli.mjs run 3 25 -10 -18
node runtime/cli.mjs inspect 1
node --test runtime/runtime.test.mjs
```

The three runs should report the values [5, 12, 10], [5, 12, 12] and [25, 15, 0], respectively. The CLI uses temporary memory and needs no account or network. Each invocation starts a fresh simulation. To save an example, use `node runtime/cli.mjs export 1 my-example.wasm`. The command refuses to overwrite an existing file.

## Write a compatible module

The readable WebAssembly text sources are in `examples/`. Compile with a standard WAT compiler such as WABT's `wat2wasm`, using its default binary output without debug names.

```sh
wat2wasm runtime/examples/running-total.wat -o total.wasm
node runtime/cli.mjs inspect total.wasm
node runtime/cli.mjs run total.wasm 11 -1
```

The binary must contain just the standard type, function, export and code sections, in that order. Export one function named `step` with two i32 parameters (current value and input) and one i32 result. Use canonical integer encoding, no extra locals and no custom sections. The inspector returns the canonical base64 code, byte count, instruction count and peak operand stack.

| Supported expression | Meaning |
|---|---|
| `local.get 0`, `local.get 1`, `i32.const` | Read the previous state, the new input or a constant |
| `i32.add`, `i32.sub`, `i32.mul` | Signed integer arithmetic with 32-bit wrapping |
| `i32.eqz`, `i32.eq`, `i32.ne`, `i32.lt_s`, `i32.gt_s`, `i32.le_s`, `i32.ge_s` | Test or compare values |
| `select` | Choose between two values using a condition |

## Ledger integration

The ledger checks signatures and account addresses before passing authenticated actor identifiers to the runtime. A deployment derives its ID from a domain tag, owner, binary and name. Names contain 1–40 ASCII letters, digits, spaces, hyphens or underscores with no surrounding whitespace. A repeated deployment by the same owner with the same code and name fails.

```js
import { examples, deploy, call } from './runtime/index.mjs'
const contracts = {}
const { name, code, input } = examples[0]
const id = deploy(contracts, 'exampleOwner', code, name)
const result = call(contracts, 'exampleCaller', id, input)
console.log(result) // 5
```

Validation caps the binary at 512 bytes, the function body at 96 bytes, the expression at 32 instructions and the operand stack at 16 values. The fixed ABI and instruction limits further reduce the largest accepted binary. No loops, branches, nested calls, imports, memory, storage host calls, networking or access to balances are available. The static instruction count bounds work because every accepted instruction executes exactly once. The runtime enforces the same rules on restored deployments.

These are public, single-integer demonstrations. Integer overflow wraps, and anyone with an authorized ledger transaction can change their value. Never use the examples to represent funds, enforce access control or verify real-world inventory.
