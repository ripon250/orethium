// Exercise isolated operator vaults, WebSocket heads, snapshots and rotation.
// Every key and file is disposable. No live data directory is opened.
import assert from 'node:assert/strict'
import {spawn,spawnSync} from 'node:child_process'
import {randomBytes,randomInt} from 'node:crypto'
import {once} from 'node:events'
import {mkdtempDisposableSync,readFileSync,writeFileSync} from 'node:fs'
import {createServer} from 'node:net'
import {tmpdir} from 'node:os'
import {join,resolve} from 'node:path'
import WebSocket from 'ws'

if(!process.argv[2]) throw Error('Provide the compiled oth binary')
const exe=resolve(process.argv[2])
const tmp=mkdtempDisposableSync(join(tmpdir(),'oth-operators-'))
const children=new Map()
const root=tmp.path
const ports=new Map()
const ids=[1,2,3,4]
const secrets=new Map()
const ip=id=>'127.0.0.'+id
const path=(gen,id)=>join(root,gen+'-'+id)
const roster=gen=>path(gen,'roster')
const password=dir=>secrets.get(dir)
const reader=id=>ports.get(id)
let watch

function run(args,{dir='',deny=false,port=19748,text=false}={}){
  const r=spawnSync(exe,args.map(String),{input:dir?password(dir):'',windowsHide:true,
    env:{...process.env,OTH_PORT:String(port)},timeout:45000,encoding:'utf8'})
  if(r.error) throw r.error
  assert.equal(r.status,deny?1:0,args.slice(0,2).join(' ')+' '+r.stderr)
  return deny?undefined:text?r.stdout:JSON.parse(r.stdout)
}
function cli(dir,op,args,deny=false){
  return run(['node',op,dir,...args],{dir,deny})
}
async function chooseBase(){
  for(let i=0;i<30;i++){
    const n=randomInt(20000,42000)
    const reserved=[]
    try{
      for(const id of ids)for(const offset of [0,10]){
        const server=createServer()
        reserved.push(server)
        server.listen(n+id-1+offset,offset?'127.0.0.1':ip(id))
        await once(server,'listening')
      }
      return n
    }catch(e){
      if(!['EADDRINUSE','EACCES'].includes(e.code))throw e
    }finally{
      for(const server of reserved)server.close()
    }
  }
  throw Error('No port range available')
}
async function rpc(id,method,params=[],deny=false){
  const r=await fetch('http://127.0.0.1:'+reader(id)+'/rpc',{
    method:'POST',headers:{'content-type':'application/json'},
    body:JSON.stringify({jsonrpc:'2.0',id:8,method,params}),signal:AbortSignal.timeout(45000)
  })
  const reply=await r.json()
  assert.equal(r.status,200)
  assert.equal(reply.id,8)
  assert.equal(!!reply.error,deny,method+' at '+id+' '+JSON.stringify(reply.error))
  return reply.result
}
function registration(gen,id,host){
  const dir=path(gen,id)
  secrets.set(dir,randomBytes(40).toString('hex')+'\n')
  return cli(dir,'register',[id,host])
}
function prepare(gen){
  const list=ids.map(id=>registration(gen,id,ip(id)))
  const manifest=join(root,gen+'.json')
  writeFileSync(manifest,JSON.stringify(list))
  return {manifest,list}
}
async function start(gen,enrollment,subset=ids){
  await Promise.all(subset.map(async id=>{
    const dir=path(gen,id)
    const proc=spawn(exe,['node','serve',dir,enrollment.commitment],{windowsHide:true})
    let errors=''
    proc.on('error',()=>{})
    proc.stderr.on('data',chunk=>{errors+=chunk})
    children.set(id,proc)
    proc.stdin.on('error',()=>{})
    proc.stdin.end(password(dir))
    const ready=await new Promise((resolve,reject)=>{
      const timer=setTimeout(()=>reject(Error('Node did not start '+errors)),45000)
      proc.once('error',e=>{clearTimeout(timer);reject(e)})
      proc.once('exit',code=>{clearTimeout(timer);reject(Error('Node '+id+' exited '+code+' '+errors))})
      let text=''
      proc.stdout.on('data',chunk=>{text+=chunk;if(text.includes('\n')){clearTimeout(timer);resolve(JSON.parse(text))}})
    })
    assert.equal(ready.genesis,enrollment.genesis)
    ports.set(id,ready.port)
  }))
}
async function stop(subset=ids){
  await Promise.all([...children].filter(([id])=>subset.includes(id)).map(async ([id,c])=>{
    if(c.exitCode===null&&c.signalCode===null){
      const exited=once(c,'exit')
      c.kill()
      await exited
    }
    children.delete(id)
  }))
}
async function update(){
  const [bytes]=await once(watch,'message',{signal:AbortSignal.timeout(45000)})
  const notice=JSON.parse(bytes.toString())
  assert.equal(notice.method,'oth_head')
  return notice.params.head
}
try{
  const base=await chooseBase()
  const treasury=registration('first',0,ip(1)).treasury
  const address=registration('receiver',0,ip(1)).treasury
  secrets.set(path('bad',1),randomBytes(32).toString('hex')+'\n')
  cli(path('bad',1),'register',[1,'0.0.0.0'],true)
  const before=prepare('first')
  const bad=join(root,'bad.json')
  const mutation=structuredClone(before.list)
  mutation[1].ip=ip(3)
  writeFileSync(bad,JSON.stringify(mutation))
  cli(roster('first'),'assemble',[base,treasury,bad],true)
  const old=cli(roster('first'),'assemble',[base,treasury,before.manifest])
  const pin=old.commitment
  const dir0=path('first',0)
  cli(dir0,'enroll',[roster('first'),'0'.repeat(64)],true)
  for(const id of [0,...ids])cli(path('first',id),'enroll',[roster('first'),pin])
  cli(path('first',2),'enroll',[roster('first'),pin],true)
  const after=prepare('next')
  const next=cli(roster('next'),'successor',[base,roster('first'),pin,after.manifest])
  const target=next.commitment
  assert.equal(next.genesis,old.genesis)
  assert.notEqual(target,pin)
  for(const id of ids)cli(path('next',id),'enroll',[roster('next'),target])
  const pay=n=>cli(dir0,'sign',[pin,n,address,150+n])
  await start('first',old)
  const ws='ws://127.0.0.1:'+reader(4)+'/ws'
  const browser=new WebSocket(ws,{origin:'https://invalid.example'})
  const [err]=await once(browser,'error')
  assert.match(err.message,/400/)
  watch=new WebSocket(ws)
  assert.equal((await update()).height,0)
  await rpc(1,'oth_handoff',[target],true)
  await rpc(3,'oth_recover',[],true)
  const event=update()
  const first=await rpc(2,'oth_submit',[[pay(1)]])
  assert.equal((await event).tip,first.hash)
  assert.equal(first.votes.length,4)
  watch.close()
  await stop()
  const previous=join(root,'pre.oth')
  const oldSnapshot=cli(path('first',1),'snapshot',[pin,previous])
  const fresh=path('next',1)
  cli(fresh,'bootstrap',[target,previous,oldSnapshot.digest])
  assert.equal(cli(fresh,'inspect',[target]).active,false)
  cli(fresh,'serve',[target],true)
  for(const id of ids)cli(path('first',id),'authorize',[pin,roster('next'),target])
  cli(path('first',2),'authorize',[pin,roster('next'),target],true)
  await start('first',old)
  await rpc(3,'oth_handoff',['0'.repeat(64)],true)
  const changed=await rpc(3,'oth_handoff',[target])
  assert.equal(changed.height,2)
  assert.equal(changed.votes.length,4)
  assert.equal(changed.handoff.commitment,target)
  const retired=await rpc(4,'oth_getOperators')
  assert.equal(retired.active,false)
  assert.equal(retired.commitment,target)
  assert.equal(retired.handoffHeight,2)
  await rpc(1,'oth_submit',[[pay(2)]],true)
  await stop()
  cli(path('first',2),'serve',[pin],true)
  const snapshot=join(root,'transition.oth')
  const checkpoint=cli(path('first',2),'snapshot',[pin,snapshot])
  const corrupted=join(root,'damaged.oth')
  const raw=readFileSync(snapshot)
  raw[raw.length-2]^=1
  writeFileSync(corrupted,raw)
  const untouched=readFileSync(join(fresh,'votes.oth'))
  cli(fresh,'bootstrap',[target,snapshot,'0'.repeat(64)],true)
  cli(fresh,'bootstrap',[target,corrupted,checkpoint.digest],true)
  assert.deepEqual(readFileSync(join(fresh,'votes.oth')),untouched)
  for(const id of ids){
    const dir=path('next',id)
    const restored=cli(dir,'bootstrap',[target,snapshot,checkpoint.digest])
    assert.equal(restored.tip,changed.hash)
    assert.equal(cli(dir,'inspect',[target]).active,true)
  }
  cli(fresh,'bootstrap',[target,previous,oldSnapshot.digest],true)
  await start('next',next)
  const operators=await rpc(4,'oth_getOperators')
  assert.equal(operators.active,true)
  assert.deepEqual(operators.keys,after.list.map(row=>row.key))
  const final=await rpc(4,'oth_submit' ,[[pay(2)]])
  assert.equal(final.height,3)
  assert.equal(final.votes.length,4)
  for(const id of ids){
    assert.equal((await rpc(id,'oth_getHead')).head.tip,final.hash)
    assert.equal((await rpc(id,'oth_getAccount',[address])).account.balance,303)
  }
  assert.equal(run(['validate',old.genesis],{port:reader(1)}).tip,final.hash)
  run(['verify',old.genesis],{port:reader(2),text:true})
  console.log(JSON.stringify({independentVaults:8,simulatedHosts:ids.map(ip),websocketHead:true,
    changedAt:changed.height,finalHeight:final.height,retiredRejected:true,account:303,
    restored:4,invalidBootstrapUnchanged:true,publicLaunch:false}))
  if(process.argv[3]==='--load'){
    const {generateFastWallet,signTx}=await import('../ledger/index.mjs')
    const wallet=generateFastWallet()
    const to=generateFastWallet().address
    const funded=cli(dir0,'sign',[pin,3,wallet.address,1_000_000_000])
    let block=await rpc(1,'oth_submit',[[funded]])
    const count=64
    const width=16
    const results=[]
    let recoveredMs
    const beforeLoad=performance.now()
    for(let i=0;i<count;i++){
      if(i===24)await stop([1])
      if(i===40){
        const startAt=performance.now()
        await start('next',next,[1])
        assert.equal((await rpc(1,'oth_getHead')).head.tip,block.hash)
        recoveredMs=performance.now()-startAt
      }
      const active=i>=24&&i<40?[2,3,4]:ids
      const id=active[i%active.length]
      const begin=performance.now()
      const txs=Array.from({length:width},(_,j)=>signTx(wallet,i*width+j+1,
        {network:old.network,type:'transfer',to,amount:1000}))
      const signed=performance.now()
      const parent=block.hash
      block=await rpc(id,'oth_submit',[txs])
      const finalized=performance.now()
      assert.equal(block.prevHash,parent)
      assert.equal(block.height,5+i)
      assert.deepEqual(block.txs,txs)
      assert.deepEqual(block.votes.map(v=>v.id).sort(),active)
      for(const seat of active){
        const row=await rpc(seat,'oth_getAccount',[to])
        assert.equal(row.head.tip,block.hash)
        assert.equal(row.account.balance,(i+1)*width*1000)
      }
      results.push({peers:active.length,signingMs:signed-begin,consensusMs:finalized-signed,
        totalMs:finalized-begin,bytes:Buffer.byteLength(JSON.stringify(block))})
    }
    const elapsed=performance.now()-beforeLoad
    const rate=(list,ms)=>Math.round(100000*list.length*width/ms)/100
    const summarize=list=>({
      blocks:list.length,
      withSigningTps:rate(list,list.reduce((n,r)=>n+r.totalMs,0)),
      preSignedTps:rate(list,list.reduce((n,r)=>n+r.consensusMs,0)),
      bytes:list.reduce((n,r)=>n+r.bytes,0)
    })
    console.log(JSON.stringify({singleHost:true,transactions:count*width,blocks:count,transactionsPerBlock:width,
      checkedEveryActiveTip:true,offlineSeat:1,recoveredMs,elapsedMs:elapsed,observedWallTps:rate(results,elapsed),
      full:summarize(results.filter(r=>r.peers===4)),outage:summarize(results.filter(r=>r.peers===3)),finalHeight:block.height}))
  }
}finally{
  watch?.terminate()
  await stop()
  tmp.remove()
}
