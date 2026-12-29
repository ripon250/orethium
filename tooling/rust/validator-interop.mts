import {fixtureValue} from '../tools/fixture.mjs';
// Run the compiled Rust replica against independently built Node fixtures,
// then follow a real disposable local mesh. All signing stays in this process
// or in the temporary Node validators. Only public data goes to the replica.
import assert from 'node:assert/strict'
import { execFile, execFileSync, spawn } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { mkdtempDisposableSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { promisify } from 'node:util'
import { applyBlock, createDevGenesis, generateFastWallet, signTx, UNIT } from '../ledger/index.mjs'
import { envelopeSigner, FAST } from '../ledger/envelope.mjs'
import { leaderOrder } from '../ledger/economy.mjs'
import { buildBlock, canonical, genesisBlock, quorumFor, voteBytes } from '../network/protocol.mjs'
import { Orethium } from '../sdk/index.mjs'
import { start } from '../server.mjs'

if (!process.argv[2]) throw Error('Pass the path to your compiled oth executable')
const cli = resolve(process.argv[2])
const options = {
  env: process.platform === 'win32' ? { SystemRoot: process.env.SystemRoot } : {},
  windowsHide: true, timeout: 60_000,
}

function fixtures(count: number) {
  const bank = generateFastWallet()
  const owner = generateFastWallet()
  const peers = Array.from({length:count}, () => generateFastWallet())
  const ids = peers.map((_, i) => i + 1)
  const keys = peers.map(peer => peer.publicKey)
  const signers = peers.map(peer => envelopeSigner(FAST, peer.publicKey, peer.privateKey))
  const quorum = quorumFor(count)
  const genesis = createDevGenesis(bank.address, keys)
  const { network } = genesis
  const pin = genesisBlock(genesis, keys)
  const timestamp = Date.now()
  const tx = signTx(bank, 1, {type:'transfer', to:owner.address, amount:2 * UNIT, network})
  const {block, state} = buildBlock(pin, genesis, [tx], timestamp, applyBlock)
  const command = (op: string, data = {}) => ({op, ...data})
  const init = command('init', {state:genesis})
  const prepare = (data:object) => command('prepare', {proposer:1, eligible:ids, block, ...data})
  const commit = (data:object) => command('commit', {block:data})
  const certify = (body:typeof block, voters:number[]) => ({
    ...body, votes:voters.map((id: number) => ({
      id, signature:signers[id-1].sign(voteBytes(id, body.hash)),
    })),
  })
  const certificate = certify(block, ids.slice(0, quorum))
  const rejected = [
    init,
    prepare({proposer:2}),
    prepare({eligible:ids.slice(0, quorum - 1)}),
    prepare({eligible:[...ids, 1]}),
    prepare({block:certificate}),
    commit({...certificate,votes:certificate.votes.slice(1)}),
    commit({...certificate,votes:[certificate.votes[0], ...certificate.votes.slice(0, -1)]}),
    commit({...certificate,prevHash:'0'.repeat(64)}),
    commit({...certificate,height:2}),
  ]
  // These blocks really have a signed quorum and a valid outer commitment.
  // Invalid execution or transaction signatures must still prevent acceptance.
  const recertify = (changes:object) => {
    const {hash, ...body} = {...block, ...changes}
    const next = createHash('sha3-256').update('ORETHIUM/LOCAL-QUORUM/1/BLOCK\0')
      .update(canonical(body)).digest('hex')
    assert.notEqual(next, hash)
    return certify({...body,hash:next}, ids.slice(0,quorum))
  }
  const wrongState = recertify({stateRoot:pin.stateRoot})
  rejected.push(commit(wrongState))
  for (const at of [1, 3310]) {
    const altered = (encoded: string) => {
      const bytes = Buffer.from(encoded, 'base64')
      bytes[at] ^= 1
      return bytes.toString('base64')
    }
    const badVote = structuredClone(certificate)
    badVote.votes[0].signature = altered(badVote.votes[0].signature)
    rejected.push(commit(badVote))
    rejected.push(commit(recertify({txs:[{...tx,signature:altered(tx.signature)}]})))
  }
  const {block:fork} = buildBlock(pin, genesis, [], timestamp + 1, applyBlock)
  const session = [
    command('status'), init, ...rejected, command('status'),
    prepare({proposer:2, eligible:ids.slice(1)}), prepare({}), commit(certificate),
    commit(certificate), commit(certify(fork, ids.slice(0, quorum))),
    command('account', {address:owner.address}),
  ]
  let prior = block, snapshot = state
  const checks = []
  for (let height=2; height<=11; height++) {
    const actions = height === 2
      ? [signTx(owner, 1, {type:'stake',validator:count,amount:UNIT,network})] : []
    const next = buildBlock(prior, snapshot, actions, timestamp + height, applyBlock)
    const ordered = leaderOrder(snapshot)
    const voters = ordered.slice(0, quorum)
    session.push(prepare({proposer:ordered[0], block:next.block}), commit(certify(next.block, voters)))
    checks.push({body:next.block, order:leaderOrder(next.state)})
    snapshot = next.state
    prior = next.block
  }
  const send = (pin: string, rows:object[]) => {
    const input = rows.map(row => JSON.stringify(row) + '\n').join('')
    const text = execFileSync(cli, ['replica', pin], {...options, input, encoding:'utf8'})
    const replies = text.trim().split('\n').map(line => JSON.parse(line))
    assert.equal(replies.length, rows.length)
    return replies
  }
  assert.equal(send('0'.repeat(64), [init])[0].ok, false)
  const replies = send(pin.hash, session)
  const check = (ok: boolean) => {
    const reply = replies.shift()
    assert.equal(reply.ok, ok, reply.error)
    return reply
  }
  check(false)
  const enrolled = check(true)
  assert.equal(enrolled.tip, pin.hash)
  for (const _ of rejected) check(false)
  assert.deepEqual(check(true), enrolled)
  assert.equal(check(true).candidate, block.hash)
  assert.equal(check(true).candidateRoot, block.stateRoot)
  assert.equal(check(true).votes, quorum)
  check(false)
  check(false)
  const account = check(true)
  assert.equal(account.tip, block.hash)
  assert.equal(account.account.balance, 2 * UNIT)
  for (const {body, order} of checks) {
    assert.equal(check(true).candidate, body.hash)
    const committed = check(true)
    assert.equal(committed.stateRoot, body.stateRoot)
    assert.equal(committed.tip, body.hash)
    assert.deepEqual(committed.leaderOrder, order)
  }
  assert.equal(replies.length, 0)
  console.log('PASS •', count, 'seats,', quorum, 'votes, 11 state roots, weighted rotation and tamper rejection')
}

async function live() {
  const temp = mkdtempDisposableSync(join(tmpdir(), 'oth-native-replica-'))
  let server, child
  try {
    server = await start({dir:temp.path, port:0, testnetPort:0, hybridValidators:4,
      password:randomBytes(32).toString('hex')})
    const rpc = new Orethium(server.url)
    const pin = (await rpc.block(0)).hash
    const port = new URL(server.url).port
    const args = ['validate', pin]
    const config = {...options, env:{...options.env, OTH_PORT:port}}
    child = spawn(cli, [...args, '--watch'], {...config, stdio:['ignore','pipe','inherit']})
    const lines = createInterface({input:child.stdout})
    const head = async () => {
      const [line] = await once(lines, 'line', {signal:AbortSignal.timeout(25_000)})
      const data = JSON.parse(line)
      assert.equal(data.ok, true)
      return data
    }
    assert.equal((await head()).tip, pin)
    const to = generateFastWallet().address
    const leader = fixtureValue((await rpc.status()).validators.find(v => v.leader)).id
    await rpc.request('validator', {mode:'stop', id:leader})
    await rpc.faucet(to)
    const receipt = await rpc.block(1)
    assert.equal(receipt.votes.length, 3)
    const progress = await head()
    assert.equal(progress.tip, receipt.hash)
    assert.equal(progress.stateRoot, receipt.stateRoot)
    assert.equal(progress.transactions, 1)
    assert.equal(progress.votes, 3)
    if (process.env.OTH_RUST_VALIDATOR === '1') {
      const active = (await rpc.status()).validators.filter(v => v.online)
      assert.equal(active.length, 3)
      assert(active.every(v => v.traffic.nativeChecks === 1))
      console.log('PASS • All three remaining validators required native acceptance before signing')
    }
    const run = promisify(execFile)
    assert.deepEqual(JSON.parse((await run(cli, args, config)).stdout), progress)
    await assert.rejects(run(cli, ['validate', '0'.repeat(64)], config), /pin mismatch/)
    console.log('PASS • Rust followed an independent Suite 04 mesh through live proposer failover and verified the resulting certificate')
  } finally {
    child?.kill()
    try {await server?.close()} finally {temp.remove()}
  }
}

fixtures(4)
fixtures(7)
await live()
