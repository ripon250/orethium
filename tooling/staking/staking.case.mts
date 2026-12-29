import {fixtureValue} from '../tools/fixture.mjs';
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createLab, makeLabIdentity, signLabVote } from './index.mjs'
import { runScenario } from './scenario.mjs'

const identities = Array.from({ length: 4 }, makeLabIdentity)
const validators = identities.map(({ publicKey }, i) => ({ id: 'V' + i, operator: 'op' + i, publicKey }))
const defaults = {
  laboratory: 'StakingTests', validators, seats: 3, minimumSelfBond: 10, unbondEpochs: 2,
  penaltyBps: 1000, balances: { op0: 100, op1: 100, op2: 100, op3: 100, guest: 200 },
}
function simulation(options = {}) {
  return createLab({ ...defaults, ...options })
}
function vote(index: number, options = {}) {
  return signLabVote(identities[index].privateKey, {
    laboratory: defaults.laboratory, validator: validators[index].id, epoch: 1, height: 1, round: 0,
    target: 'a'.repeat(64), ...options,
  })
}
function stake(model:ReturnType<typeof simulation>, values:number[]) {
  values.forEach((units, i: number) => model.delegate('op' + i, 'V' + i, units))
  return model.advanceEpoch()
}

test('published output reproduces with fresh identities and preserves every unit', () => {
  const result = runScenario()
  const published = JSON.parse(readFileSync(new URL('./example-results.json', import.meta.url), 'utf8'))
  assert.deepEqual(result, published)
  for (const { totals } of result.epochs) {
    assert.equal(Object.values<number>(totals).reduce((x, y) => x + y), 5000)
  }
  assert.equal(result.epoch1.exactTwoThirds.passes, false)
  assert.equal(result.epoch3.votesAC.passes, false)
  assert.equal(result.epoch3.votesAD.passes, true)
  assert.equal(result.final.availableByAccount.Bob, 980)
  assert.equal(result.final.availableByAccount.Guest, 650)
})

test('invalid inputs and duplicate registrations fail at creation', () => {
  for (const change of [
    { seats: 0 }, { seats: 5 }, { unbondEpochs: 0 }, { penaltyBps: 10001 },
    { minimumSelfBond: -5 }, { balances: { op0: Number.MAX_SAFE_INTEGER, op1: 1 } },
    { validators: [validators[0], validators[0]], seats: 1 },
    { validators: [validators[0], { ...validators[1], publicKey: validators[0].publicKey }], seats: 1 },
    { validators: [validators[0], { ...validators[1], operator: 'op0' }], seats: 1 },
  ]) assert.throws(() => simulation(change))
})

test('election applies self-bond floor, next-boundary activation and a stable tie break', () => {
  const model = simulation({ seats: 2, validators: [...validators].reverse() })
  model.delegate('guest', 'V3', 200)
  model.delegate('op3', 'V3', 9)
  assert.equal(model.snapshot().totals.pending, 209)
  assert.equal(model.tally([]).passes, false)
  const epoch1 = stake(model, [10, 10, 10])
  assert.deepEqual(epoch1.committee.map((c:{id:string}) => c.id), ['V0', 'V1'])
  model.delegate('op3', 'V3', 1)
  assert.equal(model.snapshot().electedWeight, 20)
  const epoch2 = model.advanceEpoch()
  assert.deepEqual(fixtureValue(epoch2.committee)[0], { id: 'V3', operator: 'op3', self: 10, delegated: 200, weight: 210 })
  assert.equal(fixtureValue(epoch2.committee)[1].id, 'V0')
  fixtureValue(epoch2.committee)[0].weight = 0
  epoch2.lots[0].units = 0
  assert.equal(model.snapshot().electedWeight, 220)
  assert.equal(model.snapshot().totals.bonded, 240)
})

test('a partial exit preserves votes this epoch and unlocks after two complete waiting epochs', () => {
  const model = simulation()
  stake(model, [100, 50])
  assert.deepEqual(model.undelegate('op0', 'V0', 60), { exitAt: 2, unlockAt: 4 })
  assert.equal(model.tally([vote(0)]).signedWeight, 100)
  const epoch2 = model.advanceEpoch()
  assert.equal(epoch2.totals.unbonding, 60)
  assert.equal(epoch2.electedWeight, 90)
  assert.equal(model.advanceEpoch().balances.op0, 0)
  assert.equal(model.advanceEpoch().balances.op0, 60)
  assert.equal(model.advanceEpoch().balances.op0, 60)
  assert.equal(model.snapshot().totals.bonded, 90)
})

test('invalid balances, an early exit and duplicate exit cannot change state', () => {
  const model = simulation()
  model.delegate('op0', 'V0', 90)
  const before = model.snapshot()
  for (const units of [0, -1, 1.2, NaN, 11, '10']) {
    assert.throws(() => Reflect.apply(model.delegate,model,['op0','V0',units]))
  }
  assert.throws(() => model.delegate('unknown', 'V0', 1))
  assert.throws(() => model.delegate('op0', 'unknown', 1))
  assert.throws(() => model.undelegate('op0', 'V0', 1))
  assert.deepEqual(model.snapshot(), before)
  model.advanceEpoch()
  model.undelegate('op0', 'V0', 60)
  const requested = model.snapshot()
  assert.throws(() => model.undelegate('op0', 'V0', 31))
  assert.deepEqual(model.snapshot(), requested)
})

test('weighted supermajority uses exact integer math up to the safe unit limit', () => {
  const max = Number.MAX_SAFE_INTEGER
  const q = Number(2n * BigInt(max) / 3n + 1n)
  const model = simulation({ balances: { op0: q - 1, op1: max - q + 1, op2: 0, op3: 0 } })
  stake(model, [q - 1, max - q + 1])
  const result = model.tally([vote(0)])
  assert.equal(result.totalWeight, max)
  assert.equal(result.requiredWeight, q)
  assert.equal(result.passes, false)
  assert.equal(model.tally([vote(0), vote(1)]).passes, true)
})

test('only current, unique elected signers can support one proposal', () => {
  const model = simulation()
  stake(model, [10, 10, 10, 10])
  assert.equal(model.tally([vote(0), vote(1)]).passes, false)
  assert.equal(model.tally([vote(0), vote(1), vote(2)]).passes, true)
  const v = vote(0)
  for (const set of [
    [v, v], [vote(3)], [vote(1, { epoch: 2 })], [v, vote(1, { height: 2 })],
    [v, vote(1, { round: 1 })], [v, vote(1, { target: 'b'.repeat(64) })],
    [vote(1, { laboratory: 'Other' })], [{ ...v, target: 'b'.repeat(64) }],
    [{ ...v, validator: 'V1' }], [{ ...v, signature: 'bad' }],
  ]) assert.throws(() => model.tally(set))
})

test('same-target repeat, different round, different signer and wrong signature are not evidence', () => {
  const model = simulation()
  stake(model, [100, 100])
  const before = model.snapshot()
  const v = vote(0)
  const other = { target: 'b'.repeat(64) }
  for (const right of [
    vote(0), vote(0, { ...other, round: 1 }), vote(0, { ...other, height: 2 }),
    vote(1, other), { ...v, ...other },
  ]) assert.throws(() => model.reportDoubleVote(v, right))
  assert.deepEqual(model.snapshot(), before)
})

test('evidence stops new votes, freezes the denominator, refunds pending stake and charges only self', () => {
  const model = simulation()
  model.delegate('guest', 'V0', 40)
  stake(model, [60, 100, 100])
  model.delegate('guest', 'V0', 20)
  const left = vote(0), right = vote(0, { target: 'b'.repeat(64) })
  assert.equal(model.reportDoubleVote(left, right).operatorPenalty, 6)
  assert.equal(model.snapshot().balances.guest, 160)
  assert.equal(model.snapshot().totals.withheld, 6)
  assert.equal(model.tally([vote(1), vote(2)]).totalWeight, 300)
  assert.equal(model.tally([vote(1), vote(2)]).passes, false)
  assert.throws(() => model.tally([left]))
  assert.throws(() => model.reportDoubleVote(right, left))
  assert.throws(() => model.delegate('guest', 'V0', 1))
  assert.equal(model.advanceEpoch().electedWeight, 200)
  model.advanceEpoch()
  const restored = model.advanceEpoch()
  assert.equal(restored.balances.guest, 200)
  assert.equal(restored.balances.op0, 94)
  assert.equal(restored.totals.withheld, 6)
})

test('evidence has a bounded window and applies to historical lots during exit', () => {
  const a = vote(0), b = vote(0, { target: 'b'.repeat(64) })
  for (const reportAt of [3, 4]) {
    const model = simulation()
    stake(model, [51])
    model.undelegate('op0', 'V0', 30)
    model.delegate('op0', 'V0', 29)
    for (let epoch = 2; epoch <= reportAt; ++epoch) model.advanceEpoch()
    if (reportAt === 3) {
      // Ceiling of 10% of the original 51, excluding the later addition.
      assert.equal(model.reportDoubleVote(a, b).operatorPenalty, 6)
    } else {
      assert.throws(() => model.reportDoubleVote(a, b), /window/)
      assert.equal(model.snapshot().totals.withheld, 0)
    }
  }
})
