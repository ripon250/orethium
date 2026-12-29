type GatewayOptions=Parameters<typeof import('../backend/services/dispatch.mjs').gatewayProfile>[0]&{
  dir:string; port?:number; sitePort?:number; demoWallet?:Parameters<typeof signTx>[0]
};
import {fixtureValue} from './fixture.mjs';
import {once} from 'node:events';
import {createServer} from 'node:http';
import {randomBytes} from 'node:crypto';
import {pathToFileURL,fileURLToPath} from 'node:url';
import {resolve,join} from 'node:path';
import {dispatcher,gatewayProfile} from '../services/dispatch.mjs';
import {openMirror} from '../services/mirror.mjs';
import {integrationViews} from '../services/connect.mjs';
import {openCatalog} from '../services/catalog.mjs';
import {liveUpdates} from '../services/stream.mjs';
import {rpcBatch} from '../services/rpc.mjs';
import {sendCompactBlock} from '../services/compact10.mjs';
import {assert,body,securityHeaders,serveWeb,slimBlock} from '../services/http.mjs';
import {emissionStatus} from '../ledger/emission.mjs';
import {validAddress,signTx,UNIT} from '../ledger/index.mjs';

const root=fileURLToPath(new URL('../',import.meta.url));
const host='127.0.0.1';
export async function startGateway(options:GatewayOptions){
  const {pin,planPin,profile,origins}=gatewayProfile(options);
  const {dir,port=19760,demoWallet,sitePort}=options;
  if(sitePort!==undefined)assert(demoWallet&&Number.isInteger(sitePort)&&sitePort>0&&sitePort<=65535&&sitePort!==port,'Invalid local site port');
  assert(!demoWallet||profile==='testnet','This faucet is limited to the disposable testnet');
  assert(typeof dir==='string'&&dir.length&&Number.isInteger(port)&&port>=0&&port<65536,'Invalid gateway home or port');
  assert(!origins.includes('http://'+host+':'+port),'Gateway cannot monitor itself');
  const mirror=await openMirror({dir:join(resolve(dir),profile,pin),pin,mode:'full',
    sources:origins.map(origin=>({origin,planPin}))});
  let timer:NodeJS.Timeout|undefined,server:ReturnType<typeof createServer>|undefined,events:ReturnType<typeof liveUpdates>|undefined,writer:ReturnType<typeof dispatcher>|undefined,busy:Promise<unknown>|undefined,closed=false;
  async function close(){
    closed=true;
    clearInterval(timer);
    events?.close();
    if(server?.listening)await new Promise(ok=>fixtureValue(server).close(ok));
    await writer?.close();
    await busy;
    await mirror.close();
  }
  try{
    await mirror.sync();
    writer=dispatcher({profile,pin,planPin,origins},mirror);
    const genesis=mirror.genesis();
    const token=randomBytes(32).toString('hex');
    const net={...mirror,*blocks(){for(let h=0;h<=mirror.height();h++)yield mirror.block(h)}};
    const views=integrationViews(net),catalog=openCatalog(net,slimBlock);
    const started=Date.now();
    const status=()=>{
      const s=net.state(),m=mirror.status();
      return {...views.query('oth_network'),version:'0.11.0',started,validators:[],profile,disposable:!!demoWallet,connected:m.connected,sourceIndex:m.sourceIndex,
        gateway:true,generation:net.generation(),providers:origins.length,dispatch:fixtureValue(writer).metrics(),epoch:s.economy.epoch,
        networkBits:s.difficulty?.bits??18,treasury:s.treasury,supply:s.supply,issued:s.issued,
        payoutCap:s.profile==='testnet'&&(!s.payoutUpgrade||s.payoutUpgrade.height>s.height+1)?512:2048,
        emission:emissionStatus(s,Math.max(Date.now(),s.timestamp)),recentPerformance:net.performance()};
    };
    let announced=net.tipHash();
    function notify(){
      if(!closed&&announced!==net.tipHash()){
        announced=net.tipHash();
        fixtureValue(events).publish('sync');
      }
    }
    const mutate=async(path: string,data:{txs?:unknown})=>{
      const txs=data?.txs;
      if(path==='/api/simulate')return fixtureValue(writer).simulate(txs);
      assert(path==='/api/submit','No privileged methods on this gateway');
      const result=await fixtureValue(writer).send(txs);
      notify();
      return result;
    };
    let address: string|undefined;
    server=createServer({requestTimeout:30000,headersTimeout:10000},async(req,res)=>{
      securityHeaders(res);
      const send=(code: number,obj:unknown)=>{
        res.writeHead(code,{'Content-Type':'application/json','Cache-Control':'no-store'});
        res.end(JSON.stringify(obj));
      };
      if(req.socket.remoteAddress!==host||req.headers.host!==address||
        (req.headers.origin&&req.headers.origin!=='http://'+address)||
        (req.headers['sec-fetch-site']==='cross-site'&&req.headers['sec-fetch-mode']!=='navigate'))
        return send(403,{error:'Local wallet origin required'});
      try{
        const url=new URL(fixtureValue(req.url),'http://'+address),path=url.pathname;
        if(req.method==='GET'){
          if(path==='/api/session')return send(200,{token});
          if(path==='/api/status')return send(200,status());
          if(path==='/api/committee')return send(200,net.metadata());
          if(path==='/api/state')return send(200,net.state());
          if(path==='/api/providers')return send(200,await fixtureValue(writer).endpoints());
          if(path.startsWith('/api/compact/'))return sendCompactBlock(path,net,res,send);
          if(/^\/api\/block\/(0|[1-9]\d{0,14})$/.test(path)){
            const h=Number(path.slice(11));
            if(h>net.height())return send(404,{error:'Unknown block'});
            return send(200,net.block(h));
          }
          if(path.startsWith('/api/account/')){
            const address=path.slice(13);
            assert(validAddress(address),'Invalid address');
            return send(200,{address,...(net.account(address)??{nonce:0,balance:0,staked:0})});
          }
          const record=views.read(url)??catalog.read(url);
          if(record)return send(200,record);
          if(sitePort&&['/','/wallet','/explorer','/faucet','/network','/payments/batch','/continuity','/continuity.html'].includes(path)){
            const destination=path==='/'?'/wallet':path.startsWith('/continuity')?'/network':path;
            res.writeHead(302,{Location:'http://127.0.0.1:'+sitePort+destination+'?net=testnet','Cache-Control':'no-store'});
            return res.end();
          }
          if(['/', '/wallet', '/explorer','/continuity'].includes(path))
            return serveWeb(root,'/continuity.html',res,send);
          if(['/style.css','/aurora.css','/design.css','/polish.css','/refine.css','/wallet.css','/pilot.js','/icons.js',
            '/fonts/plex-500.woff2','/fonts/plex-600.woff2','/continuity.html','/continuity.js','/payments.js','/dom.js','/continuity.css','/crypto.js','/assets/oth.png',
            '/fonts/plex-400.woff2','/fonts/plex-700.woff2'].includes(path))return serveWeb(root,path,res,send);
          return send(404,{error:'Unknown path'});
        }
        if(req.method!=='POST'||req.headers['x-oth-local']!==token)return send(403,{error:'Local session required'});
        const data=await body(req,path==='/api/rpc',1048576);
        if(path==='/api/demo-coins'&&demoWallet){
          const to=data.to;
          assert(validAddress(to)&&to!==demoWallet.address,'Use a valid recipient');
          const sender=net.account(demoWallet.address);
          assert(sender?.balance>=100*UNIT,'Test allocation exhausted');
          const tx=signTx(demoWallet,sender.nonce+1,{network:genesis.network,type:'transfer',to,amount:100*UNIT});
          return send(200,await mutate('/api/submit',{txs:[tx]}));
        }
        if(path==='/api/rpc'){
          const reply=await rpcBatch(data,net,status,mutate,undefined,catalog,views);
          if(reply===null){res.writeHead(204);return res.end()}
          return send(200,reply);
        }
        return send(200,await mutate(path,data));
      }catch(error){
        const message=error instanceof Error?error.message:'Gateway unavailable';
        send(400,{error:/sqlite|ENOENT|EACCES|[a-z]:\\|file:/i.test(message)?'Gateway unavailable':message.slice(0,180)});
      }
    });
    server.maxConnections=48;
    server.listen(port,host);
    await once(server,'listening');
    const bound=server.address();
    if(!bound||typeof bound==='string')throw Error('Expected a local TCP address');
    address=host+':'+bound.port;
    events=liveUpdates(server,()=>address,status);
    timer=setInterval(()=>{
      if(!closed&&!busy)busy=mirror.sync().then(notify).catch(()=>fixtureValue(events).publish('offline')).finally(()=>{busy=undefined});
    },2500);
    return {url:'http://'+address,close,status};
  }catch(error){await close();throw error}
}
if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href){
  const e=process.env;
  if(!e.OTH_PROFILE||!e.OTH_PLAN_PIN||!e.OTH_GENESIS||!e.OTH_OPERATORS||!e.OTH_GATEWAY_DIR)
    throw Error('Specify profile, genesis and plan pins, operator origins and a gateway directory');
  const app=await startGateway({profile:e.OTH_PROFILE,pin:e.OTH_GENESIS,planPin:e.OTH_PLAN_PIN,
    origins:e.OTH_OPERATORS?.split(','),port:Number(e.OTH_GATEWAY_PORT??19760),dir:e.OTH_GATEWAY_DIR});
  console.log(JSON.stringify({url:app.url,...app.status()}));
  for(const sig of ['SIGINT','SIGTERM'])process.once(sig,()=>app.close());
}
