import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash,randomBytes} from 'node:crypto';
import {mkdtempDisposableSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {artifacts,validateCatalog,readCatalog,verifiedFile,catalogBytes,manifestName,availableBuilds} from '../services/downloads.mjs';
import {envelopeSigner,generateBundle,FAST} from '../ledger/envelope.mjs';
import {generateFastWallet,validAddress} from '../ledger/index.mjs';
import {lockStatement,readStatement} from '../web/statements11.js';
const hash=(x:string|Buffer)=>createHash('sha256').update(x).digest('hex');
test('signed distribution refuses an unpinned key, either invalid component, paths and changed bytes',async()=>{
  const temp=mkdtempDisposableSync(join(tmpdir(),'build-test-'));
  try{
    const kp=generateBundle(FAST),pin=hash(Buffer.from(kp.publicKey,'base64'));
    const items=Object.entries(artifacts).map(([id,a])=>({id,name:a.name,size:id.length,sha256:hash(id)}));
    const sign=(items:{id:string,name:string,size:number,sha256:string}[])=>({pub:kp.publicKey,items,signature:envelopeSigner(FAST,kp.publicKey,kp.privateKey).sign(catalogBytes(items))});
    const catalog=sign(items);
    assert.throws(()=>validateCatalog(catalog));
    assert.deepEqual(validateCatalog(catalog,pin),items);
    for(const offset of [100,23000]){
      const sig=Buffer.from(catalog.signature,'base64');sig[offset]^=1;
      assert.throws(()=>validateCatalog({...catalog,signature:sig.toString('base64')},pin));
    }
    const bad=structuredClone(items);bad[1].name='../server.mjs';
    assert.throws(()=>validateCatalog(sign(bad),pin));
    assert.throws(()=>validateCatalog(sign(items.map(()=>items[0])),pin));
    writeFileSync(join(temp.path,manifestName),JSON.stringify(catalog));
    const [row]=await readCatalog(temp.path,pin);
    writeFileSync(join(temp.path,row.name),row.id);
    assert.equal((await verifiedFile(temp.path,row)).toString(),row.id);
    assert.deepEqual(await availableBuilds(temp.path,[row,items[1]]),[row]);
    writeFileSync(join(temp.path,row.name),'a'.repeat(row.size));
    await assert.rejects(verifiedFile(temp.path,row));
    assert.deepEqual(await availableBuilds(temp.path,[row]),[]);
  }finally{temp.remove()}
});
test('standalone private statement binds the network and account and rejects altered exports',async()=>{
  const network=randomBytes(32).toString('hex'),account=generateFastWallet().address;
  const rows=[{recipient:account,units:100,reference:'counter',status:'paid'}];
  const {packet,secret}=await lockStatement({rows,account,network});
  assert(!JSON.stringify(packet).includes('counter'));
  assert.deepEqual(await readStatement(packet,secret,network,validAddress),rows);
  await assert.rejects(readStatement(packet,secret,'0'.repeat(64),validAddress));
  await assert.rejects(readStatement(packet,randomBytes(32).toString('base64'),network,validAddress));
  await assert.rejects(readStatement({...packet,account:generateFastWallet().address},secret,network,validAddress));
  const bytes=Buffer.from(packet.ciphertext,'base64');bytes[0]^=1;
  await assert.rejects(readStatement({...packet,ciphertext:bytes.toString('base64')},secret,network,validAddress));
});
