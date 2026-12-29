// Compare independently computed roots and weighted leaders on the same
// public, signed transactions. Disposable private keys stay in this process.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { resolve } from 'node:path'
import {
  applyBlock, createDevGenesis, generateEnvelopeWallet, generateFastWallet, generateWallet, signTx,
} from '../ledger/index.mjs'
import { leaderOrder, participationAction } from '../ledger/economy.mjs'
import { planDigest } from '../ledger/atomic.mjs'
import { miningChallenge, validProof } from '../ledger/mining.mjs'
import { stateRoot } from '../network/protocol.mjs'

if (!process.argv[2]) throw Error('Supply the path to the compiled native Rust example')
const executable = resolve(process.argv[2])
const bank = generateFastWallet()
const staker = generateFastWallet()
const shop = generateEnvelopeWallet(3)
const validators = Array.from({ length: 7 }, () => generateFastWallet())

function altered(tx, offset) {
  const sig = Buffer.from(tx.signature, 'base64')
  sig[offset] ^= 1
  return { ...tx, signature: sig.toString('base64') }
}

for (const count of [4, 7]) {
  const seats = validators.slice(0, count)
  const keys = seats.map(w => w.publicKey)
  let state = createDevGenesis(bank.address, keys)
  const initialRoot = stateRoot(state)
  const blocks = []
  const send = (who, action, offset = 1) =>
    signTx(who, (state.accounts[who.address]?.nonce ?? 0) + offset, { network: state.network, ...action })
  const next = (txs = [], reject = [], elapsed = 1000) => {
    const timestamp = state.height === 0 ? Date.UTC(2024, 1, 29) : state.timestamp + elapsed
    const order = leaderOrder(state)
    for (const candidate of reject) {
      assert.throws(() => applyBlock(state, candidate, state.height + 1, timestamp))
    }
    state = applyBlock(state, txs, state.height + 1, timestamp)
    blocks.push({ timestamp, txs, root: stateRoot(state), order, reject })
  }
  const checkIn = () => seats.map((w, i) => send(w, participationAction(state, i + 1)))
  const opening = {
    type: 'multiTransfer', memo: '✨-deadbeef',
    payments: [{ to: staker.address, amount: 1_000_000_000_000 }, { to: shop.address, amount: 1000 }],
  }
  const first = send(bank, opening)
  next([first], [
    [altered(first, 1)], [altered(first, 3310)], [first, first],
    [send(bank, { ...opening, network: '0'.repeat(64) })],
    [send(generateWallet(), { type: 'limit', amount: 1 })],
  ])
  next(checkIn(), [[first], [send(bank, opening)]])
  next([
    send(staker, { type: 'stake', validator: 2, amount: 100_000_000_000 }),
    send(shop, { type: 'transfer', to: bank.address, amount: 400 }),
  ])
  const start = state.timestamp
  const create = { type: 'createEscrow', amount: 1000, unlockAt: start + 1500, expiresAt: start + 8000 }
  const claim = send(staker, { ...create, to: shop.address })
  const refund = send(staker, { ...create, to: bank.address, amount: 2000, expiresAt: start + 4000 }, 2)
  next([claim, refund])
  next([send(shop, { type: 'claimEscrow', id: claim.id })], [
    [send(staker, { type: 'refundEscrow', id: refund.id })],
    [send(shop, { type: 'claimEscrow', id: refund.id })],
  ])
  next([send(staker, { type: 'limit', amount: 20000 })])
  next([send(staker, { type: 'refundEscrow', id: refund.id })], [
    [send(staker, { type: 'transfer', to: bank.address, amount: 20001 })],
  ])
  const actions = [
    { type: 'transfer', amount: 111, to: shop.address, memo: 'alpha' },
    { type: 'transfer', amount: 222, to: bank.address },
  ]
  const header = { parts: 2, plan: planDigest(actions), until: state.timestamp + 120000 }
  next([send(staker, { ...header, ...actions[0], type: 'atomicTransfer', part: 0, prevHeight: 0 })])
  const final = { ...header, ...actions[1], type: 'atomicTransfer', part: 1, prevHeight: state.height }
  next([send(staker, final)], [[send(staker, { ...final, amount: 223 })]])

  // Height ten is a boundary. The signature covers the previous epoch.
  const epoch = state.economy.epoch
  const challenge = miningChallenge(state.network, staker.address, state.accounts[staker.address].nonce + 1, epoch)
  let solution = 0
  while (solution < 0xffffffff && !validProof(challenge, solution)) solution++
  assert(validProof(challenge, solution))
  const proof = { type: 'mine', epoch, solution }
  next([send(staker, proof)], [[send(staker, { ...proof, epoch: epoch + 1 })]])
  next([send(staker, { type: 'limit', amount: 0 })])
  next(checkIn())
  next([send(staker, { type: 'unstake', validator: 2, amount: 1000 })], [
    [send(staker, { type: 'unstake', validator: 1, amount: 1 })],
  ])
  const payouts = [staker, shop].map(w => ({ type: 'multiTransfer', payments: [{ to: w.address, amount: 1 }] }))
  next(payouts.map((act, part) => send(bank, {
    ...act, type: 'atomicPayout', part, parts: 2, plan: planDigest(payouts),
    prevHeight: 0, until: state.timestamp + 120000,
  }, part + 1)))
  while (state.height < 20) next()
  next([send(staker, { type: 'claimRewards' }), send(seats[3], { type: 'claimRewards' })], [], 86_400_000)

  const input = JSON.stringify({ treasury: bank.address, keys, root: initialRoot, blocks })
  const result = execFileSync(executable, [], { input, windowsHide: true, encoding: 'utf8' })
  assert.equal(result.trim(), 'PASS ' + count + ' seats, 21 state roots and leader orders, 13 rejected proposals')
  console.log(result.trim())
}
