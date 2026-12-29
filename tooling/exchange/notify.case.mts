import {fixtureValue} from '../tools/fixture.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import {mkdtempDisposableSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {start} from '../server.mjs';
import {startReader} from '../services/reader.mjs';
import {Orethium,generateFastWallet,generateWallet} from '../sdk/index.mjs';
import {createIndex,openIndex} from './index.mjs';
import {openMerchantInbox,listenMerchant,merchantRelay} from './notify.mjs';

const flip=(signature: string,offset: number)=>{
  const bytes=Buffer.from(signature,'base64');
  bytes[offset]^=1;
  return bytes.toString('base64');
};

test('merchant delivery pins both hybrid identities, verifies certified credits and deduplicates after lost receipts',async()=>{
  const dir=mkdtempDisposableSync(join(tmpdir(),'oth-merchant-'));
  let app,replica,index,inbox:Awaited<ReturnType<typeof openMerchantInbox>>|undefined,listener;
  try {
    app=await start({dir:join(dir.path,'node'),port:0,password:randomBytes(32).toString('hex'),hybridValidators:4});
    const writer=new Orethium(app.url);
    const {genesis,network}=await writer.network();
    replica=await startReader({url:app.url,pin:genesis,port:0,pollMs:60000});
    const reader=new Orethium(replica.url);
    const merchant=generateFastWallet(),customer=generateFastWallet(),other=generateFastWallet();
    const recipient=merchant.address,symbols=['OTH'];
    const config={genesis,network,addresses:[recipient,other.address],symbols,confirmations:2};
    const file=join(dir.path,'journal.sqlite');
    await createIndex(file,config,reader);
    index=openIndex(file,config);
    const sender=generateFastWallet(),receiver=generateFastWallet();
    const receiving={network,recipient,symbols,local:receiver,remote:sender.publicKey,file:join(dir.path,'inbox.sqlite')};
    inbox=openMerchantInbox(receiving);
    let attempt=0;
    /** @type {{signature:string,event:import('../sdk/index.mjs').Credit} | undefined} */
    let last:{signature:string,event:import('../sdk/index.mjs').Credit} | undefined;
    // Save the first event and return invalid acknowledgements. A subsequent
    // authenticated retry must see the original record, without a second credit.
    listener=await listenMerchant({async receive(packet:{signature:string,event:import('../sdk/index.mjs').Credit}) {
      last=structuredClone(packet);
      const result=await fixtureValue(inbox).receive(packet);
      if(attempt++===0)result.signature=flip(result.signature,1);
      else if(attempt===2)result.signature=flip(result.signature,4000);
      return result;
    }});
    const sending={network,recipient,symbols,local:sender,remote:receiver.publicKey,index,reader,port:listener.port};
    const relay=merchantRelay(sending);
    await writer.faucet(customer.address);
    await writer.payMany(customer,[{to:recipient,amount:100},{to:other.address,amount:20}],'order-100');
    await replica.sync();
    assert.equal((await relay.flush()).accepted,0,'confirmation window');
    await writer.send(other,{type:'transfer',to:recipient,amount:3});
    await writer.send(customer,{type:'transfer',to:recipient,amount:101,memo:'order-101'});
    await replica.sync();
    await assert.rejects(relay.flush(),/signature/);
    await assert.rejects(relay.flush(),/signature/);
    const retry=await relay.flush();
    assert.deepEqual(retry,{accepted:0,duplicates:1,skipped:2,after:3,more:false});
    assert.equal(inbox.history().length,1);
    assert.equal(inbox.history()[0].event.memo,'order-100');
    assert.equal(inbox.history()[0].event.amount,100);
    const delivery=last;
    assert(delivery);
    for(const offset of [1,4000]) {
      await assert.rejects(inbox.receive({...delivery,signature:flip(delivery.signature,offset)}),/signature/);
    }
    await assert.rejects(inbox.receive({...delivery,event:{...delivery.event,amount:500}}),/signature/);
    await assert.rejects(inbox.receive({...delivery,channel:'0'.repeat(64)}),/channel/);
    await assert.rejects(inbox.receive({...delivery,timestamp:Date.now()-120000}),/stale/);
    await assert.rejects(inbox.receive({...delivery,unknown:true}),/fields/);
    const endpoint='http://127.0.0.1:'+listener.port+'/oth/events';
    const attempted=await fetch(endpoint,{method:'POST',headers:{'content-type':'application/json',origin:'http://localhost'},
      body:JSON.stringify(delivery)});
    assert.equal(attempted.status,400);
    assert.deepEqual(inbox.history({after:1}),[]);
    assert.deepEqual((await relay.flush()).accepted,0);
    inbox.close();inbox=undefined;
    assert.throws(()=>openMerchantInbox({...receiving,network:'f'.repeat(64)}),/Wrong/);
    inbox=openMerchantInbox(receiving);
    await writer.send(customer,{type:'transfer',to:other.address,amount:202});
    await replica.sync();
    const restarted=merchantRelay(sending);
    assert.deepEqual(await restarted.flush(),{accepted:1,duplicates:1,skipped:2,after:4,more:false});
    assert.deepEqual(inbox.history().map(x=>x.event.amount),[100,101]);
    assert.deepEqual(inbox.history({after:1}).map(x=>x.event.memo),['order-101']);
    // A local read or a duplicate receipt must not report success when
    // persisted event fields or the original signed proof have changed.
    const storage=new DatabaseSync(receiving.file);
    try {
      const {event,proof}=fixtureValue(storage.prepare('SELECT event,proof FROM inbox WHERE seq=1').get());
      const replace=storage.prepare('UPDATE inbox SET event=?, proof=? WHERE seq=1');
      assert(typeof event==='string' && typeof proof==='string');
      const altered=JSON.parse(event);
      altered.amount++;
      replace.run(JSON.stringify(altered),proof);
      assert.throws(()=>fixtureValue(inbox).history(),/inconsistent merchant/i);
      for (const offset of [1,4000]) {
        const packet=JSON.parse(proof);
        packet.signature=flip(packet.signature,offset);
        replace.run(event,JSON.stringify(packet));
        assert.throws(()=>fixtureValue(inbox).history(),/inconsistent merchant/i);
        await assert.rejects(inbox.receive(delivery),/inconsistent merchant/i);
      }
      replace.run(event,proof);
      assert.deepEqual(inbox.history().map(x=>x.event.amount),[100,101]);
      assert.equal((await inbox.receive(delivery)).stored,false);
    } finally { storage.close(); }
    const pending=restarted.flush();
    await assert.rejects(restarted.flush(),/in progress/);
    await pending;
    await listener.close(); listener=undefined;
    const controller=new AbortController();
    let failures=0;
    await merchantRelay(sending).run({signal:controller.signal,interval:500,onError(){
      failures++;
      controller.abort();
    }});
    assert.equal(failures,1);
  } finally {
    await listener?.close();
    inbox?.close();
    index?.close();
    await replica?.close();
    await app?.close();
    dir.remove();
  }
});

test('merchant identity and destination configuration rejects single keys, shared keys and nonlocal forms',()=>{
  const local=generateFastWallet(),peer=generateFastWallet(),merchant=generateFastWallet();
  const config={index:undefined,reader:undefined,network:'a'.repeat(64),recipient:merchant.address,symbols:['OTH'],port:19872,local,remote:peer.publicKey};
  for (const [start,end] of /** @type {const} */ ([[1,1953],[1953,2001]]) as const) {
    const shared=Buffer.from(peer.publicKey,'base64');
    Buffer.from(local.publicKey,'base64').copy(shared,start,start,end);
    assert.throws(()=>merchantRelay({...config,remote:shared.toString('base64')}),/independent key components/);
  }
  for (const change of [{local:generateWallet()},{remote:generateWallet().publicKey},{local:peer},{local:merchant},
    {network:'bad'},{recipient:'bad'},{symbols:[]},{symbols:['OTH','OTH']},{symbols:['lowercase']},
    {port:0},{port:65536},{port:'http://example.invalid/'}])assert.throws(()=>merchantRelay({...config,...change}));
});
