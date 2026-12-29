import type * as Records from '../records.mjs';
// Deterministic escrow-backed limit orders. A trade is all-or-none at the
// signed gross price. Both counterparties bound the creator deduction.
import {creatorFeeMilliPct} from '../web/tiers.js';
import {collectFee} from './fee-policy.mjs';
import {validAddress} from './signatures.mjs';
const requireThat: Records.Assert =(ok,reason)=>{if(!ok)throw Error(reason)};
const positive=(n:number) =>Number.isSafeInteger(n)&&n>0;
const amount=(n:number) =>positive(n)&&n<=1_000_000_000_000_000;
const validId=(id:unknown) =>typeof id==='string'&&/^[A-F0-9]{64}$/.test(id);
const cap=(n:number) =>Number.isSafeInteger(n)&&n>=0&&n<=5000;
const expires=(a:{expiresAt:number}, state:Records.LedgerState) =>Number.isSafeInteger(a.expiresAt)&&a.expiresAt>state.timestamp&&a.expiresAt-state.timestamp<=30*86400000;
function market(state:Records.LedgerState,symbol:string):[Records.Pool,Records.Token]{
  requireThat(typeof symbol==='string'&&Object.hasOwn(state.pools,symbol),'Choose a listed market');
  return [state.pools[symbol],state.tokens[symbol]];
}
const floor=(a:number, b:number, c:number) =>Number(BigInt(a)*BigInt(b)/BigInt(c));
const ceiling=(a:number, b:number, c:number) =>Number((BigInt(a)*BigInt(b)+BigInt(c)-1n)/BigInt(c));
export function positionQuote(pool:Records.Pool,shares:number,add:boolean){
  requireThat(positive(shares),'Invalid liquidity units');
  const supply=pool.positions?.total??1_000_000;
  const calc=add?ceiling:floor;
  const oth=calc(pool.oth,shares,supply),token=calc(pool.token,shares,supply);
  requireThat(amount(oth)&&amount(token),'Position too small or too large');
  return {oth,token};
}
export function applyMarket(state:Records.LedgerState,from:string,id:string,a:Records.MarketRule,{fields,account,debit,debitToken,creditToken}:Records.MarketOps){
  const sender=account(state,from);
  if(a.type==='addLiquidity'||a.type==='removeLiquidity'){
    fields(a,['symbol','shares','oth','token','expiresAt']);
    const [pool,token]=market(state,a.symbol);
    const add=a.type==='addLiquidity';
    const p=pool.positions??={total:1_000_000,balances:{[pool.owner]:1_000_000}};
    const balance=p.balances[from]??0;
    requireThat(expires(a,state)&&amount(a.oth)&&amount(a.token)&&positive(a.shares),'Invalid position limits or deadline');
    const cost=positionQuote(pool,a.shares,add);
    if(add){
      requireThat(Number.isSafeInteger(p.total+a.shares)&&cost.oth<=a.oth&&cost.token<=a.token,'Liquidity deposit exceeds limit');
      debit(sender,cost.oth);debitToken(token,from,cost.token);
      pool.oth+=cost.oth;pool.token+=cost.token;
      p.total+=a.shares;p.balances[from]=balance+a.shares;
    }else{
      requireThat(balance>=a.shares&&p.total-a.shares>=1_000_000&&
        (from!==pool.owner||balance-a.shares>=1_000_000),'Insufficient unlocked liquidity');
      requireThat(cost.oth>=a.oth&&cost.token>=a.token,'Withdrawal below minimum');
      p.total-=a.shares;p.balances[from]=balance-a.shares;
      pool.oth-=cost.oth;pool.token-=cost.token;
      sender.balance+=cost.oth;creditToken(token,from,cost.token);
    }
    return;
  }
  const book=state.limitOrders??={};
  if(a.type==='placeOrder'){
    fields(a,['symbol','side','token','oth','expiresAt','maxCreatorFeeMilliPct']);
    const [pool,token]=market(state,a.symbol);
    requireThat(Object.keys(book).length<4096&&['buy','sell'].includes(a.side)&&amount(a.token)&&
      a.token<=token.supply&&amount(a.oth)&&expires(a,state),'Invalid limit order or full book');
    requireThat(cap(a.maxCreatorFeeMilliPct)&&creatorFeeMilliPct(pool)<=a.maxCreatorFeeMilliPct,'Check the creator fee cap');
    if(a.side==='buy')debit(sender,a.oth);
    else debitToken(token,from,a.token);
    book[id]={maker:from,symbol:a.symbol,side:a.side,oth:a.oth,token:a.token,
      expiresAt:a.expiresAt,maxCreatorFeeMilliPct:a.maxCreatorFeeMilliPct,height:state.height};
    return;
  }
  const order=validId(a.id)&&book[a.id];
  requireThat(order,'Unknown or closed order');
  const [pool,token]=market(state,order.symbol);
  const maker=account(state,order.maker);
  const bid=order.side==='buy';
  if(a.type==='cancelOrder'){
    fields(a,['id']);
    requireThat(from===order.maker||state.timestamp>=order.expiresAt,'Only the maker can cancel before expiry');
    if(bid)maker.balance+=order.oth;
    else creditToken(token,order.maker,order.token);
  }else{
    fields(a,['id','symbol','side','oth','token','maxCreatorFeeMilliPct','expiresAt']);
    requireThat(a.type==='fillOrder'&&from!==order.maker&&expires(a,state)&&a.expiresAt<=order.expiresAt&&
      a.symbol===order.symbol&&a.side===order.side&&order.oth===a.oth&&a.token===order.token,'Order changed, expired or self-trade');
    const rate=creatorFeeMilliPct(pool);
    requireThat(cap(a.maxCreatorFeeMilliPct)&&rate<=Math.min(a.maxCreatorFeeMilliPct,order.maxCreatorFeeMilliPct),'Creator fee exceeds signed limit');
    const fee=floor(order.oth,rate,100000);
    if(bid)debitToken(token,from,order.token);
    else debit(sender,order.oth);
    creditToken(token,bid?order.maker:from,order.token);
    (bid?sender:maker).balance+=order.oth-fee;
    collectFee(token,fee,rate,state.height,id,(address,n)=>{account(state,address).balance+=n});
  }
  delete book[a.id];
}
export function checkMarkets(state:Records.LedgerState,held:Records.Held){
  for(const [id,o] of Object.entries<Records.Order>(state.limitOrders??{})){
    requireThat(validId(id)&&validAddress(o.maker)&&state.accounts[o.maker]&&Object.hasOwn(state.pools,o.symbol)&&
      amount(o.token)&&amount(o.oth)&&cap(o.maxCreatorFeeMilliPct)&&['buy','sell'].includes(o.side),'Order escrow invariant failed');
    if(o.side==='buy')held.oth+=o.oth;
    else held.tokens[o.symbol]=(held.tokens[o.symbol]??0)+o.token;
  }
  for(const p of Object.values<Records.Pool>(state.pools)){
    if(!p.positions)continue;
    const {total,balances}=p.positions;
    let sum=0;
    for(const [addr,n] of Object.entries<number>(balances)){
      requireThat(validAddress(addr)&&Number.isSafeInteger(n)&&n>=0,'Invalid liquidity holder');
      sum+=n;
    }
    requireThat(positive(total)&&total===sum&&balances[p.owner]>=1_000_000,'Liquidity invariant failed');
  }
}
