import { test } from 'node:test'
import { strict as assert } from 'node:assert'
import { existsSync, writeFileSync, mkdirSync, utimesSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { capacity, disposable } from '../tools/build-space.mjs'
const GiB=1024**3
const binary=fileURLToPath(new URL('../rust/target/release/oth'+(process.platform==='win32'?'.exe':''),import.meta.url))
test('storage thresholds include projected usage and reject invalid estimates',()=>{
  assert.equal(capacity(68*GiB,8*GiB).warn,false)
  assert.equal(capacity(61*GiB,3*GiB).warn,true)
  assert.equal(capacity(45*GiB,6*GiB).inspect,true)
  assert.equal(capacity(28*GiB,4*GiB).pause,true)
  assert.throws(()=>capacity(GiB,-1))
  assert.throws(()=>capacity(NaN,0))
})
test('a disposable build cannot consume an existing run',()=>{
  const a=disposable(1)
  try{
    const b=disposable(1)
    const keep=join(a.path,'keep')
    writeFileSync(keep,'fixture')
    assert.notEqual(a.path,b.path)
    b.remove()
    assert.equal(readFileSync(keep,'utf8'),'fixture')
  }finally{ a.remove() }
})
test('native cleanup rechecks its exact plan and preserves protected neighbors', { skip:!existsSync(binary) },()=>{
  const job=disposable(1)
  const invoke=(...args:string[])=>spawnSync(binary,['storage',...args],{encoding:'utf8',cwd:job.path,windowsHide:true})
  try {
    const root=join(job.path,'rust','target','debug')
    const cache=join(root,'incremental','oth-example','s-123-build')
    mkdirSync(cache,{recursive:true})
    writeFileSync(join(job.path,'rust','Cargo.toml'),'[package]\nname = "orethium-local"\n')
    writeFileSync(join(root,'.cargo-lock'),'')
    const file=join(cache,'query-cache.bin')
    const time=new Date(Date.now()-9*86400000)
    for (const name of [file,join(cache,'votes.oth'),join(root,'oth.exe'),join(cache,'data.key')]){
      writeFileSync(name,'unchanged')
      utimesSync(name,time,time)
    }
    const plan=()=>JSON.parse(invoke('plan').stdout)
    const before=plan()
    assert.equal(before.files.length,1)
    writeFileSync(file,'different')
    utimesSync(file,time,time)
    assert.notEqual(invoke('clean',before.planSha256).status,0)
    assert.equal(readFileSync(file,'utf8'),'different')
    assert.equal(invoke('clean',plan().planSha256).status,0)
    assert.equal(existsSync(file),false)
    for(const name of [join(root,'oth.exe'),join(cache,'data.key'),join(cache,'votes.oth')])assert.equal(readFileSync(name,'utf8'),'unchanged')
  }finally{job.remove()}
})
