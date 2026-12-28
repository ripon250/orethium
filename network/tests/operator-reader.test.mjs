import test from 'node:test';
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {once} from 'node:events';
import {randomBytes} from 'node:crypto';
import {readFileSync,mkdtempDisposableSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {initialize,configuration,fingerprint} from '../server-ceremony.mjs';
import {generateEnvelopeWallet,createDevGenesis} from '../../ledger/index.mjs';
import {FAST} from '../../ledger/envelope.mjs';
import {ids,genesisBlock} from '../protocol.mjs';
import {operatorSource,startOperatorReader} from '../operator-reader.mjs';

const host='127.0.0.1';
const randomPin=()=>randomBytes(32).toString('hex');

test('operator reader accepts only local ports, trusted pins and explicit read methods',async()=>{
  const config={apiPort:28201,pin:randomPin(),planPin:randomPin(),port:19750};
  for(const apiPort of ['http://127.0.0.1:28201','28201',0,1023,65536,3.1,null])
    assert.throws(()=>startOperatorReader({...config,apiPort}),/API port/);
  assert.throws(()=>startOperatorReader({...config,pin:'test'}),/genesis/);
  assert.throws(()=>startOperatorReader({...config,planPin:null}),/configuration/);
  assert.throws(()=>startOperatorReader({...config,port:config.apiPort}),/separate/);
  const source=operatorSource(config);
  await assert.rejects(source.request('submit'),/committee/);
  await assert.rejects(source.request('session'),/committee/);
  await assert.rejects(source.block('1'),/height/);
});

test('operator reader keeps the last trusted snapshot and signals disconnects until a healthy quorum returns',async t=>{
  using temp=mkdtempDisposableSync(join(tmpdir(),'oth-operator-reader-'));
  const origin=configuration(generateEnvelopeWallet(FAST).address,ids.map(id=>{
    const dir=join(temp.path,String(id));
    initialize(dir,id,30000+id,31000+id,randomBytes(32));
    return JSON.parse(readFileSync(join(dir,'enrollment.json'),'utf8'));
  }));
  const keys=origin.members.map(m=>m.publicKey);
  const genesis=createDevGenesis(origin.treasury,keys);
  const pin=genesisBlock(genesis,keys).hash,planPin=fingerprint(origin);
  const committee={keys,genesis,pin:planPin,validatorSuite:FAST,generation:0};
  const view={apiHost:host,id:1,pin:planPin,network:genesis.network,validatorSuite:FAST,ready:true,quorum:3,
    links:[2,3,4],height:0,hash:pin};
  const routes=[];
  let response='normal';
  const server=createServer((req,res)=>{
    routes.push(req.method+' '+req.url);
    res.setHeader('Content-Type','application/json');
    if(req.url==='/committee')return res.end(JSON.stringify(committee));
    if(req.url==='/lineage')return res.end(JSON.stringify({origin,transitions:[]}));
    if(req.url==='/status'){
      if(response==='redirect'){res.writeHead(302,{Location:'/committee'});return res.end();}
      if(response==='oversize')return res.end(' '.repeat(65537));
      return res.end(JSON.stringify({lastSync:Date.now(),...view}));
    }
    res.writeHead(404);res.end();
  });
  server.listen(0,host);
  await once(server,'listening');
  t.after(()=>new Promise(resolve=>server.close(resolve)));
  const bound=server.address();
  assert(bound && typeof bound !== 'string');
  const apiPort=bound.port;
  view.apiPort=apiPort;
  const cfg={apiPort,pin,planPin,pollMs:60000,port:0};
  await assert.rejects(startOperatorReader({...cfg,planPin:randomPin()}),/pin/);
  await assert.rejects(startOperatorReader({...cfg,pin:randomPin()}),/genesis/);
  const reader=await startOperatorReader(cfg);
  t.after(()=>reader.close());
  assert.equal(reader.status().connected,true);
  const healthy=structuredClone(view);
  for(const invalid of [{ready:false},{links:[2]},{links:[2,2]},{lastSync:Date.now()-60000},
      {hash:randomPin()},{pin:randomPin()},{network:randomPin()},{validatorSuite:3},{apiHost:'0.0.0.0'}]) {
    Object.assign(view,invalid);
    await assert.rejects(reader.sync());
    assert.equal(reader.status().connected,false);
    assert.equal(reader.status().tip,pin);
    delete view.lastSync;
    Object.assign(view,healthy);
    await reader.sync();
    assert.equal(reader.status().connected,true);
  }
  for(response of ['redirect','oversize']) await assert.rejects(reader.sync(),/malformed/);
  assert.equal(routes.filter(r=>r==='GET /committee').length,3);
  assert.deepEqual([...new Set(routes)],['GET /committee','GET /lineage','GET /status']);
});
