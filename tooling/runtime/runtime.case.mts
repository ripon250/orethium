type FixtureContract={code:string,calls:number,value:number,lastCaller:string|null}
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { call, deploy, examples, inspect } from './index.mjs'

function expression(...ops:number[]) {
  const header = '0061736d0100000001070160027f7f017f03020100070801047374657000000a'
  return Buffer.concat([
    Buffer.from(header, 'hex'),
    Buffer.from([ops.length + 4, 1, ops.length + 2, 0, ...ops, 0x0b]),
  ]).toString('base64')
}
const expectedResults = [[5, 17, 7, -13], [5, 12, 12, 12], [5, 17, 7, 0]]
for (const [index, { name, code }] of examples.entries()) {
  test(name + ' replays after JSON restore', () => {
    const contracts:Record<string,FixtureContract> = {}
    const id = deploy(contracts, 'owner', code, name)
    assert.match(id, /^CTR_[A-F0-9]{64}$/)
    assert.equal(id, deploy(Object.create(null), 'owner', code, name))
    assert.equal(contracts[id].value, 0)
    assert.equal(contracts[id].calls, 0)
    assert.equal(contracts[id].lastCaller, null)
    const restored = JSON.parse(JSON.stringify(contracts))
    for (const ledger of [contracts, restored]) {
      const results = [5, 12, -10, -20].map(n => call(ledger, 'someone-else', id, n))
      assert.deepEqual(results, expectedResults[index])
      assert.equal(ledger[id].calls, 4)
      assert.equal(ledger[id].lastCaller, 'someone-else')
    }
    assert.deepEqual(contracts, restored)
  })
}

test('bounded signed arithmetic uses WebAssembly i32 wrapping', () => {
  const state:Record<string,FixtureContract> = {}
  const id = deploy(state, 'alice', examples[0].code, 'Total')
  assert.equal(call(state, 'bob', id, 2147483647), 2147483647)
  assert.equal(call(state, 'bob', id, 1), -2147483648)
  assert.equal(call(state, 'bob', id, -1), 2147483647)
  const doubled = deploy(state, 'alice', expression(0x20, 1, 0x41, 2, 0x6c), 'Double')
  assert.equal(call(state, 'bob', doubled, 77), 154)
})

test('canonical signed LEB constants include the full i32 range', () => {
  for (const [ops, value] of /** @type {const} */ ([
    [[0x7f], -1], [[0x40], -64], [[0xc0, 0], 64], [[0xbf, 0x7f], -65],
    [[0xff, 0xff, 0xff, 0xff, 0x07], 2147483647],
    [[0x80, 0x80, 0x80, 0x80, 0x78], -2147483648],
  ]) as const) {
    const state:Record<string,FixtureContract> = {}
    const id = deploy(state, 'owner', expression(0x41, ...ops), 'Const')
    assert.equal(call(state, 'caller', id, 0), value)
  }
})

test('invalid submissions and duplicate deployments leave state unchanged', () => {
  const state:Record<string,FixtureContract> = {}
  const { name, code } = examples[0]
  const id = deploy(state, 'alice', code, name)
  const snapshot = structuredClone(state)
  assert.throws(() => deploy(state, 'alice', code, name), /duplicate/)
  assert.throws(() => deploy(state, 'alice', '?', 'Test'), /base64/)
  for (const name of ['', ' ', 'X ', ' X', 'A'.repeat(41), '<script>', 'bad\n', 9]) {
    assert.throws(() => deploy(state, 'alice', code, name), /letters/)
  }
  for (const input of [2147483648, -2147483649, 0.3, Infinity, NaN, '2', null, {}]) {
    assert.throws(() => call(state, 'bob', id, input), /integer/)
  }
  assert.throws(() => call(state, 'bob', '__proto__', 0), /unknown/)
  assert.throws(() => call(state, 'bob', 'CTR_' + 'A'.repeat(64), 0), /unknown/)
  assert.deepEqual(state, snapshot)
  state[id].code = examples[1].code
  assert.throws(() => call(state, 'bob', id, 9), /inconsistent/)
  assert.equal(state[id].calls, 0)
})

test('only the canonical layout and straight-line subset pass validation', () => {
  const original = examples[0].code
  const bytes = Buffer.from(original, 'base64')
  const badHeader = Buffer.from(bytes)
  badHeader[17] = 2
  const badSize = Buffer.from(bytes)
  badSize[32] += 1
  const trailingSection = Buffer.concat([bytes, Buffer.from([0, 1, 0])])
  for (const code of [
    '', original + '\n', original + '=', 'a'.repeat(700),
    bytes.subarray(0, -1).toString('base64'), badHeader.toString('base64'),
    badSize.toString('base64'), trailingSection.toString('base64'),
    expression(0x20, 2), expression(0x20, 0, 0x20, 1), expression(0x6a),
    expression(0x03, 0x40, 0x0b, 0x20, 0), expression(0x10, 0),
    expression(0x41, 0x80), expression(0x41, 0x80, 0),
    expression(0x41, 0xff, 0x7f), expression(0x41, 0xff, 0xff, 0xff, 0xff, 8),
    expression(0x20, 0, 0x0b, 0x20, 1), expression(0x41, 1, 0x41, 0, 0x6d),
  ]) assert.throws(() => inspect(code), /Contract:/)
})

test('static metering enforces stack and instruction limits independently', () => {
  const ok = expression(0x20, 0, ...Array(31).fill(0x45))
  assert.equal(inspect(ok).instructions, 32)
  assert.throws(() => inspect(expression(0x20, 0, ...Array(32).fill(0x45))), /instruction budget/)
  assert.throws(() => inspect(expression(...Array(17).fill([0x20, 0]).flat())), /stack budget/)
  assert.deepEqual(inspect(examples[0].code), { bytes: 42, instructions: 3, maxStack: 2 })
})

test('offline CLI evaluates several inputs in order', () => {
  const cli = fileURLToPath(new URL('./cli.mjs', import.meta.url))
  const result = execFileSync(process.execPath, [cli, 'run', '2', '1', '12', '4'], { encoding: 'utf8' })
  assert.deepEqual(JSON.parse(result), { name: 'High score', values: [1, 12, 12], calls: 3 })
})
