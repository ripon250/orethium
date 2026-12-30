import {fixtureValue} from '../tools/fixture.mjs';
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {createWallet,sign} from '../client/browser.js';
import {generateFastWallet,validAddress,verifyTx} from '../ledger/index.mjs';
import {readHandoff,handoffDetails,handoffFields,handoffInput,isHandoffOption} from '../web/portable.js';
import {FAST,parseEnvelope} from '../web/envelope.js';

const network=randomBytes(32).toString('hex');
const id=randomBytes(32).toString('hex').toUpperCase();
const {address:from}=generateFastWallet(),{address:to}=generateFastWallet();
const row={to,amount:4};
const examples=[
  {type:'transfer',...row,memo:'memo'},
  {type:'multiTransfer',payments:[row],memo:'batch'},
  {type:'stake',validator:4,amount:2},
  {type:'unstake',validator:1,amount:1},
  {type:'claimRewards'},
  {type:'sendToken',symbol:'ORE',...row},
  {type:'revokeToken',spender:to,symbol:'ORE',expected:1},
  {type:'unlockToken',symbol:'ORE',id},
  {type:'transferNft',id,to},
  {type:'cancelPayment',id},
  {type:'cancelRotation'},
  {type:'cancelRecovery'},
  ...['claimEscrow','refundEscrow','claimStream','refundMilestone','cancelOrder','revoke',
      'revokeSponsor','shieldCancel','shieldVeto','shieldRetire','revokeFile'].map(type=>({type,id})),
  {type:'vote',id,yes:true},{type:'voteChange',id,yes:false},
  {type:'shieldAdd',to},{type:'shieldRemove',to},
  {type:'shieldSend',...row,delayMs:30_001},
  {type:'createEscrow',...row,unlockAt:2_000_000_000_001,expiresAt:2_000_000_000_002},
  {type:'lockToken',symbol:'ORE',amount:4,unlockAt:2_000_000_000_001},
  {type:'mine',epoch:0,solution:0xffff_ffff},
];
/** @param {object} action @param {string} [sender] */
const request=<A extends object>(action:A,sender:string=from)=>({
  format:'OTH-REQUEST-1',chainId:'orethium-local-1',from:sender,nonce:1,action:{...action,network}
});
const read=(action:object,allowExtended=true)=>readHandoff(request(action),from,validAddress,allowExtended);

test('all offline actions have exact fields and an independent immutable review snapshot',()=>{
  for(const action of examples){
    const input=request(structuredClone(action));
    const review=readHandoff(input,from,validAddress,true);
    assert.deepEqual(review,input);
    assert.notEqual(review.action,input.action);
    if(action.type==='multiTransfer'){
      fixtureValue(input.action.payments)[0].amount++;
      assert.equal(fixtureValue(review.action.payments)[0].amount,4);
    }
    assert.throws(()=>read({...action,unreviewed:true}));
    for(const name of Object.keys(action)){
      if(name==='memo')continue;
      const incomplete:Record<string,unknown>={...action};
      delete incomplete[name];
      assert.throws(()=>read(incomplete));
    }
    if(action.type!=='transfer')assert.throws(()=>read(action,false));
  }
  assert.equal(read({type:'transfer',...row},false).action.memo,'');
  assert.equal(read({type:'multiTransfer',payments:[row]}).action.memo,'');
});

test('reject unknown requests, network confusion, invalid recipients and out-of-range fields',()=>{
  const packet=request(examples[0]);
  for(const update of [
    {format:'OTH-SIGNED-1'},{chainId:'other'},{from:to},{nonce:0},{nonce:1.1},{nonce:2**53},
    {algorithm:1},{action:{...packet.action,network:'OTHER'}},{action:null}
  ])assert.throws(()=>readHandoff({...packet,...update},from,validAddress,true));
  for(const action of [
    {type:'mine',epoch:0,solution:0,to},
    ...[-0,-1,'0',null,0.25,2**53].flatMap(value=>[
      {type:'mine',epoch:value,solution:0},{type:'mine',epoch:0,solution:value}
    ]),
    {type:'mine',epoch:0,solution:2**32},
    {type:'unknown'},{...examples[0],to:from},{...examples[0],to:'OTH'},
    {...examples[0],amount:0},{...examples[0],amount:1e15+1},{...examples[0],amount:1.5},
    {...examples[0],amount:'1'},{...examples[0],memo:'  '},{...examples[0],memo:'review\u202Ethis'},
    {...examples[1],memo:'x'.repeat(121)},{...examples[1],payments:[]},
    {...examples[1],payments:[row,row]},{...examples[1],payments:[{to:from,amount:1}]},
    {...examples[1],payments:[{...row,extra:true}]},{...examples[1],payments:[null]},
    {...examples[1],payments:[row,{to:generateFastWallet().address,amount:1e15}]},
    {...examples[2],validator:8},{...examples[3],validator:0},
    {...examples[5],symbol:'OTH'},{...examples[5],symbol:'lower'},
    {...examples[6],expected:0},{...examples[6],expected:Number.MAX_SAFE_INTEGER},
    {...examples[7],id:'f'.repeat(64)},{...examples[8],id:'A'.repeat(63)}
  ])assert.throws(()=>read(action));
});

test('all 29 extended form choices produce the exact action reviewed on the device',()=>{
  assert.equal(examples.length,31);
  const extended=examples.slice(2);
  assert.deepEqual(Object.keys(handoffFields).sort(),extended.map(action=>action.type).sort());
  const toUnits=(value:string)=>Math.round(Number(value)*1e6);
  for(const action of extended){
    const {type,...values}=action;
    assert(isHandoffOption(type));
    const data:Record<string,string>={offlineAction:type};
    for(const [key,value] of Object.entries(values))
      data[key]=key==='yes'?(value?'yes':'no'):key==='amount'?String(value/1e6):String(value);
    const draft=handoffInput(data,network,toUnits);
    assert.deepEqual(draft,{...action,network});
    const {action:reviewed}=read(draft);
    const rows=handoffDetails(reviewed);
    for(const [key,value] of Object.entries(values)){
      if(key==='amount')continue; // Rendered separately as the wallet heading.
      const text=key==='yes'?(value?'Yes':'No'):String(value);
      assert(rows.some(([,display])=>display.includes(text)),type+' missing '+key);
      if(['unlockAt','expiresAt'].includes(key))
        assert(rows.some(([,display])=>display.includes(new Date(value).toISOString())));
      assert.throws(()=>handoffInput({...data,[key]:''},network,toUnits));
    }
  }
  const job={offlineAction:'mine',epoch:String(Number.MAX_SAFE_INTEGER),solution:'0'};
  assert.deepEqual(read(handoffInput(job,network,toUnits)).action,{type:'mine',network,epoch:Number.MAX_SAFE_INTEGER,solution:0});
  for(const value of ['-0','-1','1.5','1e2','00','+1',String(2**53)]){
    assert.throws(()=>handoffInput({...job,epoch:value},network,toUnits));
    assert.throws(()=>handoffInput({...job,solution:value},network,toUnits));
  }
  assert.throws(()=>handoffInput({...job,solution:String(2**32)},network,toUnits));
  for(const offlineAction of ['constructor','__proto__','transfer','unknown']){
    assert(!isHandoffOption(offlineAction));
    assert.throws(()=>handoffInput({offlineAction},network,toUnits));
  }
  for(const yes of ['true','false','1','0',''])
    assert.throws(()=>handoffInput({offlineAction:'vote',id,yes},network,toUnits));
  for(const delayMs of ['1e6','0x10000','30000.0','9007199254740992'])
    assert.throws(()=>handoffInput({offlineAction:'shieldSend',delayMs,to,amount:'1'},network,toUnits));
});

test('offline policy rejects ambiguous votes, wrong IDs, unsafe times and invalid delay windows',()=>{
  for(const type of ['vote','voteChange']){
    for(const yes of ['true',1,0,null,[],{}])assert.throws(()=>read({type,id,yes}));
    for(const yes of [true,false])assert.equal(read({type,id,yes}).action.yes,yes);
  }
  for(const action of examples.filter(action=>'id' in action))
    for(const invalid of ['a'.repeat(64),'A'.repeat(63),1234,null])assert.throws(()=>read({...action,id:invalid}));
  for(const action of examples.filter(action=>'to' in action))
    for(const invalid of [from,'OTH',null,1])assert.throws(()=>read({...action,to:invalid}));
  const shield={type:'shieldSend',...row};
  for(const delayMs of [30_000,2_592_000_000])assert.equal(read({...shield,delayMs}).action.delayMs,delayMs);
  for(const delayMs of [29_999,2_592_000_001,30000.5,'30000',null])assert.throws(()=>read({...shield,delayMs}));
  const escrow={type:'createEscrow',...row,unlockAt:2};
  assert.equal(read({...escrow,expiresAt:31_536_000_001}).action.unlockAt,2);
  for(const expiresAt of [1,2,31_536_000_002,2**53,5.5,'5',null])assert.throws(()=>read({...escrow,expiresAt}));
  const lock={type:'lockToken',symbol:'ORE',amount:1};
  for(const unlockAt of [0,-1,1.1,'1',null,2**53]){
    assert.throws(()=>read({...lock,unlockAt}));
    assert.throws(()=>read({...escrow,unlockAt,expiresAt:9}));
  }
  const upper=read({...lock,unlockAt:Number.MAX_SAFE_INTEGER});
  assert(handoffDetails(upper.action).some(([,v])=>v.includes(String(Number.MAX_SAFE_INTEGER))));
  assert.throws(()=>read({...lock,unlockAt:1,symbol:'OTH'}));
});

test('64-recipient device limit and signed response fit the native handoff bounds',async()=>{
  const payments=Array.from({length:65},()=>({to:generateFastWallet().address,amount:1}));
  assert.throws(()=>read({type:'multiTransfer',payments}));
  const {wallet}=await createWallet(randomBytes(32).toString('hex'),FAST);
  try{
    for(const sample of examples){
      const action=sample.type==='multiTransfer'
        ? {...sample,payments:payments.slice(0,64),memo:'界'.repeat(120)}
        : sample;
      const order=readHandoff(request(action,wallet.address),wallet.address,validAddress,true);
      assert(Buffer.byteLength(JSON.stringify(order))<=8192);
      const tx=sign(wallet,order.nonce,order.action);
      const packet={format:'OTH-SIGNED-1',chainId:order.chainId,txs:[tx]};
      assert(Buffer.byteLength(JSON.stringify(packet))<=65536);
      assert.equal(parseEnvelope(Buffer.from(tx.signature,'base64'),'signature',FAST).parts.length,2);
      assert.equal(verifyTx(tx),true);
      assert.equal(verifyTx({...tx,nonce:tx.nonce+1}),false);
      if(action.type==='multiTransfer'){
        const wrong=structuredClone(tx);
        wrong.action.payments[63].amount++;
        assert.equal(verifyTx(wrong),false);
      }
      for(const offset of [1,-1]){
        const signature=Buffer.from(tx.signature,'base64');
        signature[offset<0?signature.length-1:offset]^=1;
        assert.equal(verifyTx({...tx,signature:signature.toString('base64')}),false);
      }
    }
  } finally {
    wallet.secretKey.fill(0);
  }
});
