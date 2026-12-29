import type {Block} from './protocol.mjs';
type Snapshot = Pick<Block,'height'|'hash'>;
type Connection = Snapshot & {links:number[],port:number};
interface OperatorResponses {
  identify:string; init:Connection; status:Connection; sync:Connection;
  allow:Connection; dial:Connection; block:Block; resume:Snapshot; submit:Snapshot;
}

// Optional single-host mode. One command process controls exactly one voter.
// Runtime discovery files contain public endpoint data only.
import {fork} from 'node:child_process';
import {generateKeyPairSync, randomBytes} from 'node:crypto';
import {mkdirSync, readFileSync, writeFileSync, renameSync, unlinkSync} from 'node:fs';
import {join, resolve} from 'node:path';
import {createInterface} from 'node:readline';
import {DatabaseSync} from 'node:sqlite';
import {pathToFileURL} from 'node:url';
import {applyBlock, createDevGenesis, generateWallet} from '../ledger/index.mjs';
import {check, committee, genesisBlock, ids, identity} from './protocol.mjs';
import {Journal} from './journal.mjs';

const read = (file:string) => JSON.parse(readFileSync(file, 'utf8'));
const save = (file:string, data:unknown) => writeFileSync(file, JSON.stringify(data), {mode:0o600, flag:'wx'});
const privateDir = (root:string, id:number) => join(root, 'operator-' + id);
const endpoint = (root:string, id:number) => join(root, 'ports', id + '.json');
const print = (data:unknown) => console.log(JSON.stringify(data));

// This command exits before the four operators are started. Initialization
// refuses existing paths and cannot overwrite an enrolled installation.
export function provision(root:string) {
  mkdirSync(root, {mode:0o700});
  mkdirSync(join(root, 'ports'), {mode:0o700});
  const treasury = generateWallet();
  save(join(root, 'treasury.json'), treasury);
  const secrets:Record<number,string>[] = ids.map(() => ({}));
  for (const i of ids) for (const j of ids) {
    if (i < j) secrets[i-1][j] = secrets[j-1][i] = randomBytes(32).toString('base64');
  }
  const publicKeys = ids.map(id => {
    const dir = privateDir(root, id);
    mkdirSync(dir, {mode:0o700});
    const pair = generateKeyPairSync('ml-dsa-65');
    writeFileSync(join(dir, 'validator-' + id + '.pk8'),
      pair.privateKey.export({type:'pkcs8', format:'der'}), {mode:0o600, flag:'wx'});
    save(join(dir, 'links.json'), secrets[id-1]);
    return pair.publicKey.export({type:'spki', format:'der'}).toString('base64');
  });
  const genesis = createDevGenesis(treasury.address, publicKeys);
  const hash = genesisBlock(genesis, publicKeys).hash;
  for (const id of ids) {
    const journal = new Journal(join(privateDir(root, id), 'validator-' + id + '.sqlite'));
    try { journal.replay(genesis, publicKeys, applyBlock); }
    finally { journal.close(); }
  }
  const manifest = {treasury:treasury.address, publicKeys, hash, network:genesis.network};
  save(join(root, 'manifest.json'), manifest);
  return {network:genesis.network, genesis:hash, treasury:treasury.address};
}

function validator() {
  const worker = fork(new URL('./mesh-validator.mjs', import.meta.url), [], {
    windowsHide:true, execArgv:['--no-warnings'], stdio:['ignore','ignore','inherit','ipc']
  });
  let seq = 0, pending:{seq:number;resolve(value:unknown):void;reject(error:Error):void}|undefined;
  const exited = new Promise<void>(done => {
    worker.once('exit', () => { pending?.reject(Error('Validator disconnected')); done(); });
    worker.once('error', error => { pending?.reject(error); if (!worker.pid) done(); });
  });
  worker.on('message', msg => {
    if (!pending || !msg || typeof msg !== 'object' || 'event' in msg || !('seq' in msg) || pending.seq !== msg.seq) return;
    if ('error' in msg || !('result' in msg)) {
      const reason='error' in msg && typeof msg.error==='string' && msg.error ?
        msg.error : 'Invalid validator response';
      pending.reject(Error(reason));
    } else pending.resolve(msg.result);
  });
  async function call<K extends keyof OperatorResponses>(op:K, data?:unknown):Promise<OperatorResponses[K]> {
    check(!pending && worker.connected, 'Validator unavailable');
    let timer:NodeJS.Timeout|undefined;
    try {
      return await new Promise<OperatorResponses[K]>((resolve, reject) => {
        pending = {seq:++seq, resolve, reject};
        timer = setTimeout(() => {
          reject(Error('Validator timed out on ' + op));
          worker.kill();
        }, 120000);
        worker.send({seq,op,data}, error => { if (error) reject(error); });
      });
    } finally { clearTimeout(timer); pending = undefined; }
  }
  async function stop() {
    if (worker.connected) worker.disconnect();
    const timer = setTimeout(() => worker.kill(), 5000);
    await exited;
    clearTimeout(timer);
  }
  return {call, stop, exited, pid:worker.pid};
}

async function run(root:string, id:number) {
  check(ids.includes(id), 'Choose operator 1, 2, 3 or 4');
  const dir = privateDir(root, id);
  const {treasury, publicKeys, hash, network} = read(join(root, 'manifest.json'));
  committee(publicKeys);
  const genesis = createDevGenesis(treasury, publicKeys);
  check(genesis.network === network && genesisBlock(genesis,publicKeys).hash === hash, 'Manifest mismatch');
  const secrets = read(join(dir, 'links.json'));
  const others = ids.filter(peer => peer !== id);
  check(others.every(peer => Buffer.from(secrets[peer] ?? '', 'base64').length === 32), 'Missing link secret');
  const lock = new DatabaseSync(join(dir, 'owner.sqlite'));
  try { lock.exec('BEGIN EXCLUSIVE'); }
  catch { lock.close(); throw Error('An operator already owns this directory'); }
  const {call, stop, exited, pid} = validator();
  const file = endpoint(root,id);
  let published = false, timer:NodeJS.Timeout|undefined, queue:Promise<unknown> = Promise.resolve(), finishing = false, issue:string|undefined;
  const serial = <T,>(fn:()=>Promise<T>) => {
    const next = queue.then(fn);
    queue = next.catch(() => {});
    return next;
  };
  async function connect() {
    const view = await call('status');
    for (const peer of others) {
      if (peer < id || view.links.includes(peer)) continue;
      let data;
      try { data = read(endpoint(root,peer)); }
      catch (e) { if (e instanceof Error && 'code' in e && e.code === 'ENOENT') continue; throw e; }
      check(data.id === peer && data.network === network && Number.isInteger(data.port) &&
        data.port > 0 && data.port <= 65535, 'Invalid endpoint advertisement');
      try { await call('dial', [{peer,port:data.port}]); }
      catch (e) {
        // An interrupted process can leave a stale advertisement.
        if (!(e instanceof Error) || !/ECONNREFUSED|ECONNRESET|closed|timed out/i.test(e.message)) throw e;
      }
    }
    return call('sync');
  }
  function schedule() {
    if (finishing) return;
    timer = setTimeout(async () => {
      try { await serial(connect); issue = undefined; }
      catch (e) { issue = e instanceof Error ? e.message : 'Sync incomplete'; }
      schedule();
    }, 650);
  }
  async function command(line:string) {
    const [op, ...rest] = line.split(/\s+/u);
    if (op === 'status' || op === 'sync') {
      const state = await (op === 'sync' ? connect() : call('status'));
      if (op === 'sync') issue = undefined;
      return {id, pid, network, genesis:hash, identity:identity(publicKeys[id-1]), ...state,
        ...(issue ? {lastSyncError:issue} : {})};
    }
    if (op === 'block') {
      const n = rest.length ? Number(rest[0]) : (await call('status')).height;
      check(Number.isSafeInteger(n) && n >= 0, 'Expected a block height');
      return call('block', n);
    }
    if (op === 'resume') return call('resume');
    if (op === 'checkpoint' || op === 'submit') {
      const txs = op === 'checkpoint' ? [] : JSON.parse(line.slice(op.length).trim());
      check(Array.isArray(txs) && txs.length <= 64 && (op === 'checkpoint' || txs.length),
        'Submit 1 to 64 signed transactions');
      const result = await call('submit', txs);
      return {height:result.height, hash:result.hash};
    }
    throw Error('Use status, sync, block [height], submit [signed JSON], checkpoint, resume or quit');
  }
  try {
    check(await call('identify', {dir,index:id,enroll:false}) === publicKeys[id-1], 'Validator key mismatch');
    const {port} = await call('init', {genesis,publicKeys,secrets});
    await call('allow', others);
    const temp = file + '.' + randomBytes(8).toString('hex') + '.tmp';
    save(temp, {id,network,port});
    renameSync(temp,file);
    published = true;
    const input = createInterface({input:process.stdin, terminal:false, crlfDelay:Infinity});
    function finish() {
      finishing = true;
      input.close();
      process.stdin.pause();
    }
    process.once('SIGINT', finish);
    process.once('SIGTERM', finish);
    exited.then(() => { if (!finishing) { process.exitCode = 1; finish(); } });
    print({ready:true,id,pid,network,genesis:hash,port});
    schedule();
    for await (const raw of input) {
      const line = raw.trim();
      if (line === 'quit') break;
      if (!line) continue;
      try { print({ok:true,result:await serial(() => command(line))}); }
      catch (error) { print({ok:false,error:error instanceof Error ? error.message : "Operator command failed"}); }
    }
    finish();
  } finally {
    finishing = true;
    clearTimeout(timer);
    await queue;
    await stop();
    try { if (published) unlinkSync(file); }
    finally { lock.close(); }
  }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const [op,path,n] = process.argv.slice(2);
  check(path && ['init','run'].includes(op), 'Use operator.mjs init NEW_DIR or operator.mjs run DIR ID');
  const root = resolve(path);
  if (op === 'init') print(provision(root));
  else await run(root, Number(n));
}
