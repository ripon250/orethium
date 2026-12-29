import {test} from 'node:test';
import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {mkdtempDisposableSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {Orethium,generateFastWallet,UNIT,amount} from '../sdk/index.mjs';
import {start} from '../server.mjs';
import {startReader} from '../services/reader.mjs';
import {integrationViews} from '../services/connect.mjs';
import {connectExchange} from '../sdk/exchange.mjs';
import {createProof,verifyProof} from '../sdk/proofs.mjs';

async function isolated(run:(client:Orethium)=>Promise<void>) {
  using dir=mkdtempDisposableSync(join(tmpdir(),'oth-app-check-'));
  const app=await start({dir:dir.path,port:0,hybridValidators:4,password:randomBytes(32).toString('hex')});
  try { await run(new Orethium(app.url)) } finally { await app.close() }
}

test('signing and exchange scans keep the original wallet, nested draft, filters and checkpoint',()=>isolated(async client=>{
  const payer=generateFastWallet(),recipient=generateFastWallet().address;
  const {genesis,network}=await client.network();
  await client.faucet(payer.address);
  const action={type:'multiTransfer',payments:[{amount:13,to:recipient}]};
  const wallet={...payer};
  const preparing=client.prepare(wallet,action);
  action.payments[0].amount=99;
  Object.assign(wallet,generateFastWallet());
  const [signed]=await preparing;
  assert.equal(signed.from,payer.address);
  assert(Array.isArray(signed.action.payments));
  assert.equal(signed.action.payments[0].amount,13);
  const txs=[signed];
  const paying=client.submit(txs);
  txs.length=0;
  await paying;
  assert.equal((await client.account(recipient)).balance,13);
  const exchange=await connectExchange(client,genesis);
  const cursor={height:0,hash:genesis},addresses=[recipient],symbols=['OTH'],credits:{to:string,amount:number}[]=[];
  const scan=exchange.scan({cursor,addresses,symbols,commit:row=>{credits.push(...row.credits)}});
  addresses[0]=payer.address;
  symbols[0]='MUTATED';
  cursor.height=1;
  assert.equal((await scan).blocks,2);
  assert.deepEqual(credits.map(c=>[c.to,c.amount]),[[recipient,13]]);
  const context={network,origin:client.url};
  const file=new Blob(['keep original draft']);
  const proof=await createProof(payer,{message:'Statement',file},context);
  const checking=verifyProof(proof,file,context);
  context.network='0'.repeat(64);
  assert.equal((await checking).address,payer.address);
  await assert.rejects(verifyProof(proof,file,context),/network/);
}));

test('duplicate invoices cannot consume a stream prefix nonce, regular references stay reusable',()=>isolated(async client=>{
  const payer=generateFastWallet(),to=generateFastWallet().address;
  await client.faucet(payer.address);
  const pay={type:'transfer' as const,amount:42,to,memo:'OTH-00000000-1234-4567-8888-000000000000'};
  await assert.rejects(client.streamTransfers(payer,[pay,pay],{batchSize:1}),/Duplicate invoice/);
  assert.equal((await client.account(payer.address)).nonce,0);
  assert.equal((await client.account(to)).balance,0);
  const recurring={...pay,memo:'Weekly'};
  await client.streamTransfers(payer,[recurring,recurring],{batchSize:1});
  assert.equal((await client.account(to)).balance,84);
}));

test('SDK rejects malformed or unaffordable transfer plans before committing the first group',()=>isolated(async client=>{
  const payer=generateFastWallet(),to=generateFastWallet().address;
  await client.faucet(payer.address);
  const transfer={type:'transfer' as const,to,amount:1};
  const before=await client.status();
  for(const bad of [{memo:'   '},{memo:42},{memo:'a'.repeat(121)},{memo:'\n'},{memo:'\uD800'},
      {memo:undefined},{amount:1000*UNIT}]) {
    await assert.rejects(Reflect.apply(client.streamTransfers,client,[payer,[transfer,{...transfer,...bad}],{batchSize:1}]));
    assert.equal((await client.status()).tip,before.tip);
  }
  await assert.rejects(Reflect.apply(client.streamTransfers,client,[payer,[transfer],{onBlock:42}]));
  assert.equal((await client.account(payer.address)).nonce,0);
  await client.send(payer,{type:'limit',amount:1});
  await assert.rejects(client.streamTransfers(payer,[transfer,transfer],{batchSize:1}),/limit/i);
  assert.equal((await client.account(to)).balance,0);
  await client.streamTransfers(payer,[{...transfer,memo:''}]);
  assert.equal((await client.account(to)).balance,1);
}));

test('SDK amount parser and JSON-RPC notifications have unambiguous results',()=>isolated(async client=>{
  assert.equal(amount('1000000000'),1e15);
  assert.throws(()=>amount('1000000000.000001'));
  assert.throws(()=>Reflect.apply(amount,undefined,[['2']]));
  assert.equal(await client.request('rpc',{jsonrpc:'2.0',method:'oth_status'}),null);
  assert.equal(await client.request('rpc',[{jsonrpc:'2.0',method:'oth_network'}]),null);
}));

test('transfer planning checks the last recipient against the current contact policy',async t=>{
  const client=new Orethium(),payer=generateFastWallet();
  const [first,last]=[generateFastWallet().address,generateFastWallet().address];
  t.mock.method(client,'status',async()=>({network:'1'.repeat(64)}));
  t.mock.method(client,'account',async()=>({balance:100,nonce:0,shield:{restricted:true,contacts:{[first]:1}}}));
  let attempts=0;
  client.submit=async()=>{attempts++;throw Error('Unexpected submission')};
  await assert.rejects(client.streamTransfers(payer,[first,last].map(to=>({type:'transfer',amount:5,to})),{batchSize:1}),/Contact-only/);
  assert.equal(attempts,0);
});

test('read APIs respect expiry while the chain tip is idle',()=>{
  const state={timestamp:1,names:{'old.oth':{until:10}},pools:{ORE:{oth:5,token:25}},
    limitOrders:{fixture:{symbol:'ORE',expiresAt:10}}};
  const net={height:()=>1,tipHash:()=>'1'.repeat(64),block:()=>({hash:'0'.repeat(64)}),
    publicKeys:()=>Array.from({length:4},()=>generateFastWallet().publicKey),
    state:()=>state,genesis:()=>({network:'2'.repeat(64)})};
  const views=integrationViews(net);
  assert.throws(()=>views.query('oth_resolve',{name:'old.oth'}),/Inactive/);
  assert.equal(views.query('oth_orderbook',{symbol:'ORE'}).items[0].expired,true);
});

test('portable payment references reconcile with exact merchant invoices, with scoped lookup',()=>isolated(async client=>{
  const buyer=generateFastWallet(),recipient=generateFastWallet().address;
  await client.faucet(buyer.address);
  const invoice=await client.request('gateway',{recipient,reference:'counter 25',units:25});
  const query=()=>client.request<{status:string,payments:{id:string}[]}[]>('gateway?id='+invoice.id+'&recipient='+recipient);
  assert.deepEqual(await client.request('gateway?id='+invoice.id+'&recipient='+buyer.address),[]);
  await assert.rejects(client.request('gateway?id='+invoice.id+'&id='+invoice.id));
  const pay={type:'requestPay',amount:25,to:recipient,reference:invoice.memo,expiresAt:Date.now()+60000};
  await client.send(buyer,{...pay,reference:'other'});
  assert.equal((await query())[0].status,'open');
  const paid=await client.send(buyer,pay);
  const [row]=await query();
  assert.equal(row.status,'paid');
  assert.equal(row.payments[0].id,paid.txs[0].id);
  await assert.rejects(client.send(buyer,{type:'transfer',amount:25,to:recipient,memo:invoice.memo}),/Already paid/);
  assert.deepEqual((await query())[0],row);
}));

test('reader advertises only supported routes and continues to serve certified trade history',()=>isolated(async node=>{
  const maker=generateFastWallet(),buyer=generateFastWallet(),symbol='ORE';
  await node.faucet(maker.address);
  await node.faucet(buyer.address);
  await node.send(maker,{type:'createToken',name:'Ore',symbol,supply:200*UNIT},
    {type:'createPool',symbol,oth:10*UNIT,token:20*UNIT});
  const base={symbol,side:'sell',oth:UNIT,token:2*UNIT,expiresAt:Date.now()+60000,maxCreatorFeeMilliPct:0};
  const offers=await node.send(maker,...[1,2].map(()=>({...base,type:'placeOrder'})));
  const [first,second]=offers.txs;
  await node.send(maker,{type:'cancelOrder',id:first.id});
  await node.send(buyer,{type:'fillOrder',...base,id:second.id});
  const reader=await startReader({url:node.url,pin:(await node.network()).genesis,port:0});
  try {
    const mirror=new Orethium(reader.url);
    for(const client of [node,mirror]){
      const events=await client.activity(symbol);
      const trade=events.items[0];
      assert.equal(trade.from,maker.address);
      assert.equal(trade.to,buyer.address);
      assert.equal(trade.signer,buyer.address);
      assert.equal(events.items[1].type,'cancelOrder');
      const {token}=await client.token(symbol);
      assert.equal(token.traders,2);
      assert.equal(token.swaps,1);
      assert.equal(token.volumeOth,UNIT);
      const {paths}=await client.request('openapi.json');
      for(const path of ['/api/downloads','/api/downloads/{id}','/api/gateway'])
        assert.equal(Object.hasOwn(paths,path),client===node);
    }
  } finally { await reader.close() }
}));
