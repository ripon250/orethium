import {fixtureValue} from '../tools/fixture.mjs';
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempDisposableSync,readFileSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {randomBytes} from 'node:crypto';
import {createServer} from 'node:http';
import {once} from 'node:events';
import {execFileSync} from 'node:child_process';
import {DatabaseSync} from 'node:sqlite';
import {applyBlock,createDevGenesis,generateFastWallet,signTx} from '../ledger/index.mjs';
import {FAST,envelopeSigner} from '../ledger/envelope.mjs';
import {buildBlock,genesisBlock,identity,quorumFor,stateRoot,voteBytes} from '../network/protocol.mjs';
import {verifyCommunitySnapshot,openMirror,startMirror} from '../services/mirror.mjs';
import {start} from '../server.mjs';
import {Orethium} from '../sdk/index.mjs';

const temp=()=>mkdtempDisposableSync(join(process.env.OTH_TEST_TMP||tmpdir(),'oth-mirror-'));
const wrong='0'.repeat(64);

test('credit caches drop pruned blocks and settlements with pruned ancestors',async()=>{
  using dir=temp();
  const writer=await start({dir:join(dir.path,'writer'),port:0,password:randomBytes(32).toString('hex'),hybridValidators:4});
  let mirror;
  try{
    const client=new Orethium(writer.url),payer=generateFastWallet(),to=generateFastWallet().address;
    const {genesis:pin}=await client.network();
    const pay=(amount: number)=>({type:/** @type {const} */('transfer') as const,amount,to});
    await client.faucet(payer.address);
    const first=await client.send(payer,pay(184));
    mirror=await startMirror({dir:join(dir.path,'pruned'),pin,mode:'pruned',retain:2,port:0,pollMs:60000,sources:[writer.url]});
    const reader=new Orethium(mirror.url);
    const credits=(height: number)=>reader.rpc('oth_credits',{height}).then(x=>x.items.map(r=>r.amount));
    assert.deepEqual(await credits(first.height),[184]);
    const [,end]=await client.streamTransfers(payer,[pay(100),pay(200)],{batchSize:1,pin});
    await mirror.sync();
    assert.equal(mirror.firstHeight(),first.height+1);
    await assert.rejects(credits(first.height),/Missing credit history/);
    assert.deepEqual(await credits(end.height),[100,200]);
    const last=await client.send(payer,pay(5));
    await mirror.sync();
    assert.equal(mirror.firstHeight(),end.height);
    await assert.rejects(credits(end.height),/Missing credit history/);
    assert.deepEqual(await credits(last.height),[5]);
    await assert.rejects(credits(end.height),/Missing credit history/);
    assert.equal((await reader.account(to)).balance,489);
  }finally{await mirror?.close();await writer.close()}
});

test('grouped stream receipts verify the certificate and only expose the correct signed transfer',async()=>{
  using dir=temp();
  const writer=await start({dir:join(dir.path,'writer'),port:0,password:randomBytes(32).toString('hex'),hybridValidators:4});
  try{
    const client=new Orethium(writer.url),payer=generateFastWallet(),other=generateFastWallet();
    const pay={type:/** @type {const} */('transfer') as const,amount:2,to:generateFastWallet().address};
    const extra={...pay,amount:4,to:generateFastWallet().address};
    const {genesis:pin}=await client.network();
    await client.faucet(payer.address);
    await client.faucet(other.address);
    const submit=client.submit.bind(client);
    const callbacks:object[]=[];
    for(const hint of [{index:1,blockTransactions:2},{index:0,blockTransactions:2},
      {index:1,blockTransactions:3},{index:-1,blockTransactions:2},{index:1},{}]){
      let id: string|undefined;
      client.submit=async signed=>{
        id=signed[0].id;
        const result=await submit([...await client.prepare(other,extra),...signed]);
        return {...result,txs:[result.txs[1]],...hint};
      };
      const sent=client.streamTransfers(payer,[pay],{pin,onBlock:receipt=>{callbacks.push(receipt)}});
      if(hint.index===1&&hint.blockTransactions===2){
        const [receipt]=await sent;
        assert.equal(receipt.index,1);
        assert.equal(receipt.blockTransactions,2);
        assert.deepEqual(receipt.txs.map(x=>x.id),[id]);
        assert.deepEqual(callbacks,[receipt]);
      }else{
        await assert.rejects(sent,e=>e instanceof Error&&'code' in e&&e.code==='OTH_SUBMISSION_UNCONFIRMED'&&
          'transactionIds' in e&&Array.isArray(e.transactionIds)&&e.transactionIds[0]===id);
      }
      assert.equal((await client.receipt(fixtureValue(id))).verified,true);
    }
    assert.equal(callbacks.length,1);
    assert.equal((await client.account(pay.to)).balance,12);
  }finally{await writer.close()}
});
function fixture(count=4){
  const bank=generateFastWallet(),to=generateFastWallet().address;
  const seats=Array.from({length:count},()=>generateFastWallet());
  const signers=seats.slice(-quorumFor(count)).map(k=>envelopeSigner(FAST,k.publicKey,k.privateKey));
  const keys=seats.map(k=>k.publicKey);
  const genesis=createDevGenesis(bank.address,keys),first=genesisBlock(genesis,keys),blocks:import("../backend/network/protocol.mjs").Block[]=[first];
  const states=[genesis];
  for(let h=1;h<=4;h++){
    const tx=signTx(bank,h,{network:genesis.network,type:'transfer',to,amount:h});
    const {block,state}=buildBlock(blocks.at(-1),states.at(-1),[tx],h*1000,applyBlock);
    states.push(state);
    const votes=signers.map((key,i)=>{
      const id=count-signers.length+i+1;
      return {id,signature:key.sign(voteBytes(id,block.hash))};
    });
    blocks.push({...block,votes});
  }
  function snapshot(h=4){
    return structuredClone({format:'OTH-SNAPSHOT-3',keys,genesis,blocks:blocks.slice(0,h+1),state:states[h],tip:blocks[h].hash});
  }
  return {pin:first.hash,to,snapshot};
}
function damage(text: string,offset=1){
  const bytes=Buffer.from(text,'base64');
  bytes[offset]^=1;
  return bytes.toString('base64');
}

test('community import authenticates genesis, votes, both signature components, roots and state, with no partial update',async()=>{
  using tempDir=temp();
  const {pin,to,snapshot}=fixture();
  const app=await openMirror({dir:tempDir.path,pin});
  try{
    assert.equal(verifyCommunitySnapshot(snapshot(),pin).tip,snapshot().tip);
    assert.throws(()=>verifyCommunitySnapshot(snapshot(),wrong),/pin/);
    assert.throws(()=>app.importSnapshot({...snapshot(),format:'unknown'}));
    app.importSnapshot(snapshot(1));
    await assert.rejects(openMirror({dir:tempDir.path,pin}),/locked|busy/i);
    for(const edit of [
      (s:ReturnType<typeof snapshot>)=>s.blocks[4].votes.pop(),
      (s:ReturnType<typeof snapshot>)=>{s.blocks[4].votes[0].signature=damage(s.blocks[4].votes[0].signature)},
      (s:ReturnType<typeof snapshot>)=>{s.blocks[4].txs[0].signature=damage(s.blocks[4].txs[0].signature,1)},
      (s:ReturnType<typeof snapshot>)=>{s.blocks[4].txs[0].signature=damage(s.blocks[4].txs[0].signature,3310)},
      (s:ReturnType<typeof snapshot>)=>{s.blocks[4].stateRoot=wrong},
      (s:ReturnType<typeof snapshot>)=>s.state.accounts[to].balance++,
      (s:ReturnType<typeof snapshot>)=>{s.tip=wrong},
      (s:ReturnType<typeof snapshot>)=>{s.blocks[3].prevHash=wrong},
      (s:ReturnType<typeof snapshot>)=>s.genesis.issued++,
    ]){
      const corrupt=snapshot();edit(corrupt);
      assert.throws(()=>app.importSnapshot(corrupt));
      assert.equal(app.height(),1);
      assert.equal(app.block(2),undefined);
      assert.equal(app.activity(to).items.length,1);
    }
    const input=snapshot();
    app.importSnapshot(input);
    input.state.accounts[to].balance=0;
    assert.deepEqual(app.snapshot(),snapshot());
    assert.throws(()=>app.importSnapshot(snapshot(2)),/back/);
    assert.equal(app.historicalState(2),undefined);
    assert.equal(app.state().accounts[to].balance,10);
  }finally{await app.close()}
  await assert.rejects(openMirror({dir:tempDir.path,pin:wrong}),/mismatch/);
  const restored=await openMirror({dir:tempDir.path,pin});
  try{assert.deepEqual(restored.snapshot(),snapshot())}finally{await restored.close()}
});

test('pruning evicts old blocks and address rows, verifies a certified restart and refuses a corrupt boundary',async()=>{
  using tempDir=temp();
  const {pin,to,snapshot}=fixture();
  const options={dir:tempDir.path,pin,mode:'pruned',retain:2,port:0};
  const app=await openMirror(options);
  try{
    app.importSnapshot(snapshot());
    assert.equal(app.firstHeight(),3);
    assert.equal(fixtureValue(app.block(0)).hash,pin);
    assert.equal(app.block(2),undefined);
    assert.equal(app.block(snapshot().blocks[2].hash),undefined);
    assert.deepEqual(app.activity(to).items.map((i: {height:number})=>i.height),[4,3]);
    assert.throws(()=>app.snapshot(),/Pruned/);
  }finally{await app.close()}
  const replica=await startMirror(options);
  try{
    assert.deepEqual(replica.state(),snapshot().state);
    for(const path of ['snapshot','block/1','compact/2','credits/2'])
      assert.equal((await fetch(replica.url+'/api/'+path)).status,410);
    const client=new Orethium(replica.url);
    assert.equal((await client.receipt(snapshot().blocks[3].txs[0].id)).verified,true);
    const state=await client.request('state');
    assert.equal(state.pruned,true);
    assert.deepEqual(state.blocks.map(b=>b.height),[0,3,4]);
    assert.equal(state.connected,false);
  }finally{await replica.close()}
  const db=new DatabaseSync(join(tempDir.path,'mirror.sqlite'));
  try{db.exec("UPDATE history SET state='{}' WHERE height=3")}finally{db.close()}
  await assert.rejects(openMirror(options),/checkpoint/);
});

test('archive follows a real suite 04 node, indexes a signed transfer and serves read-only RPC and independent replicas',async()=>{
  using dir=temp();
  const writer=await start({dir:join(dir.path,'writer'),port:0,password:randomBytes(32).toString('hex'),hybridValidators:4});
  const client=new Orethium(writer.url),apps=[];
  try{
    const pin=(await client.block(0)).hash,payer=generateFastWallet(),to=generateFastWallet().address;
    const options={dir:join(dir.path,'archive'),pin,mode:'archive',port:0,pollMs:60000,sources:[writer.url]};
    await client.faucet(payer.address);
    const app=await startMirror(options);apps.push(app);
    const old=app.state();
    await client.send(payer,{type:'transfer',amount:370,to});
    await Promise.all([app.sync(),app.sync()]);
    assert.deepEqual(app.snapshot(),await client.request('snapshot'));
    const reader=new Orethium(app.url);
    const response=await fetch(app.url+'/api/archive/state/1');
    assert.equal(response.headers.get('connection'),'close');
    const history=await response.json();
    const head=await fetch(writer.url+'/api/status');
    assert.equal(head.status,200);
    assert.equal(head.headers.get('connection'),'close');
    await head.arrayBuffer();
    assert.equal(history.stateRoot,stateRoot(old));
    assert.deepEqual(history.state,old);
    const [item]=(await (await fetch(app.url+'/api/index/address/'+to)).json()).items;
    assert.equal((await reader.rpc('oth_receipt',{id:item.id})).verified,true);
    assert.equal((await reader.account(to)).balance,370);
    assert.equal((await fetch(app.url+'/explorer')).status,200);
    const schema=await (await fetch(app.url+'/api/openapi.json')).json();
    assert(schema.paths['/api/snapshot'].get&&schema.paths['/api/checkpoint/{height}'].get);
    assert(!schema.paths['/api/session']&&!schema.paths['/api/submit']);
    await assert.rejects(reader.rpc('oth_submit',{txs:[]}),/read-only/i);
    assert.equal((await fetch(app.url+'/api/session')).status,404);
    assert.equal((await fetch(app.url+'/api/status',{headers:{Origin:'https://example.org'}})).status,403);
    const second=await startMirror({...options,dir:join(dir.path,'second'),mode:'full',sources:[app.url,writer.url]});
    apps.push(second);
    assert.equal(second.status().sourceIndex,0);
    await app.close();
    await client.send(payer,{type:'transfer',amount:4,to});
    assert.equal((await second.sync()).sourceIndex,1);
    assert.equal(second.state().accounts[to].balance,374);
    assert.equal(second.status().tip,(await client.status()).tip);
    await writer.close();
    await assert.rejects(second.sync(),/No provider/);
    assert.equal(second.status().connected,false);
    assert.equal((await new Orethium(second.url).account(to)).balance,374);
  }finally{
    for(const app of apps.reverse())await app.close();
    await writer.close();
  }
});

test('seven-seat operator sync pins generation zero, fails over after forged data and only requests new heights',async t=>{
  using tempDir=temp();
  const {pin,snapshot}=fixture(7),planPin='1'.repeat(64),calls: number[]=[];
  let h=2,bad=true;
  const server=createServer((req,res)=>{
    assert.equal(req.headers.connection,'close');
    const {blocks,genesis,keys}=snapshot(h);
    const plan={pin:planPin,validatorSuite:4,generation:0};
    let data;
    if(req.url==='/committee')data={...plan,genesis,keys};
    else if(req.url==='/status')data={...plan,apiHost:'127.0.0.1',apiPort:req.socket.localPort,
      ready:true,quorum:5,id:7,identity:identity(keys[6]),links:[1,2,3,4],lastSync:Date.now(),network:genesis.network,height:h,hash:blocks[h].hash};
    else if(fixtureValue(req.url).startsWith('/block/')){
      const n=Number(fixtureValue(req.url).slice(7));calls.push(n);
      data=blocks[n];
      if(bad&&n===h)data.votes.pop();
    }
    res.writeHead(data?200:404,{'Content-Type':'application/json'});res.end(JSON.stringify(data));
  });
  t.after(()=>{server.close()});
  server.listen(0,'127.0.0.1');await once(server,'listening');
  const address=server.address();
  assert(address&&typeof address==='object');
  const source={origin:'http://127.0.0.1:'+address.port,planPin};
  const options={pin,dir:tempDir.path,sources:[source]};
  const app=await openMirror(options);
  try{
    await assert.rejects(app.sync(),/No provider/);
    assert.equal(app.initialized(),false);
    bad=false;
    const synchronized=await app.sync();
    assert('quorum' in synchronized);
    assert.equal(synchronized.quorum,5);
    assert.equal(app.state().profile,'testnet');
    calls.length=0;h=4;
    await app.sync();await app.sync();
    assert.deepEqual(calls.sort(),[3,4]);
    assert.deepEqual(app.snapshot(),snapshot());
    h=3;
    await assert.rejects(app.sync(),/No provider/);
    assert.equal(app.height(),4);
  }finally{await app.close()}
  // A forged extension on the preferred, connected source must roll back
  // before retrying against a separately stored complete snapshot.
  h=4;bad=true;calls.length=0;
  const archive={dir:join(tempDir.path,'archive'),pin,mode:'archive',port:0};
  const seed=await openMirror(archive);
  try{seed.importSnapshot(snapshot())}finally{await seed.close()}
  const replica=await startMirror(archive);
  try{
    const copy=await openMirror({dir:join(tempDir.path,'fallback'),pin,sources:[source,replica.url]});
    try{
      const status=await copy.sync();
      assert.equal(status.sourceIndex,1);
      assert.equal(status.connected,false);
      assert.deepEqual(calls.sort(),[1,2,3,4]);
      assert.deepEqual(copy.snapshot(),snapshot());
    }finally{await copy.close()}
  }finally{await replica.close()}
  const wrongPin=await openMirror({...options,sources:[{...source,planPin:wrong}]});
  try{await assert.rejects(wrongPin.sync(),/No provider/)}
  finally{await wrongPin.close()}
  for(const sources of [[source,source],['http://192.168.1.4:8080'],['https://u:p@example.org'],[{origin:'https://example.org',planPin}]]){
    await assert.rejects(openMirror({...options,sources}));
  }
});

test('mirror command verifies, imports and exports files without replacing an existing export',()=>{
  using tempDir=temp();
  const {pin,snapshot}=fixture();
  const original=join(tempDir.path,'original.json'),output=join(tempDir.path,'copy.json');
  const env={...process.env,OTH_GENESIS:pin,OTH_MIRROR_DIR:tempDir.path,OTH_MIRROR_MODE:'full',OTH_MIRROR_SOURCES:''};
  const run=(...args: string[])=>JSON.parse(execFileSync(process.execPath,['tools/mirror.mjs',...args],{env,encoding:'utf8',stdio:'pipe'}));
  writeFileSync(original,JSON.stringify(snapshot()));
  assert.equal(run('verify',original).verified,true);
  assert.equal(run('import',original).tip,snapshot().tip);
  assert.equal(run('export',output).tip,snapshot().tip);
  assert.deepEqual(JSON.parse(readFileSync(output,'utf8')),snapshot());
  assert.throws(()=>run('export',output),/EEXIST/);
});
