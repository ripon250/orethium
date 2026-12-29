import {fixtureValue} from '../tools/fixture.mjs';
// Exercise four independent stdin shells. The test client never handles
// individual votes, launches mesh workers directly or calls a supervisor.
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {mkdtempDisposableSync,readFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {createInterface} from 'node:readline';
import {setTimeout as delay} from 'node:timers/promises';
import {applyBlock,checkSupply,createDevGenesis,generateWallet,signTx,UNIT} from '../ledger/index.mjs';
import {committee,execute,genesisBlock,ids,verifyCertificate} from './protocol.mjs';
import {provision} from './operator.mjs';

const directory=mkdtempDisposableSync(join(process.env.OTH_TEST_TMP || tmpdir(),'oth-operator-check-'));
const root=join(directory.path,'scratch');
const cli=fileURLToPath(new URL('./operator.mjs',import.meta.url));
const running=new Map();
async function start(id: number) {
  const child=spawn(process.execPath,['--no-warnings',cli,'run',root,String(id)],{
    windowsHide:true,stdio:['pipe','pipe','inherit']
  });
  const exit=new Promise(resolve=>child.once('exit',resolve));
  const stream=createInterface({input:child.stdout})[Symbol.asyncIterator]();
  async function read() {
    const timer=setTimeout(()=>child.kill(),20000);
    try {
      const {value,done}=await stream.next();
      assert(!done,'Operator '+id+' stopped unexpectedly');
      return JSON.parse(value);
    } finally {clearTimeout(timer);}
  }
  const shell={
    id,pid:child.pid,
    async request(line: string) {
      child.stdin.write(line+'\n');
      const response=await read();
      assert.equal(response.ok,true,response.error);
      return response.result;
    },
    async interrupt() {
      assert(child.kill('SIGKILL'));
      await exit;
      running.delete(id);
      for (let attempt=0;attempt<100;attempt++) {
        try { process.kill(ready.pid,0); }
        catch (e) { if (e instanceof Error && 'code' in e && e.code==='ESRCH') return; throw e; }
        await delay(50);
      }
      assert.fail('Interrupted operator left its validator running');
    },
    async stop() {
      if (child.exitCode===null) child.stdin.end('quit\n');
      const timer=setTimeout(()=>child.kill(),6000);
      const code=await exit;
      clearTimeout(timer);
      running.delete(id);
      assert.equal(code,0);
    }
  };
  running.set(id,shell);
  const ready=await read();
  assert(ready.ready && ready.id===id);
  return shell;
}
async function converge(height: number) {
  const peers=Array.from(running.values());
  let views:(import('./server-drill.mjs').DrillStatus & {pid:number;lastSyncError?:string})[]=[];
  for (let n=0;n<100;n++) {
    views=await Promise.all(peers.map(p=>p.request('status')));
    if (views.every(v=>v.links.length===peers.length-1 && v.height===height && !v.pending &&
      v.hash===views[0].hash && v.nextLeader===views[0].nextLeader && !v.lastSyncError)) return views;
    await delay(100);
  }
  throw Error('Operator convergence timeout '+JSON.stringify(views));
}
let report,stopped;
try {
  const {network}=provision(root);
  const {treasury,publicKeys}=JSON.parse(readFileSync(join(root,'manifest.json'),'utf8'));
  const source=JSON.parse(readFileSync(join(root,'treasury.json'),'utf8'));
  const keys=committee(publicKeys);
  const alice=generateWallet(),bob=generateWallet();
  const payment=(sender:{address:string,publicKey:string,privateKey:string},to:{address:string},n: number)=>'submit '+JSON.stringify([signTx(sender,1,{
    type:'transfer',network,to:to.address,amount:n*UNIT
  })]);
  await Promise.all(ids.map(start));
  const before=await converge(0);
  assert.equal(new Set([...before.map(v=>v.pid),...Array.from(running.values(),p=>p.pid)]).size,8);
  assert.equal(new Set(before.map(v=>v.identity)).size,4);
  const ingress=running.get(ids.find(i=>i!==before[0].nextLeader));
  await ingress.request(payment(source,alice,50));
  const first=await converge(1);
  const offline=first[0].nextLeader;
  const original=first.find(v=>v.id===offline);
  await running.get(offline).interrupt();
  const reduced=await converge(1);
  await running.get(reduced[0].id).request(payment(alice,bob,7));
  const fallback=await converge(2);
  const restored=await start(offline);
  const healed=await converge(2);
  const rejoined=healed.find(v=>v.id===offline);
  assert.equal(fixtureValue(rejoined).identity,fixtureValue(original).identity);
  assert(fixtureValue(rejoined).traffic.pulled>=1);
  await restored.request('checkpoint');
  const final=await converge(3);
  let state=createDevGenesis(treasury,publicKeys);
  let previous=genesisBlock(state,publicKeys);
  assert.deepEqual(await restored.request('block 0'),previous);
  const voteCounts=[];
  for (let height=1;height<=3;height++) {
    const block=await restored.request('block '+height);
    verifyCertificate(keys,block);
    if (height===2) assert(!block.votes.some((v: {id:number})=>v.id===offline));
    state=execute(previous,state,block,applyBlock);
    previous=block;
    voteCounts.push(block.votes.length);
  }
  assert.deepEqual(voteCounts,[4,3,4]);
  assert(final.every(v=>v.hash===previous.hash));
  assert.equal(state.accounts[alice.address].balance,43*UNIT);
  assert.equal(state.accounts[bob.address].balance,7*UNIT);
  assert(checkSupply(state));
  report={
    capturedAt:new Date().toISOString(),node:process.version,
    scope:'One host, four optional CLI operators, one validator child each, loopback TLS, temporary data',
    operatorProcesses:running.size,distinctInitialProcessesIncludingWorkers:8,
    linksAtBoot:before.reduce((n,v)=>n+v.links.length,0)/2,stoppedNextLeader:offline,
    abruptOperatorLoss:true,interruptedChildExited:true,
    fallbackLeader:reduced[0].nextLeader,remainingOperators:fallback.length,
    missedBlocksPulled:fixtureValue(rejoined).traffic.pulled,identityRetained:true,
    finalizedVoteCounts:voteCounts,verifiedPayments:2,balancesOTH:[43,7],
    verifiedHeight:state.height,matchingTips:final.length,tip:previous.hash,
    supplyOTH:state.supply/UNIT,certificateAndLedgerReplay:true
  };
} finally {
  stopped=await Promise.allSettled(Array.from(running.values(),s=>s.stop()));
  directory.remove();
}
for (const result of stopped) if (result.status==='rejected') throw result.reason;
console.log(JSON.stringify(report,null,2));
