// Run against disposable native processes. No user wallets or running nodes.
import assert from 'node:assert/strict'
import {retryableReaderConnect} from '../sdk/native.ts'
import { spawn, spawnSync } from 'node:child_process'
import { randomBytes, randomInt } from 'node:crypto'
import { once } from 'node:events'
import { statSync } from 'node:fs'
import { budget, disposable } from './build-space.mjs'
import { join, resolve } from 'node:path'
import { createServer } from 'node:net'
import { generateFastWallet, signTx, signDenseTransfers04, signTransfers04 } from '../sdk/index.mjs'
type Run={height:number;leader:number;bytes:number;signingMs:number;receiptMs:number;totalMs:number;finalizedTps:number;presignedTps:number}
const flags=process.argv.slice(4)
const soak=flags.includes('--soak')
const serial=flags.includes('--serial')
const pipeline=flags.includes('--pipeline')
const multi=flags.includes('--multi')
const size=Number(flags.find(v=>v.startsWith('--size='))?.split('=')[1]??32)
assert(!flags.some(v=>!['--soak','--serial','--pipeline','--multi','--size=8','--size=16','--size=32','--size=48','--size=56','--four','--seven'].includes(v)))
assert(!(flags.includes('--four')&&flags.includes('--seven')) && !(serial && pipeline))
if (!process.argv[2]) throw Error('Pass the compiled oth path')
const name=resolve(process.argv[2])
const binary=process.platform==='win32'&&!name.endsWith('.exe')?name+'.exe':name
const trials=Number(process.argv[3]??20)
if(soak) assert([600,1800].includes(trials) && !pipeline && (flags.includes('--four')||flags.includes('--seven')),'Soak takes 600 or 1800 seconds, a fixed committee and no pipeline')
assert(Number.isSafeInteger(trials)&&trials>0&&trials<=8192,'Select 1 to 8192 measured blocks')
const percentile=(values:number[],p:number)=>values.toSorted((a,b)=>a-b)[Math.ceil(values.length*p)-1]
const secret = () => randomBytes(32).toString('hex') + '\n'
async function choosePorts(count:number) {
  for (let i = 0; i < 32; i++) {
    const base = randomInt(20000, 45000)
    const servers: ReturnType<typeof createServer>[] = []
    try {
      for (const offset of [0,10]) for (let index=0; index<count; index++) {
        const server = createServer()
        servers.push(server)
        server.listen(base+offset+index, '127.0.0.1')
        await once(server,'listening')
      }
      return base
    } catch (error) {
      if (!(error instanceof Error) || !('code' in error) || error.code !== 'EADDRINUSE' && error.code !== 'EACCES') throw error
    } finally {
      for (const server of servers) server.close()
    }
  }
  throw Error('No local port range available')
}
async function test(count:number) {
  const reserve=(trials+2)*count*(size*100*1024+384*1024)
  const tmp=disposable(reserve)
  const pass=secret()
  const dir=join(tmp.path,'chain')
  const seat=(id:number)=>join(dir,'seat-'+id)
  const base=await choosePorts(count).catch(e=>{tmp.remove();throw e})
  const port=(id:number)=>base+9+id
  const command=(args:(string|number)[],deny=false,input=pass,id=1)=>{
    const proc=spawnSync(binary,args.map(String),{input,windowsHide:true,encoding:'utf8',timeout:Math.max(45000, trials*1000),
      env:{...process.env,OTH_PORT:String(port(id))}})
    if (proc.error) throw proc.error
    assert.equal(proc.status,deny?1:0,args[0]+' '+args[1]+' '+proc.stderr)
    return proc.stdout
  }
  const node=(...args:(string|number)[])=>JSON.parse(command(['node',...args]))
  const children=new Map<number,import("node:child_process").ChildProcessWithoutNullStreams>()
  const stop=async (id:number)=>{
    const child=children.get(id)
    if (!child) return
    if (child.exitCode===null && child.signalCode===null) {
      const exit=once(child,'exit')
      child.kill()
      await exit
    }
    children.delete(id)
  }
  let readRetries=0
  const request=async (id:number,method:string,params:unknown[]=[],deny=false)=>{
    const signal=AbortSignal.timeout(45000)
    const body=JSON.stringify({jsonrpc:'2.0',id:7,method,params})
    const send=()=>fetch('http://127.0.0.1:'+port(id)+'/rpc',{
      method:'POST',redirect:'error',credentials:'omit',headers:{'content-type':'application/json'},body,signal
    })
    const r=await send().catch(error=>{
      if(signal.aborted||!retryableReaderConnect(method,error))throw error
      readRetries++
      return send()
    }).catch(error=>{
      throw Error('Local RPC failed at seat '+id+' during '+method+' after '+readRetries+' total read retries',{cause:error})
    })
    assert.equal(r.status,200)
    const answer=await r.json()
    assert.equal(answer.id,7)
    assert.equal(Boolean(answer.error),deny,method+' on seat '+id+' '+JSON.stringify(answer.error))
    return answer.result
  }
  const head=async (id:number)=>(await request(id,'oth_getHead')).head
  try {
    const {genesis,commitment,treasury,network}=node('init',dir,count,base)
    const inspect=['node','inspect',seat(1),commitment]
    command(inspect,true,secret())
    command([...inspect.slice(0,-1),'0'.repeat(64)],true)
    const start=async (id:number)=>{
      const child=spawn(binary,['node','serve',seat(id),commitment],{windowsHide:true})
      children.set(id,child)
      child.stdin.on('error',()=>{})
      child.stdin.end(pass)
      let err=''
      child.stderr.on('data',data=>{err+=data})
      const ready=await new Promise<string>((ok,fail)=>{
        const timer=setTimeout(()=>fail(Error('Startup timeout '+err)),45000)
        child.once('error',fail)
        child.once('exit',code=>{clearTimeout(timer);fail(Error('Seat '+id+' exited '+code+' '+err))})
        let line=''
        child.stdout.on('data',d=>{line+=d;if(line.includes('\n')){clearTimeout(timer);ok(line)}})
      })
      assert.equal(JSON.parse(ready).port,port(id))
      assert.equal(JSON.parse(ready).genesis,genesis)
    }
    const all=Array.from({length:count},(_,i)=>i+1)
    await Promise.all(all.map(start))
    command(inspect,true)
    const wallets=Array.from({length:multi?4:1},()=>generateFastWallet())
    const dest=generateFastWallet().address
    for (const [index,wallet] of wallets.entries()) {
      const tx=node('sign',join(dir,'treasury'),commitment,index+1,wallet.address,1_000_000_000)
      const funded=await request((await head(1)).leaderOrder[0],'oth_submit',[[tx]])
      assert.equal(funded.height,index+1)
    }
    const runs:Run[]=[],rate=(ms:number)=>Math.round(size*100000/ms)/100
    const usage=()=>all.map(id=>statSync(join(seat(id),'votes.oth')).size)
    const prepare=async(i:number)=>{
      const at=performance.now()
      const wallet=wallets[i%wallets.length]
      const nonce=Math.floor(i/wallets.length)*size+1
      const batch=serial?Array.from({length:size},(_,k)=>signTx(wallet,nonce+k,{type:'transfer',to:dest,amount:1000,network}))
        :await (size===56?signDenseTransfers04:signTransfers04)(wallet,network,nonce,Array.from({length:size},()=>({to:dest,amount:1000})))
      return {batch,signingMs:performance.now()-at}
    }
    let initial=usage(),wallStart=0,wallEnd=0,lastTip=''
    let nextSample=600_000
    let prepared:ReturnType<typeof prepare>|undefined
    for(let i=0;i<=trials;i++){
      if(soak && i>0){
        // One bounded batch per second. Duration covers wall time, including
        // network stalls. There is never a catch-up burst after a slow block.
        const delay=1000-(performance.now()-wallEnd)
        if(delay>0)await new Promise<void>(resolve=>setTimeout(resolve,delay))
      }
      if(i%32===0) budget(Math.floor(reserve*(trials+1-i)/(trials+2)),tmp.path)
      const first=(await head(1)).leaderOrder[0]
      const begin=performance.now()
      const {batch,signingMs}=await (prepared??prepare(i))
      const signed=performance.now()
      // Only synthetic wallets. At most one speculative batch. Never send
      // until all seats have confirmed the previous block and balance.
      prepared=pipeline&&i>0&&i<trials?prepare(i+1):undefined
      prepared?.catch(()=>{}) // A failed submit abandons the speculative work.
      const receipt=await request(first,'oth_submit',[batch])
      lastTip=receipt.hash
      const done=performance.now()
      assert.equal(new Set(batch.map(tx=>tx.id)).size,size)
      for(const tx of batch){
        assert.equal(Buffer.from(tx.signature,'base64')[0],4)
        assert.equal(Buffer.from(tx.publicKey,'base64')[0],4)
      }
      assert.equal(receipt.votes.length,count)
      assert.deepEqual(receipt.txs,batch)
      assert.equal(receipt.height,i+1+wallets.length)
      assert.equal(new Set(receipt.votes.map((v:{id:number})=>v.id)).size,count)
      // Bound each read wave to one request per seat (four or seven).
      // All replies must still refer to this exact certified block.
      const accounts=await Promise.all(all.map(id=>request(id,'oth_getAccount',[dest])))
      for(const row of accounts){
        assert.equal(row.head.tip,receipt.hash)
        assert.equal(row.account.balance,(i+1)*size*1000)
      }
      if(!i){ initial=usage();wallStart=performance.now() }
      wallEnd=performance.now()
      if(i) runs.push({height:receipt.height,leader:first,bytes:Buffer.byteLength(JSON.stringify(receipt)),signingMs,receiptMs:done-signed,totalMs:done-begin,finalizedTps:rate(done-begin),presignedTps:rate(done-signed)})
      if(soak&&i&&wallEnd-wallStart>=nextSample){
        console.error(JSON.stringify({durationMs:wallEnd-wallStart,seats:count,blocks:i,transactions:i*size,intervalTargetMs:1000,journalBytes:usage().map((n,j)=>n-initial[j])}))
        nextSample+=600_000
      }
      if(soak&&i&&wallEnd-wallStart>=1000*trials)break
    }
    const wallMs=wallEnd-wallStart
    const replayStart=performance.now()
    for(const id of all) assert.equal(JSON.parse(command(['validate',genesis],false,'',id)).tip,lastTip)
    const replayMs=performance.now()-replayStart
    const median=(field:keyof Run)=>percentile(runs.map(r=>r[field]),0.5)
    const journalBytes=usage().map((n,i)=>n-initial[i])
    const stats={readRetries,transactions:runs.length*size,wallMs,wallTps:runs.length*size*1000/wallMs,soak,replayMs,pipeline,senders:wallets.length,p99ReceiptMs:percentile(runs.map(r=>r.receiptMs),0.99),medianSigningMs:median('signingMs'),p95ReceiptMs:percentile(runs.map(r=>r.receiptMs),0.95),
      blockBytes:runs.reduce((n,row)=>n+row.bytes,0),journalBytes,
      processingMs:runs.reduce((n,row)=>n+row.totalMs,0)}
    console.log(JSON.stringify({signing:serial?"serial":"parallel",stats,seats:count,verifiedNodes:all.length,transactionsPerBlock:size,warmupBlocks:1,runs,medianFinalized:median('finalizedTps'),medianPresigned:median('presignedTps')}))
  } finally {
    await Promise.all(Array.from(children.keys(),stop))
    tmp.remove()
  }
}
for (const count of flags.includes('--four')?[4]:flags.includes('--seven')?[7]:[4,7]) await test(count)
