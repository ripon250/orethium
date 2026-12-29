import {test} from 'node:test';
import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {approveTransfer04,generateFastWallet,generateWallet,signTransfers04,signTx} from '../sdk/index.mjs';
import {signingBytes,verifyTx} from '../ledger/index.mjs';
import {NativeGateway} from '../sdk/native.ts';

test('Suite 04 batch captures all intents once, keeps independent signatures and consecutive nonces',async()=>{
  const wallet=generateFastWallet(), network=randomBytes(32).toString('hex');
  const to=generateFastWallet().address;
  const plan=Array.from({length:48},(_,i)=>({to,amount:i+1,memo:'ROW '+i}));
  const pending=signTransfers04(wallet,network,20,plan);
  plan[1].amount=999;
  const rows=await pending;
  assert.equal(rows.length,48);
  for(const [i,tx] of rows.entries()){
    assert.equal(tx.nonce,i+20);
    assert.equal(tx.action.amount,i+1);
    assert.equal(Buffer.from(tx.signature,'base64')[0],4);
    assert(verifyTx(tx));
  }
  assert.equal(new Set(rows.map(tx=>tx.id)).size,48);
  await assert.rejects(signTransfers04(wallet,network,Number.MAX_SAFE_INTEGER,plan),/nonce/);
  await assert.rejects(signTransfers04(wallet,network,1,[]));
  await assert.rejects(signTransfers04(wallet,network,1,plan.concat(plan[0])));
  await assert.rejects(signTransfers04(wallet,network,1,[{...plan[0],memo:' '}]));
  await assert.rejects(signTransfers04(wallet,network,1,[{...plan[0],amount:0}]));
  await assert.rejects(signTransfers04(generateWallet(),network,1,plan),/04/);
  await assert.rejects(signTransfers04(wallet,'',1,plan),/network/);
  await assert.rejects(signTransfers04(wallet,network,1,[{...plan[0],...{hidden:true}}]),/field/);
  const gw=new NativeGateway(network);
  const anchor={genesis:network,network,tip:network,height:0,transactions:0,votes:0,stateRoot:network,leaderOrder:[1,2,3,4]};
  const extra={...rows[0],privateKey:'forbidden'};
  await assert.rejects(gw.submitVerified(anchor,[extra]),/signed Suite/);
  await assert.rejects(gw.submitVerified(anchor,[rows[0],rows[0]]),/Duplicate/);
});

test('detached approval binds both signatures to exact intent without passing wallet secrets',async()=>{
  const w=generateFastWallet(), network=randomBytes(32).toString('hex');
  const payment={to:generateFastWallet().address,amount:900};
  const action={type:'transfer',network,...payment};
  const tx=await approveTransfer04(w,network,2,payment,async review=>{
    assert(!('privateKey' in review));
    assert.deepEqual(Buffer.from(review.bytes),signingBytes(w.address,2,action,w.publicKey));
    assert(Object.isFrozen(review.payment));
    return signTx(w,2,action).signature;
  });
  assert(verifyTx(tx));
  for(const offset of [1,-1]){
    const bytes=Buffer.from(tx.signature,'base64');
    bytes[offset===1?1:bytes.length-1]^=1;
    await assert.rejects(approveTransfer04(w,network,2,payment,async()=>bytes.toString('base64')),/approval/);
  }
  await assert.rejects(approveTransfer04(w,network,3,payment,async()=>tx.signature),/approval/);
  await assert.rejects(approveTransfer04(w,network,2,{...payment,amount:1},async()=>tx.signature),/approval/);
  await assert.rejects(approveTransfer04(w,network,2,payment,async()=>{throw Error('Refused')}),/Refused/);
});
