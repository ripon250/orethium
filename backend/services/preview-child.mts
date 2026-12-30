// Only launched via the preview supervisor. Neither child needs wallet secrets.
import {startReader} from './reader.mjs';

if(!process.send)throw Error('Start with node tools/preview.mjs');
let active:{url:string,close():Promise<unknown>,status?():{height:number,tip:string,connected:boolean}}|undefined, heartbeat:NodeJS.Timeout, stopping=false;
const stop=async()=>{
  if(stopping)return;
  stopping=true;
  clearInterval(heartbeat);
  try { await active?.close() }
  finally { if(process.connected)process.disconnect?.() }
};
process.once('disconnect',stop);
for(const name of ['SIGTERM','SIGINT'])process.once(name,stop);
process.once('message',async config=>{
  let role='Companion';
  try{
    if(!config || typeof config!=='object' || !('role' in config) ||
       !('url' in config) || typeof config.url!=='string' ||
       !('port' in config) || typeof config.port!=='number' ||
       !Number.isSafeInteger(config.port) || config.port<0 || config.port>65535)
      throw Error('Invalid preview configuration');
    if(config.role==='reader'){
      if(!('pin' in config) || typeof config.pin!=='string')throw Error('Missing reader pin');
      role='reader';
      active=await startReader({url:config.url,pin:config.pin,port:config.port});
    }else if(config.role==='pool'){
      if(!('dir' in config) || typeof config.dir!=='string' ||
         !('network' in config) || typeof config.network!=='string')throw Error('Missing pool identity');
      role='pool';
      const {startDashboard}=await import('../pool/dashboard.mjs');
      active=await startDashboard(config.dir,{node:config.url,port:config.port,expectedNetwork:config.network});
    }else throw Error('Invalid service');
    if(stopping||!process.connected){await active.close();return}
    const publish=()=>{
      if(stopping||!process.connected)return;
      const snapshot=config.role==='reader'?active!.status!():null;
      process.send!({port:Number(new URL(active!.url).port),
        ...(snapshot?{height:snapshot.height,tip:snapshot.tip,connected:snapshot.connected}:{})},
        err=>{if(err)void stop()});
    };
    publish();
    heartbeat=setInterval(publish,1500).unref();
  } catch(error) {
    console.error(role+' preview could not start',error instanceof Error && 'code' in error && error.code==='EADDRINUSE'?'Port already in use.':'Check the pinned network and local configuration.');
    process.exitCode=1;
    await stop();
  }
});
process.on('message',message=>{if(message==='close')void stop()});

