import {fixtureValue} from '../../tools/fixture.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import {fork} from 'node:child_process';
import {once} from 'node:events';
import {mkdtempDisposableSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {setTimeout as pause} from 'node:timers/promises';
import {createDevGenesis,generateWallet} from '../../ledger/index.mjs';
import {openMesh} from '../mesh.mjs';

const temporary=()=>mkdtempDisposableSync(join(process.env.OTH_TEST_TMP||tmpdir(),'oth-mesh-life-'));
const options=(dir: string,address: string)=>({dir,genesis:(keys:string[])=>createDevGenesis(address,keys)});
async function waitFor(predicate:()=>boolean) {
  for (let i=0;i<100;i++) {
    if (predicate()) return;
    await pause(50);
  }
  assert.fail('Timed out waiting for disposable mesh processes');
}

if (process.argv[2]==='--disposable-owner' && process.send) {
  const net=await openMesh(options(process.argv[3],process.argv[4]));
  const block=await net.propose([]);
  process.send({hash:block.hash,pids:net.status().map(v=>v.pid)});
} else {
  test('mesh • abrupt loss of the next leader leaves three directly connected voters',async()=>{
    const dir=temporary();
    let net:Awaited<ReturnType<typeof openMesh>>|undefined;
    try {
      net=await openMesh(options(dir.path,generateWallet().address));
      const lost=net.status().find(v=>v.leader);
      assert(lost);
      assert(lost.pid && lost.pid!==process.pid);
      process.kill(lost.pid,'SIGKILL');
      await waitFor(()=>fixtureValue(net).status().every(v=>v.id===lost.id?!v.online:v.links.length===2));
      const block=await net.propose([]);
      assert.equal(block.votes.length,3);
      assert(block.votes.every((v: {id:number})=>v.id!==lost.id));
      await net.start(lost.id);
      const restored=net.status()[lost.id-1];
      assert(restored.online);
      assert.equal(restored.traffic.pulled,1);
      assert.equal(restored.links.length,3);
      assert.equal(restored.identity,lost.identity);
    } finally {await net?.close();dir.remove();}
  });
  test('mesh • loss of the disposable supervisor shuts all listening validators and releases the data lock',async()=>{
    const dir=temporary();
    const address=generateWallet().address;
    const child=fork(new URL(import.meta.url),['--disposable-owner',dir.path,address],
      {execArgv:['--no-warnings'],windowsHide:true});
    let net;
    try {
      const [{hash,pids}]=await once(child,'message',{signal:AbortSignal.timeout(12000)});
      assert.equal(new Set(pids).size,4);
      const stopped=once(child,'exit');
      child.kill('SIGKILL');
      await stopped;
      await waitFor(()=>pids.every((pid: number)=>{
        try {process.kill(pid,0);return false;}
        catch(e) {if (e instanceof Error && 'code' in e && e.code==='ESRCH') return true;throw e;}
      }));
      net=await openMesh(options(dir.path,address));
      assert.equal(net.tip().hash,hash);
      assert(net.status().every(v=>v.links.length===3));
    } finally {
      if (child.exitCode===null && child.signalCode===null) child.kill();
      await net?.close();
      dir.remove();
    }
  });
}
