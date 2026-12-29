import type {Send} from './http.mjs';
import type {Block} from '../network/protocol.mjs';
import type {Transaction} from '../records.mjs';
type Trusted = ReturnType<typeof pinnedCommittee> & {network:string,meta:Committee};
// This adapter accepts only the disposable pilot. Its gateway session never
// leaves the node. Browser cookies, headers and arbitrary URLs never reach it.
import {request} from 'node:http';
import {isDeepStrictEqual} from 'node:util';
import {authenticatedSigners,validAddress,keyVersion} from '../ledger/signatures.mjs';
import {FAST} from '../ledger/envelope.mjs';
import {check,verifyBlockBody,verifyCertificate} from '../network/protocol.mjs';
import {pinnedCommittee} from '../sdk/light10.mjs';

const digest=(value:unknown)=>typeof value==='string'&&/^[a-f0-9]{64}$/.test(value);
const height=(value:number)=>Number.isSafeInteger(value)&&value>=0&&value<1e15;
function allowed(route:string,url:URL,write:boolean){
  if(write)return !url.search&&['demo-coins','submit'].includes(route);
  if(/^credits\/[1-9]\d{0,14}$/.test(route)){
    const q=url.searchParams;
    if(new Set(q.keys()).size!==q.size)return false;
    for(const [key,value] of q){
      if(key==='address'&&validAddress(value))continue;
      if(key==='limit'&&/^(?:[1-9]\d?|100)$/.test(value))continue;
      if(key==='offset'&&/^(?:0|[1-9]\d{0,9})$/.test(value)&&Number(value)<=2147483647)continue;
      return false;
    }
    return true;
  }
  return !url.search&&(['status','committee','providers','summary'].includes(route)||
    /^block\/(?:0|[1-9]\d{0,14})$/.test(route)||/^transaction\/[a-fA-F0-9]{64}$/.test(route)||
    route.startsWith('account/')&&validAddress(route.slice(8)));
}

// A numeric loopback endpoint and native HTTP keep this independent of proxy
// settings. No redirects, decompression, automatic retries or HTTP caching.
type BridgeData = {hash:string,network:string,address:string,token:string,tx?:{id:string,action:{network:string}}};
type Summary = BridgeData & {profile:string,genesis:string,gateway:boolean,disposable:boolean,validatorSuite:number,quorum:number,
  validatorCount:number,tip:string,height:number,sourceIndex:number,connected:number};
type Committee = BridgeData & {genesis:{profile:string,network:string},keys:string[]};
function exchange(port:number,route:string,body:string|undefined=undefined,token:string|undefined=undefined){
  const limit=route.startsWith('block/')?4*1024*1024:2*1024*1024;
  return new Promise<{code:number,data:BridgeData}>((resolve,reject)=>{
    const req=request({host:'127.0.0.1',port,path:'/api/'+route,agent:false,
      method:body?'POST':'GET',signal:AbortSignal.timeout(body?30000:8000),
      headers:body?{'content-type':'application/json','x-oth-local':token}:{}},async res=>{
      try{
        check([200,400,404].includes(res.statusCode!)&&!res.headers['content-encoding']&&
          res.headers['content-type']?.split(';')[0]==='application/json'&&
          !(Number(res.headers['content-length'])>limit),'Unexpected gateway response');
        const chunks=[];
        let size=0;
        for await(const chunk of res){
          size+=chunk.length;
          check(size<=limit,'Gateway response too large');
          chunks.push(chunk);
        }
        check(res.complete,'Incomplete gateway response');
        const data=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(Buffer.concat(chunks)));
        resolve({code:res.statusCode!,data});
      }catch(error){res.destroy();reject(error)}
    });
    req.once('error',reject);
    req.end(body);
  });
}

function certified(chain:Trusted,block:Block,h:number){
  check(block.height===h,'Unexpected block height');
  if(h===0)return check(isDeepStrictEqual(block,chain.first),'Unexpected genesis');
  verifyBlockBody(block);
  verifyCertificate(chain.group,block);
  check((h!==1||block.prevHash===chain.first.hash)&&
    block.txs.every(tx=>tx.action?.network===chain.network),'Incorrect network');
}

export function testnetBridge(port:number,expected:string|undefined=undefined){
  check(Number.isInteger(port)&&port>=0&&port<=65535,'Invalid OTH_TESTNET_PORT');
  check(expected===undefined||digest(expected),'Invalid OTH_TESTNET_GENESIS');
  const read=async <T extends BridgeData=BridgeData>(route:string):Promise<T>=>{
    const {code,data}=await exchange(port,route);
    check(code===200,'Pilot unavailable');
    return data as T;
  };
  // Pin one committee per running main server, even across browser reloads.
  // The first read verifies both the allocation and a signed pilot tip.
  let trusted:Trusted|undefined,opening:Promise<Trusted>|undefined;
  async function pin(s:Summary){
    const meta=await read<Committee>('committee');
    check(meta.keys?.length===7&&meta.genesis.profile==='testnet'&&meta.genesis.network===s.network,
      'Unexpected testnet committee');
    const chain={...pinnedCommittee(meta,s.genesis),meta,network:s.network};
    const block=await read<BridgeData & Block>('block/'+s.height);
    certified(chain,block,s.height);
    check(block.hash===s.tip,'Pilot head mismatch');
    return chain;
  }
  async function identify(){
    const s=await read<Summary>('status');
    check(s.profile==='testnet'&&s.gateway===true&&s.disposable===true&&s.validatorSuite===FAST&&
      s.quorum===5&&s.validatorCount===7&&digest(s.network)&&digest(s.genesis)&&digest(s.tip)&&
      height(s.height)&&s.height>0&&(!expected||expected===s.genesis),'Unexpected testnet');
    if(!trusted){
      opening??=pin(s).finally(()=>{opening=undefined});
      trusted=await opening;
    }
    check(trusted.first.hash===s.genesis&&trusted.network===s.network,'Testnet changed');
    return s;
  }
  let pending=0;
  return async(url:URL,send:Send,body:{to?:string,txs?:Transaction[]}|undefined=undefined)=>{
    const route=url.pathname.slice('/api/testnet/'.length);
    if(!allowed(route,url,!!body))return send(404,{error:'Unknown testnet endpoint'});
    const overview=route==='summary';
    if(overview&&(!port||pending>=24))return send(200,{available:false});
    if(!port)return send(503,{error:'The local testnet is disabled.'});
    if(pending>=24)return send(503,{error:'The local testnet is busy.'});
    pending++;
    try{
      const s=await identify();
      if(overview){
        const {profile,connected,quorum,height,tip,sourceIndex}=s;
        const providers=await read('providers');
        check(Array.isArray(providers)&&providers.length===7,'Invalid providers');
        return send(200,{available:true,status:{profile,connected,quorum,height,tip,sourceIndex},providers});
      }
      if(route==='status')return send(200,s);
      if(route==='committee')return send(200,trusted!.meta);
      let token;
      if(body){
        if(Object.keys(body).length!==1)return send(400,{error:'Unexpected testnet request fields'});
        if(route==='demo-coins'){
          if(!validAddress(body.to))return send(400,{error:'Invalid testnet address'});
        }else{
          try{
            check(Array.isArray(body.txs)&&body.txs.length>=1&&body.txs.length<=64&&
              body.txs.every(tx=>tx?.action?.network===s.network&&
              ['transfer','multiTransfer'].includes(tx.action.type)&&keyVersion(tx.publicKey)===FAST),
            'Invalid payment');
            await authenticatedSigners(body.txs);
          }catch{return send(400,{error:'Use valid hybrid 04 payments signed for this testnet.'})}
        }
        token=(await read('session')).token;
        check(digest(token),'Invalid gateway session');
      }
      const {code,data}=await exchange(port,route+url.search,body?JSON.stringify(body):undefined,token);
      if(code!==200)return send(code,{error:code===404?'Unknown testnet record':
        body?'Payment rejected. Check the original transaction ID before retrying.':'Invalid or missing testnet record.'});
      if(route.startsWith('block/'))certified(trusted!,data as BridgeData & Block,Number(route.slice(6)));
      if(route.startsWith('account/'))check(route==='account/'+data.address,'Wrong account');
      if(route.startsWith('transaction/'))check(data.tx?.id===route.slice(12).toUpperCase()&&
        data.tx.action.network===s.network,'Wrong transaction');
      if(route.startsWith('credits/'))check(data.network===s.network,'Wrong credit network');
      return send(200,data);
    }catch{
      if(overview)return send(200,{available:false});
      return send(503,{error:'Cannot verify the local testnet. Check the pilot and its genesis pin.'});
    }finally{pending--}
  };
}
