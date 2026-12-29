import {check} from '../network/protocol.mjs';
import {emissionStatus} from '../ledger/emission.mjs';
import {integrationViews} from './connect.mjs';
import {listenReader} from './reader.mjs';
import {mirrorStore} from './mirror-store.mjs';
import {mirrorSources} from './mirror-source.mjs';
export {verifyCommunitySnapshot} from './mirror-store.mjs';

export async function openMirror({dir,pin,mode='full',retain=128,sources=[]}:{dir:string,pin:string,mode?:string,retain?:number,sources?:(string|{origin:string,planPin:string})[]}){
  const controller=new AbortController();
  const peers=mirrorSources(sources,pin,controller.signal);
  const store=mirrorStore({dir,pin,mode,retain});
  const {net}=store;
  const started=Date.now();
  let connected=false,sourceIndex:number|null=null,lastSync:number|null=null;
  let syncing:Promise<ReturnType<typeof status>>|undefined,closing:Promise<void>|undefined,integrations:ReturnType<typeof integrationViews>|undefined;
  function status(){
    const common={version:'0.11.0',role:'observer',mode,genesis:pin,started,connected,sourceIndex,sourceCount:peers.length,
      lastSync,readOnly:true,verified:store.initialized(),publicLaunch:false};
    if(!store.initialized())return {...common,network:null,height:null,tip:null,firstHeight:null};
    integrations??=integrationViews(net,{readOnly:true});
    const s=net.state(),firstHeight=net.firstHeight();
    return {...integrations.query('oth_network'),...common,firstHeight,pruned:firstHeight>1,generation:net.generation(),
      validators:[],treasury:s.treasury,supply:s.supply,issued:s.issued,recentPerformance:net.performance(),
      emission:emissionStatus(s,Math.max(Date.now(),s.timestamp))};
  }
  async function refresh(){
    check(peers.length,'No providers configured for synchronization');
    const probes=await Promise.allSettled(peers.map(peer=>peer.probe()));
    const candidates=probes.filter(p=>p.status==='fulfilled').map(p=>p.value)
      .sort((a,b)=>b.height-a.height||Number(b.connected)-Number(a.connected));
    const failures=probes.filter(p=>p.status==='rejected').map(p=>p.reason);
    for(const peer of candidates){
      controller.signal.throwIfAborted();
      try{
        await store.ingest(peer,controller.signal);
        connected=peer.connected;sourceIndex=peer.index;lastSync=Date.now();
        return status();
      }catch(error){failures.push(error)}
    }
    throw new AggregateError(failures,'No provider supplied a compatible, verified extension');
  }
  function sync(){
    if(controller.signal.aborted)return Promise.reject(Error('Mirror closed'));
    syncing??=refresh().catch(error=>{
      connected=false;sourceIndex=null;
      throw error;
    }).finally(()=>{syncing=undefined});
    return syncing;
  }
  function importSnapshot(input:Parameters<typeof store.importSnapshot>[0]){
    check(!controller.signal.aborted&&!syncing,'Mirror is closed or synchronizing');
    store.importSnapshot(input);
    connected=false;sourceIndex=null;
    return status();
  }
  async function shutdown(){
    controller.abort();await syncing?.catch(()=>{});store.close();
  }
  return {...net,status,sync,importSnapshot,snapshot:store.snapshot,activity:store.activity,
    historicalState:store.historicalState,checkpoint:store.checkpoint,initialized:store.initialized,close(){closing??=shutdown();return closing}};
}

function mirrorSchema(){
  const parameter=(name:string,schema:object,where='path')=>({name,schema,in:where,required:where==='path'});
  const heights=[parameter('height',{type:'integer',minimum:0})];
  const route=(summary:string,parameters:ReturnType<typeof parameter>[]=[])=>({get:{summary,parameters,responses:{
    '200':{description:'Verified observer record',content:{'application/json':{schema:{type:'object'}}}},
    '400':{description:'Invalid query or unavailable record'},'404':{description:'Unknown record'},
    '410':{description:'Pruned history'}}}});
  return {
    '/api/snapshot':route('Full signed community snapshot when complete history is retained'),
    '/api/checkpoint/{height}':route('Recorded block hash for continuity checks',heights),
    '/api/archive/state/{height}':route('State, block hash and state commitment at a retained state height',heights),
    '/api/index/address/{address}':route('Retained transactions referencing an address',[
      parameter('address',{type:'string'}),parameter('limit',{type:'integer',minimum:1,maximum:100,default:25},'query'),
      parameter('offset',{type:'integer',minimum:0,default:0},'query')]),
  };
}

// Mirror-only GET routes. Snapshot import and runtime configuration are
// deliberately unavailable over HTTP, including from the local browser.
function extraRoutes(app:Awaited<ReturnType<typeof openMirror>>,url:URL,res:import("node:http").ServerResponse,send:import("./http.mjs").Send){
  const path=url.pathname;
  const saved=/^\/api\/checkpoint\/(0|[1-9]\d{0,14})$/.exec(path);
  if(saved){
    const record=app.checkpoint(Number(saved[1]));
    if(record)send(200,record);
    else send(404,{error:'Unknown checkpoint'});
    return true;
  }
  if(path==='/api/snapshot'){
    if(app.firstHeight()>1)send(410,{error:'Pruned history. Use a full or archive mirror.'});
    else{
      res.setHeader('Content-Disposition','attachment; filename="orethium-snapshot.json"');
      send(200,app.snapshot());
    }
    return true;
  }
  const archive=/^\/api\/archive\/state\/(0|[1-9]\d{0,14})$/.exec(path);
  if(archive){
    const h=Number(archive[1]),state=app.historicalState(h);
    if(state){
      const {hash,stateRoot}=app.block(h)!;
      send(200,{height:h,hash,stateRoot,state});
    }else send(404,{error:'Unknown height or historical state unavailable'});
    return true;
  }
  if(path.startsWith('/api/index/address/')){
    send(200,app.activity(path.slice('/api/index/address/'.length),
      Number(url.searchParams.get('limit')??25),Number(url.searchParams.get('offset')??0)));
    return true;
  }
  const height=/^\/api\/(?:block|compact|credits)\/([1-9]\d{0,14})$/.exec(path);
  if(height&&Number(height[1])<app.firstHeight()){
    send(410,{error:'Pruned block',firstHeight:app.firstHeight()});
    return true;
  }
  return false;
}

export async function startMirror(options:Parameters<typeof openMirror>[0] & {port?:number,pollMs?:number}){
  const {port=19759,pollMs=3000,sources=[]}=options;
  check(Number.isInteger(port)&&port>=0&&port<=65535&&Number.isInteger(pollMs)&&pollMs>=250&&pollMs<=60000,
    'Invalid mirror port or poll interval');
  check(!sources.some(p=>(typeof p==='string'?p:p.origin)==='http://127.0.0.1:'+port),'Mirror cannot follow itself');
  const app=await openMirror(options);
  let stream:Awaited<ReturnType<typeof listenReader>>,timer:NodeJS.Timeout|undefined,closing:Promise<void>|undefined;
  try{
    if(sources.length)await app.sync().catch(error=>{if(!app.initialized())throw error});
    check(app.initialized(),'Supply providers or import a verified snapshot first');
    stream=await listenReader({net:app,port,status:app.status,metadata:app.metadata,
      extraPaths:mirrorSchema(),extra:(url,res,send)=>extraRoutes(app,url,res,send)});
    async function sync(){
      const before=app.status();
      try{return await app.sync()}
      finally{
        const after=app.status();
        if(before.tip!==after.tip||before.connected!==after.connected||before.sourceIndex!==after.sourceIndex)
          stream.publish(after.connected?'sync':'offline');
      }
    }
    if(sources.length)timer=setInterval(()=>sync().catch(()=>{}),pollMs).unref();
    async function shutdown(){
      clearInterval(timer);
      try{await stream.close()}finally{await app.close()}
    }
    return {...app,url:stream.url,sync,close(){closing??=shutdown();return closing}};
  }catch(error){await app.close();throw error}
}
