import test from 'node:test';
import assert from 'node:assert/strict';
import {randomBytes, pbkdf2Sync, hkdfSync} from 'node:crypto';
import {recoverPhrase, newRecoveryPhrase, normalizePhrase, unlock, exportPrivateSeed, importPrivateSeed, createWallet, sign} from '../client/browser.js';
import {recoverPhrase as inBundle} from '../web/crypto.js';
import {verifyTx, generateFastWallet} from '../ledger/index.mjs';

const password=()=>randomBytes(24).toString('hex');
const sample='abandon '.repeat(11)+'about'; // Public BIP-39 test vector, never fund.
test('BIP-39 and OTH HKDF derive identical seeded hybrid accounts in native and bundled clients', async()=>{
  const pass=password();
  const a=await recoverPhrase(sample,pass), b=await inBundle(' '+sample.toUpperCase().replaceAll(' ','  ')+' ',password());
  assert.equal(a.wallet.address,'OTHVdJvT2m6P6gMpMeXb3Ce2I6jQjSeHn4KlIgAn2RsGzKqRuVoHwCaMo4PoN');
  assert.equal(a.wallet.publicKey,b.wallet.publicKey);
  assert.notEqual(a.vault.data,b.vault.data);
  const seed=await exportPrivateSeed(a.vault,pass);
  const independent=Buffer.from(hkdfSync('sha512',pbkdf2Sync(sample,'mnemonic',2048,64,'sha512'),'OTH/v1/BIP39','orethium-local-1/wallet/04/0',104));
  assert.ok(Buffer.from(seed.split('.')[2],'base64url').equals(independent));
  assert.equal(a.vault.format,'OTH-LOCAL-2-4');
  const tx=sign(a.wallet,1,{type:'transfer',network:randomBytes(32).toString('hex'),amount:1,to:generateFastWallet().address});
  assert.equal(verifyTx(tx),true);
  a.wallet.secretKey.fill(0);b.wallet.secretKey.fill(0);
});
test('New word counts, BIP-39 checksum, policy and password validation',async()=>{
  for(const n of [12,24]){
    const words=newRecoveryPhrase(n);
    assert.equal(words.split(' ').length,n);
    assert.equal(normalizePhrase(words),words);
    assert.notEqual(newRecoveryPhrase(n),words);
    const result=await recoverPhrase(words,password());
    assert.equal(result.wallet.algorithm,4);
    assert(!JSON.stringify(result.vault).includes(words));
    result.wallet.secretKey.fill(0);
  }
  assert.throws(()=>newRecoveryPhrase(18));
  for(const words of [null,'','abandon '.repeat(12),'bad '.repeat(22),'x'.repeat(400),sample+' about']){
    await assert.rejects(recoverPhrase(words,password()));
  }
  await assert.rejects(recoverPhrase(sample,'short'));
});
test('Private seed migration preserves each hybrid suite, requires fresh authentication and rejects altered encodings',async()=>{
  for(const suite of [3,4]){
    const pass=password(),next=password();
    const {wallet,vault}=await createWallet(pass,suite);
    const secret=await exportPrivateSeed(vault,pass);
    assert(!JSON.stringify(vault).includes(secret));
    const result=await importPrivateSeed(secret,next);
    assert.equal(result.wallet.publicKey,wallet.publicKey);
    assert.equal(result.wallet.algorithm,suite);
    assert.notEqual(result.vault.data,vault.data);
    await assert.rejects(unlock(result.vault,pass));
    await assert.rejects(exportPrivateSeed(vault,next));
    await assert.rejects(exportPrivateSeed({...vault,address:generateFastWallet().address},pass));
    const fields=secret.split('.');
    const altered=(n: number,s: string)=>fields.with(n,s).join('.');
    for(const value of [null,'',secret+'.',altered(0,'OTHSK2'),altered(1,'01'),altered(1,'0'+(7-suite)),altered(2,fields[2]+'='),altered(2,fields[2].slice(1)),altered(3,generateFastWallet().address)])
      await assert.rejects(importPrivateSeed(value,next));
    result.wallet.secretKey.fill(0);wallet.secretKey.fill(0);
  }
});
