import assert from 'node:assert/strict';
import { randomBytes, randomInt } from 'node:crypto';
import { mkdtempDisposableSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { generateFastWallet } from '../ledger/index.mjs';
import { startNative, fundOnce } from './devnet.mts';
import { verifyRuntime } from '../network/runtime.mts';
const temp=mkdtempDisposableSync(join(tmpdir(),'oth-native-check-'));
const home=join(temp.path,'local'), base=randomInt(28000,40000), password=randomBytes(40).toString('hex');
const address=generateFastWallet().address;
process.env.OTH_SEATS='4';
process.env.OTH_PEER_PORT=String(base);
assert.throws(()=>verifyRuntime('0'.repeat(64)),/mismatch/);
const call=async (seat: number,method: string,params=[],denied=false)=>{
  const response=await fetch('http://127.0.0.1:'+(base+10+seat)+'/rpc',{
    method:'POST',body:JSON.stringify({jsonrpc:'2.0',id:1,method,params}),
    headers:{'content-type':'application/json'},signal:AbortSignal.timeout(8000)});
  const reply=await response.json();
  assert.equal(Boolean(reply.error),denied,method);
  return reply.result;
};
let app;
try {
  app=await startNative({home,base,password});
  const fingerprint=app.enrollment.commitment;
  const {id,head}=fundOnce(home,address,'1',password);
  assert.equal(head.height,1);
  assert.throws(()=>fundOnce(home,address,'1',password),/not confirmed/);
  for (let i=0;i<4;i++) {
    const result=await call(i,'oth_getTransaction',[id]);
    assert.equal(result.receipt.transaction.id,id);
    assert.equal(result.receipt.transaction.from,app.enrollment.treasury);
    assert.equal(result.receipt.block,head.tip);
    assert.deepEqual((await call(i,'oth_getTransaction',[id,1])).receipt,result.receipt);
    assert.equal((await call(i,'oth_getActivity',[address,1])).transactions[0].id,id);
    assert.equal((await call(i,'oth_portfolio',[address,'',4])).account.balance,1000000000);
    assert.deepEqual((await call(i,'oth_listTokens',['',4])).tokens.rows,[]);
    assert.equal((await call(i,'oth_getValidators')).suite,4);
    assert.equal((await call(i,'oth_getTransaction',['0'.repeat(64)])).status,'outsideRecentIndex');
    await call(i,'oth_listTokens',['',101],true);
    await call(i,'oth_getTransaction',['xyz'],true);
  }
  await app.close();
  await assert.rejects(startNative({home,base,password:password+'wrong'}));
  await assert.rejects(startNative({home,base:base+1,password}));
  const record=join(home,'enrollment.oth');
  const original=readFileSync(record);
  writeFileSync(record,original.subarray(0,30));
  await assert.rejects(startNative({home,base,password}));
  writeFileSync(record,original);
  app=await startNative({home,base,password});
  assert.equal(app.enrollment.commitment,fingerprint);
  assert.equal((await call(0,'oth_getTransaction',[id])).receipt.block,head.tip);
  console.log(JSON.stringify({verified:true,seats:4,tip:head.tip,height:1,duplicateRejected:true,
    account:address,amount:1000000000,restoredIndex:true,corruptEnrollmentRejected:true}));
} finally {
  await app?.close();
  temp.remove();
}

// Exercise the opt-in relay after the original restoration test.
await import('./gateway-check.mts');
