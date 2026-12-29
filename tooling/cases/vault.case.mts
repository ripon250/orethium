import {test} from 'node:test';
import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {mkdtempDisposableSync,readFileSync,writeFileSync,existsSync} from 'node:fs';
import {start} from '../server.mjs';
import {Orethium,generateWallet} from '../sdk/index.mjs';
import {openVault,protect,unprotect} from '../services/vault.mjs';
const fresh=(t: import('node:test').TestContext)=>{const tmp=mkdtempDisposableSync(join(tmpdir(),'oth-seal-'));t.after(()=>tmp.remove());return tmp.path}
 test('Node keystore • authenticated storage, wrong password, altered ciphertext, role separation',t=>{
    const path=fresh(t),password=randomBytes(24).toString('base64url')
    const vault=openVault(path,password)
    const one=vault.derive('validator-1'),two=vault.derive('validator-2')
    const seed=randomBytes(32),raw=protect(one,'validator-1',seed)
    assert.deepEqual(unprotect(one,'validator-1',raw),seed)
    assert.throws(()=>unprotect(two,'validator-1',raw),/authenticate/)
    assert.throws(()=>unprotect(one,'validator-2',raw),/authenticate/)
    const altered=JSON.parse(raw)
    const ciphertext=Buffer.from(altered.sealed,'base64');ciphertext[0]^=1;altered.sealed=ciphertext.toString('base64')
    assert.throws(()=>unprotect(one,'validator-1',JSON.stringify(altered)),/authenticate/)
    vault.close()
    assert.throws(()=>openVault(path,randomBytes(24).toString('hex')),/authenticate/)
    const next=openVault(path,password);assert.deepEqual(next.derive('validator-1'),one);next.close()
 })
 test('Node keystore • restart from private files preserves all quorum identities and balances, fail closed if a validator box changes',async t=>{
    const dir=fresh(t),password=randomBytes(24).toString('hex')
    let app=await start({dir,password,port:0})
    const recipient=generateWallet().address
    let tip
    try{
      const api=new Orethium(app.url);await api.faucet(recipient);tip=await api.status()
      assert.equal(tip.vault,'scrypt')
      assert.equal((await fetch(app.url+'/vault.oth')).status,404)
      assert.equal(existsSync(join(dir,'faucet.wallet.json')),false)
      assert.ok(JSON.parse(readFileSync(join(dir,'faucet.oth'),'utf8')).sealed)
      for(let id=1;id<=4;id++){
       assert.ok(!existsSync(join(dir,'network','validator-'+id+'.pk8')))
       assert.ok(JSON.parse(readFileSync(join(dir,'network','validator-'+id+'.oth'),'utf8')).sealed)
      }
    }finally{await app.close()}
    app=await start({dir,password,port:0})
    try{
      const api=new Orethium(app.url),after=await api.status()
      assert.equal(after.tip,tip.tip)
      assert.deepEqual(after.validators.map(p=>p.identity),tip.validators.map(p=>p.identity))
      assert.equal((await api.account(recipient)).balance,1e9)
    }finally{await app.close()}
    writeFileSync(join(dir,'network','validator-1.oth'),readFileSync(join(dir,'network','validator-2.oth')))
    await assert.rejects(()=>start({dir,password,port:0}),/authenticate/)
 })
 test('Node keystore • refuses to overwrite an earlier development treasury',async t=>{
   const dir=fresh(t);writeFileSync(join(dir,'faucet.wallet.json'),'preserve')
   await assert.rejects(()=>start({dir,port:0}),/previous-version/)
   assert.equal(readFileSync(join(dir,'faucet.wallet.json'),'utf8'),'preserve')
 })
