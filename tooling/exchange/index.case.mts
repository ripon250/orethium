type Wallet=ReturnType<typeof generateFastWallet>;
interface ExchangeFixture {
  writer:Orethium;reader:Orethium;replica:Awaited<ReturnType<typeof startReader>>;
  alice:Wallet;bob:Wallet;sender:Wallet;a:Wallet['address'];b:Wallet['address'];
  config:{genesis:string,network:string,addresses:string[],symbols:string[],confirmations:number};
  file:string;run:(command:string,...args:(number|string)[])=>Promise<ReturnType<typeof JSON.parse>>;
  edit:(query:string)=>void;
}
import {fixtureValue} from '../tools/fixture.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {randomBytes} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import {existsSync,mkdtempDisposableSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {fileURLToPath} from 'node:url';
import {start} from '../server.mjs';
import {startReader} from '../services/reader.mjs';
import {Orethium,generateFastWallet} from '../sdk/index.mjs';
import {createIndex,openIndex} from './index.mjs';

const cliPath=fileURLToPath(new URL('./cli.mjs',import.meta.url));
async function fixture(fn:(input:ExchangeFixture)=>Promise<void>) {
  const dir=mkdtempDisposableSync(join(tmpdir(),'oth-exchange-'));
  let app,replica:Awaited<ReturnType<typeof startReader>>|undefined;
  try {
    app=await start({dir:join(dir.path,'testnet'),port:0,password:randomBytes(24).toString('hex'),hybridValidators:4});
    const writer=new Orethium(app.url);
    const {genesis,network}=await writer.network();
    replica=await startReader({url:app.url,pin:genesis,port:0,pollMs:60000});
    const reader=new Orethium(replica.url);
    const alice=generateFastWallet(),bob=generateFastWallet(),sender=generateFastWallet();
    const a=alice.address,b=bob.address;
    const config={genesis,network,addresses:[a,b],symbols:['OTH','ORB'],confirmations:2};
    const file=join(dir.path,'journal.sqlite'),policyPath=join(dir.path,'policy.json');
    writeFileSync(policyPath,JSON.stringify(config));
    async function run(command: string,...args:(string|number)[]) {
      const {stdout}=await promisify(execFile)(process.execPath,[cliPath,command,policyPath,file,...args.map(String)],
        {windowsHide:true,timeout:20000,env:{...process.env,OTH_EXCHANGE_READER:fixtureValue(replica).url}});
      return JSON.parse(stdout);
    }
    const edit=(sql: string)=>{
      const db=new DatabaseSync(file);
      try { db.exec(sql) } finally { db.close() }
    };
    await fn({writer,reader,replica,alice,bob,sender,a,b,config,file,run,edit});
  } finally {
    await replica?.close();
    await app?.close();
    dir.remove();
  }
}

test('deposit CLI uses verified read-only history, counts each leg, excludes internal transfers and persists on restart',async()=>{
  await fixture(async({writer,replica,alice,sender,a,b,config,run})=>{
    assert.equal((await run('init')).cursor.hash,config.genesis);
    await writer.faucet(sender.address);
    await writer.send(sender,
      {type:'createToken',name:'Orbit',symbol:'ORB',supply:1000000000,tiered:true},
      {type:'sendToken',symbol:'ORB',to:a,amount:3000000});
    await writer.payMany(sender,[{to:a,amount:10000000},{to:b,amount:120}], 'two legs');
    await replica.sync();
    const first=await run('sync',1);
    assert.equal(first.cursor.height,1);
    assert.equal(first.credits,0);
    const second=await run('sync');
    assert.equal(second.cursor.height,2);
    assert.equal(second.credits,1);
    assert.equal((await run('history')).items[0].symbol,'ORB');
    await writer.send(alice,{type:'transfer',to:b,amount:30});
    await writer.send(sender,{type:'transfer',to:a,amount:10});
    await replica.sync();
    const result=await run('sync');
    assert.equal(result.credits,3);
    assert.equal(result.cursor.height,4);
    assert.equal((await run('sync')).blocks,0);
    const {items,nextAfter}=await run('history',0,2);
    assert.equal(nextAfter,2);
    const more=await run('history',nextAfter,2);
    assert.equal(more.nextAfter,null);
    assert.equal(items[1].memo,'two legs');
    assert.equal(items[1].txId,more.items[0].txId);
    assert.notEqual(items[1].eventId,more.items[0].eventId);
    assert.equal(more.items[1].internal,true);
    const totals=(await run('balances')).items;
    assert.equal(totals.length,3);
    assert.equal(totals.find((e:{address:string,symbol:string})=>e.address===a&&e.symbol==='OTH').inbound,'10000000');
    assert.equal(totals.find((e:{address:string,symbol:string})=>e.address===a&&e.symbol==='ORB').inbound,'3000000');
    assert.deepEqual(totals.find((e: {address:string})=>e.address===b),{address:b,symbol:'OTH',inbound:'120',internal:'30'});
    assert.deepEqual(await run('verify'),{network:config.network,verified:true,cursor:result.cursor,deliveries:4});
  });
});

test('deposit policy pins membership, network, recipients, assets and depth while rejecting unavailable readers',async()=>{
  await fixture(async({file,config,writer,reader,a,b,edit})=>{
    const wrong='f'.repeat(64);
    await assert.rejects(createIndex(file,config,writer),/read-only replica/);
    await assert.rejects(createIndex(file,{...config,genesis:wrong},reader),/genesis/);
    await assert.rejects(createIndex(file,{...config,network:wrong},reader),/network mismatch/);
    assert.equal(existsSync(file),false);
    await createIndex(file,config,reader);
    await assert.rejects(createIndex(file,config,reader),{code:'EEXIST'});
    for(const override of [{symbols:[]},{symbols:['oth']},{confirmations:0},{confirmations:129},
      {addresses:[a,a]},{addresses:['OTH']},{additionalCustody:[a]}, {extra:1}])
      assert.throws(()=>openIndex(file,{...config,...override}));
    for(const override of [{confirmations:1},{addresses:[a]},{symbols:['OTH']},{genesis:wrong},{network:wrong}])
      assert.throws(()=>openIndex(file,{...config,...override}),/policy mismatch/);
    const index=openIndex(file,{...config,addresses:[b,a],symbols:['ORB','OTH']});
    try {
      const status=await reader.status();
      const offline=Object.create(reader);
      offline.status=async()=>({...status,connected:false});
      await assert.rejects(index.sync(offline),/connected read-only/);
      await assert.rejects(index.sync(reader,101),/scan size/);
      assert.throws(()=>index.history({after:-1}),/history/);
      assert.deepEqual(index.balances().cursor,{height:0,hash:config.genesis});
      edit("UPDATE blocks SET hash='invalid' WHERE height=0");
      assert.throws(()=>index.balances(),/Invalid deposit checkpoint/);
      await assert.rejects(index.sync(reader),/Invalid deposit checkpoint/);
    } finally { index.close() }
  });
});

test('deposit checkpoint and credit legs roll back together on an interrupted block, resume and verify local data',async()=>{
  await fixture(async({writer,reader,replica,sender,a,b,file,config,edit})=>{
    await writer.faucet(sender.address);
    await writer.payMany(sender,[{to:a,amount:10},{to:b,amount:20}]);
    await writer.send(sender,{type:'transfer',to:a,amount:30});
    await replica.sync();
    await createIndex(file,config,reader);
    edit(`CREATE TRIGGER interrupt BEFORE INSERT ON events WHEN NEW.amount=20
          BEGIN SELECT RAISE(ABORT,'synthetic interruption'); END;`);
    const first=openIndex(file,config);
    try {
      await assert.rejects(first.sync(reader),/synthetic interruption/);
      assert.equal(first.history().cursor.height,1);
      assert.equal(first.history().items.length,0);
    } finally { first.close() }
    edit('DROP TRIGGER interrupt');
    const resumed=openIndex(file,config),concurrent=openIndex(file,config);
    try {
      const results=await Promise.allSettled([resumed.sync(reader),concurrent.sync(reader)]);
      assert.equal(results.filter(v=>v.status==='fulfilled').length,1);
      assert.match(fixtureValue(results.find(v=>v.status==='rejected')).reason.message,/checkpoint changed/);
      assert.equal((await concurrent.sync(reader)).credits,0);
      assert.equal((await resumed.verify(reader)).deliveries,2);
    } finally { resumed.close(); concurrent.close() }
    edit('UPDATE events SET amount=99 WHERE seq=1');
    const report=openIndex(file,config,{readOnly:true});
    try {
      await assert.rejects(report.sync(reader),/Read-only/);
      assert.throws(()=>report.balances(),/inconsistent deposit/i);
      assert.throws(()=>report.history(),/inconsistent deposit/i);
      await assert.rejects(report.verify(reader),/differs from certified history/);
    } finally { report.close() }
    edit('UPDATE events SET amount=10, internal=1 WHERE seq=1');
    const misclassified=openIndex(file,config,{readOnly:true});
    try {
      assert.throws(()=>misclassified.history(),/inconsistent deposit/i);
      assert.throws(()=>misclassified.balances(),/inconsistent deposit/i);
    } finally { misclassified.close() }
    edit('UPDATE events SET internal=0 WHERE seq=1');
    const repaired=openIndex(file,config,{readOnly:true});
    try {
      assert.equal(repaired.history().items[0].amount,10);
      assert.equal(repaired.balances().items.find((x: {address:string})=>x.address===a).inbound,'10');
      assert.equal((await repaired.verify(reader)).deliveries,2);
    } finally { repaired.close() }
    edit('DELETE FROM events WHERE seq=1');
    assert.throws(()=>openIndex(file,config),/Missing deposit records/);
  });
});
