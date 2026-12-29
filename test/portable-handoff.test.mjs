import {test} from 'node:test';
import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {createWallet,sign} from '../client/browser.js';
import {generateFastWallet,validAddress,verifyTx} from '../ledger/index.mjs';
import {readHandoff} from '../web/portable.js';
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
];
/** @param {object} action @param {string} [sender] */
const request=(action,sender=from)=>({
  format:'OTH-REQUEST-1',chainId:'orethium-local-1',from:sender,nonce:1,action:{...action,network}
});
const read=(action,allowExtended=true)=>readHandoff(request(action),from,validAddress,allowExtended);

test('all offline actions have exact fields and an independent immutable review snapshot',()=>{
  for(const action of examples){
    const input=request(structuredClone(action));
    const review=readHandoff(input,from,validAddress,true);
    assert.deepEqual(review,input);
    assert.notEqual(review.action,input.action);
    if(action.type==='multiTransfer'){
      input.action.payments[0].amount++;
      assert.equal(review.action.payments[0].amount,4);
    }
    assert.throws(()=>read({...action,unreviewed:true}));
    for(const name of Object.keys(action)){
      if(name==='memo')continue;
      const incomplete={...action};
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
