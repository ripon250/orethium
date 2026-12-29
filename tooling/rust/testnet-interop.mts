import {fixtureValue} from '../tools/fixture.mjs';
type Fixture = {
  status:{quorum:number,validatorSuite:number,profile:string,genesis:string}
  committee:{keys:string[],genesis:import('../backend/records.mjs').DevState}
  'block/2':{votes:{id:number,signature:string}[]}
}
// Local-only compatibility check with independent, disposable seven-seat peers.
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { join, resolve } from 'node:path'
import { promisify } from 'node:util'
import { standaloneDrill } from '../network/server-drill.mjs'
import { generateFastWallet, signTx, UNIT } from '../sdk/index.mjs'
import { startGateway } from '../tools/gateway.mjs'

if (!process.argv[2]) throw new Error('Pass the path to the compiled oth executable')
const cli = resolve(process.argv[2])
const run = promisify(execFile)
const command = (port: string|number) => async (...args:string[]) => (await run(cli, args, {
  env: { ...process.env, OTH_PORT: String(port) }, windowsHide: true,
})).stdout

// Replay copies of public responses locally to check rejection paths without
// changing any gateway data. The verifier must reject every invalid fixture.
async function rejectInvalid(url: string, pin: string) {
  const paths = ['status', 'committee', 'block/0', 'block/1', 'block/2']
  const data = new Map()
  for (const path of paths) {
    const reply = await fetch(url + '/api/' + path)
    assert.equal(reply.status, 200)
    data.set('/api/' + path, await reply.json())
  }
  let fixture:typeof data
  const server = createServer((req, res) => {
    const row = fixture.get(req.url)
    res.writeHead(row ? 200 : 404, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify(row ?? {}))
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  try {
    const address = server.address()
    assert(address && typeof address !== 'string')
    const cmd = command(address.port)
    const reject = async <K extends keyof Fixture>(path: K, change:(record:Fixture[K])=>void, error:RegExp) => {
      fixture = structuredClone(data)
      change(fixture.get('/api/' + path))
      await assert.rejects(cmd('verify', pin), error)
    }
    await reject('status', s => { s.quorum = 3 }, /committee profile/)
    await reject('status', s => { s.validatorSuite = 3 }, /committee profile/)
    await reject('status', s => { s.profile = 'devnet' }, /committee profile/)
    await reject('status', s => { s.genesis = '0'.repeat(64) }, /pin mismatch/)
    await reject('committee', s => { s.keys.pop() }, /committee sizes/)
    await reject('committee', s => { s.genesis.economy.validators[6].address = s.genesis.treasury }, /Validator key mismatch/)
    await reject('block/2', b => { b.votes.pop() }, /quorum bounds/)
    await reject('block/2', b => { b.votes[1] = b.votes[0] }, /duplicate vote/)
    await reject('block/2', b => { b.votes[0].id = 8 }, /validator ID/)
    for (const offset of [1, 3310]) {
      await reject('block/2', b => {
        const sig = Buffer.from(b.votes[0].signature, 'base64')
        sig[offset] ^= 1
        b.votes[0].signature = sig.toString('base64')
      }, /Invalid (ML|SLH)-DSA/)
    }
  } finally {
    await new Promise(done => server.close(done))
  }
}

const { base, peers, enroll, start, stop, converge, query, close } =
  standaloneDrill({ count: 7, privateMode: true })
let gateway:Awaited<ReturnType<typeof startGateway>>|undefined
try {
  const sender = generateFastWallet(), to = generateFastWallet().address
  const { genesis, pin, network } = await enroll(sender.address)
  await Promise.all(peers.map(start))
  await converge(0)
  const payment = (nonce: number) => signTx(sender, nonce, { type: 'transfer', network, to, amount: UNIT })
  await query(peers[0], '/submit', [payment(1)])
  await converge(1)
  const first = await query(peers[0], '/block/1')
  assert.equal(first.votes.length, 7)
  await Promise.all(peers.slice(0, 2).map(stop))
  await converge(1)
  await query(peers[6], '/submit', [payment(2)])
  await converge(2)
  const second = await query(peers[6], '/block/2')
  assert.deepEqual(second.votes.map((v:{id:number}) => v.id).sort(), [3, 4, 5, 6, 7])
  gateway = await startGateway({
    port: 0, profile: 'testnet', pin: genesis, planPin: pin,
    dir: join(base, 'gateway'), origins: peers.map(p => fixtureValue(p.url)),
  })
  const cmd = command(new URL(gateway.url).port)
  const status = await cmd('status', genesis)
  assert.match(status, /PROFILE\s+testnet/)
  assert.match(status, /COMMITTEE\s+7\s+•\s+QUORUM 5/)
  assert.match(status, /READY\s+NOT REPORTED/)
  const unused = generateFastWallet().address
  const hidden = 'ACCOUNT RESPONSE VALID - DETAILS HIDDEN'
  assert.equal((await cmd('account', to, genesis)).trim(), hidden)
  assert.equal((await cmd('account', sender.address, genesis)).trim(), hidden)
  assert.equal((await cmd('account', unused)).trim(), hidden)
  await assert.rejects(cmd('account', '--show', to, genesis), /interactive terminal/)
  const read = async (address: string) => {
    const response = await fetch(fixtureValue(gateway).url + '/api/account/' + address)
    assert.equal(response.status, 200)
    return response.json()
  }
  assert.equal((await read(to)).balance, 2 * UNIT)
  assert.equal((await read(sender.address)).nonce, 2)
  assert.equal((await read(unused)).balance, 0)
  const report = await cmd('verify', genesis)
  assert(report.includes(second.hash))
  assert.match(report, /TX SIGS\s+2/)
  assert.match(report, /VOTES\s+12/)
  const wrong = '0'.repeat(64)
  await assert.rejects(cmd('verify', wrong), /pin mismatch/)
  await assert.rejects(cmd('status', wrong), /pin mismatch/)
  await assert.rejects(cmd('account', to, wrong), /pin mismatch/)
  await rejectInvalid(gateway.url, genesis)
  console.log('PASS • Rust verified seven-seat gateway and two payments with 7 then 5 votes, plus invalid fixtures')
} finally {
  try {
    await gateway?.close()
  } finally {
    await close()
  }
}
