// Run against disposable native processes. No user wallets or running nodes.
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { randomBytes, randomInt } from 'node:crypto'
import { once } from 'node:events'
import { mkdtempDisposableSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { createServer } from 'node:net'
import { generateFastWallet, signTx, signTransfers04 } from '../sdk/index.mjs'
type Run={height:number;leader:number;bytes:number;signingMs:number;receiptMs:number;totalMs:number;finalizedTps:number;presignedTps:number}
const serial=process.argv[4]==='--serial'
if(process.argv.length>5||process.argv[4]&&!serial) throw Error('Optional fourth argument must be --serial')


if (!process.argv[2]) throw Error('Pass the compiled oth path')
const name=resolve(process.argv[2])
const binary=process.platform==='win32'&&!name.endsWith('.exe')?name+'.exe':name
const trials=Number(process.argv[3]??20)
assert(Number.isSafeInteger(trials)&&trials>0&&trials<=256,'Select 1 to 256 measured blocks')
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
  const tmp=mkdtempDisposableSync(join(tmpdir(),'oth-seats-'))
  const pass=secret()
  const dir=join(tmp.path,'chain')
  const seat=(id:number)=>join(dir,'seat-'+id)
  const base=await choosePorts(count)
  const port=(id:number)=>base+9+id
  const command=(args:(string|number)[],deny=false,input=pass,id=1)=>{
    const proc=spawnSync(binary,args.map(String),{input,windowsHide:true,encoding:'utf8',timeout:45000,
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
  const request=async (id:number,method:string,params:unknown[]=[],deny=false)=>{
    const r=await fetch('http://127.0.0.1:'+port(id)+'/rpc',{
      method:'POST',headers:{'content-type':'application/json'},
      body:JSON.stringify({jsonrpc:'2.0',id:7,method,params}),signal:AbortSignal.timeout(45000)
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
    const wallet=generateFastWallet()
    const {address}=wallet
    const tx=node('sign',join(dir,'treasury'),commitment,1,address,100000000)
    let receipt=await request(1,'oth_submit',[[tx]])
    const dest=generateFastWallet().address
    const size=32, runs:Run[]=[],rate=(ms:number)=>Math.round(size*100000/ms)/100
    const usage=()=>all.map(id=>statSync(join(seat(id),'votes.oth')).size)
    let initial=usage()
    for(let i=0;i<=trials;i++){
      const first=(await head(1)).leaderOrder[0]
      const begin=performance.now()
      const batch=serial?Array.from({length:size},(_,k)=>signTx(wallet,i*size+k+1,{type:'transfer',to:dest,amount:1000,network}))
        :await signTransfers04(wallet,network,i*size+1,Array.from({length:size},()=>({to:dest,amount:1000})))
      const signed=performance.now()
      receipt=await request(first,'oth_submit',[batch])
      const done=performance.now()
      assert.equal(new Set(batch.map(tx=>tx.id)).size,size)
      for(const tx of batch){
        assert.equal(Buffer.from(tx.signature,'base64')[0],4)
        assert.equal(Buffer.from(tx.publicKey,'base64')[0],4)
      }
      assert.equal(receipt.votes.length,count)
      assert.deepEqual(receipt.txs,batch)
      assert.equal(receipt.height,i+2)
      assert.equal(new Set(receipt.votes.map((v:{id:number})=>v.id)).size,count)
      for(const id of all) {
        const row=await request(id,'oth_getAccount',[dest])
        assert.equal(row.head.tip,receipt.hash)
        assert.equal(row.account.balance,(i+1)*size*1000)
      }
      if(!i) initial=usage()
      if(i) runs.push({height:i+2,leader:first,bytes:Buffer.byteLength(JSON.stringify(receipt)),signingMs:signed-begin,receiptMs:done-signed,totalMs:done-begin,finalizedTps:rate(done-begin),presignedTps:rate(done-signed)})
    }
    for(const id of all) assert.equal(JSON.parse(command(['validate',genesis],false,'',id)).tip,receipt.hash)
    const median=(field:keyof Run)=>percentile(runs.map(r=>r[field]),0.5)
    const journalBytes=usage().map((n,i)=>n-initial[i])
    const stats={transactions:trials*size,medianSigningMs:median('signingMs'),p95ReceiptMs:percentile(runs.map(r=>r.receiptMs),0.95),
      blockBytes:runs.reduce((n,row)=>n+row.bytes,0),journalBytes,
      processingMs:runs.reduce((n,row)=>n+row.totalMs,0)}
    console.log(JSON.stringify({signing:serial?"serial":"parallel",stats,seats:count,verifiedNodes:all.length,transactionsPerBlock:size,warmupBlocks:1,runs,medianFinalized:median('finalizedTps'),medianPresigned:median('presignedTps')}))
  } finally {
    await Promise.all(Array.from(children.keys(),stop))
    tmp.remove()
  }
}
for (const count of [4,7]) await test(count)
