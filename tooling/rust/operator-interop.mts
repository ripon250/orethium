import {fixtureValue} from '../tools/fixture.mjs';
// Exercise isolated operator vaults, WebSocket heads, snapshots and rotation.
// Every key and file is disposable. No live data directory is opened.
import assert from 'node:assert/strict'
import {spawn,spawnSync} from 'node:child_process'
import {randomBytes,randomInt} from 'node:crypto'
import {once} from 'node:events'
import {mkdirSync,mkdtempDisposableSync,readFileSync,writeFileSync} from 'node:fs'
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
const seats=process.argv.includes('--seven')?7:4
const quorum=seats===7?5:3
const ids=Array.from({length:seats},(_,i)=>i+1)
const secrets=new Map()
const ip=(id: number)=>'127.0.0.'+id
const path=(gen: string,id: number|"roster")=>join(root,(gen==='mixed'&&id!==seats?'next':gen)+'-'+id)
const roster=(gen: string)=>path(gen,'roster')
const password=(dir: string)=>secrets.get(dir)
const reader=(id: number)=>ports.get(id)
let watch:WebSocket|undefined

function run(args:(string|number)[],{dir='',deny=false,port=19748,text=false}={}){
  const r=spawnSync(exe,args.map(String),{input:dir?password(dir):'',windowsHide:true,
    env:{...process.env,OTH_PORT:String(port)},timeout:45000,encoding:'utf8'})
  if(r.error) throw r.error
  assert.equal(r.status,deny?1:0,args.slice(0,2).join(' ')+' '+r.stderr)
  return deny?undefined:text?r.stdout:JSON.parse(r.stdout)
}
function cli(dir: string,op: string,args:(string|number)[],deny=false){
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
      if(!(e instanceof Error && 'code' in e) || !['EADDRINUSE','EACCES'].includes(String(e.code)))throw e
    }finally{
      for(const server of reserved)server.close()
    }
  }
  throw Error('No port range available')
}
async function rpc(id: number,method: string,params:unknown[]=[],deny=false){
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
function registration(gen: string,id: number,host: string){
  const dir=path(gen,id)
  secrets.set(dir,randomBytes(40).toString('hex')+'\n')
  return cli(dir,'register',[id,host])
}
function prepare(gen: string){
  const list=ids.map(id=>registration(gen,id,ip(id)))
  const manifest=join(root,gen+'.json')
  writeFileSync(manifest,JSON.stringify(list))
  return {manifest,list}
}
async function start(gen: string,enrollment:{genesis:string,commitment:string},subset=ids){
  await Promise.all(subset.map(async id=>{
    const dir=path(gen,id)
    const proc=spawn(exe,['node','serve',dir,enrollment.commitment],{windowsHide:true})
    let errors=''
    proc.on('error',()=>{})
    proc.stderr.on('data',chunk=>{errors+=chunk})
    children.set(id,proc)
    proc.stdin.on('error',()=>{})
    proc.stdin.end(password(dir))
    const ready=await new Promise<{genesis:string,port:number}>((resolve,reject)=>{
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
  const [bytes]=await once(fixtureValue(watch),'message',{signal:AbortSignal.timeout(45000)})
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
  const formerCheckin=cli(path('first',seats),'checkin',[pin])
  assert.equal(formerCheckin.action.policy,'checkin-v1')
  cli(path('first',2),'enroll',[roster('first'),pin],true)
  const after=prepare('next')
  const next=cli(roster('next'),'successor',[base,roster('first'),pin,after.manifest])
  const target=next.commitment
  assert.equal(next.genesis,old.genesis)
  assert.notEqual(target,pin)
  for(const id of ids)cli(path('next',id),'enroll',[roster('next'),target])
  const pay=(n: number)=>cli(dir0,'sign',[pin,n,address,150+n])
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
  assert.equal(first.votes.length,seats)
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
  assert.equal(changed.votes.length,seats)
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
  assert.equal(final.votes.length,seats)
  for(const id of ids){
    assert.equal((await rpc(id,'oth_getHead')).head.tip,final.hash)
    assert.equal((await rpc(id,'oth_getAccount',[address])).account.balance,303)
  }
  assert.equal(run(['validate',old.genesis],{port:reader(1)}).tip,final.hash)
  run(['verify',old.genesis],{port:reader(2),text:true})
  console.log(JSON.stringify({independentVaults:seats*2,simulatedHosts:ids.map(ip),websocketHead:true,
    changedAt:changed.height,finalHeight:final.height,retiredRejected:true,account:303,
    restored:seats,invalidBootstrapUnchanged:true,publicLaunch:false}))

  // Rotate just the last seat. Keep every other identity and vote journal
  // in place. The old proposer is intentionally NOT among the signers.
  const order=(await rpc(1,'oth_getHead')).head.leaderOrder
  await stop()
  const incoming=registration('mixed',seats,ip(seats))
  const subset=join(root,'replacement.json')
  for(const invalid of [[],[incoming,incoming],[after.list.at(-1)],[{...incoming,id:0}],
    [{...incoming,ip:ip(1)}],[{...incoming,proof:'AAAA'}]]){
    writeFileSync(subset,JSON.stringify(invalid))
    cli(roster('single'),'replace',[roster('next'),target,subset],true)
  }
  writeFileSync(subset,JSON.stringify([incoming]))
  const mixed=cli(roster('single'),'replace',[roster('next'),target,subset])
  const latest=mixed.commitment
  const kept=ids.slice(0,-1)
  assert.deepEqual(mixed.retained,kept)
  assert.equal(mixed.genesis,old.genesis)
  cli(path('mixed',seats),'enroll',[roster('single'),latest])
  cli(path('mixed',seats),'serve',[latest],true)
  cli(path('next',1),'adopt',[target,roster('single'),latest],true)
  const signers=order.slice(1,quorum+1).sort()
  const reports=join(root,'reports')
  mkdirSync(reports)
  const plan=[target,roster('single'),latest,randomBytes(32).toString('hex'),reports]
  for(const id of signers){
    const pre=cli(path('next',id),'attest',plan)
    assert.equal(pre.authorized,false)
    assert.equal(pre.head.tip,final.hash)
    if(id===signers[0])cli(roster('next'),'preflight',plan,true)
  }
  const earlier=[...plan]
  earlier[3]=randomBytes(32).toString('hex')
  cli(roster('next'),'preflight',earlier,true)
  const report=join(reports,'seat-'+signers[0]+'.json')
  const original=readFileSync(report)
  for(const offset of [50,38000]){
    const modified=JSON.parse(original.toString('utf8'))
    const bytes=Buffer.from(modified.signature,'base64')
    bytes[offset]^=1
    modified.signature=bytes.toString('base64')
    writeFileSync(report,JSON.stringify(modified))
    cli(roster('next'),'preflight',plan,true)
  }
  writeFileSync(report,original)
  assert.deepEqual(cli(roster('next'),'preflight',plan).seats,signers)
  cli(path('next',order[0]),'authorize-checked',plan,true)
  for(const id of signers)cli(path('next',id),'authorize-checked',plan)
  cli(path('next',signers[0]),'authorize-checked',plan,true)
  await start('next',next)
  const readiness=await rpc(order[0],'oth_getPeerHealth')
  assert.equal(readiness.handoffWithQuorum,latest)
  assert.equal(readiness.availableForNewBatch,seats-quorum)
  assert.deepEqual(readiness.synced,ids)
  assert.equal(readiness.quorum,quorum)
  await rpc(order[0],'oth_submit',[[pay(3)]],true)
  const transition=await rpc(order[0],'oth_handoff',[latest])
  assert.equal(transition.height,4)
  assert.deepEqual(transition.votes.map((v:{id:number})=>v.id).sort(),signers)
  assert.deepEqual(transition.handoff.retained,kept)
  assert.equal((await rpc(1,'oth_getPeerHealth')).active,false)
  await stop()
  const archive=join(root,'single.oth')
  const proof=cli(path('next',1),'snapshot',[target,archive])
  cli(path('next',seats),'adopt',[target,roster('single'),latest],true)
  cli(path('next',seats),'serve',[target],true)
  for(const id of kept){
    const dir=path('next',id)
    const files=['identity.oth','votes.oth','committee.json'].map(file=>join(dir,file))
    const bytes=files.map(file=>readFileSync(file))
    const report=cli(dir,'adopt',[target,roster('single'),latest])
    assert.equal(report.head.tip,transition.hash)
    files.forEach((file,n)=>assert.deepEqual(readFileSync(file),bytes[n]))
    assert.equal(cli(dir,'inspect',[latest]).active,true)
    assert.equal(cli(dir,'inspect',[target]).active,false)
  }
  const restored=cli(path('mixed',seats),'bootstrap',[latest,archive,proof.digest])
  assert.equal(restored.tip,transition.hash)
  const newCheckin=cli(path('mixed',seats),'checkin',[latest])
  assert.equal(newCheckin.action.policy,'checkin-v2')
  assert.equal(newCheckin.publicKey,incoming.key)
  const online=ids.slice(-quorum)
  const isolated=ids.slice(0,seats-quorum)
  await start('mixed',mixed,online)
  const partial=await rpc(seats,'oth_getPeerHealth')
  assert.deepEqual(partial.synced,online)
  assert.deepEqual(partial.peers.filter((p:{status:string})=>p.status==='unreachable').map((p:{id:number})=>p.id),isolated)
  await rpc(seats,'oth_submit',[[formerCheckin]],true)
  const certificate=await rpc(seats,'oth_submit',[[pay(3),newCheckin]])
  assert.equal(certificate.height,5)
  assert.deepEqual(certificate.votes.map((v:{id:number})=>v.id).sort(),online)
  await start('mixed',mixed,isolated)
  const keys=[...after.list.slice(0,-1),incoming].map(row=>row.key)
  for(const id of ids){
    const row=await rpc(id,'oth_getOperators')
    assert.equal(row.head.tip,certificate.hash)
    assert.equal(row.commitment,latest)
    assert.deepEqual(row.keys,keys)
    assert.equal((await rpc(id,'oth_getAccount',[address])).account.balance,456)
  }
  assert.equal(run(['validate',old.genesis],{port:reader(1)}).tip,certificate.hash)
  run(['verify',old.genesis],{port:reader(seats),text:true})
  console.log(JSON.stringify({seats,quorum,retained:kept,replacement:seats,relay:order[0],
    approvingSeats:signers,signedPreflight:true,offline:isolated,allRecovered:true,identityAndJournalUnchanged:true,
    finalHeight:certificate.height,account:456,physicalHosts:1}))
  const initialStake=await rpc(seats,'oth_getStake')
  const seat=initialStake.seats.at(-1)
  assert.equal(initialStake.operatorCheckins,true)
  assert.deepEqual(initialStake.participation.members,[seats])
  assert.equal(seat.operator,newCheckin.from)
  assert.equal(seat.bondOwner,formerCheckin.from)
  assert.equal(seat.selfStake,10_000_000_000)
  assert.equal(seat.proposerWeight,seat.selfStake)
  let treasurySequence=4
  let height=certificate.height
  if(process.argv.includes('--stake')){
    const {generateFastWallet,signTx}=await import('../ledger/index.mjs')
    const staker=generateFastWallet()
    const amount=50_000_000_000
    const fund=cli(dir0,'sign',[pin,treasurySequence++,staker.address,amount])
    const signed=(nonce: number,action:import("../backend/records.mjs").Action)=>signTx(staker,nonce,{network:old.network,...action})
    const bond=signed(1,{type:'stake',validator:seats,amount})
    let tip=await rpc(1,'oth_submit',[[fund,bond]])
    const position=async()=>rpc(seats,'oth_getStake',[staker.address])
    const queued=await position()
    assert.equal(queued.seats.at(-1).queued,amount)
    assert.equal(queued.seats.at(-1).position.active,0)
    const orderCounts=ids.map(()=>0)
    while(tip.height<20){
      const head=(await rpc(seats,'oth_getHead')).head
      if(head.height>=10)orderCounts[head.leaderOrder[0]-1]++
      const filler=cli(dir0,'sign',[pin,treasurySequence++,staker.address,1])
      tip=await rpc(head.leaderOrder[0],'oth_submit',[[filler]])
      if(tip.height===10){
        const live=await position()
        assert.equal(live.epoch,1)
        assert.equal(live.delegatorRewards,0)
        assert.equal(live.seats.at(-1).queued,0)
        assert.equal(live.seats.at(-1).proposerWeight,amount+seat.selfStake)
      }
    }
    const earned=await position()
    const reward=Number(BigInt(earned.epochReward)*BigInt(amount)/(BigInt(seats)*BigInt(seat.selfStake)+BigInt(amount)))
    assert.equal(earned.epoch,2)
    assert.equal(earned.delegatorRewards,reward)
    assert.ok(fixtureValue(orderCounts.at(-1))>Math.max(...orderCounts.slice(0,-1)))
    const claim=signed(2,{type:'claimRewards'})
    const unstake=signed(3,{type:'unstake',validator:seats,amount})
    tip=await rpc(2,'oth_submit',[[claim,unstake]])
    const exited=await position()
    assert.equal(exited.seats.at(-1).proposerWeight,seat.selfStake)
    assert.equal(exited.delegatorRewards,0)
    assert.equal(exited.seats.at(-1).position.delegated,0)
    for(const id of ids){
      const finalAccount=await rpc(id,'oth_getAccount',[staker.address])
      assert.equal(finalAccount.account.balance,amount+14+reward)
      assert.equal(finalAccount.head.tip,tip.hash)
    }
    height=tip.height
    assert.equal(run(['validate',old.genesis],{port:reader(1)}).tip,tip.hash)
    console.log(JSON.stringify({seats,epoch:2,rewardMicroOth:reward,claimed:true,unstaked:true,
      weightedLeaderCounts:orderCounts,atHeight:height}))
  }
  if(process.argv.includes('--load')){
    const {generateFastWallet,signTx}=await import('../ledger/index.mjs')
    const wallet=generateFastWallet()
    const to=generateFastWallet().address
    const funded=cli(dir0,'sign',[pin,treasurySequence,wallet.address,1_000_000_000])
    let block=await rpc(1,'oth_submit',[[funded]])
    const count=64
    const width=16
    const results:{peers:number,signingMs:number,consensusMs:number,totalMs:number,bytes:number}[]=[]
    let recoveredMs
    const beforeLoad=performance.now()
    for(let i=0;i<count;i++){
      if(i===24)await stop([1])
      if(i===40){
        const startAt=performance.now()
        await start('mixed',mixed,[1])
        assert.equal((await rpc(1,'oth_getHead')).head.tip,block.hash)
        recoveredMs=performance.now()-startAt
      }
      const active=i>=24&&i<40?ids.slice(1):ids
      const id=active[i%active.length]
      const begin=performance.now()
      const txs=Array.from({length:width},(_,j)=>signTx(wallet,i*width+j+1,
        {network:old.network,type:'transfer',to,amount:1000}))
      const signed=performance.now()
      const parent=block.hash
      block=await rpc(id,'oth_submit',[txs])
      const finalized=performance.now()
      assert.equal(block.prevHash,parent)
      assert.equal(block.height,height+2+i)
      assert.deepEqual(block.txs,txs)
      assert.deepEqual(block.votes.map((v:{id:number})=>v.id).sort(),active)
      for(const seat of active){
        const row=await rpc(seat,'oth_getAccount',[to])
        assert.equal(row.head.tip,block.hash)
        assert.equal(row.account.balance,(i+1)*width*1000)
      }
      results.push({peers:active.length,signingMs:signed-begin,consensusMs:finalized-signed,
        totalMs:finalized-begin,bytes:Buffer.byteLength(JSON.stringify(block))})
    }
    const elapsed=performance.now()-beforeLoad
    const rate=(list:typeof results,ms: number)=>Math.round(100000*list.length*width/ms)/100
    const summarize=(list:typeof results)=>({
      blocks:list.length,
      withSigningTps:rate(list,list.reduce((n: number,r)=>n+r.totalMs,0)),
      preSignedTps:rate(list,list.reduce((n: number,r)=>n+r.consensusMs,0)),
      bytes:list.reduce((n: number,r)=>n+r.bytes,0)
    })
    console.log(JSON.stringify({singleHost:true,transactions:count*width,blocks:count,transactionsPerBlock:width,
      checkedEveryActiveTip:true,offlineSeat:1,recoveredMs,elapsedMs:elapsed,observedWallTps:rate(results,elapsed),
      full:summarize(results.filter(r=>r.peers===seats)),outage:summarize(results.filter(r=>r.peers===seats-1)),finalHeight:block.height}))
  }
}finally{
  watch?.terminate()
  await stop()
  tmp.remove()
}
