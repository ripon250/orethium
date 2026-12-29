// Run with the locally built binary and its independently checked digest in
// OTH_RUST_SHA256. No wallet, preview server or public network is reused.
import WebSocket from 'ws'
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { mkdtempDisposableSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { generateFastWallet, Orethium, signTx, UNIT } from '../sdk/index.mjs'
import { nativeReader } from '../network/native.mjs'
import { NativeReader } from '../sdk/native.ts'
import { startNativeRpc } from '../services/native-rpc.mjs'
import { start } from '../server.mjs'

// The second HTTP source holds only public data from a disposable mesh.
// Restrict its routes explicitly. Account reads must come from native replay.
const archive = new Map()
const reads = new Set()
const mirror = createServer((req, res) => {
  reads.add(req.url)
  const row = archive.get(req.url)
  res.writeHead(row ? 200 : 404, {'content-type':'application/json',connection:'close'})
  res.end(JSON.stringify(row ?? {}))
})

async function httpChecks(url: string) {
  const body = {jsonrpc:'2.0', id:17, method:'oth_getHead'}
  const post = (query: object|string, headers = {}) => fetch(url, {
    method:'POST', body:JSON.stringify(query),
    headers:{'content-type':'application/json', ...headers},
    redirect:'error', signal:AbortSignal.timeout(10_000),
  })
  assert.equal((await post(body, {origin:'https://example.invalid'})).status, 403)
  assert.equal((await post(body, {'sec-fetch-site':'cross-site'})).status, 403)
  assert.equal((await post(body, {'content-type':'text/plain'})).status, 415)
  assert.equal((await post({...body, params:['x'.repeat(2050)]})).status, 413)
  assert.equal((await post({...body, id:-1})).status, 400)
  assert.equal((await (await post({...body, method:'oth_submit'})).json()).error.code, -32601)
  assert.equal((await (await post({...body, params:['unexpected']})).json()).error.code, -32602)
  assert.equal((await (await post({...body, method:'oth_getAccount', params:['bad']})).json()).error.code, -32602)
  assert.equal((await (await post({...body, extra:1})).json()).error.code, -32600)
  const good = await post(body)
  assert.equal(good.status, 200)
  assert.equal((await post(body,{'content-type':'application/json;charset=utf-8'})).status,200)
  assert.equal(good.headers.get('cache-control'), 'no-store')
  assert.equal((await good.json()).id, body.id)
}

const temp = mkdtempDisposableSync(join(tmpdir(), 'oth-rpc-interop-'))
let mesh, gateway:Awaited<ReturnType<typeof startNativeRpc>>|undefined
try {
  mesh = await start({dir:temp.path, port:0, testnetPort:0,
    hybridValidators:4, password:randomBytes(32).toString('hex')})
  const remote = new Orethium(mesh.url)
  const primaryPort = Number(new URL(mesh.url).port)
  const sender = generateFastWallet(), recipient = generateFastWallet().address
  const pin = (await remote.block(0)).hash
  await remote.faucet(sender.address)
  const first = await remote.status()
  const secondBlock = await remote.submit([signTx(sender, 1, {
    network:first.network, type:'transfer', amount:UNIT+29, to:recipient,
  })])
  const second = await remote.status()
  assert.equal(secondBlock.hash, second.tip)
  assert.equal(second.height, 2)
  for (const route of ['committee','block/0','block/1','block/2']) {
    archive.set('/api/' + route, await remote.request(route))
  }
  archive.set('/api/status', first)
  mirror.listen(0, '127.0.0.1')
  await once(mirror, 'listening')
  const location = mirror.address()
  assert(location && typeof location !== 'string')
  const sources = [location.port, primaryPort]
  await assert.rejects(startNativeRpc({pin, sources:[primaryPort,primaryPort], port:0}), /Invalid native RPC ports/)
  gateway = await startNativeRpc({pin, sources, port:0})
  const port = Number(new URL(gateway.url).port)
  const child=nativeReader(pin,sources,0)
  try {
    const signal=AbortSignal.timeout(30000)
    const [line]=await once(child.stdout,'data',{signal})
    const info=JSON.parse(line.toString())
    assert.equal(info.genesis,pin)
    const ended=once(child,'exit',{signal})
    child.stdin.end()
    const [code]=await ended
    assert.equal(code,0)
    await assert.rejects(fetch('http://127.0.0.1:'+info.port+'/rpc',{signal:AbortSignal.timeout(2000)}))
  } finally { if(child.exitCode===null)child.kill() }
  const reader = new NativeReader(pin, port)
  const head = await reader.head()
  assert.equal(head.tip, second.tip)
  assert.equal(head.transactions, 2)
  assert.equal(head.votes, 8)
  assert.equal(head.stateRoot, archive.get('/api/block/2').stateRoot)
  assert.equal((await reader.account(recipient)).account.balance, UNIT+29)
  assert.equal((await reader.account(sender.address)).account.nonce, 1)
  assert.equal((await reader.account(generateFastWallet().address)).account.balance, 0)
  assert.deepEqual((await reader.supply()).supply, {cap:1_000_000_000*UNIT, issued:200_000_000*UNIT, decimals:6})
  await assert.rejects(new NativeReader('0'.repeat(64), port).head(), /Unverified/)
  await httpChecks(gateway.url)
  const id=archive.get('/api/block/2').txs[0].id
  const batch=await reader.accounts([recipient,sender.address])
  assert.equal(batch.accounts[0].balance,UNIT+29)
  assert.equal(batch.accounts[1].nonce,1)
  await assert.rejects(reader.accounts([recipient,recipient]),/distinct/)
  assert.deepEqual((await reader.recentBlocks()).blocks.map(b=>b.height),[2,1])
  const receipt=await reader.receiptSummary(id)
  assert.equal(receipt.status,'finalized')
  assert.equal(receipt.summary.amount,UNIT+29)
  assert(!('signature' in receipt.summary))
  assert.equal((await reader.receiptSummary('0'.repeat(64))).status,'outsideRecentIndex')
  assert.deepEqual((await reader.activity(recipient,2)).transactions,[receipt.summary])
  assert.equal((await reader.validators()).quorum,3)
  assert.equal((await reader.portfolio(recipient)).account.balance,UNIT+29)
  assert.deepEqual((await reader.tokens()).tokens,{rows:[],next:null})
  const query=async(method: string,params:unknown)=>(await fetch(gateway!.url,{method:'POST',headers:{'content-type':'application/json'},
    body:JSON.stringify({method,id:192,jsonrpc:'2.0',params})})).json()
  assert.equal((await query('oth_getStake',[recipient])).result.seats.length,4)
  assert.deepEqual((await query('oth_listNfts',[recipient,'',10])).result.nfts.rows,[])
  assert((await query('oth_getMining',[])).result.emission)
  for(const [method,params] of [['oth_getAccounts',[[recipient,recipient]]],['oth_recentBlocks',[0]],
    ['oth_getActivity',[recipient,3]],['oth_getReceiptSummary',['bad']],['oth_listTokens',['',101]],
    ['oth_getContract',['unknown']],['oth_getToken',['XX']]] as const)assert.equal((await query(method,params)).error.code,-32602)
  const browser = new WebSocket(gateway.ws, {origin:'https://invalid.example'})
  const [forbidden] = await once(browser,'error',{signal:AbortSignal.timeout(8000)})
  assert.match(forbidden.message,/403/)
  const watch=new WebSocket(gateway.ws)
  try {
    const [notice]=await once(watch,'message',{signal:AbortSignal.timeout(8000)})
    const {method,params}=JSON.parse(notice.toString())
    assert.equal(method,'oth_head')
    assert.deepEqual(params.head,head)
    watch.send('oth_submit')
    await once(watch,'close',{signal:AbortSignal.timeout(8000)})
  } finally { watch.terminate() }

  // Capture one later block, then retire the source before the reader sees it.
  const next = await remote.submit([signTx(sender, 2, {
    network:first.network, type:'transfer', amount:UNIT-29, to:recipient,
  })])
  const third = await remote.status()
  const valid = await remote.block(3)
  assert.equal(third.tip, next.hash)
  await mesh.close()
  mesh = undefined
  // The mirror is now the only available source. Reject a rollback, a
  // conflicting commitment, quorum loss and an invalid vote independently.
  await assert.rejects(reader.head(), /Unverified/)
  archive.set('/api/status', {...second, tip:'0'.repeat(64)})
  await assert.rejects(reader.head(), /Unverified/)
  archive.set('/api/status', third)
  archive.set('/api/block/3', {...valid, votes:valid.votes.slice(0, 2)})
  await assert.rejects(reader.head(), /Unverified/)
  for (const index of [1, 3310]) {
    const bad = structuredClone(valid)
    const bytes = Buffer.from(bad.votes[0].signature, 'base64')
    bytes[index] ^= 1
    bad.votes[0].signature = bytes.toString('base64')
    archive.set('/api/block/3', bad)
    await assert.rejects(reader.head(), /Unverified/)
  }
  archive.set('/api/block/3', valid)
  const recovered = await reader.account(recipient)
  assert.equal(recovered.head.tip, next.hash)
  assert.equal(recovered.account.balance, 2*UNIT)
  assert.equal(recovered.head.votes, 12)
  assert(reads.has('/api/block/3'))
  assert([...reads].every(route => archive.has(route)))
  console.log('PASS • Native RPC and TypeScript client verified balances, supply, freshness, local HTTP limits and recovery from a second signed archive')
} finally {
  gateway?.close()
  mirror.close()
  mirror.closeAllConnections()
  try { await mesh?.close() } finally { temp.remove() }
}
