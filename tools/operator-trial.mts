// Local Devnet trials only. Each child owns one disposable enrollment. Keep
// just the measured results, chained to a pin saved by the operator elsewhere.
import assert from 'node:assert/strict'
import {spawn} from 'node:child_process'
import {createHash,randomBytes} from 'node:crypto'
import {once} from 'node:events'
import {lstatSync,mkdirSync,opendirSync,writeFileSync} from 'node:fs'
import {join,resolve} from 'node:path'
import {fileURLToPath} from 'node:url'
import {document,read} from './field-evidence.mts'

type Report=Record<string,unknown>
const driver=fileURLToPath(new URL('../rust/operator-interop.mjs',import.meta.url))
const maxRounds=16384
const maxBytes=8192
const roundName=(n:number)=>String(n).padStart(5,'0')+'.json'
const digest=(row:unknown)=>createHash('sha256').update(JSON.stringify(row)).digest('hex')
const pinned=(file:string)=>read(file,512*1024*1024,true)
function hash(value:unknown):asserts value is string {
  assert(typeof value==='string'&&/^[a-f0-9]{64}$/.test(value)&&!/^0+$/.test(value),'Invalid digest')
}
function positive(value:unknown):asserts value is number {
  assert(typeof value==='number'&&Number.isSafeInteger(value)&&value>0,'Invalid count')
}
function duration(value:unknown):asserts value is number {
  assert(typeof value==='number'&&Number.isFinite(value)&&value>0,'Invalid duration')
}
function object(value:unknown):asserts value is Report {
  assert(value&&typeof value==='object'&&Object.getPrototypeOf(value)===Object.prototype,'Expected a report')
}
function save(dir:string,file:string,row:Report) {
  const bytes=JSON.stringify(row)
  assert(Buffer.byteLength(bytes)<=maxBytes)
  writeFileSync(join(dir,file),bytes,{flag:'wx',mode:0o600,flush:true})
  return digest(row)
}
function header(raw:unknown) {
  object(raw)
  const {format,challenge,executable,runner,seconds,seats}=raw
  assert.equal(format,'OTH-TRIAL-28')
  hash(challenge)
  hash(executable)
  hash(runner)
  positive(seconds)
  assert(seconds<=604800,'Choose 1 to 604800 seconds')
  assert(seats===4||seats===7)
  assert.deepEqual(raw,{format,challenge,executable,runner,seconds,seats})
  return {format,challenge,executable,runner,seconds,seats}
}
export function newTrial(dir:string,executable:string,runner:string,seconds:number,seats:number) {
  const plan=header({format:'OTH-TRIAL-28',challenge:randomBytes(32).toString('hex'),executable,runner,seconds,seats})
  mkdirSync(dir,{mode:0o700})
  const anchor=save(dir,'plan.json',plan)
  return {plan,anchor,rounds:0,measuredMs:0,loadMs:0}
}
type State=ReturnType<typeof newTrial>

// Fail closed if a child skips a phase, loses a voter on replay or reports
// a different network shape. Recompute aggregate TPS from measured durations.
function outcome(rows:unknown,seats:number) {
  assert(Array.isArray(rows)&&rows.length===4)
  const [handoff,replacement,stake,load]:unknown[]=rows
  object(handoff)
  object(replacement)
  object(stake)
  object(load)
  const quorum=seats===4?3:5
  assert(handoff.retiredRejected===true&&handoff.independentVaults===2*seats&&handoff.restored===seats
    &&handoff.invalidBootstrapUnchanged===true&&handoff.publicLaunch===false)
  assert(replacement.signedPreflight===true&&replacement.applicationReviewed===true&&replacement.seats===seats
    &&replacement.quorum===quorum&&replacement.belowQuorum===quorum-1&&replacement.physicalHosts===1
    &&replacement.wrongParentRejected===true&&replacement.alteredApplicationsRejected===2
    &&replacement.belowQuorumJournalsUnchanged===true&&replacement.allRecovered===true)
  assert(stake.seats===seats&&stake.epoch===2&&stake.claimed===true&&stake.unstaked===true)
  assert(load.singleHost===true&&load.seats===seats&&load.suite===4&&load.publicLaunch===false
    &&load.quorum===quorum&&load.blocks===128&&load.transactions===4096&&load.transactionsPerBlock===32
    &&load.signing==='parallel'&&load.checkedEveryActiveTip===true&&load.checkedBothBalancesAndNonce===true
    &&load.replayedSeats===seats&&load.finalHeight===150&&load.windowSeconds===0)
  hash(load.genesis)
  hash(load.tip)
  hash(load.stateRoot)
  duration(load.elapsedMs)
  duration(load.replayMs)
  assert.equal(load.observedWallTps,Math.round(4096*100000/load.elapsedMs)/100)
  assert(Array.isArray(load.recoveries)&&load.recoveries.length===2)
  const schedules=[[24,40,[1]],[80,112,seats===4?[4]:[6,7]]]
  for(const [i,row] of load.recoveries.entries()){
    object(row)
    assert.deepEqual([row.start,row.end,row.offline],schedules[i])
    duration(row.recoveredMs)
  }
  assert(Array.isArray(load.journalGrowth)&&load.journalGrowth.length===seats)
  for(const [i,row] of load.journalGrowth.entries()){
    object(row)
    positive(row.beforeBytes)
    positive(row.afterBytes)
    positive(row.delta)
    assert(row.id===i+1&&row.afterBytes-row.beforeBytes===row.delta&&row.bytesPerTransaction===row.delta/4096)
  }
  return {loadMs:load.elapsedMs,replayMs:load.replayMs}
}
function next(state:State,raw:unknown){
  object(raw)
  const {previous,index,elapsedMs,rows}=raw
  assert.deepEqual(raw,{previous,index,elapsedMs,rows})
  assert(previous===state.anchor&&index===state.rounds+1&&index<=maxRounds,'Broken trial sequence')
  positive(elapsedMs)
  assert(state.measuredMs<1000*state.plan.seconds,'Trial already complete')
  const {loadMs,replayMs}=outcome(rows,state.plan.seats)
  assert(elapsedMs>=loadMs+replayMs&&Number.isSafeInteger(state.measuredMs+elapsedMs))
  return {plan:state.plan,anchor:digest(raw),rounds:index,measuredMs:state.measuredMs+elapsedMs,loadMs:state.loadMs+loadMs}
}
export function saveRound(dir:string,state:State,elapsedMs:number,rows:unknown[]) {
  const record={previous:state.anchor,index:state.rounds+1,elapsedMs,rows}
  const updated=next(state,record)
  save(dir,roundName(updated.rounds),record)
  return updated
}
export function inspectTrial(dir:string,anchor:string) {
  hash(anchor)
  assert(lstatSync(dir).isDirectory(),'Expected a trial directory')
  const raw=document(join(dir,'plan.json'),maxBytes)
  let state:State={plan:header(raw),anchor:digest(raw),rounds:0,measuredMs:0,loadMs:0}
  const files=opendirSync(dir)
  let rounds=-1
  try {
    while(files.readSync())assert(++rounds<=maxRounds,'Too many files')
  }finally{files.closeSync()}
  for(let i=1;i<=rounds;i++) state=next(state,document(join(dir,roundName(i)),maxBytes))
  assert.equal(state.anchor,anchor,'Wrong externally recorded trial anchor')
  return state
}
function emit(state:State,interrupted=false){
  const complete=state.measuredMs>=state.plan.seconds*1000
  const transfers=state.rounds*4096
  console.log(JSON.stringify({singleHost:true,publicLaunch:false,independenceVerified:false,
    suite:4,seats:state.plan.seats,seconds:state.plan.seconds,rounds:state.rounds,
    transfers,measuredMs:state.measuredMs,loadMs:state.loadMs,
    loadTps:state.loadMs?Math.round(transfers*100000/state.loadMs)/100:null,
    anchor:state.anchor,complete,interrupted:interrupted&&!complete}))
}
async function cycle(exe:string,seats:number){
  // Detach the process group so Ctrl+C drains the current rotation, including
  // validator shutdown and automatic removal of that child's scratch files.
  const args=[driver,exe,'--stake','--soak',...(seats===7?['--seven']:[])]
  const child=spawn(process.execPath,args,{windowsHide:true,detached:true,stdio:['ignore','pipe','inherit']})
  let bytes=0
  const chunks:Buffer[]=[]
  child.stdout.on('data',(data:Buffer)=>{
    bytes+=data.length
    if(bytes<=maxBytes)chunks.push(data)
  })
  const [code]=await once(child,'close')
  assert(code===0&&bytes>0&&bytes<=maxBytes,'Incomplete or oversized child output')
  return Buffer.concat(chunks).toString('utf8').trim().split(/\r?\n/).map(line=>JSON.parse(line) as unknown)
}
async function main([command,dir,arg,bin,pin,option,...rest]:string[]) {
  if(command==='verify'&&dir&&arg&&bin===undefined){
    emit(inspectTrial(resolve(dir),arg))
    return
  }
  assert((command==='run'||command==='resume')&&dir&&arg&&bin&&pin&&!rest.length
    &&(option===undefined||command==='run'&&option==='--seven'),
  'Use run NEW_DIR SECONDS BINARY SHA256 [--seven], resume DIR ANCHOR BINARY SHA256, or verify DIR ANCHOR')
  const target=resolve(dir)
  const exe=resolve(bin)
  hash(pin)
  assert.equal(pinned(exe),pin,'Wrong executable')
  const runner=pinned(driver)
  const state=command==='resume'?inspectTrial(target,arg)
    :newTrial(target,pin,runner,/^[1-9][0-9]{0,5}$/.test(arg)?Number(arg):0,option?7:4)
  assert(state.plan.runner===runner&&state.plan.executable===pin,'Changed executable or driver')
  let current=state
  let interrupted=false
  const stop=()=>{interrupted=true}
  process.on('SIGINT',stop)
  process.on('SIGTERM',stop)
  try{
    emit(current)
    while(current.measuredMs<state.plan.seconds*1000&&!interrupted){
      assert(current.rounds<maxRounds,'Maximum round count reached')
      assert(pinned(exe)===pin&&pinned(driver)===runner,'Changed executable or driver')
      const start=performance.now()
      const rows=await cycle(exe,state.plan.seats)
      current=saveRound(target,current,Math.ceil(performance.now()-start),rows)
      emit(current,interrupted)
    }
    if(interrupted&&current.measuredMs<state.plan.seconds*1000)process.exitCode=130
  }finally{
    process.off('SIGINT',stop)
    process.off('SIGTERM',stop)
  }
}
if(import.meta.main)await main(process.argv.slice(2))
