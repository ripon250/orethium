// Supervise the local full node and independently replayed read services.
// Never launch a worker, submit a transaction, listen publicly or enroll a device.
import {fork} from 'node:child_process';
import {readFileSync,existsSync,realpathSync} from 'node:fs';
import {resolve,join,relative} from 'node:path';
import {pathToFileURL} from 'node:url';
import {start,localDir} from '../server.mjs';
import {Orethium} from '../sdk/index.mjs';
import {initialize} from '../pool/coordinator.mjs';

function requireValue(ok: boolean,reason: string|undefined){if(!ok)throw Error(reason)}
const digest=(value:unknown):value is string=>typeof value==='string'&&/^[0-9a-f]{64}$/.test(value);
const portNumber=(n: number)=>Number.isSafeInteger(n)&&n>=0&&n<=65535;
const childEnv=()=>Object.fromEntries(Object.entries(process.env).filter(([k])=>
  /^(systemroot|windir|temp|tmp|lang|tz)$/i.test(k)));
const worker=new URL('../services/preview-child.mjs',import.meta.url);

function companion(config:{role:string,port:number,[key:string]:unknown}) {
  const child=fork(worker,[],{env:childEnv(),execArgv:[],windowsHide:true,stdio:['ignore','ignore','inherit','ipc']});
  let last:{at:number,port:number,connected?:boolean,height?:number,tip?:string}|undefined,closing=false,done=false,timer:NodeJS.Timeout|undefined;
  const ended=new Promise<void>(resolve=>child.once('close',()=>{
    last=undefined;done=true;resolve();
  }));
  const ready=new Promise<void>((resolve,reject)=>{
    const fail=()=>{clearTimeout(timer);reject(Error('Unable to start '+config.role+' preview'))};
    timer=setTimeout(fail,90000);
    child.once('error',fail);
    child.once('exit',fail);
    child.on('message',message=>{
      if(closing||done||!message||typeof message!=='object'||Array.isArray(message)||
         !('port' in message)||typeof message.port!=='number'||message.port===0||
         !portNumber(message.port)||(config.port&&config.port!==message.port))return;
      const heartbeat={at:Date.now(),port:message.port};
      if(config.role==='reader'){
        if(!('tip' in message)||!digest(message.tip)||!('height' in message)||
           typeof message.height!=='number'||!Number.isSafeInteger(message.height)||message.height<0||
           !('connected' in message)||typeof message.connected!=='boolean')return;
        last={...heartbeat,connected:message.connected,height:message.height,tip:message.tip};
      }else last=heartbeat;
      clearTimeout(timer);resolve();
    });
    child.send(config,err=>{if(err)fail()});
  });
  return {
    ready,
    state(){
      if(!last)return {online:false};
      return {...last,online:!done&&Date.now()-last.at<7000};
    },
    async close(){
      if(closing||done)return ended;
      clearTimeout(timer);closing=true;
      if(child.connected)child.send('close',()=>{});
      const deadline=setTimeout(()=>{if(!done)child.kill()},6000);
      try{await ended}finally{clearTimeout(deadline)}
    }
  };
}
export async function startPreview({
  dir=process.env.OTH_DATA||localDir,
  port=Number(process.env.OTH_PORT||19748),readerPort=Number(process.env.OTH_READER_PORT||19749),
  poolDir=process.env.OTH_POOL_DIR,dashboardPort=Number(process.env.OTH_DASH_PORT||19849),
  password=process.env.OTH_KEY_PASSWORD,poolPassword=process.env.OTH_POOL_PASSWORD,
  expectedGenesis=process.env.OTH_GENESIS,
}={}){
  const ports=[port,readerPort,...(poolDir?[dashboardPort]:[])];
  requireValue(ports.every(portNumber),'Invalid port');
  requireValue(new Set(ports.filter(Boolean)).size===ports.filter(Boolean).length,'Use distinct local service ports');
  dir=resolve(dir);
  const record=join(dir,'network','committee.json');
  const readPin=()=>JSON.parse(readFileSync(record,'utf8')).genesis;
  if(expectedGenesis!==undefined){
    requireValue(digest(expectedGenesis)&&existsSync(record)&&readPin()===expectedGenesis,
      'The selected data directory does not match OTH_GENESIS');
  }
  if(poolDir) {
    poolDir=resolve(poolDir);
    const canonical=(path: string)=>existsSync(path)?realpathSync.native(path):path;
    requireValue(relative(canonical(dir),canonical(poolDir))!=='','Use an independent pool directory');
    if(!existsSync(join(poolDir,'pool.sqlite'))&&process.platform!=='win32')
      requireValue(typeof poolPassword==='string'&&poolPassword.length>=16,'Set OTH_POOL_PASSWORD before initializing a pool');
  }
  let node:Awaited<ReturnType<typeof start>>|undefined,reader:ReturnType<typeof companion>|undefined,pool:ReturnType<typeof companion>|undefined,ending;
  function companions(){return {reader:reader?.state()??{online:false},pool:pool?.state()??null}}
  function close(){
    ending ??= (async()=>{
      await Promise.allSettled([pool?.close(),reader?.close()]);
      await node?.close();
    })();
    return ending;
  }
  try {
    node=await start({dir,port,password,hybridValidators:4,companions});
    const pin=readPin(),client=new Orethium(node.url);
    const network=await client.network();
    requireValue(digest(pin)&&pin===network.genesis&&network.validatorSuite===4,'Network pin mismatch');
    reader=companion({role:'reader',url:node.url,pin,port:readerPort});
    await reader.ready;
    if(poolDir){
      if(!existsSync(join(poolDir,'pool.sqlite')))await initialize(poolDir,client,poolPassword);
      pool=companion({role:'pool',url:node.url,dir:poolDir,port:dashboardPort,network:network.network});
      await pool.ready;
    }
    return {url:node.url,pin,companions,close};
  } catch(e){
    await close();throw e;
  }
}
if(process.argv[1]&&pathToFileURL(process.argv[1]).href===import.meta.url){
  requireValue(process.argv.length===2||(process.argv.length===3&&process.argv[2]==='--pool'),
    'Usage: node tools/preview.mjs [--pool]');
  const poolDir=process.env.OTH_POOL_DIR||(process.argv[2]==='--pool'
    ?resolve(process.env.OTH_DATA||localDir)+'-pool':undefined);
  const {requireRustVotes}=await import('../network/runtime.mts');
  requireRustVotes();
  const service=await startPreview({poolDir});
  const {reader,pool}=service.companions();
  if(!('port' in reader) || (pool && !('port' in pool))) {
    await service.close();
    throw Error('Preview companion closed during startup');
  }
  console.log('Orethium local preview · test assets only');
  console.log('Website      '+service.url+'/');
  console.log('Operations   '+service.url+'/operations');
  console.log('Explorer     http://127.0.0.1:'+reader.port+'/explorer');
  if(pool)console.log('Pool viewer  http://127.0.0.1:'+pool.port+'/');
  console.log('No mining active. Press Ctrl+C to stop all preview services.');
  for(const name of ['SIGINT','SIGTERM'])process.once(name,()=>service.close());
}
