import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { executable } from '../network/runtime.mts';
import { openVault } from '../services/vault.mjs';
import { mkdirSync, renameSync, statSync } from 'node:fs';
import { labPorts } from './lab-ports.mts';
import { randomBytes } from 'node:crypto';
import { mkdtempDisposableSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { generateFastWallet } from '../ledger/index.mjs';
import { signTransfers04 } from '../sdk/index.mjs';
import { startNative, fundOnce } from './devnet.mts';
import { verifyRuntime } from '../network/runtime.mts';
const temp=mkdtempDisposableSync(join(tmpdir(),'oth-native-check-'));
const home=join(temp.path,'local'), base=await labPorts(4), password=randomBytes(40).toString('hex');
const sender=generateFastWallet(), address=sender.address;
process.env.OTH_SEATS='4';
process.env.OTH_PEER_PORT=String(base);
assert.throws(()=>verifyRuntime('0'.repeat(64)),/mismatch/);
const call=async (seat: number,method: string,params:unknown[]=[],denied=false)=>{
  const response=await fetch('http://127.0.0.1:'+(base+10+seat)+'/rpc',{
    method:'POST',body:JSON.stringify({jsonrpc:'2.0',id:1,method,params}),
    headers:{'content-type':'application/json'},signal:AbortSignal.timeout(8000)});
  const reply=await response.json();
  assert.equal(Boolean(reply.error),denied,method);
  return reply.result;
};
let app;
try {
  const trialDir=join(temp.path,'trial');
  const trial=(action:string,args:string[],input='')=>spawnSync(executable,['trial',action,trialDir,...args],
    {input,encoding:'utf8',windowsHide:true,timeout:30000});
  const runner=randomBytes(32).toString('hex');
  const plan=trial('begin',['3600','4',runner]);
  assert.equal(plan.status,0,plan.stderr);
  const {anchor}=JSON.parse(plan.stdout);
  assert.match(anchor,/^[0-9a-f]{64}$/);
  assert.equal(trial('begin',['3600','4',runner]).status,1);
  assert.equal(trial('append',[anchor,runner,'20'],'[]').status,1);
  assert.equal(trial('verify',[runner]).status,1);
  const initial=trial('verify',[anchor]);
  assert.equal(initial.status,0,initial.stderr);
  assert.equal(JSON.parse(initial.stdout).measuredMs,0);
  app=await startNative({home,base,password});
  const fingerprint=app.enrollment.commitment;
  const {id,head}=fundOnce(home,address,'1',password);
  assert.match(id,/^[0-9A-F]{64}$/);
  assert.equal(head.height,1);
  assert.throws(()=>fundOnce(home,address,'1',password),/not confirmed\. Reconcile before retrying [0-9A-F]{64}$/);
  for (let i=0;i<4;i++) {
    const result=await call(i,'oth_getTransaction',[id]);
    assert.equal(result.receipt.transaction.id,id);
    assert.equal(result.receipt.transaction.from,app.enrollment.treasury);
    assert.equal(result.receipt.block,head.tip);
    assert.deepEqual((await call(i,'oth_getTransaction',[id,1])).receipt,result.receipt);
    assert.equal((await call(i,'oth_getActivity',[address,1])).transactions[0].id,id);
    assert.equal((await call(i,'oth_portfolio',[address,'',4])).account.balance,1000000000);
    assert.deepEqual((await call(i,'oth_listTokens',['',4])).tokens.rows,[]);
    assert.equal((await call(i,'oth_getValidators')).suite,4);
    assert.equal((await call(i,'oth_getTransaction',['0'.repeat(64)])).status,'outsideRecentIndex');
    await call(i,'oth_listTokens',['',101],true);
    await call(i,'oth_getTransaction',['xyz'],true);
  }
  const monitor=(samples:string)=>spawnSync(executable,['cluster','monitor',join(home,'chain'),fingerprint,samples,'250'],
    {windowsHide:true,timeout:45000,encoding:'utf8'});
  const observations=monitor('2');
  assert.equal(observations.status,0);
  const records=observations.stdout.trim().split(/\r?\n/).map(line=>JSON.parse(line));
  assert.equal(records.length,2);
  for(const [idx,row] of records.entries()){
    assert.equal(row.sample,idx+1);
    assert.equal(row.head.tip,head.tip);
    assert.equal(row.suite,4);
    assert.equal(row.publicLaunch,false);
    assert.equal(row.independenceVerified,false);
    assert.deepEqual(row.matching,[1,2,3,4]);
    assert.equal(row.allSynced,true);
  }
  assert.equal(monitor('0').status,1);
  const log=join(temp.path,'observation.jsonl');
  const observe=()=>spawnSync(executable,['cluster','observe',join(home,'chain'),fingerprint,'2','250',log],
    {windowsHide:true,timeout:45000,encoding:'utf8'});
  const observed=observe();
  assert.equal(observed.status,0,observed.stderr);
  const report=JSON.parse(observed.stdout);
  assert.equal(report.allSeatsSyncedSamples,2);
  assert.equal(report.lastHead.tip,head.tip);
  assert.equal(report.independenceVerified,false);
  assert.equal(observe().status,1);
  const inspect=(anchor:string)=>spawnSync(executable,['cluster','inspect',join(home,'chain'),fingerprint,log,anchor],
    {windowsHide:true,timeout:45000,encoding:'utf8'});
  assert.equal(inspect('0'.repeat(64)).status,1);
  assert.deepEqual(JSON.parse(inspect(report.anchor).stdout),report);
  const saved=readFileSync(log);
  writeFileSync(log,saved.subarray(0,saved.length-1));
  assert.equal(inspect(report.anchor).status,1);
  writeFileSync(log,Buffer.concat([saved,saved]));
  assert.equal(inspect(report.anchor).status,1);
  await app.close();
  const vault=openVault(home,password);
  const data=vault.derive('rust-devnet-18/private');
  vault.close();
  // Inspect only a stopped seat. Ratings use the verified journal, with
  // exact byte counts and no invented average when history is empty.
  const secret=Buffer.from(data.toString('base64')+'\n');
  data.fill(0);
  const seat=join(home,'chain','seat-1');
  const args=['capacity',seat,fingerprint,'100','30'];
  const read=(params:string[],vars:NodeJS.ProcessEnv={})=>spawnSync(executable,params,{input:secret,windowsHide:true,timeout:45000,env:{...process.env,...vars}});
  try {
    const result=read(args);
    assert.equal(result.status,0);
    const cap=JSON.parse(result.stdout.toString());
    const bytes=statSync(join(seat,'votes.oth')).size;
    assert.equal(cap.format,'OTH-CAPACITY-1');
    assert.equal(cap.journalBytes,String(bytes));
    assert.equal(cap.head.transactions,1);
    assert.equal(cap.head.tip,head.tip);
    assert.equal(cap.estimatedBytes,String(BigInt(bytes)*259200000n));
    assert.equal(cap.publicLaunch,false);
    assert.equal(read(['capacity',seat,'0'.repeat(64),'100','30']).status,1);
    assert.equal(read([...args.slice(0,3),'0','30']).status,1);
    // Operate only on the stopped, disposable seat created above.
    const cold=join(temp.path,'private-cold'), hot=join(temp.path,'staged.oth');
    const active=join(seat,'votes.oth'), backup=join(temp.path,'backup.oth');
    const restored=join(temp.path,'restored.oth');
    mkdirSync(cold,{mode:0o700});
    const stage=['storage','stage',seat,fingerprint,cap.journalPin,hot,cold];
    const wrong=[...stage];wrong[4]='0'.repeat(64);
    assert.equal(read(wrong).status,1);
    const staged=read(stage);
    assert.equal(staged.status,0);
    const coldInfo=JSON.parse(staged.stdout.toString());
    assert.equal(coldInfo.installed,false);
    assert.equal(coldInfo.coldBytes,String(bytes));
    assert(BigInt(coldInfo.hotBytes)<BigInt(bytes));
    assert.equal(read(stage).status,1);
    renameSync(active,backup);
    renameSync(hot,active);
    const vars={OTH_COLD_STORE_1:cold,OTH_JOURNAL_PIN_1:cap.journalPin};
    assert.equal(read(args).status,1);
    assert.equal(read(args,{OTH_COLD_STORE_1:cold}).status,1);
    const opened=read(args,vars);
    assert.equal(opened.status,0);
    assert.equal(JSON.parse(opened.stdout.toString()).head.tip,head.tip);
    const prefix=join(cold,cap.journalPin+'.oth');
    const snapshot=readFileSync(prefix);
    assert.deepEqual(snapshot,readFileSync(backup));
    const corrupt=Buffer.from(snapshot);
    corrupt[corrupt.length-1]^=1;
    writeFileSync(prefix,corrupt);
    assert.equal(read(args,vars).status,1);
    writeFileSync(prefix,snapshot);
    assert.equal(read(['storage','restore',seat,fingerprint,cap.journalPin,restored],vars).status,0);
    assert.deepEqual(readFileSync(restored),snapshot);
    renameSync(active,hot);
    renameSync(restored,active);
  } finally {secret.fill(0)}
  await assert.rejects(startNative({home,base,password:password+'wrong'}));
  await assert.rejects(startNative({home,base:base+1,password}));
  const record=join(home,'enrollment.oth');
  const original=readFileSync(record);
  writeFileSync(record,original.subarray(0,30));
  await assert.rejects(startNative({home,base,password}));
  writeFileSync(record,original);
  app=await startNative({home,base,password});
  assert.equal(app.enrollment.commitment,fingerprint);
  assert.equal((await call(0,'oth_getTransaction',[id])).receipt.block,head.tip);
  // Feed already signed batches to the native stream. This process never receives a secret.
  const submit=(input:string)=>spawnSync(executable,['cluster','stream',join(home,'chain'),fingerprint],
    {input,windowsHide:true,timeout:60000,encoding:'utf8'});
  const target=generateFastWallet().address;
  const transfers=await signTransfers04(sender,head.network,1,[{to:target,amount:1},{to:target,amount:2,memo:'test'},{to:target,amount:3}]);
  const line=JSON.stringify(transfers.slice(0,2));
  assert.equal(submit(line).status,1);
  assert.equal(submit(line.replace('"nonce":1','"nonce":1,"nonce":1')+'\n').status,1);
  for(const byte of [1,38973]){
    const invalid=structuredClone(transfers);
    const wire=Buffer.from(invalid[1].signature,'base64');
    wire[byte]^=1;
    invalid[1].signature=wire.toString('base64');
    assert.equal(submit(JSON.stringify(invalid)+'\n').status,1);
  }
  assert.equal((await call(0,'oth_getHead')).head.tip,head.tip);
  const output=submit(line+'\n'+JSON.stringify([transfers[2]])+'\n');
  assert.equal(output.status,0,output.stderr);
  const receipts=output.stdout.trim().split(/\r?\n/).map(row=>JSON.parse(row));
  assert.equal(receipts.length,2);
  assert.deepEqual(receipts.flatMap(r=>r.ids),transfers.map(tx=>tx.id));
  assert.deepEqual(receipts.map(r=>r.confirmed.height),[2,3]);
  assert(receipts.every(r=>r.suite===4&&r.matching.length===4&&r.publicLaunch===false));
  assert.equal(submit(line+'\n').status,1);
  for(let seatId=0;seatId<4;seatId++){
    const state=await call(seatId,'oth_getAccount',[target]);
    assert.equal(state.account.balance,6);
    assert.equal(state.head.tip,receipts[1].confirmed.tip);
  }
  // Verify native deadline batching without a client-side secret in the Rust process.
  const command=(op:string,input:string,...extra:string[])=>spawnSync(executable,
    ['cluster',op,join(home,'chain'),fingerprint,...extra],{input,windowsHide:true,timeout:90000,encoding:'utf8'});
  const queue=(input:string,ms='1000')=>command('queue',input,ms);
  const next=await signTransfers04(sender,head.network,4,
    Array.from({length:48},(_,i)=>({to:target,amount:i+1})));
  const rows=next.map(tx=>JSON.stringify(tx)+'\n');
  assert.equal(queue(rows[0],'0').status,1);
  assert.equal(queue(rows[0],'1001').status,1);
  assert.equal(queue(rows[0]+rows[0]).status,1);
  assert.equal(queue(rows[0]+rows[1].trim()).status,1);
  for(const offset of [1,38973]){
    const wire=Buffer.from(next[1].signature,'base64');
    wire[offset]^=1;
    assert.equal(queue(rows[0]+JSON.stringify({...next[1],signature:wire.toString('base64')})+'\n').status,1);
  }
  assert.equal((await call(0,'oth_getHead')).head.height,3);
  assert.equal(command('queue',rows[0],'100','--unknown').status,1);
  const sent=queue(rows.join(''));
  assert.equal(sent.status,0,sent.stderr);
  const queued=JSON.parse(sent.stdout);
  assert.equal(queued.confirmed.height,4);
  assert.equal(queued.matching.length,4);
  assert.deepEqual(queued.ids,next.map(tx=>tx.id));
  const ids=next.map(tx=>tx.id).reverse();
  const proof=command('reconcile',JSON.stringify(ids));
  assert.equal(proof.status,0,proof.stderr);
  const confirmed=JSON.parse(proof.stdout);
  assert.equal(confirmed.finalized,48);
  assert.equal(confirmed.matching.length,4);
  assert.equal(confirmed.head.tip,queued.confirmed.tip);
  assert.deepEqual(confirmed.receipts.map((r:{id:string})=>r.id),ids);
  assert.equal(command('reconcile',JSON.stringify([id,id])).status,1);
  const absent=command('reconcile',JSON.stringify([ids[0],'A'.repeat(64)]));
  assert.equal(absent.status,0,absent.stderr);
  assert.equal(JSON.parse(absent.stdout).receipts[1].status,'outsideRecentIndex');
  assert.equal(queue(rows[0]).status,1);
  assert.equal((await call(0,'oth_getAccount',[target])).account.balance,1182);
  const adaptive=await signTransfers04(sender,head.network,52,
    Array.from({length:7},()=>({to:target,amount:2})));
  const adaptiveLines=adaptive.map(tx=>JSON.stringify(tx)+'\n').join('');
  for(const offset of [1,38973]){
    const wire=Buffer.from(adaptive[0].signature,'base64');
    wire[offset]^=1;
    const altered=JSON.stringify({...adaptive[0],signature:wire.toString('base64')})+'\n';
    assert.equal(command('queue',altered,'40','--adaptive').status,1);
  }
  const grouped=command('queue',adaptiveLines,'40','--adaptive');
  assert.equal(grouped.status,0,grouped.stderr);
  const receipts35=grouped.stdout.trim().split(/\r?\n/).map(row=>JSON.parse(row));
  assert.deepEqual(receipts35.flatMap(r=>r.ids),adaptive.map(tx=>tx.id));
  assert(receipts35.every(r=>r.suite===4&&r.matching.length===4));
  assert.equal((await call(0,'oth_getAccount',[target])).account.balance,1196);
  assert.equal(command('queue',adaptiveLines,'40','--adaptive').status,1);
  const audited=command('audit','');
  assert.equal(audited.status,0,audited.stderr);
  assert.equal(JSON.parse(audited.stdout).snapshot.head.tip,receipts35.at(-1).confirmed.tip);
  console.log(JSON.stringify({verified:true,seats:4,adaptivePayments:7,adaptiveReplayRejected:true,concurrentReplay:true,queueHeight:4,reconciled48:true,queueTamperingRejected:true,tip:head.tip,height:1,duplicateRejected:true,
    streamHeight:3,observationsVerified:2,streamBothComponentsRejected:true,
    account:address,amount:1000000000,restoredIndex:true,corruptEnrollmentRejected:true,monitor:true,coldRestored:true}));
} finally {
  await app?.close();
  temp.remove();
}

// Exercise a disposable native-only network and restore its hot suffix.
const lab=mkdtempDisposableSync(join(tmpdir(),'oth-exercise-'));
try {
  const dir=join(lab.path,'lab'),seat=join(dir,'seat-1');
  const input=randomBytes(32).toString('hex')+'\n';
  const args=['cluster','exercise',dir,'4',String(await labPorts(4)),'8','1','0'];
  const run=(argv:string[],deny=false,env=process.env)=>{
    const r=spawnSync(executable,argv,{input,encoding:'utf8',windowsHide:true,timeout:200000,env});
    assert.equal(r.status,deny?1:0,r.stderr);
    return r.stdout.trim().split(/\r?\n/).filter(Boolean).map(x=>JSON.parse(x));
  };
  const rows=run(args);
  const {commitment:pin}=rows[0];
  assert.equal(rows.length,10);
  assert.equal(rows[0].format,'OTH-EXERCISE-36');
  assert.deepEqual(rows.slice(1,-1).map(r=>r.offlineSeat),[null,1,1,null,null,4,4,null]);
  const summary=rows.at(-1);
  assert.equal(summary.stage,'complete');
  assert.equal(summary.payments,8);
  assert.equal(summary.suite,4);
  assert.equal(summary.replayedSeats,4);
  assert.equal(summary.recoveries,2);
  assert.equal(summary.liveRejoins,2);
  assert.deepEqual(rows.slice(1,-1).map(r=>r.rejoined),[null,null,null,1,null,null,null,4]);
  assert.deepEqual(rows.slice(1,-1).map(r=>r.newVotes),[4,3,3,4,4,3,3,4]);
  assert.equal(summary.publicLaunch,false);
  run(args,true);
  const inspect=['node','inspect',seat,pin];
  const [{journalPin}]=run(inspect);
  const cold=join(lab.path,'cold'),hot=join(lab.path,'hot.oth');
  mkdirSync(cold,{mode:0o700});
  const retain=['storage','retain',seat,pin,journalPin,hot,cold];
  run([...retain,'8'],true);
  const [retained]=run([...retain,'2']);
  assert.equal(retained.archiveHeight,6);
  assert.equal(retained.installed,false);
  const active=join(seat,'votes.oth'),original=readFileSync(active);
  renameSync(active,join(lab.path,'original.oth'));
  renameSync(hot,active);
  run(inspect,true);
  const env={...process.env,OTH_COLD_STORE_1:cold,OTH_JOURNAL_PIN_1:journalPin};
  assert.equal(run(inspect,false,env)[0].head.tip,summary.head.tip);
  const recovered=join(lab.path,'recovered.oth');
  run(['storage','restore',seat,pin,journalPin,recovered],false,env);
  assert.deepEqual(readFileSync(recovered),original);
  console.log(JSON.stringify({nativeExercise:true,offlineWindows:2,hotBlocks:2,restoredExactly:true}));
}finally{lab.remove()}

// Exercise the opt-in relay after the original restoration test.
await import('./gateway-check.mts');
