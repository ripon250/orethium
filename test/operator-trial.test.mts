import assert from 'node:assert/strict'
import {test} from 'node:test'
import {spawnSync} from 'node:child_process'
import {mkdtempDisposableSync,readFileSync,renameSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {inspectTrial,newTrial,saveRound} from '../tools/operator-trial.mts'

const pin='a'.repeat(64)
const runner='b'.repeat(64)
function sample(seats=4) {
  const quorum=seats===4?3:5
  return [
    {retiredRejected:true,independentVaults:seats*2,restored:seats,invalidBootstrapUnchanged:true,publicLaunch:false},
    {signedPreflight:true,applicationReviewed:true,seats,quorum,belowQuorum:quorum-1,physicalHosts:1,
      wrongParentRejected:true,alteredApplicationsRejected:2,belowQuorumJournalsUnchanged:true,allRecovered:true},
    {seats,epoch:2,claimed:true,unstaked:true},
    {singleHost:true,seats,suite:4,publicLaunch:false,quorum,blocks:128,transactions:4096,transactionsPerBlock:32,
      signing:'parallel',checkedEveryActiveTip:true,checkedBothBalancesAndNonce:true,replayedSeats:seats,finalHeight:150,
      windowSeconds:0,genesis:pin,tip:runner,stateRoot:'c'.repeat(64),elapsedMs:40000,replayMs:1234,observedWallTps:102.4,
      recoveries:[{start:24,end:40,offline:[1],recoveredMs:100},{start:80,end:112,offline:seats===4?[4]:[6,7],recoveredMs:200}],
      journalGrowth:Array.from({length:seats},(_,i)=>({id:i+1,beforeBytes:5,afterBytes:4101,delta:4096,bytesPerTransaction:1}))}
  ]
}

test('operator trials resume only from an externally pinned complete prefix',()=>{
  const tmp=mkdtempDisposableSync(join(tmpdir(),'oth-trials-'))
  try{
    for(const seats of [4,7]){
      const dir=join(tmp.path,String(seats))
      const zero=newTrial(dir,pin,runner,100,seats)
      assert.throws(()=>newTrial(dir,pin,runner,100,seats))
      assert.deepEqual(inspectTrial(dir,zero.anchor),zero)
      const one=saveRound(dir,zero,50000,sample(seats))
      assert.throws(()=>inspectTrial(dir,zero.anchor))
      assert.throws(()=>saveRound(dir,zero,50000,sample(seats)))
      const two=saveRound(dir,inspectTrial(dir,one.anchor),50000,sample(seats))
      assert.deepEqual(inspectTrial(dir,two.anchor),two)
      const binary=process.env.OTH_NATIVE_EVIDENCE
      if(binary){
        const check=(anchor:string)=>spawnSync(binary,['trial','verify',dir,anchor],
          {windowsHide:true,encoding:'utf8',timeout:30000})
        const native=check(two.anchor)
        assert.equal(native.status,0,native.stderr)
        const result=JSON.parse(native.stdout)
        assert.equal(result.complete,true)
        assert.equal(result.loadTps,102.4)
        assert.equal(result.anchor,two.anchor)
        assert.equal(result.transfers,8192)
        assert.equal(result.publicLaunch,false)
        assert.equal(result.independenceVerified,false)
        assert.equal(check(one.anchor).status,1)
      }
      assert.throws(()=>saveRound(dir,two,50000,sample(seats)))
      const first=join(dir,'00001.json')
      const bytes=readFileSync(first,'utf8')
      writeFileSync(first,bytes.replace('"elapsedMs":50000','"elapsedMs":55000'))
      assert.throws(()=>inspectTrial(dir,two.anchor))
      writeFileSync(first,bytes)
      renameSync(first,join(dir,'00003.json'))
      assert.throws(()=>inspectTrial(dir,two.anchor))
    }
  }finally{tmp.remove()}
})

test('reject ambiguous plans, weakened evidence, altered timing, missing recovery and oversized records',()=>{
  const tmp=mkdtempDisposableSync(join(tmpdir(),'oth-trials-'))
  try {
    const dir=join(tmp.path,'attempt')
    for(const value of [0,-1,0.5,604801])assert.throws(()=>newTrial(dir,pin,runner,value,4))
    assert.throws(()=>newTrial(dir,pin,runner,120,5))
    assert.throws(()=>newTrial(dir,'0'.repeat(64),runner,120,4))
    const zero=newTrial(dir,pin,runner,120,4)
    for(const [phase,mutation] of [
      [0,{retiredRejected:false}],[1,{belowQuorumJournalsUnchanged:false}],[2,{claimed:false}],
      [3,{suite:3}],[3,{replayedSeats:3}],[3,{checkedBothBalancesAndNonce:false}],
      [3,{publicLaunch:true}],[3,{singleHost:false}],[3,{observedWallTps:600}],
      [3,{recoveries:[]}],[3,{journalGrowth:[]}],[3,{extra:'x'.repeat(9000)}]
    ] as const){
      const rows=sample()
      Object.assign(rows[phase],mutation)
      assert.throws(()=>saveRound(dir,zero,50000,rows))
    }
    assert.throws(()=>saveRound(dir,zero,40000,sample()))
    assert.throws(()=>saveRound(dir,zero,50000,sample().slice(1)))
    assert.deepEqual(inspectTrial(dir,zero.anchor),zero)
  }finally{tmp.remove()}
})
