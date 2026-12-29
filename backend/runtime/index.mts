// Orethium local contract ABI v1. The state machine owns the contracts map.
// No caller-supplied WebAssembly reaches the engine before the grammar check.
import { createHash } from 'node:crypto'

export const limits = Object.freeze({
  bytes: 512, bodyBytes: 96, instructions: 32, stack: 16, name: 40,
})
const ID = /^CTR_[A-F0-9]{64}$/
const HEADER = Buffer.from(
  '0061736d01000000' +     // magic and version
  '01070160027f7f017f' +   // one type: (i32, i32) -> i32
  '03020100' +             // one defined function of that type
  '07080104737465700000' + // one export: step, function 0
  '0a',                    // final section: code
  'hex',
)
export type Contracts = Record<string,{id:string;name:string;owner:string;code:string;value:number;calls:number;lastCaller:string|null}>;
type Step = (value:number, input:number)=>number;
interface Program {step:Step;details:Readonly<{bytes:number;instructions:number;maxStack:number}>}
const cache = new Map<string,Program>()
const binaryOps = new Set([
  0x46, 0x47, 0x48, 0x4a, 0x4c, 0x4e, // eq, ne, lt_s, gt_s, le_s, ge_s
  0x6a, 0x6b, 0x6c,                    // add, sub, mul
])

function requireValid(ok:unknown, reason:string) {
  if (!ok) throw new Error('Contract: ' + reason)
}
function int32(n:number) {
  requireValid(Number.isInteger(n) && n >= -2147483648 && n <= 2147483647, 'expected a signed 32-bit integer')
}
function checkActor(actor:string) {
  // The ledger checks the account checksum and authenticates the signer.
  requireValid(typeof actor === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(actor), 'invalid account identifier')
}
function checkState(state:Contracts) {
  requireValid(state !== null && typeof state === 'object' &&
    (Object.getPrototypeOf(state) === Object.prototype || Object.getPrototypeOf(state) === null),
  'expected a contracts map')
}
function checkName(name:string) {
  requireValid(typeof name === 'string' && /^[A-Za-z0-9 _-]{1,40}$/.test(name) &&
    name.trim() === name, 'use 1–40 letters, digits, spaces, hyphens or underscores without surrounding spaces')
}
function contractId(owner:string, code:string, name:string) {
  const preimage = JSON.stringify(['orethium/wasm/v1', owner, code, name])
  return 'CTR_' + createHash('sha3-256').update(preimage).digest('hex').toUpperCase()
}

// A signed LEB128 constant must terminate inside the expression and fit in
// 32 bits. Reject extensions with redundant sign bytes to keep the ABI small.
function skipConstant(bytes:Uint8Array, offset:number, end:number) {
  let prev = 0
  for (let i = 0; i < 5; ++i) {
    requireValid(offset < end, 'truncated constant')
    const byte = bytes[offset++]
    if (i === 4) requireValid(byte <= 0x07 || (byte >= 0x78 && byte <= 0x7f), 'constant out of range')
    if ((byte & 0x80) === 0) {
      if (i > 0) {
        requireValid(!(byte === 0 && (prev & 0x40) === 0) &&
          !(byte === 0x7f && (prev & 0x40) !== 0), 'noncanonical constant')
      }
      return offset
    }
    prev = byte
  }
  throw new Error('Contract: constant out of range')
}

function compile(code:string) {
  requireValid(typeof code === 'string' && code.length > 0 &&
    code.length <= 4 * Math.ceil(limits.bytes / 3), 'missing or oversized module')
  if (cache.has(code)) return cache.get(code)!
  const bytes = Buffer.from(code, 'base64')
  requireValid(bytes.length <= limits.bytes && bytes.toString('base64') === code, 'expected canonical base64')
  requireValid(bytes.subarray(0, HEADER.length).equals(HEADER), 'unsupported module layout or ABI')

  // These lengths are deliberately constrained to a single unsigned LEB byte.
  const at = HEADER.length
  const bodySize = bytes[at + 2]
  requireValid(bodySize >= 3 && bodySize <= limits.bodyBytes &&
    bytes[at] === bodySize + 2 && bytes[at + 1] === 1 &&
    bytes.length === at + 3 + bodySize && bytes[at + 3] === 0 &&
    bytes[bytes.length - 1] === 0x0b, 'invalid function framing')

  const end = bytes.length - 1
  let offset = at + 4
  let depth = 0
  let peak = 0
  let count = 0
  while (offset < end) {
    requireValid(++count <= limits.instructions, 'instruction budget exceeded')
    const op = bytes[offset++]
    if (op === 0x20) { // local.get
      requireValid(offset < end && bytes[offset++] <= 1, 'unknown parameter')
      ++depth
    } else if (op === 0x41) { // i32.const
      offset = skipConstant(bytes, offset, end)
      ++depth
    } else if (op === 0x45) { // i32.eqz
      requireValid(depth >= 1, 'empty operand stack')
    } else if (binaryOps.has(op)) {
      requireValid(depth >= 2, 'missing operand')
      --depth
    } else if (op === 0x1b) { // select
      requireValid(depth >= 3, 'missing selection operand')
      depth -= 2
    } else {
      throw new Error('Contract: unsupported instruction')
    }
    peak = Math.max(peak, depth)
    requireValid(peak <= limits.stack, 'operand stack budget exceeded')
  }
  requireValid(depth === 1, 'expected exactly one i32 result')
  const module = new WebAssembly.Module(bytes)
  const { step } = new WebAssembly.Instance(module).exports as {step:Step}
  const details = Object.freeze({ bytes: bytes.length, instructions: count, maxStack: peak })
  const compiled = { step, details }
  // No globals, memory, imports or mutable state exist in a compiled function.
  if (cache.size >= 128) cache.delete(cache.keys().next().value!)
  cache.set(code, compiled)
  return compiled
}

export function inspect(code:string) {
  return compile(code).details
}

export function deploy(state:Contracts, owner:string, code:string, name:string) {
  checkState(state)
  checkActor(owner)
  checkName(name)
  compile(code)
  const id = contractId(owner, code, name)
  requireValid(!Object.hasOwn(state, id), 'duplicate deployment')
  state[id] = { id, name, owner, code, value: 0, calls: 0, lastCaller: null }
  return id
}

export function call(state:Contracts, caller:string, id:string, input:number) {
  checkState(state)
  checkActor(caller)
  int32(input)
  requireValid(typeof id === 'string' && ID.test(id) && Object.hasOwn(state, id), 'unknown contract')
  const record = state[id]
  requireValid(record?.id === id, 'inconsistent contract ID')
  checkActor(record.owner)
  checkName(record.name)
  int32(record.value)
  requireValid(Number.isSafeInteger(record.calls) && record.calls >= 0 &&
    record.calls < Number.MAX_SAFE_INTEGER, 'invalid invocation count')
  const { step } = compile(record.code)
  requireValid(contractId(record.owner, record.code, record.name) === id, 'inconsistent deployment')
  const value = step(record.value, input)
  int32(value)
  state[id] = { ...record, value, calls: record.calls + 1, lastCaller: caller }
  return value
}

// The three expressions below correspond to the readable sources in examples/.
function sample(name:string, description:string, input:number, hex:string) {
  const body = Buffer.from('00' + hex + '0b', 'hex')
  const frame = Buffer.from([body.length + 2, 1, body.length])
  const code = Buffer.concat([HEADER, frame, body]).toString('base64')
  inspect(code)
  return Object.freeze({ name, description, code, input })
}
export const examples = Object.freeze([
  sample('Running total', 'Add a signed adjustment to the public counter.', 5, '200020016a'),
  sample('High score', 'Keep the highest score submitted so far.', 42, '20012000200120004a1b'),
  sample('Stock remaining', 'Add or subtract items with a floor of zero.', 25,
    '200020016a4100200020016a41004a1b'),
])
