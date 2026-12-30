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
import {randomBytes} from 'node:crypto';
import {openVault} from '../../services/vault.mjs';
import {openMesh} from '../mesh.mjs';

const temporary=()=>mkdtempDisposableSync(join(process.env.OTH_TEST_TMP||tmpdir(),'oth-mesh-life-'));
const options=(dir:string,address:string,vault:ReturnType<typeof openVault>)=>({
  dir,vault,hybridValidators:4,genesis:(keys:string[])=>createDevGenesis(address,keys)
});
async function waitForOwner(child:ReturnType<typeof fork>) {
  const cleanup=new AbortController();
  const signal=AbortSignal.any([cleanup.signal,AbortSignal.timeout(30000)]);
  try {
    return await Promise.race([
      once(child,'message',{signal}),
      once(child,'exit',{signal}).then(([code,reason])=>{
        throw Error('Disposable supervisor exited before readiness ('+(code??reason)+')');
      })
    ]);
  } finally {cleanup.abort();}
}
async function waitFor(predicate:()=>boolean) {
  for (let i=0;i<100;i++) {
    if (predicate()) return;
    await pause(50);
  }
  assert.fail('Timed out waiting for disposable mesh processes');
}

if (process.argv[2]==='--disposable-owner' && process.send) {
  const [password]=await once(process,'message',{signal:AbortSignal.timeout(30000)});
  assert(typeof password==='string');
  const vault=openVault(process.argv[3],password);
  const net=await openMesh(options(process.argv[3],process.argv[4],vault));
  const block=await net.propose([]);
  process.send({hash:block.hash,pids:net.status().map(v=>v.pid)});
} else {
  test('mesh • abrupt loss of the next leader leaves three directly connected voters',async()=>{
    const dir=temporary();
    const vault=openVault(dir.path,randomBytes(32).toString('hex'));
    let net:Awaited<ReturnType<typeof openMesh>>|undefined;
    try {
      net=await openMesh(options(dir.path,generateWallet().address,vault));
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
    } finally {await net?.close();vault.close();dir.remove();}
  });
  test('mesh • loss of the disposable supervisor shuts all listening validators and releases the data lock',async()=>{
    const dir=temporary();
    const address=generateWallet().address;
    const password=randomBytes(32).toString('hex');
    const vault=openVault(dir.path,password);
    const child=fork(new URL(import.meta.url),['--disposable-owner',dir.path,address],
      {execArgv:['--no-warnings'],windowsHide:true});
    let net;
    try {
      const ready=waitForOwner(child);
      child.send(password);
      const [{hash,pids}]=await ready;
      assert.equal(new Set(pids).size,4);
      const stopped=once(child,'exit');
      child.kill('SIGKILL');
      await stopped;
      await waitFor(()=>pids.every((pid: number)=>{
        try {process.kill(pid,0);return false;}
        catch(e) {if (e instanceof Error && 'code' in e && e.code==='ESRCH') return true;throw e;}
      }));
      net=await openMesh(options(dir.path,address,vault));
      assert.equal(net.tip().hash,hash);
      assert(net.status().every(v=>v.links.length===3));
    } finally {
      if (child.exitCode===null && child.signalCode===null) child.kill();
      await net?.close();
      vault.close();
      dir.remove();
    }
  });
}
