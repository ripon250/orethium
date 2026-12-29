import type {Transaction} from '../records.mjs';
import type {ReadNetwork,SlimBlock} from './http.mjs';
interface GatewayConfig {profile:string;pin:string;planPin:string;origins:readonly string[]}
interface Mirror extends ReadNetwork {
  generation():number;
  status():{height:number,tip:string};
  sync():Promise<unknown>;
}
type Confirmation = SlimBlock & {blockTransactions?:number,index?:number};
interface Submission {txs:Transaction[];resolve:(value:Confirmation)=>void;reject:(error:unknown)=>void}
import {setTimeout as delay} from 'node:timers/promises';
import {check,identity} from '../network/protocol.mjs';
import {applyBlockAsync,keyVersion} from '../ledger/index.mjs';
import {isHybrid} from '../ledger/envelope.mjs';
import {slimBlock} from './http.mjs';

// All endpoints are local standalone operator APIs, or local ends of private
// tunnels. No wallet, HTTP session header or administrative request is forwarded.
const digest=(x:unknown)=>typeof x==='string'&&/^[a-f0-9]{64}$/.test(x);
export function gatewayProfile({profile,pin,planPin,origins}:GatewayConfig){
  check(['testnet','devnet'].includes(profile),'Choose devnet or isolated testnet. Mainnet is disabled');
  check(digest(pin)&&digest(planPin),'Both independent pins are required');
  check(Array.isArray(origins)&&origins.length>=2&&origins.length<=(profile==='devnet'?4:7)&&
    new Set(origins).size===origins.length,'Use distinct operator endpoints');
  for(const url of origins)check(typeof url==='string'&&/^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}$/.test(url)&&
    new URL(url).origin===url,'Supply exact loopback origins');
  return Object.freeze({profile,pin,planPin,origins:Object.freeze([...origins])});
}

async function request(origin:string,path:string,payload?:string|null){
  const response=await fetch(origin+path,{
    ...(payload?{method:'POST',body:payload,headers:{'content-type':'application/json'}}:{}),
    signal:AbortSignal.timeout(payload?6000:1300),redirect:'error'
  });
  if(!response.ok||response.headers.get('content-type')?.split(';')[0]!=='application/json'){
    await response.body?.cancel();
    throw Error('Operator unavailable');
  }
  const chunks=[];
  let bytes=0;
  for await(const chunk of response.body!){
    bytes+=chunk.length;
    check(bytes<=65536,'Operator response too large');
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

export function dispatcher(config:GatewayConfig,mirror:Mirror){
  const {profile,pin,planPin,origins}=gatewayProfile(config);
  const genesis=mirror.genesis();
  const count=profile==='testnet'?7:4;
  check((genesis.profile??'devnet')===profile&&genesis.validatorKeys.length===count&&
    genesis.validatorKeys.every(k=>keyVersion(k)===4)&&mirror.block(0)!.hash===pin,'Wrong operator profile');
  let lastWriter:number|null=null;
  const stats={grouped:0,requests:0,blocks:0,failovers:0};
  async function endpoints(){
    return Promise.all(origins.map(async (origin,index)=>{
      try{
        const s=await request(origin,'/status',null);
        check(s.pin===planPin&&s.network===genesis.network&&s.generation===mirror.generation()&&s.validatorSuite===4&&
          Number.isInteger(s.id)&&s.id>=1&&s.id<=count&&s.quorum===(count===7?5:3)&&
          s.apiHost==='127.0.0.1'&&s.apiPort===Number(new URL(origin).port)&&
          s.identity===identity(mirror.publicKeys()[s.id-1])&&
          Number.isSafeInteger(s.height)&&s.height>=0&&digest(s.hash),'Wrong operator');
        return {index,id:s.id,ready:s.ready===true,height:s.height,hash:s.hash};
      }catch{return {index,id:null,ready:false,height:null,hash:null}}
    }));
  }
  function receipt(after:number,txs:Transaction[]){
    const head=mirror.status().height;
    check(head-after<=256,'Concurrent history advanced. Reconcile original IDs');
    for(let i=after+1;i<=head;i++){
      const b=mirror.block(i)!;
      if(!b.txs.some(t=>t.id===txs[0].id))continue;
      check(b.txs.length===txs.length&&txs.every((tx,j)=>tx.id===b.txs[j].id),
        'Unexpected settlement order. Reconcile original IDs');
      return slimBlock(b);
    }
  }
  async function simulate(txs:Transaction[]){
    check(Array.isArray(txs)&&txs.length>=1&&txs.length<=64&&
      txs.every(t=>t?.action?.network===genesis.network&&isHybrid(keyVersion(t.publicKey))),
      'Expected 1–64 hybrid transactions on this network');
    check(Buffer.byteLength(JSON.stringify({txs}))<=1048576,'Operator request exceeds 1 MiB');
    const s=mirror.state();
    const after=await applyBlockAsync(s,txs,s.height+1,Math.max(Date.now(),s.timestamp+1));
    const from=txs[0].from,account=after.accounts[from];
    return {from,available:account?.balance??0,staked:account?.staked??0};
  }
  async function submit(txs:Transaction[]){
    // Reuse the same signed bytes on uncertain delivery. The nonce and
    // transaction ID cannot change. A POST response alone is never finality.
    const wire=JSON.stringify({txs}),start=mirror.status().height;
    let tries=0;
    for(const peer of await endpoints()){
      if(!peer.ready){stats.failovers++;continue}
      const {height,tip}=mirror.status();
      if(peer.height!==height||peer.hash!==tip)continue;
      if(++tries>1)stats.failovers++;
      try{await request(origins[peer.index],'/submit',wire)}catch{/* reconcile via independent replay */}
      for(let round=0;round<3;round++){
        if(round)await delay(120);
        try{await mirror.sync()}catch{continue}
        const block=receipt(start,txs);
        if(block){lastWriter=peer.index;stats.blocks++;return block}
      }
      if(mirror.status().height!==start)break;
    }
    throw Error('No confirmed receipt. Check the original IDs before signing again');
  }
  // Coalesce only separate single-transfer requests with disjoint accounts.
  // A client-supplied atomic list always keeps its own block. An invalid
  // transfer is isolated before submission and cannot poison its neighbors.
  const pending:Submission[]=[];
  let draining=false,closed=false,finished:(()=>void)|undefined;
  async function drain(){
    if(draining)return;
    draining=true;
    try{
      while(pending.length){
        const group=[pending.shift()!];
        const pair=(x:Submission)=>[x.txs[0].from,x.txs[0].action?.to];
        const single=(x:Submission)=>x.txs.length===1&&x.txs[0]?.action?.type==='transfer';
        if(single(group[0])){
          const busy=new Set(pair(group[0]));
          while(pending.length&&group.length<16&&single(pending[0])){
            const keys=pair(pending[0]);
            if(keys.some(k=>busy.has(k)))break;
            keys.forEach(k=>busy.add(k));
            group.push(pending.shift()!);
          }
        }
        try{
          check(!closed,'Gateway closing');
          await mirror.sync();
          const txs=group.flatMap(x=>x.txs);
          try{await simulate(txs)}
          catch(error){
            if(group.length===1)throw error;
            pending.unshift(...group.splice(1));
            await simulate(group[0].txs);
          }
          const block=await submit(group.length>1?txs:group[0].txs);
          if(group.length>1)stats.grouped+=group.length;
          group.forEach((item,i)=>item.resolve(group.length===1?block:
            {...block,txs:[block.txs[i]],blockTransactions:block.txs.length,index:i}));
        }catch(error){group.forEach(x=>x.reject(error))}
      }
    }finally{draining=false;finished?.()}
  }
  return {
    simulate,endpoints,
    metrics:()=>({...stats,lastWriter,queue:pending.length}),
    send(txs:Transaction[]){
      check(!closed&&pending.length<64&&Array.isArray(txs)&&txs.length>0&&txs.length<=64,'Invalid or busy gateway');
      const frozen=structuredClone(txs);
      stats.requests++;
      return new Promise<Confirmation>((resolve,reject)=>{
        pending.push({txs:frozen,resolve,reject});
        if(!draining&&pending.length===1)setTimeout(drain,16);
      });
    },
    async close(){
      closed=true;
      if(draining||pending.length)await new Promise<void>(resolve=>{finished=resolve});
    }
  };
}
