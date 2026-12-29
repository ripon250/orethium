import {randomBytes} from 'node:crypto';
import {loginStatement} from '../web/proof-format.js';
import {isHybrid} from '../web/envelope.js';
import {keyVersion,addressFromPublicKey} from '../ledger/signatures.mjs';
import {verifyLogin} from '../sdk/proofs.mjs';
const nonce=()=>randomBytes(32).toString('hex');
const invalid=()=>{throw Error('Invalid, expired or already used sign-in request')};
function insert<K,V>(map:Map<K,V>,key:K,value:V){
  if(map.size>=256)map.delete(map.keys().next().value!);
  map.set(key,value);
}
// Read-only proof of possession. These short-lived handles are accepted only
// here. No spending, administration, recovery or relay code depends on them.
export function identityService(context:()=>{network:string,origin:string},now=Date.now){
  const pending=new Map(),active=new Map();
  return async function auth(path:string,data:{address:string,publicKey:string,proof:Record<string,string>,session:string}){
    const {origin,network}=context(),time=now();
    for(const [key,entry] of pending)if(entry.createdAt+120000<=time)pending.delete(key);
    for(const [key,entry] of active)if(entry.expiresAt<=time)active.delete(key);
    if(path==='/api/auth/challenge'){
      const {address,publicKey}=data;
      if(Object.keys(data).length!==2||!isHybrid(keyVersion(publicKey))||addressFromPublicKey(publicKey)!==address)invalid();
      const challenge={format:'OTH-LOGIN-1',origin,network,createdAt:time,address,publicKey,
        nonce:nonce(),message:loginStatement,file:null};
      insert(pending,challenge.nonce,challenge);
      return {challenge:{...challenge},expiresAt:time+120000};
    }
    if(path==='/api/auth/verify'){
      const packet=data.proof, challenge=pending.get(packet?.nonce);
      if(!challenge||Object.keys(data).length!==1)invalid();
      pending.delete(packet.nonce);
      if(time<challenge.createdAt||Object.keys(challenge).some(k=>packet[k]!==challenge[k]))invalid();
      try{await verifyLogin(packet,{origin,network})}catch{invalid()}
      if(now()>=time+600000||now()>=challenge.createdAt+120000)invalid();
      const session=nonce(),info={address:challenge.address,origin,network,expiresAt:time+600000,scope:'identity:read'};
      insert(active,session,info);
      return {...info,session};
    }
    const info=active.get(data.session);
    if(Object.keys(data).length!==1||!info||info.origin!==origin||info.network!==network)invalid();
    if(path==='/api/auth/session')return {...info};
    if(path==='/api/auth/logout'){active.delete(data.session);return {signedOut:true}}
    throw Error('Unknown identity method');
  };
}
