import {fixtureValue} from '../tools/fixture.mjs';
// Run against an isolated, disposable devnet. No current wallet files or
// running node are used. Supply an explicit path to a locally built binary.
import {randomBytes} from 'node:crypto'
import { execFileSync, execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { mkdtempDisposableSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import assert from 'node:assert/strict'
import { start } from '../server.mjs'
import { authenticatedSigner, generateEnvelopeWallet, generateWallet, signTx, UNIT, validAddress, verifyTx } from '../ledger/index.mjs'
import { Orethium } from '../sdk/index.mjs'
import { examples, deploy } from '../runtime/index.mjs'

if (!process.argv[2]) throw new Error('Pass the path of the compiled oth executable')
const cli = resolve(process.argv[2])
const run = promisify(execFile)
const temp = mkdtempDisposableSync(join(tmpdir(), 'orethium-rust-'))
let server:Awaited<ReturnType<typeof start>>|undefined
try {
  server = await start({ dir: temp.path, port: 0 })
  const base=server.url
  const env = { ...process.env, OTH_PORT: new URL(base).port }
  const cmd = async (...args: string[]) => (await run(cli, args, { env, windowsHide: true })).stdout
  const get = async (path: string) => (await fetch(base + '/api/' + path)).json()
  const { token, network } = await get('state')
  const submit = async (path: string, obj:unknown) => {
    const r = await fetch(base + '/api/' + path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-OTH-Local': token },
      body: JSON.stringify(obj),
    })
    const result = await r.json()
    assert(r.ok, result.error)
    return result
  }
  const { hash } = await get('block/0')
  const status = await cmd('status')
  assert.match(status, /CAP\s+1000000000 OTH/)
  assert.match(status, /ISSUED\s+200000000 OTH/)
  assert.match(status, /REWARD\s+3802\.570652 OTH/)
  assert.match(status, /ERA\s+1\/25/)
  assert.match(status, /SLOT\s+1\/2629800/)
  assert.match(await cmd('verify', hash), /PINNED GENESIS/)
  const wallet = generateWallet()
  const { address } = generateWallet()
  for (const addr of [wallet.address, address, (await get('status')).treasury]) {
    assert.equal(addr.length, 61)
    assert.equal(addr.slice(0, 3), 'OTH')
    for (const field of [addr.slice(3, 55), addr.slice(55)]) {
      assert.match(field.replace(/[2-7]/g, ''), /^(?:[A-Z][a-z])*[A-Z]?$/)
    }
    assert.equal(validAddress(addr), true)
    assert.match(await cmd('address', addr), /VALID OTH/)
    const wrongPrefix = 'oth' + addr.slice(3)
    const wrongBody = 'OTH' + addr.slice(3, 55).toUpperCase() + addr.slice(55)
    const wrongCheck = addr.slice(0, 55) + addr.slice(55).replace(/[A-Z]/, (x: string) => x.toLowerCase())
    for (const changed of new Set([wrongPrefix, wrongBody, wrongCheck, addr.toUpperCase()])) {
      if (changed === addr) continue // A checksum can consist entirely of digits.
      assert.equal(validAddress(changed), false)
      await assert.rejects(cmd('address', changed), /Invalid OTH address/)
    }
  }
  await submit('faucet', { to: wallet.address })
  const { name, code } = examples[0]
  const id = deploy({}, wallet.address, code, name)
  const txs = [
    { type: 'transfer', amount: UNIT + 1, to: address, memo: 'Café π • OTH' },
    { type: 'stake', amount: 3 * UNIT },
    { type: 'deploy', name, code },
    { type: 'call', id, input: -17 },
  ].map((action, i) => signTx(wallet, i + 1, {...action,network}))
  await submit('validator', { mode: 'stop', id: 4 })
  await submit('submit', { txs })
  const hidden = 'ACCOUNT RESPONSE VALID - DETAILS HIDDEN'
  assert.equal((await cmd('account', wallet.address)).trim(), hidden)
  assert.equal((await cmd('account', address, hash)).trim(), hidden)
  await assert.rejects(cmd('account', '--show', wallet.address), {
    stdout: '',
    stderr: /^OTH: Account details require an interactive terminal\r?\n$/,
  })
  await assert.rejects(cmd('account', '--show'), /Expected an OTH address/)
  await assert.rejects(cmd('account', wallet.address, hash, 'unexpected'), /Unexpected account arguments/)
  await assert.rejects(cmd('account', 'oth' + wallet.address.slice(3)), /Invalid OTH address/)
  const account = await get('account/' + wallet.address)
  assert.equal(account.address, wallet.address)
  assert.equal(account.balance, 995_999_999)
  assert.equal(account.staked, 3 * UNIT)
  assert.equal(account.nonce, 4)
  assert.equal((await get('account/' + address)).balance, 1_000_001)
  assert.match(await cmd('status'), /3\/4/)
  assert.equal((await get('state')).contracts[id].value, -17)
  const report = await cmd('verify', hash)
  assert.match(report, /TX SIGS\s+5/)
  assert.match(report, /VOTES\s+7/)
  assert.match(report, /HEIGHT\s+2/)
  await assert.rejects(cmd('verify', '0'.repeat(64)), /pin mismatch/)
  if(process.argv[3]){
   const recipient=generateWallet().address
   const tx=JSON.parse(execFileSync(resolve(process.argv[3]),[network,recipient],{input:randomBytes(32),windowsHide:true,encoding:'utf8'}))
   await submit('faucet',{to:tx.from})
   await submit('simulate',{txs:[tx]})
   await submit('submit',{txs:[tx]})
   assert.equal((await get('account/'+recipient)).balance,1_000_003)
   assert.match(await cmd('verify',hash),/TX SIGS\s+7/)
   console.log('PASS • Rust-created transfer admitted by the Node mesh and independently verified')
  }
  const feeRecipient = generateWallet().address
  const symbol = 'SPLIT'
  const launch = [
    {type:'createToken',symbol,name:'Two wallets',supply:1000*UNIT,tiered:true,
      feePolicy:{mode:'split',shares:[{address,bps:7500},{address:feeRecipient,bps:2500}]}},
    {type:'createPool',symbol,oth:200*UNIT,token:500*UNIT},
    {type:'swap',symbol,side:'buy',amount:10*UNIT,minOut:1,expiresAt:Date.now()+60_000,
      maxCreatorFeeMilliPct:300},
  ].map((action,i)=>signTx(wallet,i+5,{network,...action}))
  await submit('submit',{txs:launch})
  assert.equal((await get('account/'+feeRecipient)).balance,7500)
  const finalReport = await cmd('verify',hash)
  assert.match(finalReport,process.argv[3]?/TX SIGS\s+10/:/TX SIGS\s+8/)
  console.log('PASS • Rust verified the signed split policy, initial pool and rate-capped buy')
  console.log(finalReport.trim())
  console.log('PASS • case-sensitive addresses, exact balances, signed mixed block, three-validator quorum, incorrect genesis pin rejected')
  await server.close()
  server=undefined
  server=await start({dir:join(temp.path,'hybrid'),port:0,hybridValidators:4,password:randomBytes(24).toString('hex')})
  const rpc=new Orethium(server.url)
  env.OTH_PORT=new URL(server.url).port
  const pin=(await rpc.block(0)).hash
  if(process.argv[3]){
    const fastNetwork=(await rpc.status()).network
    const recipient=generateEnvelopeWallet(4).address
    const tx=JSON.parse(execFileSync(resolve(process.argv[3]),['--hybrid',fastNetwork,recipient],
      {windowsHide:true,encoding:'utf8',timeout:30_000}))
    assert.equal(authenticatedSigner(tx),tx.from)
    assert.equal(tx.action.network,fastNetwork)
    assert.equal(tx.action.to,recipient)
    assert.equal(tx.action.amount,1_000_004)
    const pk=Buffer.from(tx.publicKey,'base64'),sig=Buffer.from(tx.signature,'base64')
    assert.equal(pk[0],4)
    assert.equal(pk.length,2001)
    assert.equal(sig[0],4)
    assert.equal(sig.length,38974)
    for(const i of [0,1,3310]){
      const altered=Buffer.from(sig)
      altered[i]^=1
      assert(!verifyTx({...tx,signature:altered.toString('base64')}))
    }
    await rpc.faucet(tx.from)
    await rpc.request('simulate',{txs:[tx]})
    await rpc.submit([tx])
    const final=await rpc.block(2)
    assert.deepEqual(final.txs,[tx])
    assert.equal(final.votes.length,4)
    assert.equal((await rpc.account(recipient)).balance,1_000_004)
    const sender=await rpc.account(tx.from)
    assert.equal(sender.nonce,1)
    assert.equal(sender.balance,998_999_996)
    assert.match(await cmd('verify',pin),/TX SIGS\s+2/)
    console.log('PASS • Rust generated a fresh 0x04 address and signed 1.000004 OTH offline with ML-DSA-65 and SLH-DSA-SHA2-192f')
    console.log('PASS • Node verified 2,001 key bytes and 38,974 signature bytes, rejected changes to either component and finalized with 4 votes')
  }
  const owner=generateEnvelopeWallet(3),next=generateEnvelopeWallet(4)
  await rpc.faucet(owner.address)
  await rpc.send(owner,{type:'rotate',newKey:next.address})
  await rpc.send(next,{type:'acceptRotation',owner:owner.address})
  const controller={...next,address:owner.address}
  const payments=Array.from({length:2048},(_,i)=>({to:generateEnvelopeWallet(4).address,amount:i+1}))
  await rpc.send(controller,{type:'multiTransfer',payments,memo:'2048 recipients • single nonce'})
  assert.equal((await rpc.account(owner.address)).nonce,2)
  assert.equal((await rpc.account(fixtureValue(payments.at(-1)).to)).balance,2048)
  assert.equal((await rpc.account(owner.address)).balance,1000*UNIT-2048*2049/2)
  const fast=await cmd('verify',pin)
  assert.match(fast,process.argv[3]?/TX SIGS\s+6/:/TX SIGS\s+4/)
  assert.match(fast,process.argv[3]?/VOTES\s+24/:/VOTES\s+16/)
  console.log('PASS • Rust verified the 192f committee, 128s to 192f controller upgrade and one signed transaction with 2,048 recipients')
  console.log(fast.trim())
} finally {
  try {
    if (server) await server.close()
  } finally {
    temp.remove()
  }
}
