type QkdStatus={id:number,hash:string,height:number,ready:boolean,links:number[],validatorSuite:number,group:string,qkd:{required:boolean,received:number,failures:number}};
type QkdPeer={id:number,dir:string,port:number,password:string,url:string,job:{child:import('node:child_process').ChildProcess,error:string,done?:Promise<number|null>}|null};
import {fixtureValue} from '../tools/fixture.mjs';
// A software-only KME fixture. All sockets bind to IPv4 loopback. Every
// certificate, wallet and simulated key exists only for this test.
import assert from 'node:assert/strict';
import test from 'node:test';
import {execFileSync,spawn} from 'node:child_process';
import {randomBytes,randomUUID,X509Certificate} from 'node:crypto';
import {copyFileSync,mkdirSync,mkdtempDisposableSync,readFileSync,writeFileSync} from 'node:fs';
import {createServer} from 'node:https';
import {TLSSocket} from 'node:tls';
import {createServer as tcp} from 'node:net';
import {once} from 'node:events';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {setTimeout as wait} from 'node:timers/promises';
import {fileURLToPath} from 'node:url';
import {openQKD} from './qkd.mjs';
import {socketEvent} from './session.mjs';
import {PassThrough} from 'node:stream';
import {initialize,plan,approve,install} from '../network/server-ceremony.mjs';
import {generateEnvelopeWallet,keyVersion,signTx,verifyTx} from '../ledger/index.mjs';
import {FAST,HYBRID} from '../ledger/envelope.mjs';
import {committee,verifyCertificate} from '../network/protocol.mjs';

const host='127.0.0.1';
const serverFile=fileURLToPath(new URL('../network/server.mjs',import.meta.url));
const certFile=fileURLToPath(new URL('./qkd-test-certs.ps1',import.meta.url));
const listen=async (server:import('node:net').Server)=>{server.listen(0,host);await once(server,'listening');const info=server.address();assert(info && typeof info!=='string');return info.port;};

function certificates(dir: string) {
  execFileSync('pwsh',['-NoProfile','-NonInteractive','-File',certFile,dir],{windowsHide:true});
}

async function fixture(t: import('node:test').TestContext,count=4) {
  const saes=Array.from({length:count},(_,i)=>'sae-'+(i+1));
  const temp=mkdtempDisposableSync(join(process.env.OTH_TEST_TMP || tmpdir(),'oth-qkd-'));
  const root=temp.path;
  const files=(name: string)=>readFileSync(join(root,name));
  const registry=new Map();
  const log={enc:0,dec:0,status:0,ids:new Set(),mismatched:new Map(),matched:new Set()};
  let fault='';
  const children=new Set<import("node:child_process").ChildProcess>(),ports:import('node:net').Server[]=[];
  let kme:ReturnType<typeof createServer>|undefined;
  t.after(async()=>{
    await Promise.all([...children].map(async child=>{
      if (child.exitCode===null && child.signalCode===null) {
        const done=once(child,'close');child.kill();await done;
      }
    }));
    if (kme?.listening) await new Promise(resolve=>fixtureValue(kme).close(resolve));
    for (const port of ports) if(port.listening) port.close();
    temp.remove();
  });
  certificates(root);
  const cert=files('0-cert.pem');
  const kmeSHA256=new X509Certificate(cert).fingerprint256.replaceAll(':','').toLowerCase();
  function provision(dir: string,id: number,pin=kmeSHA256) {
    mkdirSync(dir,{recursive:true});
    for (const [name,target] of [['ca','ca'],[id+'-key','key'],[id+'-cert','cert']])
      copyFileSync(join(root,name+'.pem'),join(dir,'qkd-'+target+'.pem'));
    writeFileSync(join(dir,'qkd.json'),JSON.stringify({saes,kmeSHA256:pin}));
    return dir;
  }
  kme=createServer({key:files('0-key.pem'),cert,ca:files('ca.pem'),minVersion:'TLSv1.3',
    requestCert:true,rejectUnauthorized:true},async(req,res)=>{
    const send=(data:unknown,status=200)=>{
      res.writeHead(status,{'content-type':'application/json'});
      res.end(JSON.stringify(data));
    };
    if(!(req.socket instanceof TLSSocket)||!req.socket.authorized)return send({},401);
    const self=req.socket.getPeerCertificate().subject.CN;
    if(typeof self!=='string'||!saes.includes(self))return send({},401);
    const path=/^\/api\/v1\/keys\/(sae-[1-7])\/(status|enc_keys|dec_keys)$/.exec(fixtureValue(req.url));
    if(!path || !saes.includes(path[1]) || self===path[1])return send({},400);
    const [,other,operation]=path;
    if(fault==='offline')return send({message:'private diagnostic'},503);
    if(fault==='redirect')return send({},302);
    if(operation==='status' && req.method==='GET') {
      log.status++;
      return send({source_KME_ID:'test-local',target_KME_ID:'test-remote',master_SAE_ID:self,
        slave_SAE_ID:other,key_size:256,stored_key_count:fault==='empty'?0:32,max_key_count:32,
        max_key_per_request:1,max_key_size:256,min_key_size:256,max_SAE_ID_count:0});
    }
    if(req.method!=='POST')return send({},400);
    let body='';
    for await (const part of req) body+=part;
    const data=JSON.parse(body);
    if(operation==='enc_keys'){
      assert.deepEqual(data,{number:1,size:256});
      log.enc++;
      const key_ID=randomUUID();
      const entry={key_ID,key:randomBytes(32).toString('base64')};
      if(fault==='repeat')return send({keys:[registry.values().next().value.entry]});
      if(fault==='reuse')entry.key=registry.values().next().value.entry.key;
      if(fault==='malformed')entry.key='not-key-data';
      registry.set(key_ID,{master:self,slave:other,entry});
      return send({keys:[entry]});
    }
    if(operation==='dec_keys'){
      const key_ID=data.key_IDs?.[0]?.key_ID;
      assert.deepEqual(data,{key_IDs:[{key_ID}]});
      const record=registry.get(key_ID);
      if(!record || record.master!==other || record.slave!==self)return send({},401);
      registry.delete(key_ID);
      log.dec++;
      log.ids.add(key_ID);
      const entry={...record.entry};
      if(fault==='wrong-id')entry.key_ID=randomUUID();
      if(fault==='mismatch'){
        entry.key=randomBytes(32).toString('base64');
        log.mismatched.set(key_ID,other);
      }else if(self==='sae-4')log.matched.add(other);
      return send({keys:[entry]});
    }
    send({},400);
  });
  const endpoint='https://'+host+':'+await listen(kme);
  return {endpoint,root,children,ports,log,provision,setFault:(name: string)=>{fault=name;}};
}

test('ETSI QKD 014 mTLS client validates identity, rejects invalid records and remembers consumed keys',async t=>{
  const f=await fixture(t);
  const config=(id: number)=>({id,dir:f.provision(join(f.root,'client'+id),id),endpoint:f.endpoint});
  const first=config(1),second=config(2);
  assert.throws(()=>openQKD({...first,endpoint:f.endpoint.replace('https:','http:')}),/HTTPS/);
  const bad=openQKD({id:1,endpoint:f.endpoint,dir:f.provision(join(f.root,'bad-pin'),1,'f'.repeat(64))});
  await assert.rejects(bad.encKeys(2),/rejected/);
  assert.equal(f.log.status,0);
  bad.close();
  const master=openQKD(first),slave=openQKD(second);
  const one=await master.encKeys(2);
  const other=await slave.decKeys(1,one.keyID);
  assert.equal(one.key.length,32);
  assert.ok(one.key.equals(other.key));
  one.key.fill(0);other.key.fill(0);
  await assert.rejects(slave.decKeys(1,one.keyID),/rejected/);
  await assert.rejects(slave.decKeys(1,'not-a-uuid'),/rejected/);
  const pending=await master.encKeys(2);
  pending.key.fill(0);
  master.close();
  const fresh=openQKD(first);
  for (const fault of ['repeat','reuse','empty','redirect','malformed','offline']) {
    f.setFault(fault);
    await assert.rejects(fresh.encKeys(2),/rejected or unavailable/);
  }
  f.setFault('wrong-id');
  await assert.rejects(slave.decKeys(1,pending.keyID),/rejected/);
  assert.equal(fresh.stats().failures,6);
  fresh.close();slave.close();
});

test('seven-seat SAE roster rejects a four-seat configuration and authenticates test client 7',async t=>{
  const f=await fixture(t,7);
  const config=(id: number)=>({id,dir:f.provision(join(f.root,'client'+id),id),endpoint:f.endpoint,validatorCount:7});
  const second=config(2),last=config(7);
  assert.throws(()=>openQKD({...second,validatorCount:4}),/SAE roster/);
  assert.throws(()=>openQKD({...last,id:8}),/SAE roster/);
  const from=openQKD(second),to=openQKD(last);
  try {
    const sent=await from.encKeys(7);
    const received=await to.decKeys(2,sent.keyID);
    assert(sent.key.equals(received.key));
    sent.key.fill(0);
    received.key.fill(0);
  } finally {from.close();to.close();}
});

async function enroll(f:Awaited<ReturnType<typeof fixture>>) {
  const reserve=async()=>{
    const listener=tcp(socket=>socket.destroy());f.ports.push(listener);return listen(listener);
  };
  const peers:QkdPeer[]=[];
  for(let id=1;id<=4;id++) {
    const dir=join(f.root,'validator-'+id);
    const password=randomBytes(20).toString('hex');
    const port=await reserve(),apiPort=await reserve();
    initialize(dir,id,port,apiPort,Buffer.from(password));
    peers.push({id,dir,port,password,job:null,url:'http://'+host+':'+apiPort});
  }
  const treasury=generateEnvelopeWallet(FAST),path=join(f.root,'plan.json');
  const files=(name: string)=>peers.map(p=>join(p.dir,name+'.json'));
  const {pin,network}=plan(treasury.address,path,files('enrollment'));
  for(const p of peers)approve(p.dir,path,pin,Buffer.from(p.password));
  for(const p of peers){install(p.dir,files('approval'));f.provision(p.dir,p.id);}
  await Promise.all(f.ports.map(s=>new Promise(resolve=>s.close(resolve))));
  return {peers,treasury,network};
}
function start(f:Awaited<ReturnType<typeof fixture>>,p:QkdPeer,qkd=true) {
  const args=[serverFile,'serve',p.dir,...(qkd?['--qkd-endpoint',f.endpoint]:[])];
  const child=spawn(process.execPath,args,{stdio:['pipe','pipe','pipe'],windowsHide:true});
  f.children.add(child);
  child.stdin.on('error',()=>{});
  child.stdin.end(p.password+'\n');
  child.stdout.resume();
  const job:{child:typeof child,error:string,done?:Promise<number|null>}={child,error:''};
  child.stderr.on('data',bytes=>{job.error+=bytes;});
  job.done=once(child,'close').then(([code])=>{f.children.delete(child);return code;});
  p.job=job;
  return job;
}
async function views(peers:QkdPeer[],accept:(records:QkdStatus[])=>boolean,limit=15000) {
  const start=Date.now();
  let records;
  while(Date.now()-start<limit){
    for(const p of peers){assert(p.job);assert.equal(p.job.child.exitCode,null,p.job.error);}
    records=await Promise.all(peers.map((p:QkdPeer)=>fetch(p.url+'/status',{signal:AbortSignal.timeout(1500)})
      .then(r=>r.json()).catch(()=>null)));
    if(records.every(Boolean) && accept(records)) return records;
    await wait(100);
  }
  throw Error('Test mesh did not converge. '+JSON.stringify(records?.map(v=>[v?.links,v?.qkd,v?.issue])));
}

test('TLS event waits settle on EOF, destruction, errors and cancellation and detach listeners',async()=>{
  for(const event of ['secureConnect','readable']){
    for(const reason of ['end','close','error','abort','ready']){
      const socket=new PassThrough();
      const controller=new AbortController();
      const pending=socketEvent(socket,event,controller.signal);
      if(reason==='abort')controller.abort();
      else socket.emit(reason==='ready'?event:reason,new Error('test transport failure'));
      if(reason==='ready')await pending;
      else await assert.rejects(pending,/disconnected|abort|transport failure/i);
      for(const e of [event,'end','close','error'])assert.equal(socket.listenerCount(e),0);
      socket.destroy();
    }
  }
});

test('four suite 04 QKD servers rekey on restart, refuse fallback, and commit dual-signed payments',async t=>{
  const f=await fixture(t);
  const {peers,treasury,network}=await enroll(f);
  const noFlag=start(f,peers[0],false);
  assert.equal(await noFlag.done,1);
  assert.match(noFlag.error,/QKD is required/);
  for(const p of peers)start(f,p);
  const all=(records:QkdStatus[])=>records.every(v=>v.ready && v.links.length===3 && v.validatorSuite===FAST &&
    v.qkd.required && v.group==='X25519MLKEM768');
  const statuses=await views(peers,all);
  assert.equal(statuses.reduce((n,v)=>n+v.qkd.received,0),6);
  assert.equal(f.log.ids.size,6);
  async function restart() {
    fixtureValue(peers[3].job).child.kill();
    await fixtureValue(peers[3].job).done;
    await views(peers.slice(0,3),(records:QkdStatus[])=>records.every(v=>!v.links.includes(4)));
    start(f,peers[3]);
  }
  f.setFault('offline');
  await restart();
  const blocked=await views(peers,(records:QkdStatus[])=>records.slice(0,3).every(v=>v.qkd.failures>0));
  assert.equal(blocked[3].ready,false);
  assert.deepEqual(blocked[3].links,[]);
  assert.equal(f.log.ids.size,6);
  f.log.matched.clear();
  f.setFault('mismatch');
  const expected=new Set(['sae-1','sae-2','sae-3']);
  // Retries are asynchronous. Require a distinct failed exchange with each
  // peer, even if the first peer has already retried more than once.
  await views(peers,(records:QkdStatus[])=>new Set(f.log.mismatched.values()).size===3 &&
    records[3].qkd.received>=f.log.mismatched.size,30000);
  assert.deepEqual(new Set(f.log.mismatched.values()),expected);
  await wait(300);
  assert.deepEqual((await views(peers,()=>true))[3].links,[]);
  f.setFault('');
  const resumed=await views(peers,all,30000);
  assert(f.log.ids.size>=12);
  assert.equal(f.log.ids.size,f.log.dec);
  assert.deepEqual(f.log.matched,expected);
  assert.equal(resumed[3].qkd.received,f.log.mismatched.size+3);
  const {keys,validatorSuite}=await (await fetch(peers[3].url+'/committee')).json();
  assert.equal(validatorSuite,FAST);
  const voters=committee(keys);
  assert(voters.every((v:{tag:number})=>v.tag===FAST));
  const recipient=generateEnvelopeWallet(HYBRID);
  for(const [height,sender,to] of /** @type {const} */ ([[1,treasury,recipient],[2,recipient,treasury]]) as const) {
    const tx=signTx(sender,1,{network,type:'transfer',amount:1_000_000,to:to.address});
    let committed;
    for (let i=0;i<10;i++) {
      committed=await fetch(peers[0].url+'/submit',{method:'POST',headers:{'content-type':'application/json'},
        body:JSON.stringify({txs:[tx]})});
      if(committed.status!==503)break;
      await wait(100);
    }
    assert.equal(fixtureValue(committed).status,200);
    const result=await fixtureValue(committed).json();
    await views(peers,(records:QkdStatus[])=>all(records) && records.every(v=>v.hash===result.hash && v.height===height));
    const block=await (await fetch(peers[3].url+'/block/'+height)).json();
    assert.equal(block.votes.length,4);
    verifyCertificate(voters,block);
    assert.equal(block.txs[0].id,tx.id);
    assert.equal(keyVersion(block.txs[0].publicKey),sender.algorithm);
    assert(verifyTx(block.txs[0]));
  }
});
