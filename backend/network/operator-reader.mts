import type { Lineage } from './operator-handoff.mjs';
import type { Block } from './protocol.mjs';
import type { DevState } from '../records.mjs';
interface SourceTarget {apiPort:number;planPin:string}
import type {PublicReply} from '../records.mjs';
// Adapt a local standalone validator to the existing verifying Explorer.
// No private directory access, proxying, credentials or write methods.
import {get} from 'node:http';
import {pathToFileURL} from 'node:url';
import {startReader} from '../services/reader.mjs';
import {FAST} from '../ledger/envelope.mjs';
import {check,committeeIds,quorumFor} from './protocol.mjs';
import {inspectPlan} from './server-ceremony.mjs';

const digest=(value:unknown)=>typeof value==='string' && /^[a-f0-9]{64}$/.test(value);
const validPort=(n:number)=>Number.isInteger(n) && n>=1024 && n<=65535;
const host='127.0.0.1';

function readJSON<T extends object=PublicReply>(port:number,path:string,limit:number) {
  return new Promise<T>((resolve,reject)=>{
    const req=get({hostname:host,port,path,agent:false,family:4,signal:AbortSignal.timeout(10000)});
    const fail=()=>{
      req.destroy();
      reject(Error('Unavailable or malformed local validator response'));
    };
    req.on('error',fail);
    req.once('response',res=>{
      res.on('error',fail);
      if (res.statusCode!==200 || res.socket.remoteAddress!==host ||
          res.headers['content-type']?.split(';')[0]!=='application/json' ||
          Number(res.headers['content-length'])>limit) return fail();
      let size=0;
      const chunks:Buffer[]=[];
      res.on('data',chunk=>{
        size+=chunk.length;
        if (size>limit) return fail();
        chunks.push(chunk);
      });
      res.on('end',()=>{
        try {
          if(!res.complete || !size || size>limit) return fail();
          const body=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(Buffer.concat(chunks)));
          if (!body || Object.getPrototypeOf(body)!==Object.prototype) return fail();
          resolve(body);
        } catch {fail();}
      });
    });
  });
}

export function operatorSource({apiPort,planPin}:SourceTarget) {
  check(validPort(apiPort),'Expected local validator API port');
  check(digest(planPin),'Supply the approved configuration pin');
  let pinned:{ids:readonly number[];threshold:number;network:string}|undefined;
  function checkPlan(record:Pick<PublicReply,"pin"|"validatorSuite">) {
    check(record.pin===planPin && record.validatorSuite===FAST,'Operator pin or signing suite mismatch');
  }
  const source=Object.freeze({
    planPin,
    async request(path:string) {
      check(path==='committee','Only public committee metadata is available');
      const data=await readJSON<Pick<PublicReply,'keys'|'pin'|'generation'|'validatorSuite'>&{genesis:DevState}>(apiPort,'/committee',256*1024);
      checkPlan(data);
      const lineage=await readJSON<Lineage>(apiPort,'/lineage',16*1024*1024);
      const active=lineage.transitions?.at(-1)?.proposal??lineage.origin;
      inspectPlan(active,planPin);
      check(data.generation===lineage.transitions?.length && (active.previous?.sequence??0)===data.generation &&
        active.network===data.genesis.network && active.members.length===data.keys.length &&
        active.members.every((member,i)=>member.publicKey===data.keys[i]),
        'Unexpected operator history');
      pinned={ids:committeeIds(active.members.length),threshold:quorumFor(active.members.length),network:active.network};
      return data.generation?{keys:data.genesis.validatorKeys,genesis:data.genesis,lineage}:{keys:data.keys,genesis:data.genesis};
    },
    async status() {
      if(!pinned)await source.request('committee');
      const data=await readJSON(apiPort,'/status',64*1024);
      checkPlan(data);
      check(data.network===pinned!.network,'Operator network changed');
      const {ids,threshold}=pinned!;
      const links=data.links;
      const age=Date.now()-data.lastSync;
      check(data.apiPort===apiPort && data.apiHost===host && data.ready===true &&
        ids.includes(data.id) && data.quorum===threshold && Array.isArray(links) &&
        links.length>=threshold-1 && new Set(links).size===links.length &&
        links.every(id=>id!==data.id && ids.includes(id)) &&
        Number.isSafeInteger(data.lastSync) && age>=-30000 && age<=45000,
        'Validator is unavailable, stale or lacks a quorum');
      check(digest(data.network) && digest(data.hash) && Number.isSafeInteger(data.height) &&
        data.height>=0,'Malformed validator checkpoint');
      return {height:data.height,network:data.network,tip:data.hash};
    },
    async block(height:number) {
      check(Number.isSafeInteger(height) && height>=1 && height<=999999999999999,'Invalid block height');
      return readJSON<Block>(apiPort,'/block/'+height,8*1024*1024);
    }
  });
  return source;
}

export function startOperatorReader({apiPort,planPin,pin,port=19750,pollMs=1500}:SourceTarget & {pin:string;port?:number;pollMs?:number}) {
  check(digest(pin),'Supply the trusted genesis hash');
  check((port===0 || validPort(port)) && port!==apiPort,'Expected a separate reader port');
  return startReader({source:operatorSource({apiPort,planPin}),pin,port,pollMs});
}

if (process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href) {
  try {
    const [a,planPin,pin,b='19750',...extra]=process.argv.slice(2);
    check(!extra.length && /^\d{4,5}$/.test(a) && /^\d{4,5}$/.test(b) &&
      validPort(Number(a)) && validPort(Number(b)),
      'Use node network/operator-reader.mjs <validator-api-port> <plan-pin> <genesis> [reader-port]');
    const reader=await startOperatorReader({apiPort:Number(a),planPin,pin,port:Number(b)});
    console.log('Verified local operator Explorer and read-only RPC at '+reader.url+'/explorer');
    for(const signal of ['SIGINT','SIGTERM'])process.once(signal,()=>reader.close());
  } catch (error) {
    console.error(error instanceof Error ? error.message : 'Operator reader failed');
    process.exitCode=1;
  }
}
