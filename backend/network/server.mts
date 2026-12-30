// Exactly one fixed-port validator per process. No supervisor, control IPC,
// directory discovery, access to the other validator homes or treasury key.
import {createServer} from 'node:http';
import {once} from 'node:events';
import {join,resolve} from 'node:path';
import {createInterface} from 'node:readline/promises';
import {Writable} from 'node:stream';
import {DatabaseSync} from 'node:sqlite';
import {check,identity,quorumFor} from './protocol.mjs';
import {FAST,isHybrid} from '../ledger/envelope.mjs';
import {keyVersion} from '../ledger/signatures.mjs';
import {initialize,initializePrivate,plan,approve,install,unlockServer} from './server-ceremony.mjs';
import {OperatorJournal,exportArchive,auditArchive,mandate,successor,retire,adopt} from './operator-handoff.mjs';
import {reserveIsolatedReplica} from './native.mjs';
import {openStandalone} from './mesh-validator.mjs';
import {CIPHER,GROUP,HOST} from '../transport/session.mjs';
import {openQKD,qkdRequired} from '../transport/qkd.mjs';

const print=(data:unknown)=>console.log(JSON.stringify(data));
async function password() {
  // Avoid process-list arguments, environment variables and terminal echo.
  const input=process.stdin;
  const output=new Writable({write(_data,_encoding,done){done();}});
  const reader=createInterface({input,output,terminal:!!input.isTTY,historySize:0});
  if (input.isTTY) process.stderr.write('Local validator passphrase (hidden): ');
  reader.once('SIGINT',()=>process.exit(130));
  try {
    const answer=await reader.question('');
    return Buffer.from(answer,'utf8');
  } finally {
    reader.close();
    input.pause();
    if (input.isTTY) process.stderr.write('\n');
  }
}
async function signedBatch(req:import('node:http').IncomingMessage,network:string) {
  check(req.headers['content-type']?.split(';')[0]==='application/json','Use application/json');
  const buffers=[];
  let size=0;
  for await (const chunk of req) {
    size+=chunk.length;
    check(size<=1024*1024,'Maximum request size is 1 MiB');
    buffers.push(chunk);
  }
  const body:{txs:import("../records.mjs").Transaction[]}=JSON.parse(Buffer.concat(buffers).toString('utf8'));
  check(Array.isArray(body?.txs) && body.txs.length>0 && body.txs.length<=64,
    'Expected 1 to 64 signed transactions');
  check(body.txs.every(tx=>tx?.action?.network===network),'Incorrect transaction network');
  check(body.txs.every(tx=>isHybrid(keyVersion(tx.publicKey))),
    'Standalone payments require a dual-signature wallet (suite 03 or 04)');
  return body.txs;
}
async function serve(config:ReturnType<typeof unlockServer> & {qkd?:ReturnType<typeof openQKD>}, participating:boolean) {
  const {id,apiPort,dir,publicKeys,genesis,members,pin,validatorSuite}=config;
  check(validatorSuite===FAST,'Expected suite 04 validator configuration');
  const {network}=genesis;
  const quorum=quorumFor(publicKeys.length);
  const binding={scope:config.scope??'loopback',peerHost:members[id-1].peerHost??HOST,apiHost:HOST};
  const scopedFiles=!!process.permission && process.permission.has('fs.read',dir) &&
    process.permission.has('fs.write',dir) && !process.permission.has('fs.read',resolve(dir,'..')) &&
    !process.permission.has('fs.write',resolve(dir,'..'));
  const guard=new DatabaseSync(join(dir,'server-owner.sqlite'));
  guard.exec('BEGIN EXCLUSIVE');
  const journal=new OperatorJournal(config);
  const validator=await openStandalone({...config,journal});
  const generation=config.proposal.previous?.sequence??0;
  const {call}=validator;
  const others=members.filter(m=>m.id!==id);
  await call('allow',others.map(m=>m.id));
  let busy=false,stopping=false,issue:string|null=null,pending:string|null=null,timer:NodeJS.Timeout|undefined,lastSync=0;
  let checkInIssue:string|null=null;

  // Connection direction follows the signed member list. Local reads stay
  // available even while waiting for another enrolled validator to appear.
  async function reconcile() {
    if (stopping) return;
    if (!busy) {
      busy=true;
      try {
        const view=await call('status');
        const missing=others.filter(m=>m.id>id && !view.links.includes(m.id));
        const attempts=await Promise.allSettled(missing.map(m=>call('dial',[{peer:m.id,port:m.peerPort}])));
        const current=await call('sync');
        issue=config.qkd && current.links.length<quorum-1 && attempts.some(r=>r.status==='rejected')
          ? 'QKD link pending' : null;
        lastSync=Date.now();
        // A proposal already locked when its proposer failed may be resumed
        // by the next elected peer. Do not treat an in-flight vote as stale.
        if (current.pending && current.pending===pending && current.nextLeader===id) {
          await call('resume');
        }
        pending=current.pending;
        if (participating && !stopping && !pending && !issue && current.links.length>=quorum-1) {
          try {
            await validator.participate();
            checkInIssue=null;
          } catch {
            // A concurrent proposal may have won. Re-sync before retrying.
            checkInIssue='Check-in pending';
          }
        }
      } catch (e) {
        if (!(e instanceof Error) || e.message!=='Peer is busy') issue='Sync incomplete';
      } finally { busy=false; }
    }
    if (!stopping) timer=setTimeout(reconcile,650);
  }
  async function status() {
    const state=await call('status');
    return {id,network,apiPort,pin,...binding,scopedFiles,identity:identity(publicKeys[id-1]),...state,validatorSuite,generation,
      mandate:config.proposal.previous?.mandate??null,
      participation:{...validator.participation(),automatic:participating,issue:checkInIssue},
      qkd:config.qkd?.stats() ?? {required:false},
      protocol:'TLSv1.3',group:GROUP,cipher:CIPHER,quorum,validatorCount:publicKeys.length,lastSync,issue,
      ready:!!lastSync && !issue && !state.pending && state.links.length>=quorum-1};
  }
  const address=HOST+':'+apiPort;
  const server=createServer({requestTimeout:15000,headersTimeout:10000},async (req,res)=>{
    const send=(code:number,obj:unknown)=>{
      res.writeHead(code,{'Content-Type':'application/json','Cache-Control':'no-store',
        'X-Content-Type-Options':'nosniff','Content-Security-Policy':"default-src 'none'"});
      res.end(JSON.stringify(obj));
    };
    if (req.socket.remoteAddress!==HOST || req.headers.host!==address ||
      req.headers.origin!==undefined || req.headers['sec-fetch-site']!==undefined) {
      return send(403,{error:'Use the local non-browser client'});
    }
    try {
      const path=req.url!;
      if (req.method==='GET') {
        if (path==='/status') return send(200,await status());
        if (path==='/health') {
          const {ready,height,links}=await status();
          return send(ready?200:503,{ready,id,height,links});
        }
        if (path==='/committee') return send(200,{pin,genesis,validatorSuite,generation,keys:publicKeys});
        if (path==='/lineage') return send(200,journal.lineage);
        if (/^\/block\/(0|[1-9][0-9]{0,14})$/.test(path)) {
          const height=Number(path.slice(7));
          if (height>(await call('status')).height) return send(404,{error:'Unknown height'});
          return send(200,await call('block',height));
        }
      }
      if (req.method==='POST' && path==='/submit') {
        const txs=await signedBatch(req,network);
        if (busy || stopping) return send(503,{error:'Busy, no submission attempted'});
        busy=true;
        try {
          const {height,hash}=await call('submit',txs);
          return send(200,{height,hash});
        } finally { busy=false; }
      }
      send(404,{error:'Unknown validator endpoint'});
    } catch (e) {
      const msg=e instanceof SyntaxError ? 'Malformed JSON' : e instanceof Error ? String(e.message) : 'Validator unavailable';
      send(400,{error:/SQLITE|ENOENT|EACCES|[a-z]:\\|file:\/\//i.test(msg)
        ? 'Validator unavailable' : msg.slice(0,200)});
    }
  });
  server.maxConnections=32;
  server.listen(apiPort,HOST);
  await once(server,'listening');
  async function stop() {
    if (stopping) return;
    stopping=true;
    clearTimeout(timer);
    server.close();
    server.closeIdleConnections();
    await validator.close();
  }
  process.once('SIGINT',stop);
  process.once('SIGTERM',stop);
  // Keep the exclusive lock alive until process exit.
  process.once('exit',()=>{config.qkd?.close();guard.close();});
  print({listening:true,id,api:'http://'+address,port:config.port,...binding,network,pin,validatorSuite,pid:process.pid,childDenied:!!process.permission&&!process.permission.has('child')});
  await reconcile();
}
async function main() {
  const [mode,first,...args]=process.argv.slice(2);
  if(args.at(-2)==='--isolated-replica') {
    check(mode==='serve'||mode==='serve-private','Expected serve mode');
    reserveIsolatedReplica(args.at(-1)!);
    args.splice(-2);
  }
  check(first,'See network/SERVERS.md or network/PRIVATE-HOSTS.md');
  const sizes=[4,7],fullSet=(n:number)=>sizes.includes(n);
  if (mode==='plan' && fullSet(args.length-1)) return print(plan(first,args[0],args.slice(1)));
  const dir=resolve(first);
  if (mode==='snapshot' && args.length===1) return print(exportArchive(dir,args[0]));
  if (mode==='audit' && args.length===1) return print(auditArchive(first,args[0]));
  if (mode==='mandate' && fullSet(args.length-2)) return print(mandate(first,args[0],args[1],args.slice(2)));
  if (mode==='elected' && fullSet(args.length-3)) return print(successor(first,args[0],args[2],args.slice(3),args[1]));
  if (mode==='successor' && fullSet(args.length-2)) return print(successor(first,args[0],args[1],args.slice(2)));
  if (mode==='adopt') {
    const count=sizes.find(n=>args.length>=1+n+quorumFor(n) && args.length<=1+2*n);
    check(count,'Supply the archive, all incoming approvals and a quorum of outgoing retirements');
    const split=1+count;
    return print(adopt(dir,args[0],args.slice(split),args.slice(1,split)));
  }
  if (mode==='install' && fullSet(args.length)) return print(install(dir,args));
  const testnet=(mode==='init' || mode==='init-private') && args.at(-1)==='--testnet';
  if(testnet) args.pop();
  const remote=mode==='serve-private';
  const serving=mode==='serve'||remote;
  const pin=remote?args.shift():undefined;
  if(remote) check(typeof pin==='string' && /^[0-9a-f]{64}$/.test(pin),'Supply the approved private configuration pin');
  const participating=serving && args[0]==='--participate';
  if(participating) args.shift();
  const withQKD=serving && args.length===2 && args[0]==='--qkd-endpoint';
  const arity:Record<string,number>={init:3,'init-private':4,approve:2,serve:0,'serve-private':0};
  check(withQKD || (mode==='retire' && fullSet(args.length-3)) ||
    arity[mode]===args.length,
    'Unexpected arguments. See network/SERVERS.md or network/COMMITTEE.md');
  if(serving) check(withQKD || !qkdRequired(dir),'QKD is required for this home. Supply --qkd-endpoint');
  const secret=await password();
  let config;
  try {
    if (mode==='init') return print(initialize(dir,Number(args[0]),Number(args[1]),Number(args[2]),secret,testnet?7:4));
    if (mode==='init-private') return print(initializePrivate(dir,Number(args[0]),args[1],Number(args[2]),Number(args[3]),secret,testnet?7:4));
    if (mode==='approve') return print(approve(dir,args[0],args[1],secret));
    if (mode==='retire') return print(retire(dir,args[0],args[1],args[2],args.slice(3),secret));
    config=unlockServer(dir,secret);
    check(!!config.privatePlan===remote,'Server mode does not match the signed enrollment');
    if(remote) check(config.pin===pin,'Private configuration pin mismatch');
  } finally { secret.fill(0); }
  const qkd=withQKD ? openQKD({dir,id:config.id,endpoint:args[1],validatorCount:config.publicKeys.length as 4|7}) : undefined;
  await serve({...config,qkd},participating);
}
main().catch(error=>{
  console.error(error.message);
  process.exit(1);
});
