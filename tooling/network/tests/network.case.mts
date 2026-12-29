import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {join,resolve,dirname,basename} from 'node:path';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {fork} from 'node:child_process';
import {once} from 'node:events';
import {setTimeout as pause} from 'node:timers/promises';
import {openNetwork} from '../index.mjs';
import {committee,verifyCertificate,buildBlock} from '../protocol.mjs';
import {Journal} from '../journal.mjs';
import {applyBlock} from './transition.mjs';

const ledgerModule = new URL('./transition.mjs',import.meta.url);
const genesis = {height:0,timestamp:5,balance:100};

function workspace(t: import('node:test').TestContext) {
  const base = resolve(process.env.OTH_TEST_TMP || tmpdir());
  const dir = mkdtempSync(join(base,'oth-quorum-test-'));
  t.after(()=>{
    assert.equal(dirname(resolve(dir)),base);
    assert.match(basename(dir),/^oth-quorum-test-[A-Za-z0-9]+$/);
    rmSync(dir,{recursive:true,maxRetries:5});
  });
  return {dir,genesis,ledgerModule};
}

test('four processes, deterministic validation, certified transfer, partition, catch-up and restart',async t=>{
  const options = workspace(t);
  let network = await openNetwork(options);
  try {
    assert.equal(new Set(network.status().map(v=>v.pid)).size,4);
    assert.equal(new Set(network.status().map(v=>v.identity)).size,4);
    await assert.rejects(openNetwork(options),/locked/);
    const first = await network.propose([{value:16}]);
    const trusted = committee(network.publicKeys());
    verifyCertificate(trusted,first);
    assert.equal(first.votes.length,4);
    assert.equal(network.state().balance,84);
    const cloned = network.state();
    cloned.balance = 0;
    assert.equal(network.state().balance,84);
    await assert.rejects(network.propose([{value:10},{value:90}]),/Invalid amount/);
    assert.equal(network.state().balance,84);
    assert.equal(network.blocks().length,2);
    assert.throws(()=>verifyCertificate(trusted,{...first,votes:Array(3).fill(first.votes[1])}),/duplicate/);
    assert.throws(()=>verifyCertificate(trusted,{...first, hash:'0'.repeat(64)}),/Invalid ML/);
    await network.stop(2);
    const second = await network.propose([{value:4}]);
    assert.deepEqual(second.votes.map((v: {id:number})=>v.id),[1,3,4]);
    assert.equal(network.status()[1].height,1);
    await network.stop(4);
    await assert.rejects(network.propose([{value:1}]),/quorum/);
    assert.equal(network.state().balance,80);
    await network.start(2);
    await Promise.all(Array.from({length:10},()=>network.propose([{value:1}])));
    await network.start(4);
    assert.deepEqual(network.status().map(v=>v.height),[12,12,12,12]);
    assert.equal(network.state().balance,70);
    const full = network.blocks();
    const state = network.state();
    await network.close();
    network = await openNetwork(options);
    assert.deepEqual(network.blocks(),full);
    assert.deepEqual(network.state(),state);
    assert.equal((await network.propose([])).height,13);
  } finally {await network.close();}
});

test('concurrent close callers both wait for queued work and the journal lock',async t=>{
  const options=workspace(t);
  const network=await openNetwork(options);
  const payment=network.propose([{value:7}]);
  const first=network.close();
  let reopened;
  try {
    await network.close();
    reopened=await openNetwork(options);
    assert.equal(reopened.tip().hash,(await payment).hash);
    assert.equal(reopened.state().balance,93);
    await assert.rejects(network.propose([]),/Network closed/);
  } finally {
    await first;
    await reopened?.close();
  }
});

test('in-flight proposal survives restart and locked validators refuse conflicting proposal',async t=>{
  const options = workspace(t);
  let network = await openNetwork(options);
  const proposal = buildBlock(network.tip(),network.state(),[{value:33}],Date.now(),applyBlock).block;
  await network.close();
  for (const n of ['coordinator','validator-1','validator-2']) {
    const journal = new Journal(join(options.dir,n+'.sqlite'));
    try {
      journal.reserve(proposal);
      assert.throws(()=>journal.reserve({...proposal,hash:'f'.repeat(64)}),/locked/);
    } finally {journal.close();}
  }
  network = await openNetwork(options);
  try {
    assert.equal(network.state().balance,67);
    assert.equal(network.tip().hash,proposal.hash);
    assert.equal(network.tip().votes.length,4);
  } finally {await network.close();}
});

test('changed genesis, altered commit and modified certificate are refused on replay', async t=>{
  const options = workspace(t);
  const network = await openNetwork(options);
  let block;
  try {block = await network.propose([{value:50}]);}
  finally {await network.close();}
  await assert.rejects(openNetwork({...options,genesis:{...genesis,balance:1}}),/Genesis/);
  const alter = (file: string,body:unknown) => {
    const db = new DatabaseSync(join(options.dir,file+'.sqlite'));
    try { db.prepare('UPDATE commits SET body=? WHERE height=1').run(JSON.stringify(body)); }
    finally {db.close();}
  };
  alter('coordinator',{...block,txs:[{value:33}]});
  await assert.rejects(openNetwork(options),/commitment/);
  alter('coordinator',block);
  alter('validator-1',{...block,votes:block.votes.slice(0,2)});
  await assert.rejects(openNetwork(options),/quorum/);
});

test('all four workers exit on coordinator death and the durable journal can reopen',async t=>{
  const options = workspace(t);
  const child = fork(new URL('./owner.mjs',import.meta.url),[options.dir],{execArgv:['--no-warnings'],windowsHide:true});
  let pids;
  try {
    [pids] = await once(child,'message',{signal:AbortSignal.timeout(12000)});
    assert.equal(pids.length,4);
  } finally {
    if (child.exitCode == null && child.signalCode == null) {
      const stopped = once(child,'exit');
      child.kill('SIGKILL');
      await stopped;
    }
  }
  const alive = (pid: number) => {
    try {process.kill(pid,0); return true;}
    catch(e) {if (e instanceof Error && 'code' in e && e.code === 'ESRCH') return false; throw e;}
  };
  for (let i=0;i<100 && pids.some(alive);i++) await pause(50);
  assert.deepEqual(pids.filter(alive),[]);
  const restored = await openNetwork(options);
  try {assert.equal(restored.state().balance,98);}
  finally {await restored.close();}
});
