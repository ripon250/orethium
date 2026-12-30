import {test} from 'node:test';
import {once} from 'node:events';
import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {approveTransfer04,generateFastWallet,generateWallet,signDenseTransfers04,signTransfers04,signTx} from '../sdk/index.mjs';
import {signingBytes,verifyTx} from '../ledger/index.mjs';
import {NativeGateway,NativePipelineError} from '../sdk/native.ts';
import type {Action,Tx} from '../sdk/index.mjs';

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

test('signed simulation pins the unmodified parent and ordered IDs, then validates the exact successor',async t=>{
  const network=randomBytes(32).toString('hex'),genesis=randomBytes(32).toString('hex');
  const base={network,genesis,tip:genesis,stateRoot:'1'.repeat(64),height:0,transactions:0,votes:0,leaderOrder:[1,2,3,4]};
  const gw=new NativeGateway(genesis);
  const payer=generateFastWallet(), to=generateFastWallet().address;
  const issue={network,type:'createToken',name:'Sample',symbol:'LAB',supply:500,
    profile:{description:'Local only'},feePolicy:{mode:'split',shares:[{address:to,bps:2500},{address:payer.address,bps:7500}]}};
  const nft={network,type:'issueNft',name:'Collectible',uri:'ipfs://sample'};
  const batch=[signTx(payer,1,issue),signTx(payer,2,nft)];
  const ids=batch.map(tx=>tx.id);
  const simulation={head:base,simulation:true,submitted:false,ids,projectedHeight:1,
    projectedStateRoot:'3'.repeat(64),timestamp:1000,issued:200_000_000_000_000};
  const next={...base,tip:'2'.repeat(64),height:1,stateRoot:'4'.repeat(64),transactions:2,votes:3};
  const successor={head:next,previousTip:base.tip,ids};
  let reply:unknown=simulation;
  const calls:string[]=[];
  t.mock.method(globalThis,'fetch',async (_url:string,options:RequestInit)=>{
    const data=JSON.parse(String(options.body));
    calls.push(data.method);
    assert.deepEqual(data.params,[base.tip,batch]);
    return Response.json({jsonrpc:'2.0',id:data.id,result:reply});
  });
  await assert.rejects(gw.submitVerified(base,batch),/Suite 04 transfer/);
  for(const wrong of [{submitted:true},{head:next},{projectedHeight:2},{ids:[...ids].reverse()},
    {head:{...base,network:'7'.repeat(64)}},{projectedStateRoot:'missing'},{issued:1_000_000_000_000_001}]){
    reply={...simulation,...wrong};
    await assert.rejects(gw.simulateActions(base,batch));
  }
  reply=simulation;
  assert.deepEqual(await gw.simulateActions(base,batch),simulation);
  assert.deepEqual(calls,Array(8).fill('oth_simulateActions'));
  for(const wrong of [{ids:[...ids].reverse()},{previousTip:'d'.repeat(64)},{head:{...next,votes:2}},
    {head:{...next,votes:5}},{head:{...next,transactions:1}},{simulation:true}]){
    reply={...successor,...wrong};
    await assert.rejects(gw.submitActions(base,batch),/Unconfirmed/);
  }
  reply=successor;
  assert.deepEqual(await gw.submitActions(base,batch),successor);
  assert.deepEqual(calls.slice(8),Array(7).fill('oth_submitActions'));
  await assert.rejects(gw.simulateActions(base,batch),/Stale/);
});

test('expanded SDK rejects foreign, malformed, unsigned and oversized requests before I/O',async t=>{
  const network=randomBytes(32).toString('hex'),genesis=randomBytes(32).toString('hex');
  const base={network,genesis,tip:genesis,stateRoot:'1'.repeat(64),height:0,transactions:0,votes:0,leaderOrder:[1,2,3,4]};
  const gw=new NativeGateway(genesis), wallet=generateFastWallet();
  const action={type:'createToken',name:'Test',symbol:'DEV',supply:100,network};
  const tx=signTx(wallet,1,action);
  const fetch=t.mock.method(globalThis,'fetch',async()=>{throw Error('Unexpected network request')});
  const invalid:Tx[]=[
    signTx(wallet,1,{...action,network:'7'.repeat(64)}),
    signTx(wallet,1,{...action,profile:{privateKey:'forbidden'}}),
    signTx(wallet,1,{...action,creatorFeeBps:501}),
    signTx(wallet,1,{...action,feePolicy:{mode:'creator',passphrase:'forbidden'}}),
    signTx(wallet,1,{type:'limit',amount:1,network}),
    signTx(wallet,1,{type:'call',id:'CTR_'+'A'.repeat(64),input:2**31,network}),
    {...tx,signature:''},{...tx,id:'D'.repeat(64)},{...tx,action:{...action,supply:99}},
  ];
  for(const offset of [0,1,3310]){
    const bytes=Buffer.from(tx.signature,'base64');
    bytes[offset]^=1;
    invalid.push({...tx,signature:bytes.toString('base64')});
  }
  for(const bad of invalid){
    await assert.rejects(gw.simulateActions(base,[bad]),/Suite 04 action/);
    await assert.rejects(gw.submitActions(base,[bad]),/Suite 04 action/);
  }
  await assert.rejects(gw.simulateActions(base,[tx,tx]),/Duplicate/);
  await assert.rejects(gw.simulateActions(base,[]),/1 to 48/);
  await assert.rejects(gw.simulateActions(base,Array(49).fill(tx)),/1 to 48/);
  const media={type:'publish',network,kind:'video',title:'Fixture',caption:'',digest:'f'.repeat(64),
    mime:'video/mp4',size:1200000,data:'A'.repeat(1600000)};
  await assert.rejects(gw.simulateActions(base,[signTx(wallet,1,media),signTx(wallet,2,media)]),/3 MiB/);
  assert.equal(fetch.mock.callCount(),0);
});

test('native SDK captures all 47 gateway action shapes in one signed, simulated batch',async t=>{
  // Schema coverage only. The gateway handles actual execution and accounting.
  const wallet=generateFastWallet(),to=generateFastWallet().address,other=generateFastWallet().address;
  const network=randomBytes(32).toString('hex'),genesis=randomBytes(32).toString('hex');
  const base={network,genesis,tip:genesis,stateRoot:'1'.repeat(64),height:0,transactions:0,votes:0,leaderOrder:[1,2,3,4,5,6,7]};
  const id='E'.repeat(64),symbol='DEV',name='item.oth',revision=id,amount=2,expiresAt=2000;
  const digest='b'.repeat(64),title='Example',reference='TEST',validator=7;
  const market={symbol,oth:2,token:1},liquidity={...market,shares:1,expiresAt};
  const order={...market,side:'buy',maxCreatorFeeMilliPct:950,expiresAt};
  const rows:Action[]=[
    {type:'transfer',to,amount},{type:'multiTransfer',payments:[{to,amount}]},
    {type:'stake',validator,amount},{type:'unstake',validator,amount},{type:'claimRewards'},{type:'mine',epoch:0,solution:0},
    {type:'createToken',symbol,name:'Demo',supply:12},{type:'sendToken',symbol,to,amount},
    {type:'approveToken',symbol,spender:to,amount,expiresAt,expected:0},
    {type:'transferFromToken',symbol,owner:other,to,amount,expected:1},{type:'revokeToken',symbol,spender:to,expected:1},
    {type:'burnToken',symbol,amount},{type:'lockToken',symbol,amount,unlockAt:1000},{type:'unlockToken',symbol,id},
    {type:'issueNft',name:'Mint'},{type:'transferNft',id,to},{type:'createPool',...market},
    {type:'swap',symbol,side:'sell',amount,minOut:1,expiresAt},{type:'addLiquidity',...liquidity},{type:'removeLiquidity',...liquidity},
    {type:'swapRoute',symbol,outputSymbol:'OUT',amount,minBridge:1,minOut:1,expiresAt,sellFeeCap:400,buyFeeCap:400},
    {type:'placeOrder',...order},{type:'fillOrder',...order,id},{type:'cancelOrder',id},
    {type:'createEscrow',to,amount,unlockAt:1000,expiresAt},{type:'claimEscrow',id},{type:'refundEscrow',id},
    {type:'fundStream',reference,to,symbol:'OTH',amount,startsAt:1,cliffAt:2,endsAt:3},{type:'claimStream',id},
    {type:'fundMilestone',reference,to,amount,stages:2,expiresAt},{type:'releaseMilestone',id,stage:1},{type:'refundMilestone',id},
    {type:'publish',kind:'text',title,caption:'hi',mime:'text/plain',digest,size:2,data:''},
    {type:'registerName',name},{type:'renewName',name,revision},{type:'offerName',name,revision,to},
    {type:'cancelName',name,revision},{type:'acceptName',name,revision},{type:'sendName',name,revision,to,amount},
    {type:'certifyFile',title,digest,size:100,kind:'software'},{type:'revokeFile',id},{type:'requestPay',to,amount,reference,expiresAt},
    {type:'sealedNote',to,iv:'A'.repeat(16),ciphertext:'A'.repeat(24)},
    {type:'proposeChange',title,summary:'Example',category:'protocol',digest},{type:'voteChange',id,yes:false},
    {type:'deploy',name:'Sample Contract',code:'AGFzbQEAAAA='},{type:'call',id:'CTR_'+id,input:-1},
  ];
  assert.equal(new Set(rows.map(row=>row.type)).size,47);
  const batch=rows.map((action,i)=>signTx(wallet,i+1,{...action,network}));
  const ids=batch.map(tx=>tx.id);
  t.mock.method(globalThis,'fetch',async (_url:string,options:RequestInit)=>{
    const body=JSON.parse(String(options.body));
    assert.equal(body.method,'oth_simulateActions');
    assert.deepEqual(body.params,[base.tip,batch]);
    return Response.json({jsonrpc:'2.0',id:body.id,result:{head:base,simulation:true,submitted:false,ids,
      projectedHeight:1,projectedStateRoot:digest,timestamp:1,issued:200_000_000_000_000}});
  });
  const result=await new NativeGateway(genesis).simulateActions(base,batch);
  assert.deepEqual(result.ids,ids);
});

test('transfer pipeline signs at most one batch ahead and stops on an ambiguous receipt',async t=>{
  const network=randomBytes(32).toString('hex'),genesis=randomBytes(32).toString('hex');
  const start={network,genesis,tip:genesis,stateRoot:'1'.repeat(64),height:0,transactions:0,votes:0,leaderOrder:[1,2,3,4]};
  const payer=generateFastWallet(),to=generateFastWallet().address;
  const plan=[1,2,3,4,5,6,7].map(amount=>({to,amount}));
  let head=start,fail=false,submits=0;
  const signed:number[]=[];
  t.mock.method(globalThis,'fetch',async (_url:string,options:RequestInit)=>{
    const {id,params,method}=JSON.parse(String(options.body));
    const respond=(result:object)=>Response.json({jsonrpc:'2.0',id,result});
    if(method==='oth_getAccount')return respond({head,account:{address:payer.address,balance:100,staked:0,mined:0,rewards:0,nonce:8}});
    assert.equal(params[0],head.tip);
    const ids=params[1].map((tx:Tx)=>tx.id);
    if(method==='oth_simulateActions'){
      assert.equal(signed.length,submits+1);
      return respond({head,simulation:true,submitted:false,ids,projectedHeight:head.height+1,
        projectedStateRoot:'c'.repeat(64),timestamp:1,issued:200_000_000_000_000});
    }
    assert.equal(method,'oth_submitVerified');
    assert.equal(signed.length,Math.min(4,submits+2));
    submits++;
    if(fail&&submits===2)throw Error('Ambiguous delivery');
    const previousTip=head.tip;
    head={...head,tip:randomBytes(32).toString('hex'),height:head.height+1,votes:head.votes+3,transactions:head.transactions+ids.length};
    return respond({head,previousTip,ids});
  });
  const run=()=>new NativeGateway(genesis).pipelineTransfers(start,payer.address,plan,(net,nonce,rows)=>{
    signed.push(nonce);
    return signTransfers04(payer,net,nonce,rows);
  },{batchSize:2});
  const result=await run();
  assert.equal(result.ids.length,7);
  assert.equal(result.head.height,4);
  assert.deepEqual(signed,[9,11,13,15]);
  fail=true;head=start;submits=0;signed.length=0;
  await assert.rejects(run(),(e:unknown)=>e instanceof NativePipelineError&&e.confirmedIds.length===2&&e.unconfirmedIds.length===2);
  assert.equal(submits,2);
  assert.deepEqual(signed,[9,11,13]);
  head=start;
  await assert.rejects(new NativeGateway(genesis).pipelineTransfers(start,payer.address,plan,(net,nonce,rows)=>
    signTransfers04(payer,net,nonce,rows.map(row=>({...row,amount:99})))),
    (e:unknown)=>e instanceof NativePipelineError&&e.unconfirmedIds.length===0&&String(e.cause).includes('changed'));
  assert.equal(submits,2);
});

test('native reads retry one connect failure with the same ID and deadline, never a write',async t=>{
  const network='2'.repeat(64),genesis='1'.repeat(64);
  const head={network,genesis,tip:genesis,stateRoot:'3'.repeat(64),height:0,transactions:0,votes:0,leaderOrder:[1,2,3,4]};
  const payer=generateFastWallet(),to=generateFastWallet().address;
  const tx=signTx(payer,1,{type:'transfer',network,to,amount:1});
  const attempts:RequestInit[]=[];
  let mode='once';
  const gw=new NativeGateway(genesis);
  t.mock.method(globalThis,'fetch',async (_url:string,init:RequestInit)=>{
    attempts.push(init);
    const {id}=JSON.parse(String(init.body));
    if(mode==='response')return Response.json({jsonrpc:'2.0',id,result:{head:{...head,genesis:network}}});
    if(mode==='once'&&attempts.length===2)return Response.json({jsonrpc:'2.0',id,result:{head}});
    throw new TypeError('fetch failed',{cause:{code:'ETIMEDOUT',syscall:mode==='body'?'read':'connect'}});
  });
  assert.deepEqual(await gw.head(),head);
  assert.equal(attempts.length,2);
  assert.equal(attempts[0].body,attempts[1].body);
  assert.equal(attempts[0].signal,attempts[1].signal);
  mode='timeout';
  await assert.rejects(gw.head(),/fetch failed/);
  assert.equal(attempts.length,4);
  await assert.rejects(gw.submitVerified(head,[tx]),/fetch failed/);
  assert.equal(attempts.length,5);
  mode='body';
  await assert.rejects(gw.head(),/fetch failed/);
  assert.equal(attempts.length,6);
  mode='response';
  await assert.rejects(gw.head(),/Unverified/);
  assert.equal(attempts.length,7);
});

test('local lab skips an occupied port at the edge of a seven-seat RPC range',async()=>{
  const {createServer}=await import('node:net');
  const {labPorts}=await import('../tools/lab-ports.mts');
  const server=createServer();
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  try{
    const address=server.address();
    assert(address&&typeof address!=='string');
    const conflict=address.port-16;
    await assert.rejects(labPorts(7,()=>conflict),/No available/);
    await assert.rejects(labPorts(5),/Unsupported/);
    const base=await labPorts(7);
    assert.notEqual(base,conflict);
  }finally{server.close()}
});
test('early child termination rejects the native readiness wait',async()=>{
  const {spawn}=await import('node:child_process');
  const {helloLine}=await import('../tools/lab-ports.mts');
  const child=spawn(process.execPath,['-e','process.exit(1)'],{windowsHide:true});
  await assert.rejects(helloLine(child,10000),/ended before readiness/);
});

test('opt-in dense block keeps each hybrid approval, nonce and the original 48-row default',async()=>{
  const wallet=generateFastWallet(), network=randomBytes(32).toString('hex');
  const to=generateFastWallet().address;
  const plan=Array.from({length:56},(_,i)=>({to,amount:i+1,memo:'ROW '+i}));
  await assert.rejects(signTransfers04(wallet,network,20,plan),/48/);
  await assert.rejects(signDenseTransfers04(wallet,network,20,plan.concat(plan[0])),/56/);
  await assert.rejects(signDenseTransfers04(wallet,network,Number.MAX_SAFE_INTEGER-54,plan),/nonce/);
  const pending=signDenseTransfers04(wallet,network,20,plan);
  plan[55].amount=123456;
  const rows=await pending;
  assert.equal(rows.length,56);
  assert(Buffer.byteLength(JSON.stringify(rows))<=3*1024*1024);
  for(const [i,tx] of rows.entries()){
    assert.equal(tx.nonce,i+20);
    assert.equal(tx.action.amount,i+1);
    assert.equal(Buffer.from(tx.signature,'base64')[0],4);
    assert(verifyTx(tx));
  }
  assert.equal(new Set(rows.map(tx=>tx.id)).size,56);
});
