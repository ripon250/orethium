import {fixtureValue} from '../tools/fixture.mjs';
import type {Action, LedgerState, Transaction} from '../backend/records.mjs';
type FixtureWallet = {address:string,publicKey:string,privateKey:string,algorithm?:number};
import test from 'node:test';
import assert from 'node:assert/strict';
import {applyBlock,applyBlockAsync,checkSupply,createDevGenesis,generateWallet,generateFastWallet,
  signTx,UNIT,DAY,quoteDetails} from './index.mjs';
import {checkCommerce, vestedAt} from './commerce.mjs';
import {tokenHolders,tokenActivity,tokenMarkets} from '../web/markets.js';
import {creatorFeeMilliPct} from '../web/tiers.js';
import {routeQuote} from '../sdk/connect.mjs';
import {integrationViews} from '../services/connect.mjs';

const [bank,payer,worker,third] = Array.from({length:4},generateFastWallet);
const committee = Array.from({length:4},()=>generateFastWallet().publicKey);
const fresh = () => createDevGenesis(bank.address,committee);
const sign = (s: LedgerState,w: FixtureWallet,a: Action) => signTx(w,(s.accounts[w.address]?.nonce ?? 0)+1,{network:s.network,...a});
const run = (s: LedgerState,txs: Array<Omit<Transaction,"signature"|"id">>,at=s.timestamp+1) => applyBlock(s,txs,s.height+1,at);
const send = (s: LedgerState,w: FixtureWallet,a: Action,at?:number) => run(s,[sign(s,w,a)],at);
const funded = () => send(fresh(),bank,{type:'transfer',to:payer.address,amount:1000*UNIT});
const stream = {type:'fundStream',amount:101,symbol:'OTH',to:worker.address,
  startsAt:100,cliffAt:150,endsAt:200,reference:'Work order 123'};
const milestone = {type:'fundMilestone',amount:101,stages:3,to:worker.address,
  expiresAt:200,reference:'Contract 91'};
const issue = (symbol: string,extra={}) => ({type:'createToken',symbol,supply:1000*UNIT,name:'Test '+symbol,...extra});
const trade = {type:'swapRoute',symbol:'RED',outputSymbol:'BLUE',amount:5*UNIT,
  minBridge:1,minOut:1,sellFeeCap:2000,buyFeeCap:950,expiresAt:200};
const pool = (symbol: string) => ({type:'createPool',symbol,oth:100*UNIT,token:500*UNIT});
const release = (id: string,stage: number) => ({type:'releaseMilestone',id,stage});
const claim = (id: string) => ({type:'claimStream',id});
const refund = (id: string) => ({type:'refundMilestone',id});

function chain() {
  const blocks:{timestamp:number,height:number,txs:object[]}[] = [];
  let state = fresh();
  return {
    get state() { return state; },
    blocks,
    submit(w: FixtureWallet,a: Action,t=state.timestamp+1) {
      const tx = sign(state,w,a);
      state = run(state,[tx],t);
      blocks.push({height:state.height,timestamp:t,txs:[tx]});
      return tx.id;
    },
  };
}

test('commerce stays absent on old blocks and requires hybrid signatures, authorization and a valid network', () => {
  const s = funded();
  assert.ok(!Object.hasOwn(s,'streams') && !Object.hasOwn(s,'milestones'));
  assert.deepEqual(checkCommerce(s),{oth:0,tokens:{}});
  const legacy = generateWallet();
  const fallback = createDevGenesis(bank.address);
  for (const a of [stream,milestone,trade,release('X',1),refund('X'),claim('X')]) {
    assert.throws(()=>send(fallback,legacy,a),/hybrid/i);
    assert.throws(()=>send(s,payer,{...a,network:'invalid'}),/network/);
    assert.throws(()=>send(s,payer,{...a,unknown:1}),/fields/);
    const modified = sign(s,payer,a);
    modified.action.to = third.address;
    assert.throws(()=>run(s,[modified]),/signature|mismatch/i);
  }
});

test('linear OTH streams lock once, honor cliff, and pay every last atom without early withdrawal', () => {
  const base = funded();
  const create = sign(base,payer,stream);
  const s = run(base,[create]), id = create.id;
  assert.equal(s.accounts[payer.address].spentToday,101);
  assert.equal(checkCommerce(s).oth,101);
  assert.throws(()=>send(s,payer,claim(id),150),/beneficiary/);
  assert.throws(()=>send(s,third,claim(id),200),/beneficiary/);
  assert.throws(()=>send(s,worker,claim(id),149),/newly vested/);
  assert.throws(()=>send(s,worker,claim('constructor'),200),/Unknown/);
  assert.throws(()=>send(s,worker,{...claim(id),to:payer.address},200),/fields/);
  const atCliff = send(s,worker,claim(id),150);
  assert.equal(atCliff.accounts[worker.address].balance,50);
  assert.throws(()=>send(atCliff,worker,claim(id),150),/newly vested/);
  const partial = send(atCliff,worker,claim(id),199);
  assert.equal(checkCommerce(partial).oth,2);
  const final = send(partial,worker,claim(id),200);
  assert.equal(final.accounts[worker.address].balance,101);
  assert.equal(checkCommerce(final).oth,0);
  assert.throws(()=>send(final,worker,claim(id),201),/newly vested/);
  const delayed = send(s,worker,claim(id),DAY*400);
  assert.equal(delayed.accounts[worker.address].balance,101);
  const tamper = structuredClone(atCliff);
  tamper.streams[id].claimed++;
  assert.throws(()=>checkSupply(tamper),/invariant/);
  const max = Number.MAX_SAFE_INTEGER;
  assert.equal(vestedAt({...stream,amount:max},199),Number(BigInt(max)*99n/100n));
});

test('funded token vesting is beneficiary locked, reconciles after burns and projects individual claims', () => {
  const c = chain();
  c.submit(payer,issue('RED'));
  const id = c.submit(payer,{...stream,symbol:'RED'});
  assert.equal(c.state.tokens.RED.balances[payer.address],1000*UNIT-101);
  const commerce:import('../backend/records.mjs').Held=checkCommerce(c.state);
  assert.equal(commerce.tokens.RED,101);
  assert.equal(checkCommerce(c.state).oth,0);
  c.submit(worker,claim(id),150);
  const held = tokenHolders(c.state,'RED').find(r=>r.address===worker.address);
  assert.equal(fixtureValue(held).locked,51);
  assert.equal(fixtureValue(held).liquid,50);
  assert.equal(fixtureValue(held).balance,101);
  c.submit(worker,{type:'burnToken',symbol:'RED',amount:50},151);
  c.submit(worker,claim(id),200);
  assert.equal(c.state.tokens.RED.balances[worker.address],51);
  assert.equal(c.state.tokens.RED.supply,1000*UNIT-50);
  const claims = tokenActivity(c.state,'RED',c.blocks).filter((e:{type:string,amount:number})=>e.type==='claimStream');
  assert.deepEqual(claims.map((e:{type:string,amount:number})=>e.amount),[51,50]);
  assert.equal(tokenMarkets(c.state,c.blocks)[0].locked,0);
  assert.ok(checkSupply(c.state));
});

test('funding enforces caps, bounded schedules, reference limits and whole-block rollback', async () => {
  const s = funded();
  const limited = send(s,payer,{type:'limit',amount:100});
  for (const a of [stream,milestone]) {
    assert.throws(()=>send(limited,payer,a),/Daily/);
    for (const change of [{amount:0},{amount:-1},{amount:1.5},{to:payer.address},{to:'unknown'},
      {reference:''},{reference:'<i>'},{reference:'a'.repeat(65)},{reference:'a\nb'}]) {
      assert.throws(()=>send(s,payer,{...a,...change}));
    }
  }
  for (const change of [{symbol:'MISS'},{startsAt:0},{startsAt:151},{endsAt:150,cliffAt:151},
    {cliffAt:99},{startsAt:200,cliffAt:200},{endsAt:365*DAY+3},{symbol:'constructor'}]) {
    assert.throws(()=>send(s,payer,{...stream,...change}));
  }
  for (const change of [{stages:25},{stages:0},{stages:1.5},{amount:2},{expiresAt:2},{expiresAt:DAY*365+3}]) {
    assert.throws(()=>send(s,payer,{...milestone,...change}));
  }
  const before = structuredClone(s);
  const create = sign(s,payer,stream);
  const batch = [create,sign(s,third,claim(create.id))];
  await assert.rejects(applyBlockAsync(s,batch,s.height+1,2),/beneficiary/);
  assert.deepEqual(s,before);
});

test('stage approval fixes the amount and recipient, restricts ordering, refunds the remainder on expiry', () => {
  const base = funded(), tx = sign(base,payer,milestone), id = tx.id;
  const s = run(base,[tx]);
  assert.throws(()=>send(s,worker,release(id,1)),/funder/);
  assert.throws(()=>send(s,payer,release(id,2)),/order/);
  const partial = send(s,payer,release(id,1));
  assert.equal(partial.accounts[worker.address].balance,33);
  assert.equal(checkCommerce(partial).oth,68);
  assert.throws(()=>send(partial,payer,release(id,1)),/order/);
  assert.throws(()=>send(partial,payer,release(id,2),200),/deadline/);
  assert.throws(()=>send(partial,payer,refund(id),199),/expiry/);
  assert.throws(()=>send(partial,worker,refund(id),200),/funder/);
  const returned = send(partial,payer,refund(id),200);
  assert.equal(returned.accounts[payer.address].balance,1000*UNIT-33);
  assert.equal(returned.accounts[payer.address].spentToday,101);
  assert.equal(checkCommerce(returned).oth,0);
  assert.throws(()=>send(returned,payer,refund(id)),/settled/);
  const complete = send(send(partial,payer,release(id,2)),payer,release(id,3));
  assert.equal(complete.accounts[worker.address].balance,101);
  assert.deepEqual(complete.milestones[id].releases.map((x:{amount:number})=>x.amount),[33,34,34]);
  assert.throws(()=>send(complete,payer,refund(id),200),/settled/);
  const corrupt = structuredClone(complete);
  corrupt.milestones[id].releases[0].amount++;
  assert.throws(()=>checkSupply(corrupt),/invariant/);
});

function market() {
  const c = chain();
  c.submit(bank,{type:'transfer',to:payer.address,amount:1000*UNIT});
  c.submit(payer,issue('RED',{creatorFeeBps:200,feePolicy:{mode:'charity',charity:bank.address}}));
  c.submit(payer,issue('BLUE',{tiered:true,feePolicy:{mode:'holders'}}));
  for (const key of ['RED','BLUE']) c.submit(payer,pool(key));
  c.submit(payer,{type:'sendToken',symbol:'RED',amount:20*UNIT,to:worker.address});
  return c;
}

test('two-market route matches both sequential swap legs and attributes both fees in Explorer', async () => {
  const c = market(), base = c.state;
  const sell = quoteDetails(base.pools.RED,'sell',trade.amount);
  const buy = quoteDetails(base.pools.BLUE,'buy',sell.out);
  const input = {...trade,minBridge:sell.out,minOut:buy.out};
  const tx = sign(base,worker,input);
  const h = base.height+1, time = base.timestamp+1;
  const res = await applyBlockAsync(base,[tx],h,time);
  const id = c.submit(worker,input);
  // Signatures may be randomized, so use the same exact packet when comparing execution paths.
  assert.deepEqual(res,run(base,[tx]));
  assert.equal(res.accounts[worker.address].balance,0);
  assert.equal(res.accounts[worker.address].spentToday,sell.out);
  assert.equal(res.tokens.BLUE.balances[worker.address],buy.out);
  assert.equal(res.tokens.RED.feePaid[bank.address],sell.creatorFee);
  assert.equal(res.tokens.BLUE.feeVault,buy.creatorFee);
  const sold = send(base,worker,{type:'swap',side:'sell',symbol:'RED',amount:trade.amount,expiresAt:200,minOut:1});
  const bought = send(sold,worker,{type:'swap',side:'buy',symbol:'BLUE',amount:sell.out,expiresAt:200,
    minOut:1,maxCreatorFeeMilliPct:950});
  assert.deepEqual(res.pools,bought.pools);
  assert.ok(checkSupply(res));
  for (const [key,leg] of /** @type {const} */ ([['RED',sell],['BLUE',buy]]) as const) {
    const activity = tokenActivity(c.state,key,c.blocks)[0];
    assert.equal(activity.id,id);
    assert.deepEqual(activity.route,['RED','OTH','BLUE']);
    assert.equal(activity.creatorFee,leg.creatorFee);
    assert.equal(activity.priceOth,res.pools[key].oth/res.pools[key].token);
    assert.equal(tokenMarkets(c.state,c.blocks).find(t=>t.symbol===key).swaps,1);
  }
});

test('both creator caps, price floors, OTH debit policy and expiry are enforced before any settlement', () => {
  const base = market().state;
  const original = structuredClone(base);
  const sell = quoteDetails(base.pools.RED,'sell',trade.amount);
  const buy = quoteDetails(base.pools.BLUE,'buy',sell.out);
  for (const change of [{amount:0},{amount:25*UNIT},{minOut:0},{minBridge:0},
    {minBridge:sell.out+1},{minOut:buy.out+1},{sellFeeCap:1999},{buyFeeCap:creatorFeeMilliPct(base.pools.BLUE)-1},
    {symbol:'RED',outputSymbol:'RED'},{outputSymbol:'MISSING'},{expiresAt:1},{expiresAt:3_600_100}]) {
    assert.throws(()=>send(base,worker,{...trade,...change}));
  }
  const limited = send(base,worker,{type:'limit',amount:sell.out-1});
  assert.throws(()=>send(limited,worker,trade),/Daily/);
  assert.deepEqual(base,original);
});

test('route HTTP and RPC quotes bind network, symbols, both rounded minimums and both fee caps',async()=>{
  const state=market().state;
  const api=integrationViews({publicKeys:()=>committee,block:()=>({hash:'f'.repeat(64)}),
    genesis:()=>state,height:()=>state.height,tipHash:()=>'e'.repeat(64),state:()=>state});
  const params={symbol:'RED',outputSymbol:'BLUE',amount:2*UNIT,slippageBps:25,ttlSeconds:120};
  const http=api.read(new URL('http://127.0.0.1/api/route/RED?outputSymbol=BLUE&amount=2000000&slippageBps=25&ttlSeconds=120'));
  const options={network:state.network,...params};
  const client={rpc:api.query};
  const q=await routeQuote(client,options);
  assert.equal(http.out,q.out);
  assert.equal(http.bridge,q.bridge);
  assert.equal(q.action.minOut,Math.ceil(q.out*9975/10000));
  assert.equal(q.action.minBridge,Math.ceil(q.bridge*9975/10000));
  const accepted=send(state,worker,q.action,Date.now());
  assert.equal(accepted.tokens.BLUE.balances[worker.address],q.out);
  for (const change of [{outputSymbol:'RED'},{symbol:'OTH'},{slippageBps:1001},{amount:-1},{ttlSeconds:301}]) {
    assert.throws(()=>api.query('oth_route',{...params,...change}));
    await assert.rejects(routeQuote(client,{...options,...change}));
  }
  assert.throws(()=>api.read(new URL('http://127.0.0.1/api/route/RED?outputSymbol=BLUE&amount=1&amount=2&slippageBps=25')));
  for(const change of [{network:'b'.repeat(64)},{symbol:'BLUE'},{type:'transfer'},{minOut:1},{buyFeeCap:9999},{extra:true}]) {
    const wrong={rpc:async()=>({...q,action:{...q.action,...change}})};
    await assert.rejects(routeQuote(wrong,options),/Unmatched/);
  }
  await assert.rejects(routeQuote({rpc:async()=>({...q,sellCreatorFee:q.sellCreatorFee+1})},options),/fee/);
  await assert.rejects(routeQuote({rpc:async()=>({...q,buyCreatorFee:q.buyCreatorFee+1})},options),/fee/);
});
