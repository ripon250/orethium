import type {Action, LedgerState} from '../backend/records.mjs';
type FixtureWallet = {address:string,publicKey:string,privateKey:string,algorithm?:number};
import test from 'node:test';
import assert from 'node:assert/strict';
import {generateFastWallet,createDevGenesis,checkSupply,applyBlock,signTx,UNIT,DAY} from './index.mjs';
import {finishTarget} from './council11.mjs';
import {validProof} from './mining.mjs';
import {positionQuote} from './markets11.mjs';
import {liquidityQuote} from '../web/desk11.js';
import {displayAmount,previewUnits} from '../web/routing.js';
import {csvCell,explorerView} from '../web/explorer.js';

const [bank,buyer,seller]=Array.from({length:3},generateFastWallet);
const fresh=()=>createDevGenesis(bank.address,Array.from({length:4},()=>generateFastWallet().publicKey));
const block=(s: LedgerState,txs:object[]=[],time=s.timestamp+1)=>applyBlock(s,txs,s.height+1,time);
function send(s: LedgerState,w: FixtureWallet,a: Action,time?:number){
  return block(s,[signTx(w,(s.accounts[w.address]?.nonce??0)+1,{network:s.network,...a})],time);
}
function funded(){
  let s=send(fresh(),bank,{type:'transfer',to:buyer.address,amount:100*UNIT});
  s=send(s,bank,{type:'transfer',to:seller.address,amount:100*UNIT});
  s=send(s,seller,{type:'createToken',symbol:'ORE',name:'Ore',supply:200*UNIT,creatorFeeBps:100,feePolicy:{mode:'charity',charity:bank.address}});
  return send(s,seller,{type:'createPool',symbol:'ORE',oth:10*UNIT,token:20*UNIT});
}
const base={symbol:'ORE',oth:5*UNIT,token:10*UNIT,expiresAt:500,maxCreatorFeeMilliPct:1000};
test('market amounts round-trip up to the last safe micro-unit, including grouped fees',()=>{
  for(const n of [1,100,999999,1e15,Number.MAX_SAFE_INTEGER-1,Number.MAX_SAFE_INTEGER]){
    const label=displayAmount(n);
    assert.equal(previewUnits(label.replaceAll(',','')),n);
    assert.equal(displayAmount(-n),'-'+label);
    assert.equal(displayAmount(BigInt(n)),label);
  }
  assert.equal(displayAmount('9007199254740991001'),'9,007,199,254,740.991001');
  assert.equal(displayAmount(undefined),'0');
  assert.equal(displayAmount(1.75),'0.000002');
  assert.equal(previewUnits('9007199254.740992'),undefined);
  assert.equal(previewUnits('1.2345678'),undefined);
});
test('explorer CSV protects formulas after whitespace and C0 controls without altering other fields',()=>{
  for(let code=0;code<=0xffff;code++){
    const ch=String.fromCharCode(code),quoted=ch==='"'?'""':ch;
    const immediate='\t\r\n=+-@'.includes(ch);
    assert.equal(csvCell(ch+'text'),'"'+(immediate?"'":'')+quoted+'text"');
    const guard=immediate||code<32||!ch.trim();
    assert.equal(csvCell(ch+'=1'),'"'+(guard?"'":'')+quoted+'=1"');
  }
  for(const marker of '=+-@'){
    const field=' \u0000\ufeff\u001f\t\u00a0'+marker+'1';
    assert.equal(csvCell(field),'"'+"'"+field+'"');
  }
  assert.equal(csvCell(' \tplain,"text"'),'" \tplain,""text"""');
  assert.equal(csvCell(null),'""');
});
test('explorer identifies delegated recipients and orders payments by actual settlement',t=>{
  const sender=bank.address,to=buyer.address;
  const grant='A'.repeat(64);
  const transfer={type:'transfer',to,amount:UNIT};
  const tx=(height: number,action:object,extra={})=>({from:sender,height,id:String(height).repeat(64),action,...extra});
  const plan={paymentStatus:'settled',settlementHeight:3};
  const txs=[
    tx(1,{...transfer,part:0,parts:2},plan),
    tx(2,transfer),
    tx(3,{...transfer,to:seller.address,part:1,parts:2},plan),
    tx(4,{type:'spend',amount:2*UNIT,id:grant},{from:seller.address}),
  ];
  const state={tokens:{},accounts:{},blocks:[],grants:{[grant]:{owner:sender,to}}};
  const render=()=>explorerView({state,transactions:()=>txs.slice().reverse(),esc:String,money:displayAmount,
    kv:(label: string,value: string)=>label+' '+value,copied:String,cut:String,pretty:String,num:String});
  const location=Object.getOwnPropertyDescriptor(globalThis,'location');
  t.after(()=>{if(location)Object.defineProperty(globalThis,'location',location);else Reflect.deleteProperty(globalThis,'location')});
  Object.defineProperty(globalThis,'location',{configurable:true,value:new URL('http://localhost/explorer/account/'+to)});
  assert.ok(render().includes('First incoming payment <a class="ex-link" href="/explorer/tx/'+txs[1].id+'"'));
  assert.ok(render().includes('+2 OTH'));
  txs.splice(1,1);
  assert.ok(render().includes('First incoming payment <a class="ex-link" href="/explorer/tx/'+txs[0].id+'"'));
});
for(const side of ['buy','sell'])test(side+' limit order escrows exact units, enforces signed bounds and creator payout',()=>{
  const [maker,taker]=side==='buy'?[buyer,seller]:[seller,buyer];
  const before=funded();
  const s=send(before,maker,{type:'placeOrder',...base,side});
  const [id]=Object.keys(s.limitOrders);
  const fill={...base,type:'fillOrder',side,id};
  const cancel={type:'cancelOrder',id};
  assert.throws(()=>send(s,maker,fill),/self-trade/);
  assert.throws(()=>send(s,taker,{...fill,oth:1}),/changed/);
  assert.throws(()=>send(s,taker,{...fill,maxCreatorFeeMilliPct:999}),/fee/);
  assert.throws(()=>send(s,taker,fill,500),/expired/);
  assert.throws(()=>send(s,taker,cancel),/maker/);
  for(const r of [send(s,maker,cancel),send(s,taker,cancel,500)]){
    assert.deepEqual(r.tokens.ORE.balances,before.tokens.ORE.balances);
    assert.equal(r.accounts[buyer.address].balance,before.accounts[buyer.address].balance);
  }
  const result=send(s,taker,fill);
  assert.equal(result.tokens.ORE.balances[buyer.address],base.token);
  assert.equal(result.accounts[bank.address].balance-before.accounts[bank.address].balance,50000);
  assert.equal(result.accounts[buyer.address].balance,95*UNIT);
  assert.deepEqual(result.limitOrders,{});
  assert.throws(()=>send(result,taker,fill),/closed/);
  const copy=structuredClone(s);copy.limitOrders[id][side==='buy'?'oth':'token']++;
  assert.throws(()=>checkSupply(copy),/supply/);
});
test('liquidity preserves original reserve, checks limits and prevents over-withdrawal',()=>{
  const s=funded(),op={type:'addLiquidity',symbol:'ORE',shares:100000,expiresAt:500,oth:UNIT,token:2*UNIT};
  assert.deepEqual(positionQuote(s.pools.ORE,op.shares,true),{oth:UNIT,token:2*UNIT});
  assert.throws(()=>send(s,seller,{...op,oth:1}),/deposit/);
  const t=send(s,seller,op);
  assert.deepEqual(liquidityQuote(s.pools.ORE,op.shares,true,seller.address),positionQuote(s.pools.ORE,op.shares,true));
  assert.deepEqual(liquidityQuote(t.pools.ORE,op.shares,false,seller.address),positionQuote(t.pools.ORE,op.shares,false));
  assert.throws(()=>liquidityQuote(t.pools.ORE,op.shares+1,false,seller.address),/unlocked/);
  assert.throws(()=>liquidityQuote(t.pools.ORE,1,false,buyer.address),/unlocked/);
  assert.throws(()=>liquidityQuote(t.pools.ORE,1e14,true,seller.address),/position size/);
  assert.throws(()=>liquidityQuote(t.pools.ORE,Number.MAX_SAFE_INTEGER,true,seller.address),/unit limit/);
  const close={...op,type:'removeLiquidity'};
  assert.throws(()=>send(t,buyer,close),/unlocked/);
  assert.throws(()=>send(t,seller,{...close,shares:100001}),/unlocked/);
  assert.throws(()=>send(t,seller,{...close,token:3*UNIT}),/minimum/);
  const r=send(t,seller,close);
  assert.equal(r.pools.ORE.oth,s.pools.ORE.oth);
  assert.equal(r.pools.ORE.token,s.pools.ORE.token);
  r.pools.ORE.positions.total++;
  assert.throws(()=>checkSupply(r),/Liquidity invariant/);
});
function delegated(){
  let s=send(funded(),buyer,{type:'stake',validator:1,amount:UNIT});
  while(s.height<10)s=block(s);
  return s;
}
for(const yes of [true,false])test('prefunded grant '+(yes?'releases':'refunds')+' once after review',()=>{
  const s=delegated(),grant={type:'fundProposal',amount:UNIT,to:seller.address,title:'Demo award',summary:'Fund development'};
  let t=send(s,buyer,grant);
  const [id]=Object.keys(t.changes);
  t=send(t,buyer,{type:'voteChange',id,yes});
  const execute={type:'executeChange',id};
  assert.throws(()=>send(t,seller,execute),/review/);
  const r=send(t,seller,execute,t.timestamp+9*DAY);
  const beneficiary=(yes?seller:buyer).address;
  assert.equal(r.accounts[beneficiary].balance-t.accounts[beneficiary].balance,UNIT);
  assert.throws(()=>send(r,seller,execute),/executed/);
  assert(checkSupply(r));
});
test('approved target activation is epoch-bound, bounded and checked deterministically',()=>{
  let s=send(delegated(),seller,{type:'proposeTarget',title:'Adaptive retarget',summary:'Test new schedule'});
  const [id]=Object.keys(s.changes);
  s=send(s,buyer,{type:'voteChange',id,yes:true});
  s=send(s,seller,{type:'executeChange',id},s.timestamp+9*DAY);
  while(s.height<20)s=block(s);
  assert.equal(s.difficulty.bits,18);
  for(let i=0;i<9;i++){s.height+=10;s.economy.epoch++;s.difficulty.claims=5;finishTarget(s);s.timestamp+=1000}
  assert.equal(s.difficulty.bits,22);
  for(let i=0;i<9;i++){s.height+=10;s.economy.epoch++;s.timestamp+=30000;finishTarget(s)}
  assert.equal(s.difficulty.bits,18);
  for(const bits of [17,23,NaN,19.1])assert.equal(validProof('0'.repeat(64),0,bits),false);
})
