export interface DrillStatus {
  id:number; height:number; hash:string; links:number[]; ready:boolean; quorum:number;
  network:string; identity:string; pin:string; generation:number; nextLeader:number;
  peerHost:string; apiHost:string; scope:string; scopedFiles:boolean; qkd:{required:boolean};
  validatorCount:number; validatorSuite:number; protocol:string; group:string; cipher:string;
  participation:{automatic:boolean; start:number; submitted:number;members:number[]};
  traffic:{pulled:number; [metric:string]:number}; pending:unknown;
}
import {fixtureValue} from '../tools/fixture.mjs';
// Disposable independent-server drill. The client sees the same public
// committee, HTTP receipts and blocks as any other loopback client.
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {randomBytes} from 'node:crypto';
import {once} from 'node:events';
import {copyFileSync,mkdtempDisposableSync,readFileSync,readdirSync,writeFileSync} from 'node:fs';
import {createServer} from 'node:net';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {fileURLToPath} from 'node:url';
import {keyVersion} from '../ledger/index.mjs';
import {FAST,signatureSize} from '../ledger/envelope.mjs';
import {committeeIds,quorumFor} from './protocol.mjs';

export function standaloneDrill({count=4,privateMode=false,nativeReplica=false,participating=/** @type {number[]} */ ([]) as number[] }={}) {
  // An isolated server may read only its own home and the enrolled modules.
  // The default profile forbids all subprocesses. The explicit native
  // profile revokes launch permission before reading any operator keys.
  if(nativeReplica) {
    assert.equal(process.env.OTH_RUST_VALIDATOR,'1');
    assert.match(process.env.OTH_RUST_SHA256??'',/^[0-9a-f]{64}$/);
  } else if (process.env.OTH_RUST_VALIDATOR!==undefined) {
    throw Error('The isolated server drill cannot launch a required Rust verifier. '+
      'Run node tools/native-check.mjs for native checks. Run npm run continuity in a separate '+
      'terminal without OTH_RUST_VALIDATOR for the isolated Suite 04 drill.');
  }
  const ids=committeeIds(count);
  const expectedScope=privateMode?'rehearsal':'loopback';
  const executable=fileURLToPath(new URL('./server.mjs',import.meta.url));
  const source=fileURLToPath(new URL('../',import.meta.url));
  const directory=mkdtempDisposableSync(join(resolve(process.env.OTH_TEST_TMP || tmpdir()),'oth-servers-'));
  const base=directory.path;
  /** @type {{id:number,dir:string,password:string,port?:number,apiPort?:number,url?:string,pin?:string,job?:ReturnType<typeof launch> | null}[]} */
  const peers:{id:number,dir:string,password:string,port?:number,apiPort?:number,url?:string,pin?:string,job?:ReturnType<typeof launch> | null}[]=ids.map(id=>({id,dir:join(base,'server-'+id),password:randomBytes(32).toString('base64url')}));
  const held:import('node:net').Server[]=[],active=new Set<import("node:child_process").ChildProcess>();
  const read=(path: string)=>JSON.parse(readFileSync(path,'utf8'));
  const host='127.0.0.1';
  function assertDual(encoded: string) {
    const bytes=Buffer.from(encoded,'base64');
    assert.equal(bytes.length,signatureSize(FAST));
    assert.equal(bytes[0],FAST);
  }

  // Keep all requested ports reserved until all signatures on the plan are checked.
  async function reserve() {
    const server=createServer(socket=>socket.destroy());
    server.listen(0,host);
    await once(server,'listening');
    held.push(server);
    const bound=server.address();
    assert(bound && typeof bound !== 'string');
    return bound.port;
  }
  async function releasePorts() {
    await Promise.all(held.splice(0).map(s=>new Promise(done=>s.close(done))));
  }
  let genesis:string|undefined;
  function launch(args:string[],password:string|null|undefined,home?:string) {
    const modules=['network','ledger','transport','runtime','services/vault.mjs','web/tiers.js','web/publication.js','web/safe-intent.js','web/envelope.js','package.json'];
    const flags=home ? ['--permission','--allow-worker',...modules.map(m=>'--allow-fs-read='+join(source,m)),
      '--allow-fs-read='+home,'--allow-fs-write='+home] : [];
    if(home && nativeReplica) {
      assert(genesis);
      const binary=join(source,'rust','target','release',process.platform==='win32'?'oth.exe':'oth');
      flags.push('--allow-child-process','--allow-fs-read='+binary);
      args=[...args,'--isolated-replica',genesis];
    }
    // Enrollment passphrases travel only on stdin. Keep the invoking
    // wallet environment and preload configuration out of the server.
    const env={...process.env};
    delete env.OTH_KEY_PASSWORD;
    delete env.NODE_OPTIONS;
    delete env.NODE_PATH;
    const child=spawn(process.execPath,['--no-warnings',...flags,executable,...args],{
      stdio:['pipe','pipe','pipe'],windowsHide:true,cwd:home ?? base,env
    });
    active.add(child);
    const output={text:'',error:''};
    child.stdout.on('data',chunk=>{output.text+=chunk.toString();});
    child.stderr.on('data',chunk=>{output.error+=chunk.toString();});
    child.stdin.on('error',()=>{});
    const done=once(child,'close').then(([code])=>{active.delete(child);return code;});
    child.stdin.end(password ? password+'\n' : '');
    return {child,done,output};
  }
  async function command(args:string[],password?:string|null,expectedError?:RegExp) {
    const {child,done,output}=launch(args,password);
    const timer=setTimeout(()=>child.kill(),30000);
    const code=await done;
    clearTimeout(timer);
    if (expectedError) {
      assert.notEqual(code,0);
      assert.match(output.error,expectedError);
      return;
    }
    assert.equal(code,0,output.error);
    return JSON.parse(output.text);
  }
  async function start(p:typeof peers[number]) {
    const args=privateMode?['serve-private',p.dir,fixtureValue(p.pin)]:['serve',p.dir];
    if(participating.includes(p.id)) args.push('--participate');
    const job=launch(args,p.password,p.dir);
    p.job=job;
    for(let attempt=0;attempt<400;attempt++) {
      if (!active.has(job.child)) throw Error('Startup failed: '+job.output.error);
      if (job.output.text.includes('\n')) {
        const event=JSON.parse(job.output.text);
        assert.equal(event.id,p.id);
        assert.equal(event.pid,job.child.pid);
        assert.equal(event.api,p.url);
        assert.equal(event.port,p.port);
        assert.equal(event.validatorSuite,FAST);
        assert.equal(event.peerHost,host);
        assert.equal(event.apiHost,host);
        assert.equal(event.scope,expectedScope);
        assert(event.listening);
        assert.equal(event.childDenied,true);
        return;
      }
      await delay(40);
    }
    throw Error('Timed out starting server '+p.id);
  }
  async function stop(p:typeof peers[number]) {
    assert(p.job);
    assert(p.job.child.kill('SIGKILL'));
    await p.job.done;
    p.job=null;
  }
  async function query(peer:typeof peers[number],path:string,txs?:unknown[]) {
    const request=txs ? {method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({txs})} : {};
    for (let attempt=0;attempt<100;attempt++) {
      const response=await fetch(peer.url+path,{...request,redirect:'error',signal:AbortSignal.timeout(15000)});
      const result=await response.json();
      if (txs && response.status===503 && result.error==='Busy, no submission attempted') {
        await delay(20);
        continue;
      }
      if (!response.ok) throw Error('Validator '+peer.id+' '+path+' '+response.status+' '+JSON.stringify(result));
      return result;
    }
    throw Error('Timed out waiting for the local submission slot');
  }
  async function converge(height: number) {
    const live=peers.filter(p=>p.job);
    let views:DrillStatus[]=[];
    for(let attempt=0;attempt<150;attempt++) {
      for (const peer of live) assert(active.has(fixtureValue(peer.job).child),fixtureValue(peer.job).output.error);
      views=await Promise.all(live.map(p=>query(p,'/status')));
      if (views.every(v=>v.height===height && v.links.length===live.length-1 && v.ready===(live.length>=quorumFor(count)) &&
        v.validatorCount===count && v.quorum===quorumFor(count) &&
        v.hash===views[0].hash && v.nextLeader===views[0].nextLeader)) return views;
      await delay(100);
    }
    throw Error('Timed out waiting for validator agreement '+JSON.stringify(views));
  }
  async function enroll(treasury: string) {
    for (const p of peers) {
      p.port=await reserve();
      p.apiPort=await reserve();
      p.url='http://'+host+':'+p.apiPort;
    }
    using exchange=mkdtempDisposableSync(join(base,'public-'));
    function collect(name: string) {
      return peers.map(p=>{
        const target=join(exchange.path,p.id+'-'+name);
        copyFileSync(join(p.dir,name),target);
        return target;
      });
    }
    const initialized=await Promise.all(peers.map(p=>command([
      privateMode?'init-private':'init',p.dir,String(p.id),...(privateMode?[host]:[]),String(p.port),String(p.apiPort),...(count===7?['--testnet']:[])
    ],p.password)));
    assert.equal(new Set(initialized.map(p=>p.identity)).size,count);
    assert(initialized.every(p=>p.validatorSuite===FAST));
    const cards=collect('enrollment.json');
    for (const file of cards) {
      const card=read(file);
      assert.equal(keyVersion(card.publicKey),FAST);
      assertDual(card.proof);
    }
    const proposal=join(exchange.path,'plan.json');
    const config=await command(['plan',treasury,proposal,...cards]);
    assert.equal(config.validatorSuite,FAST);
    assert.match(config.genesis,/^[0-9a-f]{64}$/);
    genesis=config.genesis;
    assert.equal(config.scope,expectedScope);
    for(const p of peers)p.pin=config.pin;
    const copy=read(proposal);
    copy.quorum=count===7?3:2;
    const altered=join(exchange.path,'tampered.json');
    writeFileSync(altered,JSON.stringify(copy),{flag:'wx'});
    await command(['approve',peers[0].dir,altered,config.pin],peers[0].password,/configuration/);
    await command(['approve',peers[0].dir,proposal,config.pin],peers[1].password,/Incorrect passphrase/);
    await Promise.all(peers.map(p=>command(['approve',p.dir,proposal,config.pin],p.password)));
    const approvals=collect('approval.json');
    for (const file of approvals)assertDual(read(file).signature);
    const invalid=read(approvals[0]);
    invalid.signature=(invalid.signature[0]==='A'?'B':'A')+invalid.signature.slice(1);
    writeFileSync(altered,JSON.stringify(invalid));
    await command(['install',peers[2].dir,altered,...approvals.slice(1)],null,/Invalid configuration approval/);
    if(count===7){
      await command(['install',peers[0].dir,...approvals.slice(0,4)],null,/Seven approval/);
      await command(['plan',treasury,join(exchange.path,'downgrade.json'),...cards.slice(0,4)],null,/profile/);
    }
    await Promise.all(peers.map(p=>command(['install',p.dir,...approvals])));
    for (const p of peers) {
      assert.deepEqual(readdirSync(p.dir).sort(),[
        'approval.enc.json','approval.json','committee.json','enrollment.json','keys.enc.json',
        'validator-'+p.id+'.sqlite'
      ]);
      assert(read(join(p.dir,'keys.enc.json')).box.tag);
      assert(read(join(p.dir,'approval.enc.json')).box.tag);
    }
    await command(['serve',peers[0].dir],peers[1].password,/Incorrect passphrase/);
    if (privateMode) {
      await command(['serve',peers[0].dir],peers[0].password,/Server mode/);
      const wrongPin=(config.pin[0]==='f'?'0':'f')+config.pin.slice(1);
      await command(['serve-private',peers[0].dir,wrongPin],peers[0].password,/pin mismatch/);
    } else {
      await command(['serve-private',peers[0].dir,config.pin],peers[0].password,/Server mode/);
    }
    await releasePorts();
    return {...config,exchange:exchange.path};
  }

  async function close() {
    await releasePorts();
    await Promise.all([...active].map(child=>{
      const done=once(child,'close');
      child.kill('SIGKILL');
      return done;
    }));
    directory.remove();
  }
  return {peers,base,source,host,expectedScope,assertDual,command,start,stop,query,converge,enroll,close};
}
