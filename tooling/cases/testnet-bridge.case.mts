import {fixtureValue} from '../tools/fixture.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {join} from 'node:path';
import {createServer} from 'node:http';
import {once} from 'node:events';
import {generateFastWallet,signTx,UNIT} from '../ledger/index.mjs';
import {standaloneDrill} from '../network/server-drill.mjs';
import {testnetBridge} from '../services/testnet-bridge.mjs';
import {startGateway} from '../tools/gateway.mjs';
import {start} from '../server.mjs';

const statusURL=new URL('http://127.0.0.1/api/testnet/status');
const responseCode=(code:number)=>code;

test('testnet bridge requires a numeric port and can be disabled',async()=>{
  assert.throws(()=>testnetBridge(65536),/PORT/);
  assert.throws(()=>testnetBridge(19760,'bad'),/GENESIS/);
  assert.equal(await testnetBridge(0)(statusURL,responseCode),503);
});

test('main wallet uses a pinned disposable pilot, with independent sessions and ledgers',async()=>{
  const net=standaloneDrill({count:7,privateMode:true,nativeReplica:process.env.OTH_RUST_VALIDATOR==='1'});
  let app:Awaited<ReturnType<typeof start>>|undefined,pilot,replacement;
  try{
    const treasury=generateFastWallet(),demoWallet=generateFastWallet(),owner=generateFastWallet();
    const to=generateFastWallet().address;
    const {network,pin:planPin,genesis:pin}=await net.enroll(treasury.address);
    await Promise.all(net.peers.map(net.start));
    await net.converge(0);
    await net.query(net.peers[6],'/submit',[signTx(treasury,1,{network,type:'transfer',to:demoWallet.address,amount:1000*UNIT})]);
    await net.converge(1);
    await net.stop(net.peers[0]);
    await net.converge(1);
    pilot=await startGateway({profile:'testnet',origins:net.peers.map(p=>fixtureValue(p.url)),pin,planPin,demoWallet,
      dir:join(net.base,'gateway'),port:0});
    const testnetPort=Number(new URL(pilot.url).port);
    assert.equal(await testnetBridge(testnetPort,'0'.repeat(64))(statusURL,responseCode),503);
    app=await start({dir:join(net.base,'devnet'),password:randomBytes(20).toString('hex'),
      port:0,hybridValidators:4,testnetPort});
    const dev=async (path: string)=>(await fetch(fixtureValue(app).url+'/api/'+path)).json();
    const before=await dev('status'),{token}=await dev('session');
    const call=(route: string,options={})=>fetch(fixtureValue(app).url+'/api/testnet/'+route,options);
    const read=async (route: string)=>{
      const res=await call(route);
      assert.equal(res.status,200);
      return res.json();
    };
    const post=(route: string,body:unknown,extra={})=>call(route,{method:'POST',body:JSON.stringify(body),
      headers:{'content-type':'application/json','x-oth-local':token,...extra}});
    for(const path of ['/continuity','/continuity.html']){
      const res:Response=await fetch(app.url+path,{redirect:'manual'});
      assert.equal(res.status,302);
      assert.equal(res.headers.get('location'),'/network#continuity');
    }
    const [info,meta,providers]=await Promise.all(['status','committee','providers'].map(read));
    const overview=await read('summary');
    assert.equal(overview.status.tip,info.tip);
    assert.equal(overview.providers.length,7);
    const {paths}=await dev('openapi.json');
    assert(paths['/api/testnet/submit'].post.security);
    assert(paths['/api/testnet/status'].get.responses['503']);
    assert.equal(info.genesis,pin);
    assert.equal(meta.genesis.network,network);
    assert.equal(providers.length,7);
    assert.equal(providers.filter((p:{ready:boolean})=>p.ready).length,6);
    assert.notEqual(info.network,before.network);
    assert.equal((await read('block/0')).hash,pin);
    for(const route of ['session','state','rpc','submit','status?url=x','credits/1?limit=101','account/invalid'])
      assert.equal((await call(route)).status,404);
    assert.equal((await call('status',{headers:{origin:pilot.url}})).status,403);
    assert.equal((await post('demo-coins',{to},{'x-oth-local':'wrong'})).status,403);
    assert.equal((await post('demo-coins',{to},{origin:pilot.url})).status,403);
    assert.equal((await post('demo-coins',{to,other:1})).status,400);
    assert.equal((await post('rpc',{})).status,404);
    assert.equal((await post('demo-coins',{to:owner.address})).status,200);
    assert.equal((await read('account/'+owner.address)).balance,100*UNIT);
    const one=signTx(owner,1,{network,type:'transfer',to,amount:UNIT});
    const many=signTx(owner,2,{network,type:'multiTransfer',payments:[{to,amount:UNIT},{to:demoWallet.address,amount:UNIT}]});
    for(const tx of [{...one,signature:''},signTx(owner,1,{...one.action,network:before.network}),
      signTx(owner,1,{network,type:'stake',amount:UNIT})]){
      assert.equal((await post('submit',{txs:[tx]})).status,400);
    }
    for(const tx of [one,many]){
      const res=await post('submit',{txs:[tx]});
      assert.equal(res.status,200);
      const {hash,height}=await res.json();
      assert.equal((await read('transaction/'+tx.id)).blockHash,hash);
      assert.equal((await read('block/'+height)).hash,hash);
      assert.equal((await read('credits/'+height+'?address='+to+'&limit=1&offset=0')).items[0].txId,tx.id);
    }
    assert.equal((await read('account/'+to)).balance,2*UNIT);
    assert.equal((await dev('account/'+to)).balance,0);
    assert.equal((await dev('status')).tip,before.tip);
    await pilot.close();
    pilot=undefined;
    assert.equal((await call('status')).status,503);
    assert.deepEqual(await read('summary'),{available:false});
    replacement=createServer((req,res)=>{
      res.writeHead(200,{'content-type':'application/json'});
      res.end(JSON.stringify({...info,genesis:'0'.repeat(64)}));
    });
    replacement.listen(testnetPort,'127.0.0.1');
    await once(replacement,'listening');
    assert.equal((await call('status')).status,503);
    assert.equal((await post('demo-coins',{to})).status,503);
    assert.equal((await dev('status')).tip,before.tip);
  }finally{
    replacement?.close();
    await app?.close();
    await pilot?.close();
    await net.close();
  }
});
