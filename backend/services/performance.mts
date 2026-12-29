import {execFile} from 'node:child_process';
import {fileURLToPath} from 'node:url';

const file = fileURLToPath(new URL('../tools/performance.mjs', import.meta.url));

// One fixed workload per process. Never forward a wallet, path or user-selected arguments.
export function makePerformance() {
  let running:Promise<void>|undefined, last:{passed:true,report:object}|{passed:false,message:string}|undefined, started=0;
  function snapshot() { return {running:Boolean(running), started, last}; }
  function launch() {
    if (running) throw Error('The hybrid test is already running.');
    if (started && Date.now()-started<45000) throw Error('Allow 45 seconds between hybrid tests.');
    started=Date.now();
    const env:NodeJS.ProcessEnv={UV_THREADPOOL_SIZE:'8'};
    for (const k of ['PATH','SystemRoot','TEMP','TMP','TMPDIR','HOME','USERPROFILE','LOCALAPPDATA']) {
      if (process.env[k]) env[k]=process.env[k];
    }
    running=new Promise<void>(resolve=>{
      execFile(process.execPath, ['--no-warnings',file],
        {env,windowsHide:true,maxBuffer:256*1024,encoding:'utf8',timeout:300000},
        (error,stdout)=>{
          try {
            if (error) throw error;
            const report=JSON.parse(stdout);
            if (report.verified!==true || report.suite!==4 || report.validators!==4 ||
                report.rounds!==3 || report.pipeline.transactions!==144 ||
                ![report.pipeline.medianTPS,report.matched.medianTPS,report.payout.medianCreditsPerSecond]
                  .every(n=>Number.isFinite(n)&&n>0)) throw Error('Incomplete report');
            last={passed:true,report};
          } catch {
            last={passed:false,message:'Test incomplete. Run node tools/performance.mjs in the project directory for diagnostics.'};
          }
          running=undefined;
          resolve();
        });
    });
    return snapshot();
  }
  return {snapshot,launch,async close(){await running}};
}
