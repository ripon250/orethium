// Rehearse a real signed seat replacement with fresh, private loopback nodes.
// The browser must independently replay the certificates from pinned genesis.
import assert from 'node:assert/strict';
import {spawn,spawnSync,type ChildProcessWithoutNullStreams} from 'node:child_process';
import {randomBytes,randomInt} from 'node:crypto';
import {once} from 'node:events';
import {mkdtempDisposableSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {executable,verifyRuntime} from '../network/runtime.mts';
import {generateFastWallet} from '../sdk/index.mjs';
import {nativeCertificateVerifier,verifyTip} from '../client/browser.js';

const timeout=60000;
async function browserTest(origin:string){
  const {chromium}=await import('playwright-core');
  const browser=await chromium.launch({channel:'chrome',headless:true});
  try{
    const page=await browser.newPage();
    page.setDefaultTimeout(15000);
    await page.goto(origin+'/network');
    const output=page.locator('[data-history] #result');
    await output.filter({hasText:/6 vote signatures verified/i}).waitFor();
    await page.locator('[data-history] #number').fill('2');
    await page.locator('[data-history] #search button').click();
    await output.filter({hasText:/verified handoff/i}).waitFor();
    await page.goto(origin+'/security');
    await page.locator('[data-do=verifyTip]').click();
    await page.locator('#modal .done').filter({hasText:/6 valid signatures/i}).waitFor();
    await page.route('**/api/block/2',async route=>{
      const response=await route.fetch();
      const block=await response.json();
      block.votes.pop();
      await route.fulfill({response,json:block});
    });
    await page.reload();
    await page.locator('#main [role=alert]').filter({hasText:/operator history unavailable/i}).waitFor();
    assert.equal(await page.locator('[data-do=verifyTip]').count(),0);
  }finally{await browser.close()}
}

async function checkSite(origin:string,pin:string){
  async function read(path:string){
    const res=await fetch(origin+'/api/'+path,{redirect:'error',signal:AbortSignal.timeout(timeout)});
    assert.equal(res.status,200,path);
    return res.json();
  }
  const meta=await read('committee'),state=await read('state');
  const [genesis,first,transition,last]=await Promise.all([0,1,2,3].map(i=>read('block/'+i)));
  assert.equal(genesis.hash,pin);
  assert.equal(state.firstHandoff,2);
  assert.equal(state.operators.length,1);
  assert.deepEqual(transition.handoff.retained,[1,2,3]);
  assert.notEqual(transition.handoff.keys[3],meta.keys[3]);
  assert(last.votes.some((v:{id:number})=>v.id===4));
  const anchor={height:1,tip:first.hash};
  const offline=async()=>{throw Error('No network reads expected')};
  const replay=nativeCertificateVerifier();
  const reads:number[]=[];
  const proof=await replay(meta,last,pin,last.hash,async (h:number)=>{
    reads.push(h);
    return read('block/'+h);
  },anchor,state.operators);
  assert.deepEqual(reads,[1,2]);
  assert.deepEqual(proof.epochs,state.operators);
  assert.equal(proof.signatures,6);
  // Mutating results must never modify the live verifier's committee.
  proof.epochs[0].roster.keys[3]=meta.keys[3];
  assert.equal((await replay(meta,last,pin,last.hash,offline)).signatures,6);
  assert.equal((await replay(meta,transition,pin,transition.hash,offline)).epochs.length,1);
  assert.equal((await replay(meta,first,pin,first.hash,offline)).epochs.length,0);
  assert.equal((await replay(meta,genesis,pin,pin,offline)).votes,0);
  assert.throws(()=>verifyTip(meta,last,pin,last.hash));
  assert.throws(()=>verifyTip(meta,transition,pin,transition.hash));
  await assert.rejects(replay(meta,last,pin,last.hash,offline,{height:2,tip:first.hash}));
  await assert.rejects(replay(meta,last,pin,last.hash,offline,anchor,[]));
  await assert.rejects(replay({...meta,keys:transition.handoff.keys},last,pin,last.hash,offline));
  await assert.rejects(replay(meta,last,first.hash,last.hash,offline));
  await assert.rejects(nativeCertificateVerifier()(meta,last,pin,last.hash,offline));
  for(const at of [1,3310]){
    for(const target of [transition,last]){
      const altered=structuredClone(target);
      const bytes=Buffer.from(altered.votes[0].signature,'base64');
      bytes[at]^=1;
      altered.votes[0].signature=bytes.toString('base64');
      await assert.rejects(replay(meta,altered,pin,target.hash,offline));
      const fresh=nativeCertificateVerifier();
      await assert.rejects(fresh(meta,target===last?altered:last,pin,last.hash,async (h:number)=>h===1?first:altered));
      assert.equal((await fresh(meta,last,pin,last.hash,async (h:number)=>h===1?first:transition)).signatures,6);
    }
  }
  const invalid=structuredClone(transition);
  invalid.votes[1]=invalid.votes[0];
  await assert.rejects(replay(meta,invalid,pin,transition.hash,offline));
  invalid.votes.pop();
  await assert.rejects(replay(meta,invalid,pin,transition.hash,offline));
  if(process.argv.includes('--browser'))await browserTest(origin);
}

async function rehearse(){
  verifyRuntime();
  const temp=mkdtempDisposableSync(join(tmpdir(),'oth-browser-handoff-'));
  const opts={cwd:temp.path,windowsHide:true,env:process.platform==='win32'?{SystemRoot:process.env.SystemRoot}:{}};
  const passwords=Array.from({length:6},()=>randomBytes(32).toString('hex'));
  const base=randomInt(25000,42000);
  const port=(id:number)=>base+9+id;
  const seat=(id:number)=>'seat-'+id;
  const children:ChildProcessWithoutNullStreams[]=[];
  function run(id:number,...args:string[]){
    const result=spawnSync(executable,['node',...args],{...opts,encoding:'utf8',timeout,input:passwords[id]+'\n'});
    assert.equal(result.status,0,'Disposable node '+args[0]+' failed');
    return JSON.parse(result.stdout);
  }
  async function start(args:string[],id?:number){
    const child=spawn(executable,[...args,'--supervised'],opts);
    children.push(child);
    if(id!==undefined)child.stdin.write(passwords[id]+'\n');
    const [data]=await Promise.race([
      once(child.stdout,'data',{signal:AbortSignal.timeout(timeout)}),
      once(child,'exit').then(()=>{throw Error('Disposable node exited during startup')}),
    ]);
    return JSON.parse(data.toString());
  }
  async function stop(){
    await Promise.all(children.splice(0).map(async child=>{
      if(child.exitCode!==null||child.signalCode!==null)return;
      const closed=once(child,'close',{signal:AbortSignal.timeout(10000)});
      child.stdin.end();
      try{await closed}finally{if(child.exitCode===null&&child.signalCode===null)child.kill()}
    }));
  }
  async function validators(ids:number[],pin:string){
    await Promise.all(ids.map(async id=>{
      const ready=await start(['node','serve',seat(id),pin],id);
      assert.equal(ready.ready,true);
    }));
  }
  async function rpc(id:number,method:string,params:unknown[]){
    const res=await fetch('http://127.0.0.1:'+port(id)+'/rpc',{
      method:'POST',headers:{'content-type':'application/json'},redirect:'error',signal:AbortSignal.timeout(timeout),
      body:JSON.stringify({jsonrpc:'2.0',id:1,method,params}),
    });
    const output=await res.json();
    assert(res.ok&&!output.error,'Disposable RPC '+method+' failed');
    return output.result;
  }
  try{
    const ids=[1,2,3,4];
    const register=(dir:number,id=dir)=>run(dir,'register',seat(dir),String(id),'127.0.0.'+(dir||1));
    const {treasury}=register(0);
    writeFileSync(join(temp.path,'voters'),JSON.stringify(ids.map(id=>register(id))));
    const {commitment:current}=run(0,'assemble','current',String(base),treasury,'voters');
    for(const id of [0,...ids])run(id,'enroll',seat(id),'current',current);
    writeFileSync(join(temp.path,'replacement'),JSON.stringify([register(5,4)]));
    const {commitment:next}=run(0,'replace','next','current',current,'replacement');
    run(5,'enroll',seat(5),'next',next);
    const address=generateFastWallet().address;
    const pay=(nonce:string)=>run(0,'sign',seat(0),current,nonce,address,'101');
    await validators(ids,current);
    assert.equal((await rpc(1,'oth_submit',[[pay('1')]])).height,1);
    await stop();
    for(const id of [1,2,3])run(id,'authorize',seat(id),current,'next',next);
    await validators(ids,current);
    assert.equal((await rpc(2,'oth_handoff',[next])).height,2);
    await stop();
    const {digest}=run(1,'snapshot',seat(1),current,'post');
    run(5,'bootstrap',seat(5),next,'post',digest);
    for(const id of [1,2,3])run(id,'adopt',seat(id),current,'next',next);
    // Keep both seat one and the retired seat four offline. The third block
    // necessarily includes both signatures of the newly enrolled operator.
    await validators([2,3,5],next);
    const last=await rpc(4,'oth_submit',[[pay('2')]]);
    assert.equal(last.height,3);
    const {head,account}=await rpc(4,'oth_getAccount',[address]);
    assert.equal(account.balance,202);
    assert.equal(head.tip,last.hash);
    // Restore the remaining source before fetching the full browser archive.
    await validators([1],next);
    const hello=await start(['site',head.genesis,ids.map(port).join(','),'0']);
    assert(hello.genesis===head.genesis&&hello.publicLaunch===false&&hello.suite===4);
    assert(Number.isSafeInteger(hello.port)&&hello.port>1023&&hello.port<65536);
    await checkSite('http://127.0.0.1:'+hello.port,head.genesis);
  }finally{
    try{await stop()}finally{temp.remove()}
  }
}
await rehearse();
console.log('Passed native hybrid seat replacement, inherited history, historical votes and rejection checks'+
  (process.argv.includes('--browser')?' in Chrome':'')+'.');
