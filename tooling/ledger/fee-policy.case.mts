type PayoutSnapshot = {
  feePaid:Record<string,number>,feeVault:number,lastPayout:{total:number},
  feePolicy:{shares:{address:string}[]},lastFee:{feeMilliPct:number}
};
import type {Action, LedgerState} from '../backend/records.mjs';
type FixtureWallet = {address:string,publicKey:string,privateKey:string,algorithm?:number};
import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempDisposableSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {applyBlock, applyBlockAsync, checkSupply, createDevGenesis, generateFastWallet, generateWallet,
  quoteDetails, signTx, UNIT, verifyTx, PREMINE} from './index.mjs';
import {creatorFeeMilliPct, CREATOR_TIERS} from '../web/tiers.js';
import {openTransferExecutor} from './parallel.mjs';
import {openVault} from '../services/vault.mjs';
import {randomBytes} from 'node:crypto';
import {openMesh} from '../network/mesh.mjs';

const [bank,creator,buyer,alice,bob,charity] = Array.from({length:6},generateWallet);
const base = () => createDevGenesis(bank.address);
const symbol = 'LOTUS';
const issue = {type:'createToken',symbol,supply:1000*UNIT,name:'Lotus'};
const pool = {type:'createPool',symbol,oth:200*UNIT,token:500*UNIT};
const swap = (amount: number,side = 'buy') => ({type:'swap',symbol,amount,side,minOut:1,expiresAt:4_500_000_000_000});
const move = (to: FixtureWallet,amount: number) => ({type:'sendToken',symbol,to:to.address,amount});
const transfer = (to: FixtureWallet,amount: number) => ({type:'transfer',to:to.address,amount});
const split = (...shares:({address:string,bps:number}&Record<string,unknown>)[]) => ({mode:'split',shares});
const recipient = (who:{address:string},bps: number) => ({address:who.address,bps});
const signed = (s: LedgerState,w: FixtureWallet,action: Action) => signTx(w,(s.accounts[w.address]?.nonce ?? 0)+1,{network:s.network,...action});
const apply = (s: LedgerState,...txs:import('../backend/records.mjs').Transaction[]) => applyBlock(s,txs,s.height+1,s.timestamp+1);
const send = (s: LedgerState,w: FixtureWallet,action: Action) => apply(s,signed(s,w,action));
const balance = (s: LedgerState,w: FixtureWallet) => s.accounts[w.address]?.balance ?? 0;
const advance = (s: LedgerState,h: number) => {
  while(s.height<h) s=apply(s);
  return s;
};
/** @param {{tiered?:boolean,creatorFeeBps?:number}} [options] */
function open(policy:object,options:{tiered?:boolean,creatorFeeBps?:number}={creatorFeeBps:100}) {
  let state = send(base(),bank,transfer(creator,500*UNIT));
  state = send(state,bank,transfer(buyer,500*UNIT));
  state = send(state,creator,{...issue,...options,feePolicy:policy});
  return send(state,creator,pool);
}

test('fee destinations, exact split total and custom or tiered choices are checked before issue', () => {
  const a=recipient(alice,5000), b=recipient(bob,5000);
  for (const policy of [null,{},'charity',{mode:'unknown'},{mode:'creator',shares:[]},
    {mode:'charity'},{mode:'charity',charity:'invalid'},{mode:'charity',charity:creator.address},
    {mode:'charity',charity:charity.address,name:'\n'}, {mode:'charity',charity:charity.address,name:'a'.repeat(65)},
    {mode:'charity',charity:charity.address,name:'<b>'},{mode:'holders',charity:charity.address},
    split(a,a),split(a),split({...a,bps:0},{...b,bps:10000}),split({...a,bps:4999},b),split({...a,bps:5001},b),
    split({...a,address:'OTH'},b),split({...a,extra:true},b),split(...Array(9).fill(a))]) {
    assert.throws(()=>send(base(),creator,{...issue,feePolicy:policy}));
  }
  for (const input of [{tiered:true,creatorFeeBps:1},{tiered:1},{tiered:null}]) {
    assert.throws(()=>send(base(),creator,{...issue,...input}),/tiered/);
  }
  const s=base();
  const shares=Array.from({length:8},()=>recipient(generateWallet(),1250));
  const tx=signed(s,creator,{...issue,tiered:true,feePolicy:split(...shares)});
  const after=apply(s,tx);
  const splitPolicy=tx.action.feePolicy;
  assert(splitPolicy && typeof splitPolicy==='object' && 'shares' in splitPolicy && Array.isArray(splitPolicy.shares));
  splitPolicy.shares[0].address=buyer.address;
  assert.equal(verifyTx(tx),false);
  assert.deepEqual(after.tokens.LOTUS.feePolicy.shares,shares);
  assert.equal(after.issued,PREMINE);
  assert.throws(()=>signed(s,creator,{...transfer(alice,1),feePolicy:split(a,b)}), /deeply/);
});

test('charity receives exact buy and sell fees while direct transfers stay free', () => {
  const state=open({mode:'charity',charity:charity.address,name:'Local example'});
  const bought=send(state,buyer,swap(7*UNIT));
  assert.equal(balance(bought,charity),70_000);
  assert.equal(balance(bought,creator),balance(state,creator));
  const amount=bought.tokens.LOTUS.balances[buyer.address];
  const sell=quoteDetails(bought.pools.LOTUS,'sell',amount);
  const sold=send(bought,buyer,swap(amount,'sell'));
  assert.equal(balance(sold,buyer)-balance(bought,buyer),sell.out);
  assert.equal(balance(sold,charity),70_000+Math.floor(sell.poolOut/100));
  const moved=send(send(sold,creator,move(bob,UNIT)),buyer,transfer(bob,UNIT));
  assert.equal(balance(moved,bob),UNIT);
  assert.equal(moved.tokens.LOTUS.balances[bob.address],UNIT);
  assert.equal(balance(moved,charity),balance(sold,charity));
  assert.equal(moved.tokens.LOTUS.creatorFees,balance(sold,charity));
  assert.deepEqual(moved.tokens.LOTUS.feePaid,{[charity.address]:balance(sold,charity)});
  assert.equal(moved.tokens.LOTUS.feeVault,0);
  assert.ok(checkSupply(moved));
});

test('all split fees route deterministically including single micro-OTH ties and signed replay', async () => {
  const state=open(split(recipient(alice,5000),recipient(bob,5000)));
  const tx=signed(state,buyer,swap(100));
  const one=apply(state,tx);
  assert.equal(balance(one,alice),1);
  assert.equal(balance(one,bob),0);
  assert.deepEqual(one.tokens.LOTUS.lastPayout,{height:5,total:1,recipients:1,txId:tx.id});
  const next=signed(one,buyer,swap(4*UNIT));
  const batch=await applyBlockAsync(state,[tx,next],5,5);
  assert.deepEqual(batch,apply(state,tx,next));
  assert.deepEqual(batch.tokens.LOTUS.feePaid,{[alice.address]:20001,[bob.address]:20000});
  assert.equal(batch.tokens.LOTUS.lastFee.feeMilliPct,1000);
  assert.equal(batch.tokens.LOTUS.creatorFees,40001);
  assert.equal(batch.issued,state.issued);
  const uneven = send(open(split(recipient(alice,3000),recipient(bob,7000))),buyer,swap(100));
  assert.equal(balance(uneven,bob),1);
  for (const corrupt of [
    (t:PayoutSnapshot)=>t.feePaid[alice.address]++, (t:PayoutSnapshot)=>t.feeVault++, (t:PayoutSnapshot)=>t.lastPayout.total++,
    (t:PayoutSnapshot)=>{ t.feePolicy.shares[0].address=buyer.address; }, (t:PayoutSnapshot)=>t.lastFee.feeMilliPct++,
  ]) {
    const copy=structuredClone(batch);
    corrupt(copy.tokens.LOTUS);
    assert.throws(()=>checkSupply(copy),/fee invariant/);
  }
});

test('holder snapshots exclude pools and treasury, cap weights, carry dust and reconcile issued OTH', () => {
  let s=open({mode:'holders'});
  s=send(s,creator,move(alice,200*UNIT));
  s=send(s,creator,move(bank,10*UNIT));
  s=advance(s,10);
  assert.deepEqual(s.tokens.LOTUS.holderSnapshot,{[creator.address]:290*UNIT,[alice.address]:200*UNIT});
  s=send(s,buyer,swap(10*UNIT+100));
  assert.equal(s.tokens.LOTUS.feeVault,100001);
  s=advance(s,19);
  assert.equal(s.tokens.LOTUS.lastPayout,null);
  const before=s;
  s=send(s,creator,move(alice,90*UNIT));
  const t=s.tokens.LOTUS;
  assert.equal(s.height,20);
  // Old and new balances are 290 → 200 and 200 → 290. Buyer just joined.
  assert.deepEqual(t.feePaid,{[creator.address]:50000,[alice.address]:50000});
  assert.equal(t.feeVault,1);
  assert.deepEqual(t.lastPayout,{height:20,total:100000,recipients:2});
  assert.equal(balance(s,alice),50000);
  assert.equal(balance(s,creator)-balance(before,creator),50000);
  assert.equal(t.holderSnapshot[buyer.address],t.balances[buyer.address]);
  assert.equal(s.issued,PREMINE);
  assert.ok(checkSupply(s));
  const bad=structuredClone(s);
  bad.tokens.LOTUS.feeVault=0;
  assert.throws(()=>checkSupply(bad),/fee invariant/);
  s=send(s,creator,move(alice,200*UNIT));
  s=send(s,buyer,move(alice,t.balances[buyer.address]));
  s=advance(s,30);
  assert.deepEqual(s.tokens.LOTUS.lastPayout,{height:30,total:1,recipients:1});
  assert.equal(balance(s,alice),50001);
  assert.equal(s.tokens.LOTUS.feeVault,0);
  assert.equal(s.tokens.LOTUS.creatorFees,100001);
});

test('first holder window retains all fees and parallel native transfers settle rewards only once',async t=>{
  const executor=openTransferExecutor({workers:2});
  t.after(()=>executor.close());
  let s=send(open({mode:'holders'}),buyer,swap(100*UNIT));
  s=advance(s,19);
  assert.equal(s.tokens.LOTUS.feeVault,UNIT);
  assert.deepEqual(s.tokens.LOTUS.feePaid,{});
  const batch=[signed(s,creator,transfer(alice,1)),signed(s,buyer,transfer(bob,2))];
  const result=await executor.run(s,batch,20,20);
  assert.equal(result.mode,'parallel');
  assert.deepEqual(result.state,apply(s,...batch));
  const {feePaid,feeVault}=result.state.tokens.LOTUS;
  assert(feePaid[creator.address]>0 && feePaid[buyer.address]>0);
  assert.equal(feePaid[creator.address]+feePaid[buyer.address]+feeVault,UNIT);
});

test('all 25 pre-trade FDV tiers, fine-grained rates and large integer reserves quote exactly', () => {
  const rates=[300,950,900,850,800,750,700,650,600,550,500,450,400,350,300,275,250,225,200,175,150,125,100,75,50];
  assert.equal(CREATOR_TIERS.length,25);
  for(const [i,[start,rate]] of CREATOR_TIERS.entries()){
    assert.equal(rate,rates[i]);
    if(!i)continue;
    const p={supply:Number.MAX_SAFE_INTEGER,token:Number.MAX_SAFE_INTEGER,oth:start*UNIT,tiered:true};
    assert.equal(creatorFeeMilliPct(p),rate);
    assert.equal(creatorFeeMilliPct({...p,oth:p.oth-1}),rates[i-1]);
    assert.equal(quoteDetails(p,'buy',UNIT).creatorFee,rate*10);
  }
  assert.equal(creatorFeeMilliPct({tiered:true,supply:100*UNIT,token:10*UNIT,oth:42*UNIT}),950);
  assert.equal(creatorFeeMilliPct({tiered:true,supply:10*UNIT,token:10*UNIT,oth:42*UNIT}),300);
  assert.throws(()=>creatorFeeMilliPct({tiered:true,token:0,supply:100,oth:9}));
});

test('a signed tier cap protects both directions, including rate changes within an atomic batch',async()=>{
  const state=open({mode:'creator'},{tiered:true});
  const buy={...swap(10*UNIT),maxCreatorFeeMilliPct:300};
  for(const max of [null,-1,951,299,'300']) {
    assert.throws(()=>send(state,buyer,{...buy,maxCreatorFeeMilliPct:max}),/fee/);
  }
  assert.throws(()=>send(state,buyer,swap(10*UNIT)),/fee cap/);
  const a=signed(state,buyer,buy);
  const bought=apply(state,a);
  assert.equal(bought.tokens.LOTUS.lastFee.amount,30000);
  assert.equal(creatorFeeMilliPct(bought.pools.LOTUS),950);
  const b=signed(bought,buyer,buy);
  await assert.rejects(applyBlockAsync(state,[a,b],5,5),/signed maximum/);
  assert.equal(state.tokens.LOTUS.creatorFees,0);
  const sell={...swap(UNIT,'sell'),maxCreatorFeeMilliPct:949};
  assert.throws(()=>send(bought,buyer,sell),/signed maximum/);
  const sold=send(bought,buyer,{...sell,maxCreatorFeeMilliPct:950});
  assert.equal(sold.tokens.LOTUS.lastFee.feeMilliPct,950);
  assert.equal(sold.tokens.LOTUS.feePaid[creator.address],sold.tokens.LOTUS.creatorFees);
  assert.throws(()=>send(open({mode:'creator'}),buyer,buy),/tiered swaps/);
});

test('four validators replay tiered split receipts and reject a missing price guard before commitment',async t=>{
  const tmp=mkdtempDisposableSync(join(process.env.OTH_TEST_TMP||tmpdir(),'oth-routes-'));
  const bank=generateFastWallet(),creator=generateFastWallet(),buyer=generateFastWallet();
  const vault=openVault(tmp.path,randomBytes(32).toString('hex'));
  const opts={vault,hybridValidators:4,dir:tmp.path,genesis:(keys:string[])=>createDevGenesis(bank.address,keys)};
  let net:Awaited<ReturnType<typeof openMesh>>|undefined;
  t.after(async()=>{await net?.close();vault.close();tmp.remove();});
  net=await openMesh(opts);
  const launch={...issue,feePolicy:split(recipient(alice,7500),recipient(bob,2500)),tiered:true};
  const actions=[transfer(creator,500*UNIT),transfer(buyer,500*UNIT)];
  const {network}=net.state();
  const signedBy=(w: FixtureWallet,actions:import('../backend/records.mjs').Action[])=>actions.map((a,i: number)=>signTx(w,i+1,{network,...a}));
  const first=await net.propose([...signedBy(bank,actions),...signedBy(creator,[launch,pool])]);
  assert.equal(first.votes.length,4);
  const tx=swap(10*UNIT);
  await assert.rejects(net.propose([signed(net.state(),buyer,tx)]),/fee cap/);
  assert.equal(net.tip().hash,first.hash);
  const trade=await net.propose([signed(net.state(),buyer,{...tx,maxCreatorFeeMilliPct:300})]);
  const prior=net.state();
  assert.equal(trade.votes.length,4);
  assert.deepEqual(prior.tokens.LOTUS.feePaid,{[alice.address]:22500,[bob.address]:7500});
  await net.close();
  net=await openMesh(opts);
  assert.deepEqual(net.state(),prior);
  assert.equal(net.tip().hash,trade.hash);
});
