// Run against disposable native processes. No user wallets or running nodes.
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { randomBytes, randomInt } from 'node:crypto'
import { once } from 'node:events'
import { mkdtempDisposableSync, readFileSync, appendFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { createServer } from 'node:net'
import { generateFastWallet, generateWallet, signTx, verifyTx } from '../ledger/index.mjs'
import { miningChallenge, validProof } from '../ledger/mining.mjs'

if (!process.argv[2]) throw Error('Pass the compiled oth path')
const binary = resolve(process.argv[2])
const secret = () => randomBytes(32).toString('hex') + '\n'
async function choosePorts(count: number) {
  for (let i = 0; i < 32; i++) {
    const base = randomInt(20000, 45000)
    const servers: import('node:net').Server[] = []
    try {
      for (const offset of [0,10]) for (let index=0; index<count; index++) {
        const server = createServer()
        servers.push(server)
        server.listen(base+offset+index, '127.0.0.1')
        await once(server,'listening')
      }
      return base
    } catch (error) {
      if (!(error instanceof Error && 'code' in error) || error.code !== 'EADDRINUSE' && error.code !== 'EACCES') throw error
    } finally {
      for (const server of servers) server.close()
    }
  }
  throw Error('No local port range available')
}
async function test(count: number) {
  const tmp=mkdtempDisposableSync(join(tmpdir(),'oth-seats-'))
  const pass=secret()
  const dir=join(tmp.path,'chain')
  const seat=(id: number)=>join(dir,'seat-'+id)
  const base=await choosePorts(count)
  const port=(id: number)=>base+9+id
  const command=(args:(string|number)[],deny=false,input=pass,id=1)=>{
    const proc=spawnSync(binary,args.map(String),{input,windowsHide:true,encoding:'utf8',timeout:45000,
      env:{...process.env,OTH_PORT:String(port(id))}})
    if (proc.error) throw proc.error
    assert.equal(proc.status,deny?1:0,args[0]+' '+args[1]+' '+proc.stderr)
    return proc.stdout
  }
  const node=(...args:(string|number)[])=>JSON.parse(command(['node',...args]))
  const children=new Map()
  const stop=async (id: number)=>{
    const child=children.get(id)
    if (!child) return
    if (child.exitCode===null && child.signalCode===null) {
      const exit=once(child,'exit')
      child.kill()
      await exit
    }
    children.delete(id)
  }
  const request=async (id: number,method: string,params:unknown[]=[],deny=false)=>{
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
  const head=async (id: number)=>(await request(id,'oth_getHead')).head
  try {
    const {genesis,commitment,treasury,network}=node('init',dir,count,base)
    const inspect=['node','inspect',seat(1),commitment]
    command(inspect,true,secret())
    command([...inspect.slice(0,-1),'0'.repeat(64)],true)
    const start=async (id: number)=>{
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
    const pay=(n: number)=>node('sign',join(dir,'treasury'),commitment,n,address,n*10000)
    const first=pay(1)
    assert.equal(first.from,treasury)
    verifyTx(first)
    const read=(id: number|undefined)=>command(['validate',genesis],false,'',id)
    assert.equal(JSON.parse(read(1)).height,0)
    const bad=await fetch('http://127.0.0.1:'+port(1)+'/api/status',{headers:{origin:'https://invalid.example'}})
    assert.equal(bad.status,400)
    for (const index of [0,1,3310]) {
      const bytes=Buffer.from(first.signature,'base64')
      bytes[index]^=1
      await request(1,'oth_submit',[[{...first,signature:bytes.toString('base64')}]],true)
    }
    assert.equal((await head(1)).height,0)
    assert.equal((await request(1,'oth_getBlock',[0])).hash,genesis)
    const firstBlock=await request(count,'oth_submit',[[first]])
    assert.equal(firstBlock.votes.length,count)
    for (const id of all) assert.equal((await head(id)).tip,firstBlock.hash)
    await request(1,'oth_submit',[[first]],true)
    const order=(await head(1)).leaderOrder
    const quorum=count===4?3:5
    const absent=order.slice(0,count-quorum)
    const [leader,...others]=order.slice(count-quorum)
    await Promise.all(absent.map(stop))
    const second=pay(2)
    const receipt=await request(others[0],'oth_submit',[[second]])
    assert.equal(receipt.votes.length,quorum)
    assert.equal(receipt.height,2)
    assert.equal(JSON.parse(read(leader)).tip,receipt.hash)
    await stop(leader)
    const third=pay(3)
    await request(others[0],'oth_submit',[[third]],true)
    assert.equal((await head(others[0])).height,2)
    await start(absent[0])
    assert.equal((await request(absent[0],'oth_sync')).head.tip,receipt.hash)
    const last=await request(absent[0],'oth_submit',[[third]])
    assert.equal(last.height,3)
    for(const id of [leader,...absent.slice(1)]) await start(id)
    for(const id of all) {
      assert.equal((await head(id)).tip,last.hash)
      assert.equal((await request(id,'oth_getAccount',[address])).account.balance,60000)
      assert.equal((await request(id,'oth_getMining')).emission.issued,200000000000000)
      assert.equal((await request(id,'oth_getBlock',[2])).hash,receipt.hash)
    }
    command(['validate','0'.repeat(64)],true,'')
    assert.equal(JSON.parse(read(1)).height,3)
    const {epoch,bits,emission}=await request(1,'oth_getMining')
    const challenge=miningChallenge(network,address,1,epoch)
    let solution=0
    while(solution<0xffffffff && !validProof(challenge,solution,bits)) solution++
    assert(validProof(challenge,solution,bits))
    const action={type:'mine',epoch,solution,network}
    const submit=['node','submit',port(1),genesis]
    const weaker=signTx(generateWallet(),1,{type:'transfer',network,to:address,amount:1})
    command(submit,true,JSON.stringify(weaker))
    const claim=signTx(wallet,1,action)
    const mined=JSON.parse(command(submit,false,JSON.stringify(claim)))
    assert.equal(mined.height,4)
    command(submit,true,JSON.stringify(claim))
    for (const id of all) {
      const row=(await request(id,'oth_getAccount',[address])).account
      assert.equal(row.mined,emission.reward)
      assert.equal(row.balance,60000+emission.reward)
      assert.equal((await head(id)).tip,mined.tip)
    }
    await Promise.all(all.map(stop))
    assert.equal(JSON.parse(command(inspect)).head.tip,mined.tip)
    appendFileSync(join(seat(1),'votes.oth'),Buffer.of(1))
    command(inspect,true)
    assert.ok(!readFileSync(join(seat(1),'identity.oth')).includes(pass.trim()))
    console.log(JSON.stringify({seats:count,quorum,height:mined.height,credit:60000,mined:emission.reward,
      rejectedMutations:3,leaderFailover:true,lossOfQuorumStopped:true,recovered:true}))
  } finally {
    await Promise.all(Array.from(children.keys(),stop))
    tmp.remove()
  }
}
for (const count of [4,7]) await test(count)
