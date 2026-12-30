import type {PublicReply,DevState} from '../records.mjs';
import type {Lineage} from '../network/operator-handoff.mjs';
import type {Block} from '../network/protocol.mjs';
type Provider = string|{origin:string,planPin:string};
type Metadata = Omit<PublicReply,'genesis'> & {genesis:DevState};
export type SourcePeer = Awaited<ReturnType<ReturnType<typeof mirrorSources>[number]['probe']>>;
// Providers supply public data only. Never forward RPC, cookies, client
// credentials, validator addresses, plan details or redirects to another host.
import {get as getHTTP} from 'node:http';
import {get as getHTTPS} from 'node:https';
import {blockType,maxFrame,unpackBlock} from './compact10.mjs';
import {check,identity,quorumFor} from '../network/protocol.mjs';
import {FAST} from '../ledger/envelope.mjs';
import {handoffHeight,pinnedCommittee} from '../sdk/light10.mjs';

export const digest=(value:unknown)=>typeof value==='string'&&/^[a-f0-9]{64}$/.test(value);
const json='application/json';

function read<T extends object=Metadata>(origin:string,path:string,signal:AbortSignal,limit=256*1024,type=json){
  const url=new URL(path,origin);
  const get=url.protocol==='https:'?getHTTPS:getHTTP;
  return new Promise<T>((resolve,reject)=>{
    // Native HTTP clients omit the browser-only fetch metadata which the
    // operator's local API correctly rejects.
    // Signing and archive replay can outlive an idle connection. Keep each
    // public read independent so a socket from an earlier height cannot
    // short-circuit a subsequent provider check. Never retry a write.
    const req=get(url,{agent:false,signal:AbortSignal.any([signal,AbortSignal.timeout(10000)])},async res=>{
      try{
        check(res.statusCode===200&&res.headers['content-type']?.split(';')[0]===type&&
          !res.headers['content-encoding']&&!(Number(res.headers['content-length'])>limit),
          'Provider returned an unavailable or unexpected record');
        let size=0;
        const chunks=[];
        for await(const chunk of res){
          size+=chunk.length;
          check(size<=limit,'Provider record exceeds limit');
          chunks.push(chunk);
        }
        check(res.complete&&size>0,'Incomplete record');
        const bytes=Buffer.concat(chunks);
        resolve(type===json?JSON.parse(new TextDecoder('utf8',{fatal:true}).decode(bytes)):unpackBlock(bytes));
      }catch(error){res.destroy();reject(error)}
    });
    req.once('error',reject);
  });
}

export function mirrorSources(sources:Provider[],pin:string,signal:AbortSignal){
  check(Array.isArray(sources)&&sources.length<=12,'Use up to twelve separate mirror providers');
  const seen=new Set<string>();
  return sources.map((source,index)=>{
    const operator=typeof source!=='string';
    const {origin,planPin}=operator?source:{origin:source,planPin:undefined};
    const url=new URL(origin);
    const loopback=/^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}$/.test(origin);
    check(url.origin===origin&&!seen.has(origin)&&(loopback||url.protocol==='https:'),
      'Use distinct HTTPS origins or explicit HTTP loopback ports');
    if(operator)check(loopback&&digest(planPin),'Operator access requires a loopback endpoint and plan pin');
    seen.add(origin);
    const route=operator?'/':'/api/';
    const block=(h:number)=>operator?read<Block>(origin,'/block/'+h,signal,maxFrame):
      read<Block>(origin,'/api/compact/'+h,signal,maxFrame,blockType);
    async function probe(){
      const [meta,head]=await Promise.all([
        read<Metadata>(origin,route+'committee',signal),
        read<Omit<PublicReply,'genesis'> & {genesis?:string}>(origin,route+'status',signal)
      ]);
      const {genesis,keys,generation=0}=meta;
      check(!meta.lineage&&Number.isSafeInteger(generation)&&generation>=0&&generation<=1000&&
        (!generation||operator),'Handoffs require a separately pinned local operator');
      const rootKeys=generation?genesis.validatorKeys:keys;
      const {group,first}=pinnedCommittee({genesis,keys:rootKeys},pin);
      check(Array.isArray(keys)&&keys.length===rootKeys.length,'Committee size mismatch');
      if(operator){
        const quorum=quorumFor(keys.length);
        check([meta,head].every(v=>v.pin===planPin&&v.validatorSuite===FAST&&v.generation===generation)&&
          head.apiHost==='127.0.0.1'&&head.apiPort===Number(url.port)&&
          head.ready===true&&head.quorum===quorum&&Number.isSafeInteger(head.lastSync)&&
          Math.abs(Date.now()-head.lastSync)<=45000&&Number.isInteger(head.id)&&head.id>=1&&head.id<=keys.length&&
          head.identity===identity(keys[head.id-1])&&
          Array.isArray(head.links)&&head.links.length>=quorum-1&&new Set(head.links).size===head.links.length&&
          head.links.every(id=>Number.isInteger(id)&&id!==head.id&&id>=1&&id<=keys.length),
          'Wrong operator plan or unavailable quorum');
      }
      const tip=operator?head.hash:head.tip;
      check(head.network===genesis.network&&Number.isSafeInteger(head.height)&&head.height>=0&&
        head.height<1e15&&digest(tip)&&(!head.genesis||head.genesis===pin),'Inconsistent provider network or head');
      const handoff=async()=>{
        check(operator&&generation>0,'Missing approved generation');
        const lineage=await read<Lineage>(origin,'/lineage',signal,16*1024*1024);
        const until=handoffHeight(meta,pin,planPin,lineage);
        const member=lineage.transitions.at(-1)!.proposal.members[head.id-1];
        check(until<=head.height&&member.apiPort===head.apiPort,'Wrong operator checkpoint or endpoint');
        return {generation,planPin:planPin!,lineage,until};
      };
      return {index,block,genesis,keys:rootKeys,activeKeys:keys,group,first,generation,planPin,handoff,
        height:head.height,tip,connected:head.connected!==false};
    }
    return {origin,probe};
  });
}
