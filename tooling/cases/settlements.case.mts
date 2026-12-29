import {fixtureValue} from '../tools/fixture.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {mkdtempDisposableSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {start} from '../server.mjs';
import {startReader} from '../services/reader.mjs';
import {Orethium,generateFastWallet} from '../sdk/index.mjs';
import {connectExchange} from '../sdk/exchange.mjs';
import {createIndex,openIndex} from '../exchange/index.mjs';
import {planDigest} from '../ledger/atomic.mjs';
import {effectiveTransactions} from '../services/settlements.mjs';

test('staged payments settle once across invoice, replica and exchange pages after restart',async()=>{
  using temp=mkdtempDisposableSync(join(tmpdir(),'oth-atomic-credits-'));
  const options={port:0,dir:join(temp.path,'node'),password:randomBytes(24).toString('hex'),hybridValidators:4};
  let app,replica,index;
  try{
    app=await start(options);
    const node=new Orethium(app.url),sender=generateFastWallet(),to=generateFastWallet().address;
    const {genesis,network}=await node.network();
    await node.faucet(sender.address);
    const invoice=await node.request('gateway',{recipient:to,units:11,reference:'Staged sale'});
    const actions=[11,12,13,14,15].map((amount,i)=>({type:/** @type {const} */ ('transfer') as const,to,amount,...(i?{}:{memo:invoice.memo})}));
    const receipts=await node.streamTransfers(sender,actions,{batchSize:2,onBlock:async block=>{
      if(fixtureValue(block.txs.at(-1)).nonce===actions.length)return;
      assert.equal((await node.credits(block.height)).total,0);
      const record=await node.receipt(block.txs[0].id);
      assert.equal(record.paymentStatus,'staged');
      assert.equal(record.settlementHeight,undefined);
      assert.equal((await node.account(to)).balance,0);
      assert.equal((await node.request(`gateway?id=${invoice.id}`))[0].status,'open');
      // Unrelated blocks must remain in the certified ancestry walk.
      if(block.txs[0].nonce===1)await node.request('checkpoint',{});
    }});
    const [first,middle,last]=receipts;
    assert.equal(middle.height,first.height+2);
    const ids=receipts.flatMap(b=>b.txs.map(tx=>tx.id));
    const [paid]=await node.request(`gateway?id=${invoice.id}`);
    assert.equal(paid.status,'paid');
    assert.equal(paid.payments.length,1);
    assert.equal(paid.payments[0].id,ids[0]);
    assert.equal(paid.payments[0].height,last.height);
    assert.equal((await node.account(to)).balance,65);
    const page=await node.credits(last.height,{limit:2});
    const more=await node.rpc('oth_credits',{height:last.height,address:to,offset:page.nextOffset});
    const credits=[...page.items,...more.items];
    assert.deepEqual(credits.map(c=>c.txId),ids);
    assert.deepEqual(credits.map(c=>c.amount),actions.map(a=>a.amount));
    assert(credits.every(c=>c.height===last.height && c.blockHash===last.hash && c.kind==='transfer'));
    await node.request('checkpoint',{});
    await app.close();
    app=await start(options);
    replica=await startReader({url:app.url,pin:genesis,port:0,pollMs:60000});
    const reader=new Orethium(replica.url);
    const paidRecord=await reader.receipt(ids[0]);
    assert.equal(paidRecord.paymentStatus,'settled');
    assert.equal(paidRecord.height,first.height);
    assert.equal(paidRecord.settlementHeight,last.height);
    assert.equal(paidRecord.settlementHash,last.hash);
    assert.deepEqual((await reader.credits(last.height)).items,credits);
    const path=join(temp.path,'credits.sqlite');
    const config={genesis,network,addresses:[to],symbols:['OTH'],confirmations:2};
    await createIndex(path,config,reader);
    index=openIndex(path,config);
    assert.equal((await index.sync(reader,middle.height)).credits,0);
    index.close();
    index=openIndex(path,config);
    assert.equal((await index.sync(reader,1)).credits,5);
    assert.equal((await index.sync(reader,1)).credits,0);
    assert.equal((await index.verify(reader)).deliveries,5);
    assert.equal(index.balances().items[0].inbound,'65');
    assert.deepEqual(index.history().items.map((c:{eventId:string})=>c.eventId),credits.map(c=>c.eventId));
    // An exchange must still authenticate history before its checkpoint.
    const cursor={height:middle.height,hash:middle.hash};
    for(const mode of ['vote','body','gap']){
      const bad=Object.create(reader);
      bad.block=async (height: number)=>{
        const block=await reader.block(height);
        if(mode==='vote'&&height===first.height)block.votes.length=2;
        if(mode==='body'&&height===first.height){
          const action=block.txs[0].action;
          assert(typeof action.amount==='number');
          action.amount++;
        }
        if(mode==='gap'&&height===first.height+1)return reader.block(first.height);
        return block;
      };
      let committed=false;
      const adapter=await connectExchange(bad,genesis);
      await assert.rejects(adapter.scan({addresses:[to],confirmations:2,cursor,commit(){committed=true}}),
        /quorum|certificate|height/);
      assert.equal(committed,false);
    }
  }finally{
    index?.close();
    await replica?.close();
    await app?.close();
  }
});

test('payout credit projections keep per-part ids and indexes and reject inconsistent links or plans',async()=>{
  using temp=mkdtempDisposableSync(join(tmpdir(),'oth-payout-credits-'));
  const app=await start({port:0,dir:temp.path,password:randomBytes(24).toString('hex'),hybridValidators:4});
  try{
    const node=new Orethium(app.url),sender=generateFastWallet();
    const recipients=Array.from({length:4},()=>generateFastWallet().address);
    await node.faucet(sender.address);
    const actions=[[0,1],[2],[3]].map(group=>({
      type:'multiTransfer',payments:group.map(i=>({to:recipients[i],amount:100+i})),memo:'Distribution'
    }));
    const plan=planDigest(actions),until=Date.now()+120000;
    const part=(i: number,prevHeight=0)=>({...actions[i],type:'atomicPayout',plan,part:i,parts:3,until,prevHeight});
    const startBlock=await node.send(sender,part(0),part(1));
    assert.equal((await node.credits(startBlock.height)).total,0);
    const end=await node.send(sender,part(2,startBlock.height));
    const {items}=await node.credits(end.height);
    const [a,b]=startBlock.txs;
    assert.deepEqual(items.map(c=>[c.txId,c.index]),[[a.id,0],[a.id,1],[b.id,0],[end.txs[0].id,0]]);
    assert.deepEqual(items.map(c=>c.to),recipients);
    assert(items.every(c=>c.kind==='multiTransfer' && c.height===end.height && c.memo==='Distribution'));
    const finish=await node.block(end.height),prefix=await node.block(startBlock.height);
    assert.deepEqual(effectiveTransactions(finish,()=>prefix).map(t=>t.action),actions);
    assert.throws(()=>effectiveTransactions(finish),/Disconnected/);
    for(const change of [
      (b:typeof prefix)=>{const {payments}=b.txs[0].action;assert(Array.isArray(payments));payments[0].amount++},
      (b:typeof prefix)=>b.txs[0].nonce++,
      (b:typeof prefix)=>{ b.txs[0].publicKey=generateFastWallet().publicKey; },
      (b:typeof prefix)=>{const a=b.txs[1].action;assert(typeof a.parts==='number');a.parts++},
      (b:typeof prefix)=>{const a=b.txs[1].action;assert(typeof a.until==='number');a.until--},
      (b:typeof prefix)=>{ b.txs[1].action.prevHeight=1; },
      (b:typeof prefix)=>{ b.txs[0].action.plan='0'.repeat(64); },
      (b:typeof prefix)=>b.txs.reverse(),
      (b:typeof prefix)=>{ b.hash='f'.repeat(64); },
    ]){
      const altered=structuredClone(prefix);
      change(altered);
      assert.throws(()=>effectiveTransactions(finish,()=>altered),/atomic/i);
    }
  }finally{await app.close()}
});
