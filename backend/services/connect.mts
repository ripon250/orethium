import type {Delivery} from './settlements.mjs';
import type {Block} from '../network/protocol.mjs';
import type {ReadNetwork} from './http.mjs';
interface Leg {tx:Delivery;index:number;to:string;amount:number;symbol:string}
import type * as Records from '../records.mjs';
// These views never return a signing key, local request token or controller endpoint.
import {validName} from '../ledger/registry.mjs';
import {keyVersion,quoteDetails,validAddress} from '../ledger/index.mjs';
import {verifyBlockBody,verifyCertificate,committee} from '../network/protocol.mjs';
import {MINING_BITS} from '../ledger/mining.mjs';
import {deliverySymbol,effectiveTransactions} from './settlements.mjs';

/** @type {[RegExp,string,string?][]} */
const routes:[RegExp,string,string?][]=[
  [/^\/api\/names\/([^/]+)$/, 'oth_resolve', 'name'],
  [/^\/api\/certificates\/([^/]+)$/, 'oth_certificate', 'digest'],
  [/^\/api\/changes\/([^/]+)$/, 'oth_proposal', 'id'],
  [/^\/api\/network$/, 'oth_network'],
  [/^\/api\/orderbook\/([^/]+)$/, 'oth_orderbook', 'symbol'],
  [/^\/api\/assets$/, 'oth_assets'],
  [/^\/api\/portfolio\/([^/]+)$/, 'oth_portfolio', 'address'],
  [/^\/api\/credits\/([0-9]+)$/, 'oth_credits', 'height'],
  [/^\/api\/quote\/([^/]+)$/, 'oth_quote', 'symbol'],
  [/^\/api\/route\/([^/]+)$/, 'oth_route', 'symbol'],
];
export const integrationMethod=(method:string)=>routes.some(([,name])=>name===method);
function expect(ok:unknown,msg='Invalid integration parameters'):asserts ok{if(!ok)throw Error(msg)}
const fields=(p:object,list:string[])=>expect(Object.keys(p).every(k=>list.includes(k)));
function integer(value:unknown,min=0,max=Number.MAX_SAFE_INTEGER) {
  expect((typeof value==='string'||typeof value==='number')&&/^(0|[1-9]\d{0,15})$/.test(String(value))
    &&!Object.is(value,-0)&&Number.isSafeInteger(Number(value))&&Number(value)>=min&&Number(value)<=max,'Invalid integer or range');
  return Number(value);
}
function assetId(network:string,symbol:string){return 'orethium:'+network+':'+symbol}
const floorForSigning=(value:number,bps:number)=>Number((BigInt(value)*BigInt(10000-bps)+9999n)/10000n);
function asset(state:Records.DevState,symbol:string){
  const t=state.tokens[symbol];
  return {id:assetId(state.network,symbol),symbol,decimals:6,native:symbol==='OTH',
    name:t?.name??'Orethium',issuer:t?.owner??null,supply:t?.supply??state.issued,
    market:Object.hasOwn(state.pools,symbol)?symbol+'/OTH':null};
}
function page<T>(items:T[],params:Record<string,string|number>){
  const offset=integer(params.offset??0,0,2147483647),limit=integer(params.limit??50,1,100);
  return {total:items.length,offset,limit,nextOffset:offset+limit<items.length?offset+limit:null,items:items.slice(offset,offset+limit)};
}

// Credit only explicit delivery instructions. Changes from swaps, claims and
// contracts are not deposit events. Account for each multi-transfer leg exactly once.
function* deliveryLegs(deliveries:Delivery[]):Generator<Leg> {
  for(const tx of deliveries){
    const a=tx.action;
    const symbol=deliverySymbol(a);
    if(!symbol)continue;
    const legs=a.type==='multiTransfer'?a.payments!:[a as Records.Action & {to:string,amount:number}];
    for(const [index,{to,amount}] of legs.entries())yield {tx,index,to,amount,symbol};
  }
}
function credit(block:Block,network:string,{tx,index,to,amount,symbol}:Leg) {
  const a=tx.action;
  return {eventId:network+':'+tx.id+':'+index,txId:tx.id,index,height:block.height,blockHash:block.hash,
    from:a.type==='transferFromToken'?a.owner:tx.from,operator:tx.from,to,amount,
    assetId:assetId(network,symbol),symbol,kind:a.type,memo:a.type==='requestPay'?a.reference:a.memo??''};
}
export function* creditLegs(block:Block,network:string,deliveries=effectiveTransactions(block)) {
  for(const leg of deliveryLegs(deliveries))yield credit(block,network,leg);
}
export function integrationViews(net:ReadNetwork,{readOnly=false}={}){
  const genesis=net.block(0)!.hash,keys=committee(net.publicKeys()),initial=net.genesis();
  let cachedHeight=-1,cachedFloor=-1,cachedBlock:Block,cachedLegs:Leg[];
  function verifiedBlock(height:number){
    const block=net.block(height);
    expect(block?.height===height,'Missing credit history');
    verifyBlockBody(block);
    verifyCertificate(net.committeeAt?.(height)??keys,block);
    return block;
  }
  function query(method:string,p:Record<string,string|number>={}){
    expect(p&&Object.getPrototypeOf(p)===Object.prototype);
    const height=net.height(),tip=net.tipHash(),network=initial.network,meta={network,height,tip};
    if(method==='oth_network'){
      fields(p,[]);
      return {format:'OTH-NETWORK-1',...meta,chainId:initial.chainId,genesis,readOnly,
        name:initial.profile==='testnet'?'Orethium isolated testnet':'Orethium local devnet',profile:initial.profile??'devnet',testnet:true,publicLaunch:false,decimals:6,symbol:'OTH',
        addressPrefix:'OTH',caseSensitive:true,quorum:keys.length===7?5:3,validatorCount:keys.length,
        assetId:assetId(network,'OTH'),assetDirectory:'/api/assets',explorer:'/explorer',
        rpc:'/api/rpc',events:'/api/events',validatorSuite:keyVersion(net.publicKeys()[0]),
        mining:{protocol:'OTH/MINE/1',bits:net.state().difficulty?.bits??MINING_BITS,encoding:'SHA-256 over 32-byte challenge and big-endian uint32'},
        methods:routes.map(([,name])=>name)};
    }
    if(method==='oth_credits'){
      fields(p,['height','address','limit','offset']);
      const h=integer(p.height,1,height);
      expect(p.address===undefined||validAddress(p.address),'Invalid recipient');
      // A settlement may survive longer than its staged ancestors. Recheck its
      // entire delivery history whenever the mirror's retention boundary moves.
      const floor=net.firstHeight?.()??1;
      expect(h>=floor,'Missing credit history');
      if(cachedHeight!==h||cachedFloor!==floor){
        const block=verifiedBlock(h);
        // A settlement can credit 65,536 recipients. Resolve its ancestry only
        // once and materialize complete event records just for the requested page.
        cachedLegs=Array.from(deliveryLegs(effectiveTransactions(block,verifiedBlock)));
        cachedBlock=block;cachedHeight=h;cachedFloor=floor;
      }
      const rows=page(p.address?cachedLegs.filter(e=>e.to===p.address):cachedLegs,p);
      return {...meta,blockHeight:h,blockHash:cachedBlock.hash,previous:cachedBlock.prevHash,
        confirmations:height-h+1,votes:cachedBlock.votes.length,...rows,
        items:rows.items.map(leg=>credit(cachedBlock,network,leg))};
    }
    const state=net.state();
    if(method==='oth_resolve'){
      fields(p,['name']);expect(validName(p.name),'Invalid name');
      const entry=state.names?.[p.name];
      expect(entry&&entry.until>Math.max(state.timestamp,Date.now()),'Inactive name');
      return {...meta,name:p.name,owner:entry.owner,until:entry.until,revision:entry.revision};
    }
    if(method==='oth_certificate'){
      fields(p,['digest','limit','offset']);
      expect(typeof p.digest==='string'&&/^[0-9a-f]{64}$/.test(p.digest),'Use a lowercase SHA-256 digest');
      return {...meta,...page(Object.entries<Records.Certificate>(state.certificates??{}).filter(([,f])=>f.digest===p.digest).map(([id,f])=>({id,...f})),p)};
    }
    if(method==='oth_proposal'){
      fields(p,['id']);
      expect(typeof p.id==='string'&&/^[0-9A-F]{64}$/.test(p.id)&&state.changes?.[p.id],'Unknown OIP');
      return {...meta,id:p.id,...state.changes[p.id]};
    }
    if(method==='oth_orderbook'){
      fields(p,['symbol','offset','limit']);
      expect(typeof p.symbol==='string'&&Object.hasOwn(state.pools,p.symbol),'Unknown market');
      const pool=state.pools[p.symbol];
      const now=Math.max(state.timestamp,Date.now());
      const rows=Object.entries<Records.Order>(state.limitOrders??{}).filter(([,o])=>o.symbol===p.symbol)
        .map(([id,o])=>({id,...o,expired:o.expiresAt<=now}));
      return {...meta,symbol:p.symbol,oth:pool.oth,token:pool.token,positionUnits:pool.positions?.total??1000000,...page(rows,p)};
    }
    if(method==='oth_assets'){
      fields(p,['limit','offset','symbol']);
      expect(p.symbol===undefined||typeof p.symbol==='string'&&/^[A-Z][A-Z0-9]{1,11}$/.test(p.symbol),'Use an uppercase symbol');
      const selection=['OTH',...Object.keys(state.tokens).sort()].filter(k=>!p.symbol||k===p.symbol);
      const rows=page(selection,p);
      return {...meta,...rows,items:rows.items.map(symbol=>asset(state,symbol))};
    }
    if(method==='oth_portfolio'){
      fields(p,['address','offset','limit']);
      expect(validAddress(p.address),'Invalid wallet address');
      const owner=p.address,acc=state.accounts[owner];
      const pending=new Map<string,number>();
      for(const stream of Object.values<Records.Stream>(state.streams??{})){
        if(stream.to===owner)pending.set(stream.symbol,(pending.get(stream.symbol)??0)+(stream.amount-stream.claimed));
      }
      const escrow=new Map<string,number>();
      for(const o of Object.values<Records.Order>(state.limitOrders??{}))if(o.maker===owner){
        const coin=o.side==='buy'?'OTH':o.symbol;
        escrow.set(coin,(escrow.get(coin)??0)+(o.side==='buy'?o.oth:o.token));
      }
      const tokens=[];
      for (const symbol of Object.keys(state.tokens).sort()) {
        const t=state.tokens[symbol],liquid=t.balances[owner]||0;
        const vesting=pending.get(symbol)??0;
        let locked=vesting+(escrow.get(symbol)??0);
        for(const l of Object.values<Records.Lock>(t.locks??{}))if(l.owner===owner)locked+=l.amount;
        if(liquid||locked)tokens.push({...asset(state,symbol),liquid,locked,vesting,balance:liquid+locked});
      }
      // Existing mobile readers require native.balance === liquid + staked.
      const liquid=acc?.balance??0,staked=acc?.staked??0,vesting=pending.get('OTH')??0;
      return {...meta,address:owner,nonce:acc?.nonce??0,controller:acc?.controller??owner,
        native:{...asset(state,'OTH'),liquid,staked,vesting,orderEscrow:escrow.get('OTH')??0,balance:liquid+staked,balanceWithVesting:liquid+staked+vesting},
        tokens:page(tokens,p),nfts:Object.values<Records.Nft>(state.nfts).filter(item=>item.owner===owner).length};
    }
    if(method==='oth_route'){
      fields(p,['symbol','outputSymbol','amount','slippageBps','ttlSeconds']);
      const {symbol,outputSymbol}=p;
      expect(symbol!==outputSymbol && [symbol,outputSymbol].every(k=>
        typeof k==='string' && Object.hasOwn(state.pools,k)),'Choose two distinct issued-token markets');
      const left=state.pools[symbol],right=state.pools[outputSymbol];
      const amount=integer(p.amount,1),slippageBps=integer(p.slippageBps,0,1000);
      const ttl=integer(p.ttlSeconds??60,5,300);
      const sale=quoteDetails(left,'sell',amount);
      expect(sale.out>0,'Intermediate OTH quote rounds to zero');
      const purchase=quoteDetails(right,'buy',sale.out);
      expect(purchase.out>0,'Token quote rounds to zero');
      const expiresAt=Math.max(Date.now(),state.timestamp)+ttl*1000;
      const action={type:'swapRoute',network,symbol,outputSymbol,amount,
        minBridge:floorForSigning(sale.out,slippageBps),minOut:floorForSigning(purchase.out,slippageBps),
        sellFeeCap:sale.feeMilliPct,buyFeeCap:purchase.feeMilliPct,expiresAt};
      return {...meta,input:symbol,output:outputSymbol,bridge:sale.out,out:purchase.out,
        sellCreatorFee:sale.creatorFee,buyCreatorFee:purchase.creatorFee,
        lpFeeBps:left.feeBps,slippageBps,action};
    }
    expect(method==='oth_quote','Unknown integration method');
    fields(p,['symbol','side','amount','slippageBps','ttlSeconds']);
    const {symbol,side}=p;
    expect(typeof symbol==='string'&&Object.hasOwn(state.pools,symbol),'Market not found');
    const pool=state.pools[symbol],amount=integer(p.amount,1),slippageBps=integer(p.slippageBps,0,1000);
    const ttl=integer(p.ttlSeconds??60,5,300);
    const {out,creatorFee,feeMilliPct}=quoteDetails(pool,side as string,amount);
    expect(out>0,'Quote rounds to zero');
    // Round the lower bound up so signing never silently allows extra slippage.
    const minOut=floorForSigning(out,slippageBps);
    const expiresAt=Math.max(Date.now(),state.timestamp)+ttl*1000;
    const action={type:'swap',network,symbol,side,amount,minOut,expiresAt,
      ...(pool.tiered?{maxCreatorFeeMilliPct:feeMilliPct}:{})};
    return {...meta,input:side==='buy'?'OTH':symbol,output:side==='buy'?symbol:'OTH',
      out,creatorFee,feeMilliPct,lpFeeBps:pool.feeBps,slippageBps,action};
  }
  function read(url:URL){
    for(const [regex,method,field] of routes){
      const match=regex.exec(url.pathname);if(!match)continue;
      const p=Object.fromEntries(url.searchParams);
      expect(Object.keys(p).length===url.searchParams.size);
      if(field){expect(!Object.hasOwn(p,field));p[field]=match[1]}
      return query(method,p);
    }
  }
  return {read,query};
}
