import {fixtureValue} from '../tools/fixture.mjs';
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempDisposableSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {randomBytes} from 'node:crypto';
import {miningRelay} from '../services/mining-relay.mjs';
import {PREMINE,MINING_REWARD} from '../ledger/emission.mjs';
import {start} from '../server.mjs';
import {Orethium} from '../sdk/index.mjs';

// Reuse the public sample from miners/proof.test.mjs. No hashing loop,
// private material, signed claims, or existing user data are needed here.
const from = 'OTHWwI4cOsWgJp7KsWr5PxUyIfYo4JyX64sUnYhFuErC7fKy7WuAuNqHsRbLg';
const sample = {format:'OTH-WORK-1',network:'1'.repeat(64),from,nonce:1,epoch:0};
const proof = {nonce:1,epoch:0,solution:173415};
const open = Object.freeze({op:'open',from});
const poll = (id: string|undefined) => ({op:'poll',id,claims:0,earned:0});

function fixture(t: import('node:test').TestContext) {
  const startedAt = 1_000_000;
  const state = {timestamp:startedAt,network:sample.network,issued:PREMINE,
    economy:{startedAt,epoch:0,mined:0},difficulty:{bits:18}};
  let clock = startedAt, tip = 0, nonce = 0;
  const relay = miningRelay({
    tipHash:()=>String(tip),state:()=>structuredClone(state),
    account:(address: string)=>{assert.equal(address,from);return {nonce}},
  },undefined,()=>clock);
  t.after(relay.close);
  return {
    ...relay,state,
    advance:(ms: number)=>{ clock+=ms; return clock; },
    block:(next=nonce)=>{tip++;nonce=next}
  };
}

test('worker and wallet capabilities are separate, rechecked and scoped to one pairing',t=>{
  const {session,worker,state,block} = fixture(t);
  const {id,token} = session(open);
  const second = session(open);
  assert(id&&token);
  assert.match(id,/^[a-f0-9]{64}$/);
  assert.match(token,/^[a-f0-9]{64}$/);
  assert.equal(new Set([id,token,second.id,second.token]).size,4);
  assert.throws(()=>worker({token:id}),{status:403});
  assert.throws(()=>session(poll(token)),{status:403});
  assert.throws(()=>session({...open,from:'bad'}),{status:400});
  assert.throws(()=>session({...poll(id),claims:0.5}),{status:400});
  assert.throws(()=>session({...poll(id),earned:-1}),{status:400});
  assert.throws(()=>session({...poll(id),earned:Number.MAX_SAFE_INTEGER}),{status:400});
  assert.deepEqual(worker({token}),{job:sample,claims:0,earned:0});
  for (const patch of [{solution:173414},{solution:-0},{solution:2**32},{solution:'173415'},
    {solution:null},{epoch:-0},{nonce:0},{networkBits:18},{from},{network:sample.network},{earned:1}])
    assert.throws(()=>worker({token,...proof,...patch}),{status:400});
  assert.deepEqual(session(poll(id)),{job:sample,solution:null});
  for (let i=0;i<2;i++) assert.deepEqual(worker({token,...proof}),{job:null,claims:0,earned:0});
  assert.equal(worker({token}).job,null);
  assert.throws(()=>worker({token,...proof,solution:0}),{status:409});
  block();
  assert.deepEqual(session(poll(id)),{job:sample,solution:proof.solution});
  assert.deepEqual(session(poll(second.id)),{job:sample,solution:null});
  state.difficulty.bits=19;
  block();
  assert.deepEqual(session(poll(id)),{job:{...sample,networkBits:19},solution:null});
  assert.throws(()=>worker({token,...proof}),{status:409});
  assert.equal(fixtureValue(worker({token}).job).networkBits,19);
  assert.throws(()=>worker({token,...proof}),{status:400});
  state.economy.epoch++;
  block();
  assert.throws(()=>worker({token,...proof}),{status:409});
  assert.equal(fixtureValue(worker({token}).job).epoch,1);
  assert.deepEqual(session({op:'close',id}),{closed:true});
  assert.throws(()=>worker({token}),{status:403});
  assert.equal(fixtureValue(worker({token:second.token}).job).epoch,1);
});

test('a claimed slot pauses work and a clock-only release resumes with the new nonce',t=>{
  const {session,worker,state,block,advance} = fixture(t);
  const {id,token} = session(open);
  worker({token,...proof});
  assert.equal(MINING_REWARD,3_802_570_652);
  state.economy.mined=MINING_REWARD;
  state.issued+=MINING_REWARD;
  block(1);
  const totals={claims:1,earned:MINING_REWARD};
  const slotMs=599_590; // Jan 1970 to Jan 1972 spans 730 days.
  const nextUnlockAt=state.timestamp+slotMs;
  for (let elapsed=0;elapsed<slotMs-1;elapsed+=30_000) {
    assert.deepEqual(session({...poll(id),...totals}),{job:null,solution:null,nextUnlockAt});
    assert.deepEqual(worker({token}),{job:null,...totals,nextUnlockAt});
    assert.throws(()=>worker({token,...proof}),{status:409});
    advance(Math.min(30_000,slotMs-1-elapsed));
  }
  assert.equal(worker({token}).job,null);
  advance(1);
  assert.deepEqual(worker({token}),{job:{...sample,nonce:2},...totals});
  assert.throws(()=>worker({token,...proof}),{status:409});
  const resumed=session({...poll(id),...totals});
  assert('solution' in resumed);
  assert.equal(resumed.solution,null);
});

test('session capacity recovers after expiry and worker activity cannot keep a wallet alive',t=>{
  const {session,worker,advance} = fixture(t);
  const {id,token} = session(open);
  for (let i=1;i<32;i++)session(open);
  assert.throws(()=>session(open),{status:429});
  advance(59_999);
  assert.equal(fixtureValue(worker({token}).job).from,from);
  advance(1);
  assert.throws(()=>worker({token}),{status:403});
  assert.throws(()=>session(poll(id)),{status:403});
  assert.notEqual(session(open).token,token);
});

test('disposable four-validator node confines credential-free CORS to the worker POST and keeps the ledger unchanged',async()=>{
  using dir=mkdtempDisposableSync(join(tmpdir(),'oth-relay-'));
  const app=await start({dir:dir.path,port:0,password:randomBytes(32).toString('hex'),hybridValidators:4});
  try {
    const client=new Orethium(app.url);
    const request=(path: string,data:unknown,headers={})=>fetch(app.url+'/api/'+path,{method:'POST',redirect:'error',
      headers:{'Content-Type':'application/json',...headers},body:JSON.stringify(data)});
    const send=(data:unknown,headers?:Record<string,string>)=>request('mining/worker',data,headers);
    const preflight=(origin: string,path='mining/worker',allowed='content-type')=>fetch(app.url+'/api/'+path,{
      method:'OPTIONS',headers:{origin,'access-control-request-method':'POST',
        'access-control-request-headers':allowed,'access-control-request-private-network':'true'}});
    const before=await client.request('status');
    const {paths}=await client.request('openapi.json');
    assert.deepEqual(fixtureValue(paths['/api/mining/worker'].post).security,[]);
    assert.deepEqual(fixtureValue(paths['/api/mining/session'].post).security,[{NodeSession:[]}]);
    const local={'x-oth-local':(await client.request('session')).token};
    assert.equal((await request('mining/session',open)).status,403);
    assert.equal((await request('mining/session',open,{...local,origin:'null'})).status,403);
    assert.equal((await request('mining/session',{...open,from:before.treasury},local)).status,400);
    const {id,token}=await client.request('mining/session',open);
    const expected={...sample,network:before.network};
    assert.deepEqual(await client.request('mining/session',poll(id)),{job:expected,solution:null});
    for (const origin of ['null','https://appassets.androidplatform.net']) {
      const options=await preflight(origin);
      assert.equal(options.status,204);
      assert.equal(options.headers.get('access-control-allow-origin'),origin);
      assert.equal(options.headers.get('access-control-allow-private-network'),'true');
      assert.equal(options.headers.get('access-control-allow-credentials'),null);
      const result=await send({token},{origin,'sec-fetch-site':'cross-site'});
      assert.equal(result.status,200);
      assert.equal(result.headers.get('access-control-allow-origin'),origin);
      assert.equal(result.headers.get('cache-control'),'no-store');
      assert.deepEqual(await result.json(),{job:expected,claims:0,earned:0});
    }
    assert.deepEqual(await (await send({token})).json(),{job:expected,claims:0,earned:0});
    for (const headers of [{origin:'https://example.invalid'},local,{cookie:'x=1'},{authorization:'Bearer dummy'}]) {
      const result=await send({token},Object.fromEntries(Object.entries(headers)));
      assert.equal(result.status,403);
      assert.equal(result.headers.get('access-control-allow-origin'),null);
    }
    for (const path of ['mining/session','submit','rpc','mining/worker?x=1']) {
      const result=await preflight('null',path);
      assert.equal(result.status,403);
      assert.equal(result.headers.get('access-control-allow-origin'),null);
    }
    assert.equal((await preflight('null','mining/worker','content-type, x-oth-local')).status,403);
    assert.equal((await send({token},{'content-type':'text/plain'})).status,400);
    assert.equal((await send({token,padding:'a'.repeat(4096)})).status,400);
    assert.equal((await send({token,...proof,nonce:2})).status,409);
    assert.deepEqual(await client.request('mining/session',{op:'close',id}),{closed:true});
    const expired=await send({token},{origin:'null'});
    assert.equal(expired.status,403);
    assert.equal(expired.headers.get('access-control-allow-origin'),'null');
    assert.equal((await expired.text()).includes(token),false);
    const after=await client.request('status');
    assert.equal(after.tip,before.tip);
    assert.equal(after.issued,before.issued);
  } finally {await app.close()}
});
