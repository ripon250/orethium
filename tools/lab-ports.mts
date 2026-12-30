// Local test deployments only. Check a complete peer and RPC range before
// enrollment. The native listeners still enforce exclusive binding on start.
import {createServer, type Server} from 'node:net';
import {randomInt} from 'node:crypto';
import {once} from 'node:events';
import type {ChildProcessWithoutNullStreams} from 'node:child_process';

export async function labPorts(count:number, candidate=()=>randomInt(24000,44000)){
  if(count!==4&&count!==7)throw Error('Unsupported committee size');
  for(let attempt=0;attempt<32;attempt++){
    const base=candidate();
    const leases:Server[]=[];
    try{
      for(const group of [0,10]){
        for(let i=0;i<count;i++){
          const server=createServer(socket=>socket.destroy());
          server.listen({port:base+group+i,host:'127.0.0.1',exclusive:true});
          await once(server,'listening');
          leases.push(server);
        }
      }
      return base;
    }catch(err){
      if(!['EADDRINUSE','EACCES'].includes((err as NodeJS.ErrnoException).code??''))throw err;
    }finally{
      await Promise.all(leases.map(server=>new Promise<void>(resolve=>server.close(()=>resolve()))));
    }
  }
  throw Error('No available local committee port range');
}

// An early native exit used to leave the caller waiting on stdout forever.
export function helloLine(child:ChildProcessWithoutNullStreams,timeout:number){
  return new Promise<string>((resolve,reject)=>{
    let line='';
    const timer=setTimeout(()=>finish(Error('Timed out waiting for a native ready record')),timeout);
    function finish(err?:Error){
      clearTimeout(timer);
      child.stdout.off('data',data);
      child.stdout.off('end',closed);
      child.stdout.off('error',finish);
      child.off('error',finish);
      child.off('close',closed);
      if(err)reject(err);
      else resolve(line.slice(0,line.indexOf('\n')));
    }
    function closed(){finish(Error('Native service ended before readiness'))}
    function data(bytes:Buffer){
      line+=bytes.toString('utf8');
      if(line.length>65536)return finish(Error('Oversized readiness record'));
      if(line.includes('\n'))finish();
    }
    child.on('error',finish);
    child.once('close',closed);
    child.stdout.on('data',data);
    child.stdout.once('end',closed);
    child.stdout.once('error',finish);
  });
}
