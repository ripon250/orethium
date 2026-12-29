import type * as Records from '../records.mjs';
// Isolated integer simulation. No disk, network, ledger, faucet or live validator imports.
import { createPublicKey, generateKeyPairSync, sign, verify } from 'node:crypto'

interface VoteBody { laboratory:string; validator:string; epoch:number; height:number; round:number; target:string }
interface LabVote extends VoteBody { signature:string }
interface Candidate { id:string; operator:string; self:number; delegated:number; weight:number }
interface Lot {
  account:string; validator:string; units:number; activeAt:number; exitAt:number|null; unlockAt:number|null;
}
interface Configuration {
  laboratory:string; balances:Record<string,number>; validators:{id:string;operator:string;publicKey:string}[];
  seats:number; minimumSelfBond:number; unbondEpochs:number; penaltyBps:number;
}

const check: Records.Assert = (condition, message) => { if (!condition) throw new Error(message) }
const positive = (n:number) => Number.isSafeInteger(n) && n > 0
const nonnegative = (n:number) => Number.isSafeInteger(n) && n >= 0 && !Object.is(n, -0)
const identifier = (name:unknown) => typeof name === 'string' && /^[A-Za-z][A-Za-z0-9_-]{0,39}$/.test(name)
const order = (a:string, b:string) => a < b ? -1 : a > b ? 1 : 0
const total = (values:number[]) => values.reduce((sum, n) => sum + n, 0)
const active = (lot:Lot, epoch:number) => lot.activeAt <= epoch && (lot.exitAt === null || epoch < lot.exitAt)
const minimumVotes = (weight:number) => Number(2n * BigInt(weight) / 3n + 1n)

export function makeLabIdentity() {
  const { publicKey, privateKey } = generateKeyPairSync('ml-dsa-65')
  return { publicKey: publicKey.export({ type: 'spki', format: 'der' }).toString('base64'), privateKey }
}

function decodeKey(text:string) {
  check(typeof text === 'string' && text.length <= 2732, 'Invalid laboratory public key')
  const key = createPublicKey({ key: Buffer.from(text, 'base64'), type: 'spki', format: 'der' })
  check(key.asymmetricKeyType === 'ml-dsa-65' &&
    key.export({ type: 'spki', format: 'der' }).toString('base64') === text, 'Expected a canonical ML-DSA-65 key')
  return key
}

function message({ laboratory, validator, epoch, height, round, target }:VoteBody) {
  check(identifier(laboratory) && identifier(validator), 'Invalid laboratory or validator ID')
  check(positive(epoch) && positive(height) && nonnegative(round), 'Invalid vote coordinates')
  check(typeof target === 'string' && /^[a-f0-9]{64}$/.test(target), 'Invalid vote target')
  // A lab vote has a separate namespace from every live protocol message.
  return Buffer.from(JSON.stringify(['OTH/STAKING-LAB/1', laboratory, validator, epoch, height, round, target]))
}

export function signLabVote(privateKey:import('node:crypto').KeyObject, fields:VoteBody) {
  check(privateKey?.asymmetricKeyType === 'ml-dsa-65' && privateKey.type === 'private', 'Expected a lab signing key')
  const { laboratory, validator, epoch, height, round, target } = fields
  const vote = { laboratory, validator, epoch, height, round, target }
  return { ...vote, signature: sign(null, message(vote), privateKey).toString('base64') }
}

export function createLab({
  laboratory, balances, validators, seats, minimumSelfBond, unbondEpochs, penaltyBps,
}:Configuration) {
  check(identifier(laboratory), 'Give this simulation a laboratory ID')
  check(Array.isArray(validators) && validators.length > 0, 'Expected a candidate registry')
  check(positive(seats) && seats <= validators.length && positive(minimumSelfBond), 'Invalid election rules')
  check(positive(unbondEpochs) && unbondEpochs <= 365 && positive(penaltyBps) && penaltyBps <= 10000,
    'Invalid unbonding delay or penalty')
  const free = new Map(Object.entries<number>(balances).sort(([a], [b]) => order(a, b)))
  for (const [account, n] of free) check(identifier(account) && nonnegative(n), 'Invalid opening balance')
  const initial = total([...free.values()])
  check(positive(initial), 'Opening balances must sum to a safe positive integer')
  const registry = new Map<string,{id:string;operator:string;key:ReturnType<typeof decodeKey>}>()
  const owners = new Set(), keys = new Set()
  for (const { id, operator, publicKey } of validators) {
    check(identifier(id) && free.has(operator), 'Unknown operator or invalid candidate')
    check(!registry.has(id) && !owners.has(operator) && !keys.has(publicKey), 'Duplicate validator, operator or key')
    registry.set(id, { id, operator, key: decodeKey(publicKey) })
    owners.add(operator)
    keys.add(publicKey)
  }

  let epoch = 0, lots:Lot[] = [], withheld = 0
  const history = new Map<number,Candidate[]>([[0, []]])
  const disqualified = new Set()

  function balancesByPhase() {
    const totals = { available: total([...free.values()]), pending: 0, bonded: 0, unbonding: 0, withheld }
    for (const lot of lots) {
      if (epoch < lot.activeAt) totals.pending += lot.units
      else if (active(lot, epoch)) totals.bonded += lot.units
      else totals.unbonding += lot.units
    }
    check(total(Object.values(totals)) === initial, 'Conservation failure')
    return totals
  }

  function delegate(account:string, validator:string, units:number) {
    check(free.has(account) && registry.has(validator), 'Unknown account or validator')
    check(!disqualified.has(validator), 'Candidate disqualified')
    check(positive(units) && units <= free.get(account)!, 'Invalid or insufficient available units')
    free.set(account, free.get(account)! - units)
    lots.push({ account, validator, units, activeAt: epoch + 1, exitAt: null, unlockAt: null })
    balancesByPhase()
  }

  function queueExit(lot:Lot) {
    lot.exitAt = epoch + 1
    lot.unlockAt = lot.exitAt + unbondEpochs
  }

  function undelegate(account:string, validator:string, units:number) {
    const eligible = lots.filter(lot => lot.account === account && lot.validator === validator &&
      lot.exitAt === null && active(lot, epoch))
    check(positive(units) && units <= total(eligible.map(lot => lot.units)), 'Insufficient active units for exit')
    let remaining = units
    for (const lot of eligible) {
      if (remaining === 0) break
      const remove = Math.min(remaining, lot.units)
      if (remove === lot.units) queueExit(lot)
      else {
        lot.units -= remove
        const exitLot = { ...lot, units: remove }
        queueExit(exitLot)
        lots.push(exitLot)
      }
      remaining -= remove
    }
    balancesByPhase()
    return { exitAt: epoch + 1, unlockAt: epoch + 1 + unbondEpochs }
  }

  function elect() {
    const candidates = new Map<string,Candidate>()
    for (const { id, operator } of registry.values()) {
      candidates.set(id, { id, operator, self: 0, delegated: 0, weight: 0 })
    }
    for (const lot of lots) {
      if (!active(lot, epoch)) continue
      const c = candidates.get(lot.validator)!
      c[lot.account === c.operator ? 'self' : 'delegated'] += lot.units
      c.weight += lot.units
    }
    return [...candidates.values()].filter(c => !disqualified.has(c.id) && c.self >= minimumSelfBond)
      .sort((a, b) => b.weight - a.weight || order(a.id, b.id)).slice(0, seats)
  }

  function advanceEpoch() {
    check(Number.isSafeInteger(epoch + unbondEpochs + 2), 'Epoch counter exhausted')
    ++epoch
    lots = lots.filter(lot => {
      if (lot.unlockAt === null || lot.unlockAt > epoch) return true
      free.set(lot.account, free.get(lot.account)! + lot.units)
      return false
    })
    history.set(epoch, elect())
    history.delete(epoch - unbondEpochs - 1)
    return snapshot()
  }

  function authenticate(vote:LabVote) {
    const data = message(vote)
    check(vote.laboratory === laboratory, 'Wrong laboratory')
    const elected = history.get(vote.epoch)?.find(c => c.id === vote.validator)
    check(elected, 'Validator was not elected or evidence window has closed')
    check(typeof vote.signature === 'string' && vote.signature.length === 4412, 'Invalid vote signature')
    const bytes = Buffer.from(vote.signature, 'base64')
    check(bytes.length === 3309 && bytes.toString('base64') === vote.signature &&
      verify(null, data, registry.get(vote.validator)!.key, bytes), 'Invalid vote signature')
    return elected
  }

  function tally(votes:LabVote[]) {
    check(Array.isArray(votes) && votes.length <= seats, 'Invalid vote count')
    const seen = new Set()
    const first = votes[0]
    let signedWeight = 0
    for (const vote of votes) {
      check(vote.epoch === epoch && vote.height === first.height && vote.round === first.round &&
        vote.target === first.target, 'Expected one current-epoch proposal')
      const { id, weight } = authenticate(vote)
      check(!seen.has(id) && !disqualified.has(id), 'Duplicate or disqualified vote')
      seen.add(id)
      signedWeight += weight
    }
    const totalWeight = total(history.get(epoch)!.map(c => c.weight))
    const requiredWeight = minimumVotes(totalWeight)
    return { totalWeight, signedWeight, requiredWeight, passes: totalWeight > 0 && signedWeight >= requiredWeight }
  }

  function reportDoubleVote(a:LabVote, b:LabVote) {
    const offender = authenticate(a)
    authenticate(b)
    check(a.validator === b.validator && a.epoch === b.epoch && a.height === b.height &&
      a.round === b.round && a.target !== b.target, 'Expected conflicting votes at the same coordinates')
    const { id, operator, self } = offender
    check(!disqualified.has(id), 'Offender already disqualified')
    // The evidence window ends before a bond from the offending epoch can unlock.
    // Charge self-bond lots only, even when an operator has already requested exit.
    const held = lots.filter(lot => lot.account === operator && lot.validator === id && active(lot, a.epoch))
    check(total(held.map(lot => lot.units)) === self, 'Historical self-bond mismatch')
    const penalty = Number((BigInt(self) * BigInt(penaltyBps) + 9999n) / 10000n)
    let left = penalty
    for (const lot of held) {
      const deduction = Math.min(left, lot.units)
      lot.units -= deduction
      left -= deduction
    }
    withheld += penalty
    disqualified.add(id)
    lots = lots.filter(lot => {
      if (lot.units === 0) return false
      if (lot.validator !== id) return true
      if (lot.activeAt > epoch) {
        free.set(lot.account, free.get(lot.account)! + lot.units)
        return false
      }
      if (lot.exitAt === null) queueExit(lot)
      return true
    })
    balancesByPhase()
    return { validator: id, offenseEpoch: a.epoch, reportedEpoch: epoch, operatorPenalty: penalty }
  }

  function snapshot() {
    const committee = history.get(epoch)!
    return structuredClone({
      laboratory, epoch, initial,
      rules: { seats, minimumSelfBond, unbondEpochs, penaltyBps },
      committee, electedWeight: total(committee.map(c => c.weight)),
      disqualified: [...disqualified].sort(), balances: Object.fromEntries(free),
      totals: balancesByPhase(), lots,
    })
  }

  return Object.freeze({ delegate, undelegate, advanceEpoch, snapshot, tally, reportDoubleVote })
}
