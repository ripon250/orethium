import {execFile} from 'node:child_process';
import {fileURLToPath} from 'node:url';
// Fixed, bounded workload only. The caller cannot pass arguments, files or network destinations.
 function makeDrill(){
   let running:Promise<void>|undefined,last:{passed:true,report:object}|{passed:false,message:string}|undefined,startTime=0
   const file=fileURLToPath(new URL('../network/server-check.mjs',import.meta.url))
   return {
     snapshot(){return{running:!!running,started:startTime,last}},
     launch(){
       if(running) throw Error('An isolated test is already running.')
       if(startTime && Date.now()-startTime<30000) throw Error('Allow 30 seconds between server tests.')
       const env={...process.env}
       for(const key of ['OTH_DATA','OTH_KEY_PASSWORD','OTH_PORT','OTH_TEST_TMP','NODE_OPTIONS']) delete env[key]
       startTime=Date.now()
       running=new Promise<void>(resolve=>{
         execFile(process.execPath,['--no-warnings',file],{env,windowsHide:true,maxBuffer:128*1024,encoding:'utf8'},(error,stdout)=>{
           try{
             if(error)throw error
             const report=JSON.parse(stdout)
             if(!report.verified?.certificateReplay||report.recovery?.matchingTips!==4 || report.physicalHosts!==1 || report.verified.supplyOth!==1e9)throw Error()
             last={passed:true,report}
           }catch{last={passed:false,message:'The drill did not complete. Run node network/server-check.mjs from the project directory for diagnostics.'}}
           running=undefined
           resolve()
         })
       })
       return this.snapshot()
     },
     async close(){await running}
   }
 }
export { makeDrill };
