import test from 'node:test';
import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {mkdtempDisposableSync,readFileSync,writeFileSync,readdirSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {generateEnvelopeWallet,keyVersion} from '../../ledger/index.mjs';
import {FAST,HYBRID} from '../../ledger/envelope.mjs';
import {initialize,plan,approve,install,unlockServer} from '../server-ceremony.mjs';
import {committee,ids,validatorSignature,verifyValidator} from '../protocol.mjs';

const read=(file: string)=>JSON.parse(readFileSync(file,'utf8'));
const flip=(encoded: string|string[])=>(encoded[0]==='A'?'B':'A')+encoded.slice(1);
function changed(encoded: string,index: number){
  const bytes=Buffer.from(encoded,'base64');
  bytes[index]^=1;
  return bytes.toString('base64');
}

test('servers • a forced native verifier stops the restricted drill before enrollment',()=>{
  using temp=mkdtempDisposableSync(join(process.env.OTH_TEST_TMP || tmpdir(),'oth-restricted-'));
  const cli=fileURLToPath(new URL('../../tools/continuity.mjs',import.meta.url));
  for(const setting of ['1','0']) {
    const result=spawnSync(process.execPath,[cli],{
      encoding:'utf8',windowsHide:true,timeout:15000,
      env:{...process.env,OTH_TEST_TMP:temp.path,OTH_RUST_VALIDATOR:setting}
    });
    assert.ifError(result.error);
    assert.equal(result.status,1);
    assert.match(result.stderr,/isolated server drill cannot launch a required Rust verifier/);
    assert.match(result.stderr,/native-check.mjs/);
    assert.equal(result.stdout,'');
    assert.deepEqual(readdirSync(temp.path),[]);
  }
});

test('servers • reject invalid port or short password before enrollment',()=>{
  using temp=mkdtempDisposableSync(join(process.env.OTH_TEST_TMP || tmpdir(),'oth-enroll-'));
  const home=join(temp.path,'new');
  assert.throws(()=>initialize(home,1,0,6301,randomBytes(32)),/ports/);
  assert.throws(()=>initialize(home,1,6301,6301,randomBytes(32)),/must differ/);
  assert.throws(()=>initialize(home,1,6301,6302,Buffer.from('test')),/passphrase/);
});

test('servers • require both suite 04 signatures, encrypted identity custody and all six ML-KEM pairs',()=>{
  using temp=mkdtempDisposableSync(join(process.env.OTH_TEST_TMP || tmpdir(),'oth-ceremony-'));
  const homes=ids.map(id=>join(temp.path,'peer-'+id));
  const passwords=ids.map(()=>randomBytes(32));
  const cards=homes.map((dir,i)=>{
    initialize(dir,i+1,6201+i,6301+i,passwords[i]);
    return join(dir,'enrollment.json');
  });
  const file=join(temp.path,'plan.json');
  const treasury=generateEnvelopeWallet(FAST).address;
  const altered=join(temp.path,'invalid.json');
  const original=read(cards[0]);
  assert.equal(original.validatorSuite,4);
  assert.equal(keyVersion(original.publicKey),4);
  assert.equal(Buffer.from(original.publicKey,'base64').length,2001);
  assert.equal(Buffer.from(original.proof,'base64').length,38974);
  for (const index of [1,3310]){
    writeFileSync(altered,JSON.stringify({...original,proof:changed(original.proof,index)}));
    assert.throws(()=>plan(treasury,file,[altered,...cards.slice(1)]),/enrollment proof/);
  }
  const {validatorSuite,...legacy}=original;
  writeFileSync(altered,JSON.stringify(legacy));
  assert.throws(()=>plan(treasury,file,[altered,...cards.slice(1)]),/Unexpected ceremony fields/);
  writeFileSync(altered,JSON.stringify({...original,validatorSuite:HYBRID}));
  assert.throws(()=>plan(treasury,file,[altered,...cards.slice(1)]),/suite 04/);
  writeFileSync(altered,JSON.stringify({...original,publicKey:generateEnvelopeWallet(HYBRID).publicKey}));
  assert.throws(()=>plan(treasury,file,[altered,...cards.slice(1)]),/enrollment proof/);
  writeFileSync(altered,JSON.stringify({...read(cards[0]),apiPort:8000}));
  assert.throws(()=>plan(treasury,file,[altered,...cards.slice(1)]),/enrollment proof/);
  assert.throws(()=>plan(treasury,file,[cards[1],...cards.slice(1)]),/duplicate enrollment/);
  const {pin}=plan(treasury,file,cards.toReversed());
  assert.equal(read(file).protocol,'orethium-loopback-servers/2');
  assert.equal(read(file).validatorSuite,4);
  assert.throws(()=>approve(homes[0],file,'0'.repeat(64),passwords[0]),/pin mismatch/);
  const signatures=homes.map((dir,i)=>{
    approve(dir,file,pin,passwords[i]);
    return join(dir,'approval.json');
  });
  assert.throws(()=>approve(homes[0],file,pin,passwords[0]),/Already approved/);
  assert.throws(()=>install(homes[0],signatures.slice(0,3)),/Four approval/);
  const modified=read(signatures[0]);
  assert.equal(Buffer.from(modified.signature,'base64').length,38974);
  for (const index of [1,3310]){
    writeFileSync(altered,JSON.stringify({...modified,signature:changed(modified.signature,index)}));
    assert.throws(()=>install(homes[1],[altered,...signatures.slice(1)]),/Invalid configuration approval/);
  }
  modified.capsules[3]=flip(modified.capsules[3]);
  writeFileSync(altered,JSON.stringify(modified));
  assert.throws(()=>install(homes[1],[altered,...signatures.slice(1)]),/Invalid configuration approval/);
  const servers=homes.map((dir,i)=>{
    install(dir,signatures.toReversed());
    return unlockServer(dir,passwords[i]);
  });
  const masters=new Set();
  const keys=committee(servers[0].publicKeys);
  const challenge=randomBytes(48);
  for (const server of servers) {
    assert.equal(server.validatorSuite,4);
    assert.equal(server.publicKey,server.publicKeys[server.id-1]);
    const signed=validatorSignature(server.privateKey,challenge);
    const publicKey=keys[server.id-1];
    assert.equal(publicKey.tag,4);
    assert(verifyValidator(publicKey,challenge,signed));
    for(const index of [1,3310])assert.equal(verifyValidator(publicKey,challenge,changed(signed,index)),false);
  }
  for (const a of servers) for (const b of servers) if (a.id<b.id) {
    assert(a.secrets[b.id]===b.secrets[a.id],'KEM keys disagree');
    masters.add(a.secrets[b.id]);
  }
  assert.equal(masters.size,6);
  assert.throws(()=>unlockServer(homes[0],passwords[1]),/Incorrect passphrase/);
  for (const [i,path] of ['keys.enc.json','approval.enc.json'].entries()) {
    const filename=join(homes[i],path);
    const record=read(filename);
    record.box.tag=flip(record.box.tag);
    writeFileSync(filename,JSON.stringify(record));
    assert.throws(()=>unlockServer(homes[i],passwords[i]),/damaged encrypted material/);
  }
});
