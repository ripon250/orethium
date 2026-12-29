// Self-contained local schema. There are no hosted API endpoints.
const str={type:'string'},int={type:'integer',minimum:0},obj={type:'object'},bool={type:'boolean'};
const id={...str,pattern:'^[a-fA-F0-9]{64}$'},symbol={...str,pattern:'^[a-zA-Z][a-zA-Z0-9]{1,11}$'};
const address={...str,pattern:'^OTH[A-Za-z2-7]{51}[AQaq][A-Za-z2-7]{6}$'},kind={enum:['text','image','video']};
const ref=(name:string)=>({$ref:'#/components/schemas/'+name});
const list=(items:object)=>({type:'array',items});
const record=<T extends object>(properties:T,required=Object.keys(properties))=>({type:'object',properties,required});
const chunk=(items:object)=>record({height:int,tip:id,limit:int,offset:int,total:int,items:list(items)});
const filter=(name:string,schema:object,where='query')=>({name,in:where,required:where==='path',schema});
const paging=[filter('limit',{...int,minimum:1,maximum:100,default:25}),filter('offset',{...int,default:0})];
const q=filter('q',{...str,maxLength:80});
const tokens=[...paging,q,filter('sort',{enum:['new','popular']})];
const txfields={chainId:str,id,from:address,nonce:int,action:obj,publicKey:str,signature:str};
const envelope=record({txs:{...list(ref('Transaction')),minItems:1,maxItems:256}});
const meta={height:int,blockHash:id,timestamp:int,votes:int};
const login={format:{const:'OTH-LOGIN-1'},origin:{...str,format:'uri'},network:id,address,publicKey:str,nonce:id,
  message:str,file:{type:'null'},createdAt:int};
const identity={address,network:id,origin:str,expiresAt:int,scope:{const:'identity:read'}};
const publication={type:{const:'publish'},kind,title:{...str,maxLength:80},caption:{...str,maxLength:1600},
  mime:{enum:['text/plain','image/png','image/jpeg','image/webp','video/webm','video/mp4']},digest:id,
  size:{...int,minimum:1,maximum:1572864},network:id};
const schemas={
  Transaction:record(txfields),
  Publication:record({...publication,data:{...str,maxLength:2097152},recipient:address},[...Object.keys(publication),'data']),
  Post:record({...meta,tx:record({id,from:address,nonce:int,action:record({...publication,recipient:address},Object.keys(publication))})}),
  Receipt:record({...meta,tx:ref('Transaction'),signer:address,verified:{const:true},
    paymentStatus:{enum:['staged','settled']},settlementHeight:int,settlementHash:id},
    [...Object.keys(meta),'tx','signer','verified']),
  Market:record({symbol,name:str,owner:address,initialSupply:int,supply:int,burned:int,locked:int,holders:int,
    transfers:int,swaps:int,traders:int,volumeOth:{oneOf:[int,{...str,pattern:'^[0-9]+$'}]},liquidityOth:int,
    tokenReserve:int,priceOth:{type:['number','null']},creatorFees:int,createdTx:id,createdAt:int,createdHeight:int,
    lastActivity:int,popularityRank:{type:['integer','null']}}),
  Holder:record({address,balance:int,liquid:int,locked:int,sharePct:{type:'number'}}),
  TokenEvent:record({id,height:int,timestamp:int,type:str,from:address,signer:address,
    to:{type:['string','null']},amount:{type:['integer','null']},oth:{type:['integer','null']}}),
  Challenge:record(login),Login:record({...login,signature:str}),Session:record(identity),
  Error:record({error:str})
};
interface Operation {
  summary:string; parameters:ReturnType<typeof filter>[];
  responses:Record<string,{description:string,content?:Record<string,{schema:object}>}>;
  security?:{NodeSession:string[]}[];
  requestBody?:{required:boolean,content:ReturnType<typeof content>};
}
const paths:Record<string,Record<string,Operation>>={};
const content=(schema:object)=>({'application/json':{schema}});
const response=(description:string,schema:object)=>({description,content:content(schema)});
/** @param {object} [schema] */
function route(path:string,summary:string,schema:object=obj,parameters:ReturnType<typeof filter>[]=[],payload:object|undefined=undefined){
  const verb=payload?'post':'get';
  (paths['/api/'+path]??={})[verb]={summary,parameters,responses:{
    '200':response('Success',schema),'400':response('Invalid request or unknown record',ref('Error')),
    '403':response('Origin or node session rejected',ref('Error'))},
    ...(payload?{security:[{NodeSession:[]}],requestBody:{required:true,content:content(payload)}}:{})};
}
for(const [name,summary] of Object.entries({status:'Network identity, committee and tip',state:'Ledger state with compact block history',
  performance:'Trailing activity',committee:'Enrolled public keys and genesis',snapshot:'Full signed replay data',
  community:'Local testing records',benchmark:'Latest isolated speed run',drill:'Latest server drill'}))route(name,summary);
route('session','Local request token for X-OTH-Local',record({token:str}));
const strict=(fields:object)=>({...record(fields),additionalProperties:false});
const pairing={...str,pattern:'^[a-f0-9]{64}$'};
const totals={claims:int,earned:{...int,maximum:800_000_000_000_000,description:'Wallet-reported micro-OTH in this session'}};
const nonce={...int,minimum:1},solution={...int,maximum:0xffffffff};
const job={oneOf:[{type:'null'},record({format:{const:'OTH-WORK-1'},network:id,from:address,
  nonce,epoch:int,networkBits:{...int,minimum:19,maximum:22}},['format','network','from','nonce','epoch'])]};
const nextUnlockAt={type:['integer','null'],description:'Next budget release in Unix milliseconds, if available'};
route('mining/session','Open, poll or close a volatile wallet pairing. Poll within 60 seconds.',
  {oneOf:[record({id:pairing,token:pairing}),record({job,solution:{oneOf:[solution,{type:'null'}]},nextUnlockAt},
    ['job','solution']),record({closed:{const:true}})]},[],{oneOf:[
    strict({op:{const:'open'},from:address}),strict({op:{const:'poll'},id:pairing,...totals}),
    strict({op:{const:'close'},id:pairing})]});
paths['/api/mining/session'].post.responses['429']=response('Too many open pairings',ref('Error'));
route('mining/worker','Poll for work or return a proof with a pairing token. Omit all credential headers.',
  record({job,...totals,nextUnlockAt},['job','claims','earned']),[],{oneOf:[
    strict({token:pairing}),strict({token:pairing,nonce,epoch:int,solution})]});
const worker=paths['/api/mining/worker'].post;
worker.security=[];
worker.responses['403']=response('Origin, credential headers or worker pairing rejected',ref('Error'));
worker.responses['409']=response('Work changed or already pending. Poll again.',ref('Error'));
const invoiceId={...str,format:'uuid'};
const invoiceInput={recipient:address,units:{...int,minimum:1,maximum:1000000000000000},
  reference:{...str,pattern:'^[a-zA-Z0-9 _./-]{1,48}$'}};
const invoice=record({...invoiceInput,id:invoiceId,network:id,created:int,afterHeight:int,memo:str,
  status:{enum:['open','paid','duplicate']},payments:list(record({id,height:int,from:address,at:int}))});
route('gateway','Find invoices by recipient, ID or both. Supply at least one filter.',list(invoice),
  [filter('recipient',address),filter('id',invoiceId)]);
route('gateway','Create or retrieve a single-use invoice by recipient and reference',invoice,[],record(invoiceInput));
route('account/{address}','Public balance and nonce',obj,[filter('address',address,'path')]);
route('block/{height}','Full signed block by height',obj,[filter('height',int,'path')]);
route('transaction/{id}','Verify transaction and block certificate',ref('Receipt'),[filter('id',id,'path')]);
route('tokens','Token leaderboard or latest issues',chunk(ref('Market')),tokens);
const tokenPath=[filter('symbol',symbol,'path')];
route('token/{symbol}','Token overview',record({tip:id,height:int,token:ref('Market')}),tokenPath);
route('token/{symbol}/holders','Holder distribution',chunk(ref('Holder')),[...tokenPath,...paging]);
route('token/{symbol}/activity','Token history',chunk(ref('TokenEvent')),[...tokenPath,...paging]);
route('publications','Public posts without attachment bytes',chunk(ref('Post')),[...paging,q,filter('kind',kind),filter('address',address)]);
route('publication/{id}','Full checked publication',record({publication:ref('Receipt')}),[filter('id',id,'path')]);
route('auth/challenge','Request a one-use challenge',record({challenge:ref('Challenge'),expiresAt:int}),[],record({address,publicKey:str}));
route('auth/verify','Verify both signatures and issue read-only handle',record({...identity,session:id}),[],record({proof:ref('Login')}));
route('auth/session','Inspect sign-in',ref('Session'),[],record({session:id}));
route('auth/logout','Revoke sign-in',record({signedOut:bool}),[],record({session:id}));
route('simulate','Validate a signed block candidate',obj,[],envelope);
route('submit','Submit and finalize signed transactions',obj,[],envelope);
route('faucet','Request local test OTH',obj,[],record({to:address}));
route('contracts/verify','Compare supplied WebAssembly bytes, or omit code to inspect the installed program',obj,[],
  record({id:{...str,pattern:'^CTR_[A-F0-9]{64}$'},code:{...str,minLength:1,maxLength:684},
    input:{type:'integer',minimum:-2147483648,maximum:2147483647}},['id']));
route('rpc','JSON-RPC 2.0 single call or batch',{oneOf:[obj,list(obj)]},[],{oneOf:[obj,{...list(obj),minItems:1,maxItems:16}]});
paths['/api/rpc'].post.responses['204']={description:'Notification only'};
const resource={id:str,symbol,decimals:{const:6},native:bool,name:str,issuer:{type:['string','null']},supply:int,market:{type:['string','null']}};
const base={network:id,height:int,tip:id};
const directory=(items:object)=>record({...base,limit:int,offset:int,total:int,nextOffset:{type:['integer','null']},items:list(items)});
const amounts=record({...resource,liquid:int,locked:int,balance:int,vesting:int});
const credits=record({eventId:str,txId:id,index:int,height:int,blockHash:id,from:address,operator:address,to:address,amount:int,assetId:str,symbol,kind:str,memo:str});
const connectPaging=[filter('limit',{...int,minimum:1,maximum:100,default:50}),paging[1]];
route('network','Wallet network descriptor and genesis pin',record({...base,format:str,chainId:str,symbol,decimals:int,genesis:id,readOnly:bool,assetDirectory:str,events:str,rpc:str,explorer:str}));
route('assets','Native coin and chain-scoped token directory',directory(record(resource)),[...connectPaging,filter('symbol',symbol)]);
route('portfolio/{address}','Spendable and locked units by account',record({...base,address,controller:address,nonce:int,nfts:int,native:record({...resource,liquid:int,staked:int,balance:int,vesting:int,balanceWithVesting:int,orderEscrow:int}),tokens:record({total:int,items:list(amounts),limit:int,offset:int,nextOffset:{type:['integer','null']}})}),[filter('address',address,'path'),...connectPaging]);
route('credits/{height}','Certified explicit delivery legs at one block',record({...directory(credits).properties,blockHeight:int,blockHash:id,previous:id,confirmations:int,votes:int}),[filter('height',{...int,minimum:1},'path'),...connectPaging,filter('address',address)]);
route('rehearsal','Recorded seven-validator outage drill');
route('testnet/summary','Pilot availability for the main site',record({available:bool,status:obj,providers:list(obj)},['available']));
route('testnet/status','Verified local pilot identity and last known head');
route('testnet/providers','Pilot RPC availability and synchronized heights',list(obj));
route('testnet/committee','Seven validator public keys and genesis');
route('testnet/block/{height}','Pilot block and verified quorum certificate',obj,[filter('height',int,'path')]);
route('testnet/transaction/{id}','Pilot receipt by transaction ID',ref('Receipt'),[filter('id',id,'path')]);
route('testnet/account/{address}','Pilot balance and nonce',obj,[filter('address',address,'path')]);
route('testnet/credits/{height}','Pilot credits by block',directory(credits),[filter('height',{...int,minimum:1},'path'),...connectPaging,filter('address',address)]);
route('testnet/demo-coins','Request 100 disposable test OTH',obj,[],strict({to:address}));
route('testnet/submit','Submit pilot-bound hybrid 04 transfer or multiTransfer payments',obj,[],strict({txs:{...list(ref('Transaction')),minItems:1,maxItems:64}}));
for(const [path,methods] of Object.entries(paths)){
  if(path.startsWith('/api/testnet/')&&path!=='/api/testnet/summary'){
    for(const method of Object.values(methods))method.responses['503']=response('Unavailable or mismatched pilot',ref('Error'));
  }
}
route('quote/{symbol}','Integer OTH market quote with an unsigned, expiring action',record({...base,input:symbol,output:symbol,out:int,creatorFee:int,feeMilliPct:int,lpFeeBps:int,slippageBps:int,action:obj}),[...tokenPath,
 ...[filter('side',{enum:['buy','sell']}),filter('amount',{...int,minimum:1}),filter('slippageBps',{...int,maximum:1000})].map(item=>({...item,required:true})),filter('ttlSeconds',{...int,minimum:5,maximum:300,default:60})]);
route('route/{symbol}','Atomic two-market swap quote',record({...base,input:symbol,output:symbol,bridge:int,out:int,sellCreatorFee:int,buyCreatorFee:int,lpFeeBps:int,slippageBps:int,action:obj}),[...tokenPath,
 ...[filter('outputSymbol',symbol),filter('amount',{...int,minimum:1}),filter('slippageBps',{...int,maximum:1000})].map(item=>({...item,required:true})),filter('ttlSeconds',{...int,minimum:5,maximum:300,default:60})]);
route('names/{name}','Resolve a name at the current chain tip',obj,[filter('name',str,'path')]);
route('changes/{id}','Read a stake snapshot and ballot record',obj,[filter('id',str,'path')]);
route('certificates/{digest}','Look up a SHA-256 file digest',obj,[filter('digest',str,'path'),...connectPaging]);
route('compact/{height}','Download a binary OCB1 block',obj,[filter('height',int,'path')]);
paths['/api/compact/{height}'].get.responses['200'].content={'application/vnd.orethium.block-v1':{schema:{type:'string',format:'binary'}}};
route('orderbook/{symbol}','Open limit orders, expirations and reserves',obj,[...tokenPath,...connectPaging]);
route('downloads','Available signed local builds with individual SHA-256 digests',obj);
route('downloads/{id}','Download a named verified artifact',obj,[filter('id',str,'path')]);
paths['/api/downloads/{id}'].get.responses['200'].content={'application/octet-stream':{schema:{type:'string',format:'binary'}}};
export const specification={openapi:'3.1.0',info:{title:'Orethium devnet',version:'0.11.0',
  description:'Local SDK, identity, explorer and publication operations. Amounts are integer micro-units. Times are Unix milliseconds.'},
  servers:[{url:'/'}],components:{securitySchemes:{NodeSession:{type:'apiKey',in:'header',name:'X-OTH-Local'}},schemas},paths};
