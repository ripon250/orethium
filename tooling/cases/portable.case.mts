import test from 'node:test';
import assert from 'node:assert/strict';
import {generateFastWallet,applyBlock,signTx,createDevGenesis} from '../ledger/index.mjs';
import {requestPayment,reviewPayment,sealMemo,openMemo,payResolvedName} from '../sdk/connect.mjs';
import {Orethium} from '../sdk/index.mjs';
import {ballotStatus} from '../web/portable.js';
const alice=generateFastWallet(), bob=generateFastWallet();
const s=createDevGenesis(alice.address), network=s.network;
const signed=(a:import('../backend/records.mjs').Action,nonce=1)=>signTx(alice,nonce,{...a,network});
test('SDK actions keep the reviewed installation through signing, including asynchronous note sealing',async t=>{
  const alternate=network==='f'.repeat(64)?'e'.repeat(64):'f'.repeat(64);
  const context={network,from:alice.address,to:bob.address};
  const pending=sealMemo('Bound to this installation',context);
  context.network=alternate;
  const {action:note,key}=await pending;
  const expiresAt=Date.now()+60_000;
  const request=requestPayment({network,to:bob.address,amount:1,reference:'sale01',expiresAt});
  const record={network,name:'receiver.oth',owner:bob.address,revision:'A'.repeat(64),until:expiresAt};
  const actions=[note,reviewPayment(request,network),payResolvedName(record,1,network)];
  const client=new Orethium();
  t.mock.method(client,'account',async()=>({nonce:0}));
  let active=alternate;
  t.mock.method(client,'status',async()=>({network:active}));
  for(const action of actions){
    assert.equal(action.network,network);
    await assert.rejects(client.prepare(alice,action),/Wrong installation/);
  }
  active=network;
  const signedActions=await client.prepare(alice,...actions);
  assert.deepEqual(signedActions.map(tx=>tx.action),actions);
  assert.equal(await openMemo(key,signedActions[0]),'Bound to this installation');
});
test('resolved payments require a real network, canonical name, revision and bounded native amount',()=>{
  const entry={network,name:'receiver.oth',owner:bob.address,revision:'A'.repeat(64),until:Date.now()+60_000};
  for(const invalid of [undefined,'','invalid','F'.repeat(64)])
    assert.throws(()=>payResolvedName({...entry,network:invalid},1,invalid),/resolution/);
  for(const fields of [{name:'admin.oth'},{name:['receiver.oth']},{revision:[entry.revision]},{until:0}])
    assert.throws(()=>payResolvedName({...entry,...fields},1,network),/resolution/);
  assert.throws(()=>payResolvedName(entry,1e15+1,network),/resolution/);
  assert.equal(payResolvedName(entry,1e15,network).amount,1e15);
});
test('note operations keep the original participants and exact UTF-8 text across async reads',async()=>{
  const context={network,from:alice.address,to:bob.address};
  const message='\uFEFFOriginal note · 中文';
  const pending=sealMemo(message,context);
  context.to=alice.address;
  const {key,action}=await pending;
  assert.equal(action.to,bob.address);
  const tx=signed(action);
  const opened=openMemo(key,tx);
  tx.from=bob.address;
  assert.equal(await opened,message);
  await assert.rejects(sealMemo('\ud800',{...context,to:bob.address}));
  await assert.rejects(sealMemo(undefined,{...context,to:bob.address}));
});
test('portable note authenticates network, participants and encrypted data, and stores no recovery secret',async()=>{
  const text='Only offline — test 231';
  const packet={network,from:alice.address,to:bob.address};
  const {key,action}=await sealMemo(text,packet),tx=signed(action);
  assert(!JSON.stringify(tx).includes(text)&&!JSON.stringify(tx).includes(key));
  assert.equal(await openMemo(key,tx),text);
  assert.equal(applyBlock(s,[tx],1,1).accounts[alice.address].lastNoteHeight,1);
  await assert.rejects(openMemo(key,{...tx,action:{...tx.action,network:'a'.repeat(64)}}));
  await assert.rejects(openMemo(key,{...tx,from:generateFastWallet().address}));
  assert(typeof tx.action.ciphertext==='string');
  await assert.rejects(openMemo(key,{...tx,action:{...tx.action,ciphertext:tx.action.ciphertext.slice(1)}}));
  await assert.rejects(openMemo((await sealMemo(text,packet)).key,tx));
  await assert.rejects(sealMemo('x'.repeat(2049),packet));
});
test('application payments require nonce, valid time window, network, strict fields and unique reference',()=>{
  const now=Date.now(), p=requestPayment({network,to:bob.address,amount:77,reference:'test-11',expiresAt:now+30000});
  const a=reviewPayment(p,network);
  for(const bad of [{...p,callback:'untrusted'},{...p,amount:0},{...p,expiresAt:now-1}])assert.throws(()=>reviewPayment(bad,network));
  assert.throws(()=>reviewPayment(p,'f'.repeat(64)));
  const paid=applyBlock(s,[signed(a)],1,now);
  assert.equal(paid.accounts[bob.address].balance,77);
  assert.throws(()=>applyBlock(paid,[signed(a,2)],2,now+1),/Already paid/);
  assert.throws(()=>applyBlock(s,[signed(a)],1,p.expiresAt),/expired/);
});
test('ballots respect snapshot quorum and review delay',()=>{
  const p={closes:10,reviewAt:12,total:90,yes:30,no:0};
  assert.equal(ballotStatus(p,9),'Voting open');
  assert.equal(ballotStatus(p,10),'Review delay');
  assert.equal(ballotStatus({...p,yes:29},11),'No quorum');
  assert.equal(ballotStatus({...p,no:30},12),'Declined');
  assert.equal(ballotStatus(p,12),'Recommended');
});
