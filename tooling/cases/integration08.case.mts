import {fixtureValue} from '../tools/fixture.mjs';
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {mkdtempDisposableSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {Orethium,generateFastWallet} from '../sdk/index.mjs';
import {connectExchange} from '../sdk/exchange.mjs';
import {start} from '../server.mjs';
import {startReader} from '../services/reader.mjs';

async function withWriter(run:(client:Orethium,payer:ReturnType<typeof generateFastWallet>,to:ReturnType<typeof generateFastWallet>["address"])=>Promise<void>){
  using dir=mkdtempDisposableSync(join(tmpdir(),'oth-payment-recheck-'));
  const app=await start({port:0,dir:dir.path,hybridValidators:4,password:randomBytes(32).toString('hex')});
  try{
    const client=new Orethium(app.url),payer=generateFastWallet(),to=generateFastWallet().address;
    await client.faucet(payer.address);
    await run(client,payer,to);
  }finally{await app.close()}
}

test('a previously settled invoice in a later group cannot consume prefix nonces',()=>withWriter(async(client,payer,to)=>{
  const {memo}=await client.request('gateway',{recipient:to,reference:'Invoice check',units:76});
  const paid={type:'transfer' as const,to,memo,amount:76},regular={type:'transfer' as const,to,amount:15};
  await client.send(payer,paid);
  const before=await client.status();
  await assert.rejects(client.streamTransfers(payer,[regular,paid],{batchSize:1}),/Already paid/);
  const another={...paid,to:generateFastWallet().address};
  await assert.rejects(client.streamTransfers(payer,[another,paid],{batchSize:1}),/Already paid/);
  assert.equal((await client.account(payer.address)).nonce,1);
  assert.equal((await client.status()).tip,before.tip);
  assert.equal((await client.account(to)).balance,76);
  const receipts=await client.streamTransfers(payer,[regular,{...paid,amount:75}],{batchSize:1});
  assert.equal(fixtureValue(receipts.at(-1)).paymentStatus,'settled');
  assert.equal((await client.account(to)).balance,166);
}));

test('interrupted submission exposes the exact signed transaction IDs for reconciliation without retry',()=>withWriter(async(client,payer,to)=>{
  const request=client.request.bind(client);
  const ids:string[]=[];
  Object.assign(client,{request:async(path: string,data?:Record<string,unknown>|Record<string,unknown>[])=>{
    const result=await request<{txs:{id:string}[]}>(path,data);
    if(path==='submit'){
      ids.push(...result.txs.map(tx=>tx.id));
      throw Error('Response interrupted after submission');
    }
    return result;
  }});
  const action={type:'transfer' as const,to,amount:7};
  await assert.rejects(client.send(payer,action,action),error=>{
    assert(error instanceof Error && 'code' in error && 'transactionIds' in error);
    assert.equal(error.code,'OTH_SUBMISSION_UNCONFIRMED');
    assert.deepEqual(error.transactionIds,ids);
    return true;
  });
  assert.equal(ids.length,2);
  for(const id of ids)assert.equal((await client.receipt(id)).verified,true);
  assert.equal((await client.account(to)).balance,14);
  const txs=await client.prepare(payer,action,action);
  const expected=txs.map(tx=>tx.id);
  Object.assign(client,{request:async()=>({height:4,hash:'a'.repeat(64),txs:txs.toReversed()})});
  const submitting=client.submit(txs);
  txs.length=0;
  await assert.rejects(submitting,error=>{
    assert(error instanceof Error && 'code' in error && 'transactionIds' in error);
    assert.equal(error.code,'OTH_SUBMISSION_UNCONFIRMED');
    assert.deepEqual(error.transactionIds,expected);
    return true;
  });
}));

test('exchange scans reconcile the advertised tip and require an explicit writable descriptor for withdrawal',()=>withWriter(async(client,payer,to)=>{
  const descriptor=await client.network();
  const node=Object.create(client),different='0'.repeat(64);
  node.status=async()=>({...await client.status(),tip:different});
  const desk=await connectExchange(node,descriptor.genesis);
  const saved=[];
  await assert.rejects(desk.scan({addresses:[payer.address],commit:b=>{saved.push(b)}}),/tip/);
  assert.equal(saved.length,0);
  node.status=()=>client.status();
  const head=await client.status();
  await assert.rejects(desk.scan({addresses:[payer.address],cursor:{height:head.height,hash:head.tip},
    confirmations:2,commit:b=>{saved.push(b)}}),/confirmation window/);
  assert.equal(saved.length,0);
  node.network=async()=>({...descriptor,readOnly:undefined});
  await assert.rejects(connectExchange(node,descriptor.genesis),/Installation/);
  const readonly={...descriptor,readOnly:true};
  node.network=async()=>readonly;
  const reader=await connectExchange(node,descriptor.genesis);
  readonly.readOnly=false;
  assert.throws(()=>reader.withdrawal(payer,{nonce:1,to,amount:1}),/full local/);
  await assert.rejects(reader.scan({addresses:[payer.address],commit:b=>{saved.push(b)}}),/reader/i);
  assert.equal(saved.length,0);
}));

test('native wallet integration, independently replayed RPC, deposit cursor and swap settlement',async()=>{
  const temp=mkdtempDisposableSync(join(tmpdir(),'oth-connect-'));
  let app,reader;
  /** @type {WebSocket | undefined} */
  let stream:WebSocket | undefined;
  try{
    app=await start({port:0,dir:temp.path,hybridValidators:4,password:randomBytes(32).toString('hex')});
    const client=new Orethium(app.url);
    const pin=(await client.block(0)).hash;
    const issuer=generateFastWallet(),trader=generateFastWallet(),third=generateFastWallet();
    const to=trader.address;
    const info=await client.network();
    assert.equal(info.genesis,pin);
    assert.equal(info.validatorSuite,4);
    assert.equal(info.readOnly,false);
    assert.deepEqual(info,await client.rpc('oth_network'));
    assert.equal((await client.portfolio(to)).native.balance,0);
    assert.equal((await client.assets()).items[0].symbol,'OTH');
    const wrong='f'.repeat(64);
    await assert.rejects(startReader({url:app.url,pin:wrong,port:0}),/pin/);
    await assert.rejects(connectExchange(client,wrong),/genesis/);
    await client.faucet(issuer.address);
    await client.send(issuer,{type:'createToken',name:'Orbit',symbol:'ORB',supply:1000000000,tiered:true},
      {type:'createPool',symbol:'ORB',oth:100000000,token:400000000},
      {type:'sendToken',symbol:'ORB',to,amount:3000000});
    reader=await startReader({url:app.url,pin,port:0,pollMs:60000});
    const observer=new Orethium(reader.url);
    assert.equal((await observer.network()).readOnly,true);
    assert.equal((await observer.rpc('oth_assets')).items.length,2);
    assert.equal((await observer.state()).token,undefined);
    assert.equal((await observer.state()).height,2);
    await assert.rejects(observer.request('session'));
    await assert.rejects(observer.rpc('oth_submit',{txs:[]}),/Read-only/);
    const forbidden=await fetch(reader.url+'/api/faucet',{method:'POST'});
    assert.equal(forbidden.status,405);
    assert.equal((await fetch(reader.url+'/api/status',{headers:{origin:'https://example.invalid'}})).status,403);
    const batch=await fetch(reader.url+'/api/rpc',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify([
      {jsonrpc:'2.0',method:'oth_network',id:1},{jsonrpc:'2.0',method:'oth_submit',id:2},
      {jsonrpc:'2.0',method:'oth_assets'}])}).then(r=>r.json());
    assert.equal(batch.length,2);assert.equal(batch[1].error.code,-32601);
    const seen=new Promise<{tip:string}>((resolve,reject)=>{
      stream=observer.events(e=>{if(e.type==='sync')resolve(e)});
      stream.onerror=()=>reject(Error('Missing stream'));
    });
    await client.payMany(issuer,[{to:third.address,amount:50},{to,amount:10000000}]);
    const b=await client.block(3);
    await reader.sync();
    const event=await Promise.race([seen,new Promise<{tip:string}>((_,reject)=>setTimeout(()=>reject(Error('Missing event')),6000).unref())]);
    assert.equal(event.tip,b.hash);
    const c=await observer.credits(3,{limit:1});
    const page=await observer.credits(3,{offset:fixtureValue(c.nextOffset)});
    assert.notEqual(c.items[0].eventId,page.items[0].eventId);
    assert.equal(page.items[0].index,1);
    assert.deepEqual((await observer.rpc('oth_credits',{height:3,address:to})).items,page.items);
    assert.equal(fixtureValue((await observer.rpc('oth_transaction',{id:b.txs[0].id}))).height,3);
    assert.equal((await observer.receipt(b.txs[0].id)).verified,true);
    assert.equal((await observer.portfolio(to)).tokens.items[0].balance,3000000);
    const adapter=await connectExchange(observer,pin),saved:{credits:{symbol:string}[]}[]=[];
    const commit=(entry:{credits:{symbol:string}[]})=>{saved.push(entry)};
    await assert.rejects(adapter.scan({addresses:[to],confirmations:129,commit}),/confirmation count/);
    assert.equal(saved.length,0);
    const first=await adapter.scan({addresses:[to],symbols:['OTH','ORB'],confirmations:2,commit});
    assert.equal(first.cursor.height,2);
    assert.equal(fixtureValue(saved.at(-1)).credits[0].symbol,'ORB');
    const next=await adapter.scan({addresses:[to],cursor:first.cursor,commit});
    assert.equal(next.credits,1);
    assert.equal((await adapter.scan({addresses:[to],cursor:next.cursor,commit})).credits,0);
    await assert.rejects(adapter.scan({addresses:[to],cursor:{height:2,hash:wrong},commit}),/Checkpoint/);
    await assert.rejects(adapter.scan({addresses:[to],cursor:first.cursor,commit(){throw Error('sink offline')}}),/sink offline/);
    assert.throws(()=>adapter.withdrawal(issuer,{to,amount:1,nonce:6}),/full local/);
    for(const path of ['credits/00','credits/3?height=1','assets?symbol=ORB&symbol=ORB','assets?limit=101','assets?x=y','quote/ORB?side=buy&amount=1','portfolio/OTH','quote/ORB?side=buy&slippageBps=1001&amount=1000'])
      await assert.rejects(client.request(path));
    const options=Object.freeze({side:'buy',amount:1000000,slippageBps:25});
    const q=await client.quote('ORB',options);
    assert(q.action.minOut>=q.out*0.9975&&fixtureValue(q.action.maxCreatorFeeMilliPct)>0);
    await client.send(trader,q.action);
    const p=await client.portfolio(to);
    assert.equal(p.tokens.items[0].liquid,q.out+3000000);
    assert.equal(p.native.liquid,9000000);
    const desk=await connectExchange(client,pin);
    const optionsOut={nonce:p.nonce+1,to:third.address,amount:1};
    for(const memo of ['  ','broken\nline','hidden\u200Dmark','x\u2028y','x\u2029y','\ud800','😀'.repeat(61)])
      assert.throws(()=>desk.withdrawal(trader,{...optionsOut,memo}),/memo/i);
    assert.throws(()=>desk.withdrawal(trader,{...optionsOut,amount:1e15+1}),/supply/i);
    assert.throws(()=>desk.withdrawal(trader,{...optionsOut,symbol:'ORB',memo:'transfer'}),/memo/i);
    const native=desk.withdrawal(trader,{...optionsOut,memo:'😀'.repeat(60)});
    await client.request('simulate',{txs:[native]});
    assert.equal(desk.withdrawal(trader,{...optionsOut,amount:1e15}).action.amount,1e15);
    assert.equal(desk.withdrawal(trader,{...optionsOut,symbol:'ORB',amount:1e15+1}).action.amount,1e15+1);
    const tx=desk.withdrawal(trader,{nonce:p.nonce+1,to:third.address,symbol:'ORB',amount:900});
    await client.request('simulate',{txs:[tx]});
    await client.submit([tx]);
    await assert.rejects(client.submit([tx]));
    await reader.sync();
    assert.equal((await observer.portfolio(third.address)).tokens.items[0].liquid,900);
    assert.equal((await observer.status()).tip,(await client.status()).tip);
    assert.equal((await observer.request('openapi.json')).paths['/api/submit'],undefined);
    assert.equal(fixtureValue((await client.request('openapi.json')).paths['/api/quote/{symbol}'].get).parameters.length,5);
  }finally{
    if(stream)stream.close();await reader?.close();await app?.close();temp.remove();
  }
});
