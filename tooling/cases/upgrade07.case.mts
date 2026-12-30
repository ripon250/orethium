import {fixtureValue} from '../tools/fixture.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempDisposableSync} from 'node:fs';
import {randomBytes} from 'node:crypto';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {Orethium,generateFastWallet,generateWallet,createProof,verifyProof,buildPublication,matchPublication,signLogin} from '../sdk/index.mjs';
import {createWallet,signStatement,verifyStatement} from '../web/crypto.js';
import {printable} from '../web/publication.js';
import {recordPublication,checkPublication} from '../ledger/publication.mjs';
import {start} from '../server.mjs';
import {identityService} from '../services/identity.mjs';
import {verifyBlockBody} from '../network/protocol.mjs';
const context={network:randomBytes(32).toString('hex'),origin:'http://127.0.0.1:19012'};
const text={kind:/** @type {const} */ ('text') as const,title:'Public record',caption:'Hello,\nOrethium ✦'};
function fixture(size: number){
  const buffer=Buffer.alloc(size);
  buffer.write('ftypisom',4);
  return new File([buffer],'container.mp4',{type:'video/mp4'});
}
test('Canonical hybrid statement interoperability, file checking, domain and both signature components',async()=>{
  const keys=generateFastWallet();
  const {wallet}=await createWallet(randomBytes(16).toString('hex'),4);
  const input={message:'Authorize no payments.\n測試',file:new Blob(['example'])};
  try{
    const proof=await createProof(keys,input,context);
    assert.equal((await verifyStatement(proof,input.file,context)).address,keys.address);
    const browser=await signStatement(wallet,input,context);
    assert.equal((await verifyProof(browser,input.file,context)).address,wallet.address);
    for(const i of [1,3311]){
      const bytes=Buffer.from(proof.signature,'base64');
      bytes[i]^=1;
      const tampered={...proof,signature:bytes.toString('base64')};
      await assert.rejects(verifyProof(tampered,input.file,context));
      await assert.rejects(verifyStatement(tampered,input.file,context));
    }
    for(const change of [{message:'changed'},{address:wallet.address},{extra:'x'},{format:'OTH-LOGIN-1'},
      {origin:'http://127.0.0.1:19013'},{nonce:'f'.repeat(64)},{signature:proof.signature+' '}]){
      await assert.rejects(verifyProof(Object.assign({},proof,change),input.file,context));
    }
    await assert.rejects(verifyProof(proof,null,context));
    await assert.rejects(verifyProof(proof,new Blob(['Example']),context));
    await assert.rejects(createProof(generateWallet(),input,context));
    await assert.rejects(createProof(keys,{message:'\u202eInvalid'},context));
  }finally{wallet.secretKey.fill(0)}
});
test('Login waits for a local clock tick and rejects future or expired requests on both clients',async t=>{
  const keys=generateFastWallet();
  const {wallet}=await createWallet(randomBytes(16).toString('hex'),4);
  const instant=Date.now();
  const auth=identityService(()=>context,()=>instant);
  const sdk=(await auth('/api/auth/challenge',{address:keys.address,publicKey:keys.publicKey})).challenge;
  const browser=(await auth('/api/auth/challenge',{address:wallet.address,publicKey:wallet.publicKey})).challenge;
  const clock=t.mock.method(Date,'now',()=>instant-1);
  try{
    for(const offset of [-1,-17,120000]){
      clock.mock.mockImplementation(()=>instant+offset);
      await assert.rejects(signLogin(keys,sdk,context),/Expired challenge/);
      await assert.rejects(signStatement(wallet,browser,context,true),/Expired challenge/);
    }
    clock.mock.mockImplementation(()=>instant);
    clock.mock.mockImplementationOnce(()=>instant-1);
    const a=await signLogin(keys,sdk,context);
    clock.mock.mockImplementationOnce(()=>instant-1);
    const b=await signStatement(wallet,browser,context,true);
    for(const proof of [a,b])assert.ok((await auth('/api/auth/verify',{proof})).session);
  }finally{clock.mock.restore();wallet.secretKey.fill(0)}
});
test('One-use authentication, expiry, wrong origin, proof substitution, replay and logout',async()=>{
  const wallet=generateFastWallet();
  let clock=Date.now();
  const auth=identityService(()=>context,()=>clock);
  const get=async()=> (await auth('/api/auth/challenge',{address:wallet.address,publicKey:wallet.publicKey})).challenge;
  const c=await get(), proof=await signLogin(wallet,c,context);
  const wrong=await createProof(wallet,{message:c.message},context);
  await assert.rejects(auth('/api/auth/verify',{proof:{...wrong,nonce:c.nonce}}));
  await assert.rejects(auth('/api/auth/verify',{proof}));
  const challenge=await get();
  await assert.rejects(signLogin(wallet,challenge,{...context,origin:'https://wrong.example'}));
  const signed=await signLogin(wallet,challenge,context);
  const result=await Promise.allSettled([1,2].map(()=>auth('/api/auth/verify',{proof:signed})));
  assert.equal(result.filter(r=>r.status==='fulfilled').length,1);
  const {session}=fixtureValue(result.find(r=>r.status==='fulfilled')).value;
  const expires=await signLogin(wallet,await get(),context);
  clock+=120000;
  await assert.rejects(auth('/api/auth/verify',{proof:expires}));
  assert.equal((await auth('/api/auth/session',{session})).scope,'identity:read');
  clock+=480000;
  await assert.rejects(auth('/api/auth/session',{session}));
});
test('Publication character rules exclude controls, directional formatting and unpaired surrogates',()=>{
  for(let code=0;code<=0xffff;code++){
    const ch=String.fromCharCode(code),value='a'+ch+'b';
    const blocked=/[\p{Cc}\p{Cs}\u202a-\u202e\u2066-\u2069]/u.test(ch);
    assert.equal(printable(value,3),!blocked);
    assert.equal(printable(value,3,true,true),!blocked||ch==='\n');
  }
  assert.equal(printable('a🌐',3),true);
  assert.equal(printable('a🌐',2),false);
  assert.equal(printable('\n',1,true,true),false);
  assert.equal(printable('\n',1,false,true),true);
});
test('Publication verification uses the digest supplied when hashing starts',async()=>{
  const draft=await buildPublication(text);
  const {digest}=draft;
  const valid=matchPublication(draft);
  draft.digest='0'.repeat(64);
  const invalid=matchPublication(draft);
  draft.digest=digest;
  await assert.rejects(invalid,/Publication digest mismatch/);
  assert.equal(await valid,true);
});
test('Publications check malformed text, metadata, size, canonical bytes and sender quotas',async()=>{
  const a=await buildPublication(text);
  checkPublication(a);
  assert.throws(()=>checkPublication({...a,caption:'Modified'}));
  assert.throws(()=>checkPublication({...a,recipient:'oth'}));
  for(const change of [{title:''},{caption:''},{title:'Line\nbreak'},{caption:'\ud800'},{caption:'A'.repeat(1601)}]){
    await assert.rejects(buildPublication({...text,...change}));
  }
  const post={kind:/** @type {const} */ ('video') as const,title:'Container boundary',file:fixture(1536*1024)};
  const v=await buildPublication(post);
  await assert.rejects(buildPublication({...post,file:fixture(1536*1024+1)}));
  await assert.rejects(buildPublication({...post,file:new File(['untrusted'],'x.mp4',{type:'video/mp4'})}));
  assert.throws(()=>checkPublication({...v,mime:'image/jpeg'}));
  assert.throws(()=>checkPublication({...v,data:v.data+' '}));
  const sender:{publishing?:{posts:number}}={};
  for(let i=0;i<64;i++)recordPublication(sender,a,1);
  assert.throws(()=>recordPublication(sender,a,256),/quota/);
  recordPublication(sender,a,257);
  assert.equal(fixtureValue(sender.publishing).posts,1);
  for(let i=0;i<5;i++)recordPublication(sender,v,258);
  assert.throws(()=>recordPublication(sender,v,259),/quota/);
});
test('Explorer index, full-size payload, RPC, identity, verified receipts, state redaction and restart',async()=>{
  const scratch=mkdtempDisposableSync(join(tmpdir(),'oth-07-'));
  const options={dir:scratch.path,port:0,hybridValidators:4,password:randomBytes(24).toString('hex')};
  let app;
  try{
    app=await start(options);
    let node=new Orethium(app.url);
    const {network}=await node.status(),owner=generateFastWallet(),other=generateFastWallet();
    const api=await node.request('openapi.json');
    assert.equal(api.info.version,'0.11.0');
    assert(api.paths['/api/publications']);
    const {session}=await node.signIn(owner,network);
    assert.equal((await node.session(session)).address,owner.address);
    assert.equal((await node.signOut(session)).signedOut,true);
    await assert.rejects(node.session(session));
    assert.equal((await node.status()).height,0);
    await node.faucet(owner.address);
    const symbol='TEST',post=await buildPublication({...text,recipient:other.address});
    const b=await node.send(owner,{type:'createToken',symbol,name:'TEST',supply:1000},
      {type:'sendToken',symbol,to:other.address,amount:120},{type:'burnToken',symbol,amount:20},post);
    const id=fixtureValue(b.txs.at(-1)).id;
    assert.equal((await node.receipt(id)).signer,owner.address);
    assert.equal((await node.token(symbol)).token.burned,20);
    assert.equal((await node.tokens({sort:'popular'})).items[0].symbol,symbol);
    assert.equal((await node.holders(symbol,{limit:1,offset:1})).items[0].balance,120);
    assert.equal((await node.activity(symbol)).items[0].type,'burnToken');
    assert.equal((await node.rpc('oth_tokenHolders',{symbol})).total,2);
    assert.equal((await node.rpc('oth_publications',{address:other.address})).total,1);
    assert.equal((await node.rpc('oth_receipt',{id})).blockHash,b.hash);
    assert.equal((await node.rpc('oth_publication',{id})).publication.verified,true);
    for(const route of ['tokens?limit=-1','tokens?sort=price','tokens?q=A&q=B','token/NO','tokens?limit=101','publications?address=no']){
      await assert.rejects(node.request(route));
    }
    await assert.rejects(node.publication(b.txs[0].id));
    await assert.rejects(node.send(owner,{...post,digest:'0'.repeat(64)}),/digest/);
    const video=await buildPublication({kind:'video',title:'Container test',file:fixture(1536*1024)});
    const full=await node.rpc('oth_submit',{txs:await node.prepare(owner,video)});
    const vid=full.txs[0].id;
    assert.equal('data' in (await node.publications({kind:'video'})).items[0].tx.action,false);
    assert.equal(fixtureValue((await node.state()).blocks.at(-1)).txs[0].action.data,undefined);
    const body=await node.block(full.height);
    body.txs[0].action.data='';
    assert.throws(()=>verifyBlockBody(body),/body/);
    await app.close(); app=undefined;
    app=await start(options);node=new Orethium(app.url);
    assert.equal((await node.tokens()).total,1);
    assert.equal((await node.publications({q:'hello'})).total,1);
    const after=(await node.publication(vid)).publication;
    assert.equal(after.tx.action.data,video.data);
    assert.equal(await matchPublication(after.tx.action),true);
  }finally{await app?.close();scratch.remove()}
});
