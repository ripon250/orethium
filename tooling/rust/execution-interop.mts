import type {Action,Transaction} from '../backend/records.mjs'
type Signer = {publicKey:string; privateKey:string; address:string}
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
import { generateKeyPairSync, sign } from 'node:crypto'
import { safeIntent } from '../web/safe-intent.js'
import { examples } from '../runtime/index.mjs'
import { envelopeSigner } from '../ledger/envelope.mjs'
import { buildPublication } from '../web/publication.js'
import { stateRoot, genesisBlock, buildBlock, voteBytes } from '../network/protocol.mjs'

if (!process.argv[2]) throw Error('Supply the path to the compiled native Rust example')
const executable = resolve(process.argv[2])
const bank = generateFastWallet()
const staker = generateFastWallet()
const shop = generateEnvelopeWallet(3)
const validators = Array.from({ length: 7 }, () => generateFastWallet())

function altered(tx:Transaction, offset: number) {
  const sig = Buffer.from(tx.signature, 'base64')
  sig[offset] ^= 1
  return { ...tx, signature: sig.toString('base64') }
}

for (const count of [4, 7]) {
  const seats = validators.slice(0, count)
  const keys = seats.map(w => w.publicKey)
  let state = createDevGenesis(bank.address, keys)
  const initialRoot = stateRoot(state)
  const blocks:{timestamp:number,txs:Transaction[],root:string,order:number[],reject:Transaction[][]}[] = []
  const send = (who:Signer, action:Action, offset = 1) =>
    signTx(who, (state.accounts[who.address]?.nonce ?? 0) + offset, { network: state.network, ...action })
  const next = (txs:Transaction[] = [], reject:Transaction[][] = [], elapsed = 1000) => {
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

  // Exercise wallet policies and virtual assets against exactly the same
  // signed bytes, including dependent transitions within a single block.
  const expiresAt = state.timestamp + 7 * 86_400_000
  const [alice, bob, carol] = seats
  const symbol = 'TEST'
  const profile = { description: 'Utility\nasset', website: 'https://example.com', x: 'https://x.com/orethium_qt', logo: '' }
  const createToken = { type: 'createToken', symbol, name: 'Demo', supply: 1_000_000_000, tiered: true, feePolicy: { mode: 'holders' }, profile }
  const issue = send(staker, { type: 'issueNft', name: 'Stone', uri: 'ipfs://metadata' }, 2)
  const proposal = send(shop, { type: 'propose', title: 'Update node software' })
  next([send(staker, createToken), issue, proposal], [
    [send(staker, { ...createToken, symbol: 'OTH' })],
    [send(staker, { ...createToken, profile: { website: 'http://example.org' } })],
    [send(staker, { ...createToken, creatorFeeBps: 300 })],
  ])
  const lock = send(staker, { type: 'lockToken', symbol, amount: 25000, unlockAt: state.timestamp + 2500 }, 3)
  const approve = { type: 'approveToken', symbol, spender: alice.address, amount: 2000, expiresAt, expected: 0 }
  const vote = { type: 'vote', id: proposal.id, yes: true }
  next([
    send(staker, { type: 'createPool', symbol, oth: 500_000_000, token: 100_000_000 }),
    send(staker, approve, 2), lock,
    send(staker, { type: 'transferNft', id: issue.id, to: bob.address }, 4),
    send(staker, { type: 'sendToken', symbol, to: shop.address, amount: 100_000 }, 5),
    send(staker, vote, 6),
  ])
  const delegated = { type: 'transferFromToken', symbol, owner: staker.address, to: shop.address, amount: 200, expected: 1 }
  const swap = { type: 'swap', symbol, side: 'buy', amount: 10_000_000, minOut: 1, expiresAt, maxCreatorFeeMilliPct: 950 }
  const unlock = { type: 'unlockToken', symbol, id: lock.id }
  next([send(bank, swap), send(alice, delegated), send(staker, { type: 'burnToken', symbol, amount: 3 })], [
    [send(bank, { ...swap, maxCreatorFeeMilliPct: 1 })], [send(staker, vote)],
    [send(alice, { ...delegated, expected: 0 })], [send(staker, unlock)],
  ])
  next([send(staker, unlock), send(bank, { ...swap, side: 'sell', amount: 500_000 }),
    send(staker, { type: 'revokeToken', symbol, spender: alice.address, expected: 2 }, 2)])
  const createVault = send(staker, { type: 'createMultisig', members: [staker.address, bob.address], amount: 10000, threshold: 2 })
  const grant = send(staker, { type: 'grant', agent: bob.address, to: shop.address, amount: 200, expiresAt, periodMs: 2000 }, 2)
  const sponsor = send(staker, { type: 'sponsor', beneficiary: bank.address, amount: 1000, expiresAt }, 3)
  const deploy = { type: 'deploy', code: examples[0].code, name: 'Running total' }
  next([createVault, grant, sponsor, send(bank, deploy)])
  const contract = Object.keys(state.contracts)[0]
  const invoke = { type: 'call', id: contract, input: 2147483647 }
  const pay = send(staker, { type: 'proposePayment', vault: createVault.id, to: shop.address, amount: 5000 })
  const approval = { type: 'approvePayment', id: pay.id }
  const relay = { type: 'relay', id: sponsor.id, to: shop.address, amount: 120, memo: 'sponsor-cafefeed' }
  const spend = { type: 'spend', id: grant.id, amount: 200 }
  next([pay, send(bank, relay), send(bob, spend), send(bank, invoke, 2)], [
    [send(bank, deploy)], [send(shop, { ...deploy, code: 'AAAA' })],
    [send(bob, spend), send(bob, spend, 2)],
    [send(bank, { ...invoke, input: 2147483648 })],
  ])
  next([send(bob, approval), send(bob, spend, 2), send(shop, { ...invoke, input: 1 })], [
    [send(staker, approval)], [send(bank, relay)], [send(carol, approval)],
  ])
  assert.equal(state.contracts[contract].value, -2147483648)
  const { privateKey, publicKey } = generateKeyPairSync('slh-dsa-sha2-128s')
  const savings = (action:Action) => {
    const nonce = state.accounts[staker.address].nonce + 1
    const intent = safeIntent(state.network, staker.address, nonce, action)
    return { ...action, proof: sign(null, Buffer.from(intent), privateKey).toString('hex') }
  }
  const key = publicKey.export({ format: 'raw-public' }).toString('hex')
  const save = send(staker, savings({ type: 'createSafe', amount: 10000, key }))
  next([save, send(staker, { type: 'revoke', id: grant.id }, 2), send(staker, { type: 'revokeSponsor', id: sponsor.id }, 3)])
  const withdraw = savings({ type: 'withdrawSafe', id: save.id, amount: 1000, to: shop.address })
  next([send(staker, withdraw)], [
    [send(staker, { ...withdraw, amount: 999 })], [send(bob, spend)],
  ])
  const alternate = generateFastWallet()
  const replacement = generateFastWallet()
  const rotate = { type: 'rotate', newKey: alternate.address }
  next([send(staker, rotate)])
  const accept = { type: 'acceptRotation', owner: staker.address }
  next([send(alternate, accept)], [[send(bob, accept)]])
  const rotated = { ...alternate, address: staker.address }
  const guardians = { type: 'guardians', guardians: [alice.address, carol.address], threshold: 2 }
  next([send(rotated, guardians)], [[send(staker, guardians)]])
  const recover = { type: 'recover', owner: staker.address, newKey: replacement.address }
  const take = { type: 'claim', owner: staker.address }
  next([send(alice, recover), send(carol, recover)], [[send(bob, recover)], [send(alice, recover), send(alice, recover, 2)]])
  next([], [[send(replacement, take)]])
  next([send(replacement, take)], [], 86_400_000)
  const recovered = { ...replacement, address: staker.address }
  next([send(recovered, { type: 'transfer', to: shop.address, amount: 25 })], [[send(rotated, guardians)]])
  while (state.height < 40) next()
  assert(state.tokens[symbol].lastPayout?.total > 0)

  // Compare all escrow buckets, fee routing and rounding across boundaries.
  const day = 86_400_000
  const expires = state.timestamp + day
  const second = { type: 'createToken', symbol: 'SECOND', supply: 1_000_000_000, name: 'Split',
    creatorFeeBps: 400, feePolicy: { mode: 'split', shares: [
      { address: alice.address, bps: 3333 }, { address: bob.address, bps: 6667 },
    ] } }
  const add = { type: 'addLiquidity', symbol, shares: 1000, oth: 100_000_000, token: 1_000_000, expiresAt: expires }
  const remove = { ...add, type: 'removeLiquidity', oth: 1, token: 1 }
  const order = { type: 'placeOrder', side: 'sell', symbol, oth: 100000, token: 1000, maxCreatorFeeMilliPct: 950, expiresAt: expires }
  const place = send(recovered, order, 2)
  next([send(recovered, add), place, send(bank, second), send(bank, {
    type: 'createPool', symbol: 'SECOND', oth: 1_000_000_000, token: 10_000_000,
  }, 2)], [[send(recovered, remove)]])
  const fill = { ...order, type: 'fillOrder', id: place.id }
  const route = { type: 'swapRoute', symbol, outputSymbol: 'SECOND', amount: 100_000,
    minBridge: 1, minOut: 1, expiresAt: state.timestamp + 10_000, sellFeeCap: 950, buyFeeCap: 4000 }
  const bid = send(bank, { ...order, side: 'buy' }, 2)
  next([send(recovered, remove), send(bank, fill), bid, send(recovered, route, 2)], [
    [send(recovered, fill)], [send(bank, { ...fill, token: 101 })],
    [send(recovered, { ...route, buyFeeCap: 3999 })],
  ])
  const stream = send(recovered, { type: 'fundStream', to: shop.address, amount: 1701, symbol,
    reference: 'Sale', startsAt: state.timestamp + 1000, cliffAt: state.timestamp + 3000, endsAt: state.timestamp + 6000 })
  const milestone = send(recovered, { type: 'fundMilestone', to: shop.address, amount: 1001,
    stages: 3, reference: 'Proposal', expiresAt: state.timestamp + 5000 }, 2)
  next([stream, milestone, send(bank, { type: 'cancelOrder', id: bid.id })])
  const claimStream = { type: 'claimStream', id: stream.id }
  const stage = { type: 'releaseMilestone', id: milestone.id, stage: 1 }
  next([send(recovered, stage)], [[send(shop, claimStream)], [send(recovered, { ...stage, stage: 2 })]])
  next([send(shop, claimStream)])
  next([send(shop, claimStream), send(recovered, { type: 'refundMilestone', id: milestone.id })], [], 3000)

  const contact = { type: 'shieldAdd', to: shop.address }
  const restricted = { type: 'shieldTrusted', mode: 'enable' }
  next([send(recovered, contact)])
  next([], [[send(recovered, restricted)]])
  const delayed = { type: 'shieldSend', amount: 1000, to: shop.address, delayMs: 30000 }
  const reservation = send(recovered, delayed, 2)
  const cancel = send(recovered, delayed, 3)
  next([send(recovered, restricted), reservation, cancel], [], day)
  const release = { type: 'shieldRelease', id: reservation.id }
  const exit = send(recovered, { type: 'shieldTrusted', mode: 'schedule' }, 2)
  next([send(recovered, { type: 'shieldCancel', id: cancel.id }), exit], [
    [send(shop, release)], [send(recovered, { ...delayed, to: bank.address })],
  ])
  const disable = { type: 'shieldTrusted', mode: 'disable', id: exit.id }
  next([send(shop, release)], [[send(recovered, disable)]], 30000)
  next([send(recovered, disable), send(recovered, { type: 'shieldRemove', to: shop.address }, 2)], [], day)
  const nomination = send(alice, { type: 'shieldNominate', backup: bob.address })
  const standby = { type: 'shieldEnroll', owner: alice.address, id: nomination.id }
  next([nomination, send(bob, standby)])
  const freeze = send(bob, { ...standby, type: 'shieldFreeze' })
  next([], [[freeze]])
  next([freeze], [], day)
  const takeover = { type: 'shieldRecover', owner: alice.address, id: freeze.id }
  next([], [[send(bob, takeover)], [send(alice, { type: 'limit', amount: 1 })]])
  next([send(bob, takeover)], [], day)
  assert.equal(state.accounts[alice.address].controller, bob.address)

  // Verify publication commitments, sealed-note quota and registry revisions.
  const post = await buildPublication({
    kind: 'text', title: 'Status', caption: 'Update ✨', file: undefined, recipient: undefined,
  })
  const note = { type: 'sealedNote', to: shop.address, iv: Buffer.alloc(12).toString('base64'),
    ciphertext: Buffer.alloc(18).toString('base64') }
  const cert = send(recovered, { type: 'certifyFile', title: 'Release', digest: 'b'.repeat(64), size: 123, kind: 'software' }, 3)
  const name = 'sample.oth'
  const registration = send(bank, { type: 'registerName', name })
  next([send(recovered, post), send(recovered, note, 2), cert, registration], [
    [send(recovered, { ...post, caption: 'Changed' })],
    [send(recovered, note), send(recovered, note, 2)],
    [send(bank, { type: 'registerName', name: 'wallet.oth' })],
  ])
  const toName = { type: 'sendName', name, revision: registration.id, to: bank.address, amount: 100 }
  const offer = send(bank, { type: 'offerName', name, revision: registration.id, to: shop.address })
  const request = { type: 'requestPay', to: shop.address, amount: 123, reference: 'bill_1001', expiresAt: state.timestamp + 10000 }
  next([send(recovered, toName), offer, send(recovered, { type: 'revokeFile', id: cert.id }, 2), send(recovered, request, 3)])
  next([send(shop, { type: 'acceptName', name, revision: offer.id })], [
    [send(recovered, toName)], [send(recovered, request)],
  ])

  const describe = { title: 'Review', summary: 'Check economics' }
  const change = send(recovered, { ...describe, type: 'proposeChange', category: 'community', digest: 'e'.repeat(64) })
  const grantMotion = send(recovered, { ...describe, type: 'fundProposal', to: shop.address, amount: 3333 }, 2)
  const target = send(recovered, { ...describe, type: 'proposeTarget' }, 3)
  const service = send(recovered, { ...describe, type: 'fundService', to: shop.address, amount: 2222,
    role: 'archive', evidence: 'a'.repeat(64) }, 4)
  const motions = [grantMotion, target, service]
  if (count === 7) motions.push(send(recovered, { ...describe, type: 'upgradePayouts' }, 5))
  next([change, ...motions])
  const ballot = (motion:Transaction, yes = true) => ({ type: 'voteChange', id: motion.id, yes })
  next([change, ...motions].map((m, i) => send(recovered, ballot(m, m !== service), i + 1)))
  const execute = (m:Transaction) => ({ type: 'executeChange', id: m.id })
  next([], [[send(recovered, ballot(target))], [send(shop, execute(target))]])
  next(motions.map((m, i) => send(shop, execute(m), i + 1)), [[send(shop, execute(change))]], 9 * day)
  assert.equal(state.changes[service.id].settled.outcome, 'refunded')
  assert.equal(state.changes[grantMotion.id].settled.outcome, 'released')
  assert.equal(state.difficulty.bits, 18)
  const epochStart = state.economy.epoch
  while (state.economy.epoch < epochStart + 2) next()

  // This deliberately conflicting fixture uses disposable devnet seats only.
  const genesis = createDevGenesis(bank.address, keys)
  const parent = genesisBlock(genesis, keys)
  const evidence = (timestamp: number, wallet:Signer) => {
    const { block } = buildBlock(parent, genesis, [], timestamp, applyBlock)
    const signer = envelopeSigner(4, wallet.publicKey, wallet.privateKey)
    return JSON.stringify({ ...block, votes: [{ id: 1, signature: signer.sign(voteBytes(1, block.hash)) }] })
  }
  const report = { type: 'reportDoubleVote', validator: 1, first: evidence(1000, alice), second: evidence(2000, alice) }
  next([send(bank, report)], [
    [send(bank, { ...report, first: report.second })],
    [send(bank, { ...report, second: evidence(2000, bob) })],
  ])
  next([], [[send(bank, report)]])
  assert.equal(state.economy.validators[0].slashed, 1_000_000_000)

  const input = JSON.stringify({ treasury: bank.address, keys, root: initialRoot, blocks })
  const result = execFileSync(executable, [], { input, windowsHide: true, encoding: 'utf8' })
  const rejected = blocks.reduce((sum, block) => sum + block.reject.length, 0)
  assert.equal(result.trim(), 'PASS ' + count + ' seats, ' + blocks.length + ' state roots and leader orders, ' + rejected + ' rejected proposals')
  console.log(result.trim())
}
