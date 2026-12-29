type Observation={epoch:number;committee:{id:string,weight:number}[];totals:Record<string,number>};
import { createHash } from 'node:crypto'
import { createLab, makeLabIdentity, signLabVote } from './index.mjs'

// Keys and signatures are fresh for each run. Only reproducible aggregate outcomes are published.
export function runScenario() {
  const laboratory = 'ElectionExample'
  const operators = { A: 'Alice', B: 'Bob', C: 'Cara', D: 'Dara' }
  const identities = Object.fromEntries(Object.keys(operators).map(id => [id, makeLabIdentity()]))
  const validators = Object.entries(operators).map(([id, operator]) => ({
    id, operator, publicKey: identities[id].publicKey,
  }))
  const balances = { Alice: 1000, Bob: 1000, Cara: 1000, Dara: 1000, Guest: 1000 }
  const rules = { seats: 3, minimumSelfBond: 100, unbondEpochs: 2, penaltyBps: 1000 }
  const model = createLab({ laboratory, validators, balances, ...rules })
  const levels:Observation[] = []
  const record = (state:Observation) => levels.push({
    epoch: state.epoch,
    committee: state.committee.map(({ id, weight }) => ({ id, weight })),
    totals: state.totals,
  })
  const vote = (validator: string, epoch: number, proposal = 'first') => signLabVote(identities[validator].privateKey, {
    laboratory, validator, epoch, height: epoch, round: 0,
    target: createHash('sha3-256').update(proposal).digest('hex'),
  })

  const openingBonds:[string,string,number][] = [
    ['Alice', 'A', 300], ['Bob', 'B', 200], ['Cara', 'C', 200], ['Dara', 'D', 100],
    ['Guest', 'B', 100], ['Guest', 'C', 100],
  ]
  for (const bond of openingBonds) model.delegate(...bond)
  record(model.snapshot())
  record(model.advanceEpoch())
  const v1 = ['A', 'B', 'C'].map(id => vote(id, 1))
  const exactTwoThirds = model.tally(v1.slice(0, 2))
  const unanimous = model.tally(v1)
  const exit = model.undelegate('Bob', 'B', 200)
  record(model.advanceEpoch())
  const evidence = model.reportDoubleVote(v1[1], vote('B', 1, 'other'))
  model.delegate('Guest', 'D', 250)
  record(model.advanceEpoch())
  const minority = model.tally([vote('A', 3), vote('C', 3)])
  const majority = model.tally([vote('A', 3), vote('D', 3)])
  record(model.advanceEpoch())
  const final = model.advanceEpoch()
  record(final)
  return {
    scope: 'Synthetic laboratory units only. No live OTH, issuance, rewards, or network changes.',
    inputs: { operators, balances, rules, openingBonds },
    epoch1: { exactTwoThirds, unanimous, operatorExit: { operator: 'Bob', units: 200, ...exit } },
    epoch2: { evidence, newDelegation: ['Guest', 'D', 250] },
    epoch3: { votesAC: minority, votesAD: majority },
    epochs: levels,
    final: {
      availableByAccount: final.balances, disqualified: final.disqualified,
      openingUnits: final.initial, accountedUnits: Object.values(final.totals).reduce((a, b) => a + b, 0),
    },
  }
}
