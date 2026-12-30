import {fixtureValue} from '../tools/fixture.mjs';
import { start } from '../server.mjs';
import { Orethium, amount, signTx, generateFastWallet } from '../sdk/index.mjs';
import { startReader } from '../services/reader.mjs';
import { recentPerformance } from '../services/settlements.mjs';
import { verifySnapshot } from '../services/snapshot.mjs';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtempDisposableSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { downloadHandler } from '../services/downloads.mjs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { createServer } from 'node:http';
import { startPreview } from '../tools/preview.mjs';

test('the SDK retains its original loopback endpoint for the entire client lifetime',()=>{
  const client=new Orethium('http://127.0.0.1:19748');
  assert.throws(()=>Object.assign(client,{url:'http://127.0.0.1:19749'}),TypeError);
  assert.throws(()=>Object.defineProperty(client,'url',{value:'http://127.0.0.1:19749'}),TypeError);
  assert.equal(client.url,'http://127.0.0.1:19748');
});

test('SDK closes an invalid event stream before delivering the notification',async()=>{
  using dir=mkdtempDisposableSync(join(tmpdir(),'oth-stream-'));
  const app=await start({port:0,dir:dir.path,hybridValidators:4,password:randomBytes(24).toString('hex')});
  try{
    const client=new Orethium(app.url);
    const {network,tip}=await client.status();
    const event={network,tip,height:1,type:'block',transactions:['A'.repeat(64)]};
    const other=(network[0]==='f'?'e':'f')+network.slice(1);
    const invalid=['{','null',JSON.stringify({...event,network:other}),
      JSON.stringify({...event,height:-1}),JSON.stringify({...event,transactions:['not-an-id']}),
      JSON.stringify({...event,transactions:[...event.transactions,...event.transactions]})];
    for(const data of invalid){
      const seen:{type:string}[]=[];
      const socket=client.events(value=>seen.push(value));
      try{
        await once(socket,'message',{signal:AbortSignal.timeout(5000)});
        assert.equal(seen[0].type,'ready');
        const closed=once(socket,'close',{signal:AbortSignal.timeout(5000)});
        // Exercise the client's handler locally without sending data to the node.
        socket.dispatchEvent(new MessageEvent('message',{data}));
        await closed;
        assert.equal(seen.length,1);
      }finally{socket.close()}
    }
  }finally{await app.close()}
});

test('preview rejects the same Windows directory under different casing before creating a ledger',
  {skip:process.platform!=='win32'},async()=>{
    using temp=mkdtempDisposableSync(join(tmpdir(),'oth-preview-case-'));
    await assert.rejects(startPreview({dir:join(temp.path,'Ledger'),poolDir:join(temp.path,'ledger'),
      port:0,readerPort:0,dashboardPort:0,expectedGenesis:undefined}),/independent pool directory/);
  });

const runTool = (name: string,...args: string[]) => promisify(execFile)(process.execPath,
  [fileURLToPath(new URL('../tools/'+name+'.mjs',import.meta.url)),...args],
  {windowsHide:true,timeout:30000});

test('monitor requires both hybrid transport and hybrid votes',async()=>{
  using dir=mkdtempDisposableSync(join(tmpdir(),'oth-monitor-'));
  for (const hybridValidators of [4,false]) {
    const options={dir:join(dir.path,String(hybridValidators)),port:0,
      hybridValidators,password:randomBytes(32).toString('hex')};
    if (!hybridValidators && process.env.OTH_RUST_VALIDATOR==='1') {
      await assert.rejects(start(options),/encrypted suite 04 committee/);
      continue;
    }
    const app=await start(options);
    try {
      const result=await runTool('monitor',app.url,'--once').catch(e=>e);
      const status=JSON.parse(result.stdout);
      assert.equal(status.hybrid,true);
      assert.equal(status.hybridVotesRequired,!!hybridValidators);
      assert.equal(status.health,hybridValidators?'healthy':'critical');
      assert.equal(result.code??0,hybridValidators?0:1);
    } finally {await app.close()}
  }
});

test('CLI replay checks the advertised height and network against the supplied genesis',async()=>{
  using dir=mkdtempDisposableSync(join(tmpdir(),'oth-replay-'));
  const app=await start({dir:dir.path,port:0,hybridValidators:4,password:randomBytes(32).toString('hex')});
  const client=new Orethium(app.url);
  const data:Record<string,{hash:string,height:number,network:string}>={};
  try {
    for(const path of ['committee','block/0','status']) data['/api/'+path]=await client.request(path);
  } finally {await app.close()}
  const server=createServer((req,res)=>res.end(JSON.stringify(data[fixtureValue(req.url)])));
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  try {
    const bound=server.address();
    assert(bound && typeof bound==='object');
    const replay=()=>runTool('verify','http://127.0.0.1:'+bound.port,data['/api/block/0'].hash);
    assert.equal(JSON.parse((await replay()).stdout).verified,true);
    data['/api/status'].height=-1;
    await assert.rejects(replay(),/Invalid reported height/);
    data['/api/status'].height=0;
    data['/api/status'].network='f'.repeat(64);
    await assert.rejects(replay(),/Network mismatch/);
  } finally {server.close();await once(server,'close')}
});
test('RPC batch, session policy, encrypted peers, WebSocket finality and installation binding', async () => {
  const dir = mkdtempDisposableSync(join(tmpdir(), 'oth-api-'));
  const app = await start({ dir: dir.path, port: 0 });
  const rpc = new Orethium(app.url);
  let socket;
  try {
    const st = await rpc.rpc('oth_status');
    assert.match(st.network, /^[a-f0-9]{64}$/);
    assert.ok(st.validators.every((v) => v.group === 'X25519MLKEM768' && v.links.length === 3));
    const batch = await rpc.request('rpc', [
      { jsonrpc: '2.0', id: 3, method: 'oth_economy' },
      { jsonrpc: '2.0', method: 'oth_status' },
      { jsonrpc: '2.0', id: 5, method: 'bogus' },
    ]);
    assert(Array.isArray(batch));
    assert.equal(batch.length, 2);
    assert.equal(fixtureValue(batch[0].result).reserve, 50_000_000e6);
    assert.equal(fixtureValue(batch[1].error).code, -32601);
    const noToken = await fetch(app.url + '/api/rpc', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'oth_status' }),
    });
    assert.equal(noToken.status, 403);
    const events:Parameters<Parameters<Orethium["events"]>[0]>[0][] = [];
    socket = rpc.events((m) => events.push(m));
    await once(socket, 'message', { signal: AbortSignal.timeout(4000) });
    const a = generateFastWallet(),
      b = generateFastWallet();
    await rpc.faucet(a.address);
    const txs = await rpc.prepare(a, { type: 'transfer', to: b.address, amount: 1 });
    assert.equal(txs[0].action.network, st.network);
    const wrong = signTx(a, 1, { ...txs[0].action, network: 'b'.repeat(64) });
    await assert.rejects(rpc.submit([wrong]));
    assert.equal((await rpc.rpc('oth_simulate', { txs })).available, 1000e6 - 1);
    assert.equal((await rpc.account(b.address)).balance, 0);
    const blockEvent = once(socket, 'message', { signal: AbortSignal.timeout(4000) });
    const block = await rpc.rpc('oth_submit', { txs });
    await blockEvent;
    const tx = await rpc.rpc('oth_transaction', { id: txs[0].id });
    assert.equal(fixtureValue(tx).hash, block.hash);
    assert.equal(fixtureValue((await rpc.rpc('oth_block', { height: 2 }))).votes.length, 4);
    assert.equal((await rpc.rpc('oth_account', { address: b.address })).balance, 1);
    assert.equal(events[0].type, 'ready');
    assert.ok(
      events.some((e) => e.type === 'block' && e.tip === block.hash && e.transactions?.[0] === txs[0].id),
    );
    assert.ok(!JSON.stringify(events).includes('token'));
    await assert.rejects(rpc.rpc('oth_submit', { txs }));
  } finally {
    socket?.close();
    await app.close();
    dir.remove();
  }
});
test('Gateway persists, reference is idempotent, matches only exact payments and rejects duplicates', async () => {
  const dir = mkdtempDisposableSync(join(tmpdir(), 'oth-orders-'));
  let app = await start({ dir: dir.path, port: 0 });
  try {
    const rpc = new Orethium(app.url),
      buyer = generateFastWallet(),
      seller = generateFastWallet();
    await rpc.faucet(buyer.address);
    const meta = { recipient: seller.address, reference: 'Order 307', units: amount('12.23') };
    const inv = await rpc.request('gateway', meta);
    assert.equal((await rpc.request('gateway', meta)).id, inv.id);
    await assert.rejects(rpc.request('gateway', { ...meta, units: 1 }));
    const action = { type: 'transfer', to: seller.address, memo: inv.memo, amount: meta.units };
    const status = async (node:Orethium) => (await node.request<{status:string}[]>('gateway?id=' + inv.id))[0].status;
    await rpc.send(buyer, { ...action, amount: 1 }, { ...action, memo: 'incorrect' });
    assert.equal(await status(rpc), 'open');
    await rpc.send(buyer, action);
    assert.equal(await status(rpc), 'paid');
    await assert.rejects(rpc.send(buyer, action), /Already paid/);
    assert.equal(await status(rpc), 'paid');
    await app.close();
    app = await start({ dir: dir.path, port: 0 });
    assert.equal(await status(new Orethium(app.url)), 'paid');
  } finally {
    await app.close();
    dir.remove();
  }
});
test('Pinned snapshot replay rejects changed history and state, contract identity + sandbox call do not mutate the ledger', async () => {
  const dir = mkdtempDisposableSync(join(tmpdir(), 'oth-snaps-'));
  const app = await start({ dir: dir.path, port: 0 });
  try {
    const rpc = new Orethium(app.url),
      user = generateFastWallet();
    const examples = (await rpc.state()).examples;
    await rpc.faucet(user.address);
    await rpc.send(user, { type: 'deploy', name: 'Program', code: fixtureValue(examples)[0].code });
    const id = Object.keys((await rpc.state()).contracts)[0];
    const test = await rpc.rpc('oth_verifyContract', { id, code: fixtureValue(examples)[0].code, input: 14 });
    assert.equal(test.before, 0);
    assert.equal(test.after, 14);
    assert.equal(test.matches, true);
    const stored=await rpc.rpc('oth_verifyContract',{id,input:-14});
    assert.equal(stored.source,'ledger');
    assert.equal(stored.after,-14);
    for(const code of ['',false,null,0]){
      await assert.rejects(rpc.rpc('oth_verifyContract',{id,code}),/Contract/);
      await assert.rejects(rpc.request('contracts/verify',{id,code}),/Contract/);
    }
    await assert.rejects(rpc.rpc('oth_verifyContract',{id:[id]}),/Unknown program/);
    const schema=(await rpc.request('openapi.json')).paths['/api/contracts/verify'].post;
    assert.deepEqual(fixtureValue(fixtureValue(fixtureValue(schema).requestBody).content['application/json'].schema.properties).input,
      {type:'integer',minimum:-2147483648,maximum:2147483647});
    assert.equal((await rpc.state()).contracts[id].value, 0);
    assert.equal(
      (await rpc.request('contracts/verify', { id, code: fixtureValue(examples)[1].code, input: 15 })).matches,
      false,
    );
    const pin = (await rpc.block(0)).hash,
      snap = await rpc.request('snapshot');
    assert.equal(verifySnapshot(snap, pin).transactions, 2);
    assert.throws(() => verifySnapshot(snap, 'a'.repeat(64)));
    fixtureValue(snap.state.accounts[user.address]).balance++;
    assert.throws(() => verifySnapshot(snap, pin));
    fixtureValue(snap.state.accounts[user.address]).balance--;
    snap.blocks[1].txs[0].nonce = 3;
    assert.throws(() => verifySnapshot(snap, pin));
  } finally {
    await app.close();
    dir.remove();
  }
});

test('standalone miner downloads check installed bytes even without a sibling catalog',async()=>{
  using folder=mkdtempDisposableSync(join(tmpdir(),'oth-miner-api-'));
  const dir=join(folder.path,'miners'),file=join(dir,'phone.html');
  mkdirSync(dir);
  const serve=downloadHandler(folder.path);
  async function request(head=false) {
    const result:{status?:number,headers?:Record<string,number|string>,body?:Buffer}={};
    await serve('/api/miner-download',{
      writeHead(status:number,headers:Record<string,string|number>){Object.assign(result,{status,headers})},
      end(body:Buffer){result.body=body}
    }, (status: number|undefined)=>{result.status=status},head);
    return result;
  }
  assert.equal((await request()).status,404);
  const bytes=readFileSync(new URL('../miners/phone.html',import.meta.url));
  writeFileSync(file,bytes);
  const get=await request(),head=await request(true);
  assert.equal(get.status,200);
  assert.equal(head.status,200);
  assert.equal(head.body,undefined);
  assert.equal(fixtureValue(head.headers)['Content-Length'],bytes.length);
  assert.deepEqual(get.body,bytes);
  bytes[0]^=1;
  writeFileSync(file,bytes);
  assert.equal((await request()).status,503);
  assert.equal((await request(true)).status,503);
});

test('concurrent HTTP shutdown drains once and releases the original mesh and port',async()=>{
  using dir=mkdtempDisposableSync(join(tmpdir(),'oth-api-stop-'));
  const config={dir:dir.path,port:0,hybridValidators:4,password:randomBytes(32).toString('hex')};
  const app=await start(config);
  const first=await new Orethium(app.url).status();
  const results=await Promise.allSettled([app.close(),app.close()]);
  assert.deepEqual(results.map(r=>r.status),['fulfilled','fulfilled']);
  await app.close();
  const next=await start({...config,port:Number(new URL(app.url).port)});
  try{
    assert.equal((await new Orethium(next.url).status()).tip,first.tip);
  }finally{await next.close()}
});

test('writer and reader count token and name deliveries, exclude activity outside the time window and close cleanly',async()=>{
  const block=(timestamp: number)=>({timestamp,votes:[1,2,3],txs:[{action:{type:'transferFromToken',symbol:'ORB'}}]});
  const rows=[{},block(10000),block(10001),block(70000),block(70001)];
  assert.deepEqual(recentPerformance(rows,70000),
    {endMs:70000,periodSeconds:60,transactions:2,credits:2,blocks:2,votes:6,tps:2/60});
  using dir=mkdtempDisposableSync(join(tmpdir(),'oth-api-count-'));
  const node=await start({dir:dir.path,port:0,hybridValidators:4,password:randomBytes(32).toString('hex')});
  let replica;
  try {
    const client=new Orethium(node.url);
    const user=generateFastWallet(),owner=generateFastWallet();
    const name='sample.oth';
    await client.faucet(user.address);
    await client.faucet(owner.address);
    await client.send(owner,{type:'registerName',name});
    const {revision}=await client.request(`names/${name}`);
    await client.send(user,
      {type:'createToken',name:'Orbit',symbol:'ORB',supply:1000000000},
      {type:'sendToken',symbol:'ORB',to:owner.address,amount:21},
      {type:'sendName',name,revision,to:owner.address,amount:123});
    replica=await startReader({url:node.url,pin:(await client.block(0)).hash,port:0,pollMs:60000});
    for(const reader of [client,new Orethium(replica.url)]){
      const totals=await reader.request('performance');
      assert.equal(totals.transactions,6);
      assert.equal(totals.credits,4);
      assert.equal((await reader.credits(4)).total,2);
    }
    await Promise.all([replica.close(),replica.close()]);
    assert.equal(replica.status().connected,false);
    assert.equal(replica.status().sourceIndex,null);
    await assert.rejects(replica.sync(),/closed/);
  } finally {
    await replica?.close();
    await node.close();
  }
});
