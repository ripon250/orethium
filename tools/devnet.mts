// Supervisor for one disposable, locally administered committee. Every vote, proposal,
// state transition, peer connection and JSON-RPC request runs inside a Rust process.
import { spawn, spawnSync, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { existsSync, mkdirSync, lstatSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { executable, verifyRuntime } from '../network/runtime.mts';
import { openVault, protect, unprotect } from '../services/vault.mjs';

type Enrollment = { commitment: string; genesis: string; network: string; seats: number;
  treasury: string; rpcPort: number; peerPort: number };
const secretsRole = 'rust-devnet-18/enrollment';
const validHash = (s: unknown): s is string => typeof s === 'string' && /^[a-f0-9]{64}$/.test(s);
const env = () => process.platform === 'win32' ? { SystemRoot: process.env.SystemRoot } : {};
function parseRecord(bytes: Buffer): Enrollment {
  const e = JSON.parse(bytes.toString('utf8'));
  if (!e || ![4, 7].includes(e.seats) || !validHash(e.commitment) || !validHash(e.genesis) ||
      !validHash(e.network) || !Number.isSafeInteger(e.peerPort) || e.peerPort < 1024 ||
      e.rpcPort !== e.peerPort + 10 || e.rpcPort + e.seats > 65536 ||
      typeof e.treasury !== 'string' || !e.treasury.startsWith('OTH')) throw Error('Invalid enrollment');
  return e;
}

function prepare(home: string, seats: number, base: number, password?: string) {
  if (![4, 7].includes(seats) || !Number.isSafeInteger(base) || base < 1024 || base + seats + 10 > 65536)
    throw Error('Choose 4 or 7 seats and a valid base port');
  const fresh = !existsSync(home);
  const record = join(home,'enrollment.oth');
  const chain = join(home,'chain');
  if (fresh) mkdirSync(home, {mode: 0o700});
  if (!lstatSync(home).isDirectory() || (!fresh && (!lstatSync(record).isFile() ||
    !lstatSync(join(home,'vault.oth')).isFile() || !lstatSync(chain).isDirectory())))
    throw Error('Incomplete deployment. Restore the original directory.');
  const vault = openVault(home, password);
  const key = vault.derive(secretsRole);
  const data = vault.derive('rust-devnet-18/private');
  vault.close();
  const secret = Buffer.from(data.toString('base64') + '\n', 'ascii');
  data.fill(0);
  try {
    if (vault.existing === fresh) throw Error('Refusing to replace an existing vault');
    let enrollment: Enrollment;
    if (fresh) {
      const init = spawnSync(executable, ['node','init',chain,String(seats),String(base)], {
        input:secret, windowsHide:true, env:env(), timeout:90000, maxBuffer:65536,
      });
      if (init.status !== 0) throw Error('Native provisioning failed. Inspect the installation before restarting.');
      enrollment = parseRecord(init.stdout);
      writeFileSync(record,protect(key,secretsRole,init.stdout),{flag:'wx',mode:0o600});
    } else {
      enrollment = parseRecord(unprotect(key,secretsRole,readFileSync(record,'utf8')));
    }
    if (enrollment.seats !== seats || enrollment.peerPort !== base)
      throw Error('Existing committee uses different seats or ports. Restore original settings.');
    return {enrollment, chain, secret};
  } catch (error) {
    secret.fill(0);
    throw error;
  } finally { key.fill(0); }
}

export async function startNative({home=resolve('data-local-native-18'), seats=4, base=23800,
  password=process.env.OTH_KEY_PASSWORD} = {}) {
  const digest = verifyRuntime();
  const {enrollment,chain,secret} = prepare(home,seats,base,password);
  const seatsOnline = new Set<ChildProcessWithoutNullStreams>();
  const pending: Promise<void>[] = [];
  let closing = false;
  let finish!: () => void;
  const closed = new Promise<void>(done=>{finish=done;});
  const close = async () => {
    if (!closing) {
      closing=true;
      for (const child of seatsOnline) child.kill();
      await Promise.all(pending);
      finish();
    }
    return closed;
  };
  const launch = (id:number) => new Promise<void>((ready,reject)=>{
    verifyRuntime(digest);
    const child=spawn(executable,['node','serve',join(chain,'seat-'+id),enrollment.commitment],
      {windowsHide:true, env:env(), stdio:'pipe'});
    seatsOnline.add(child);
    const timer=setTimeout(()=>reject(Error('Validator readiness deadline exceeded')),90000);
    const failed=()=>{clearTimeout(timer);reject(Error('Validator '+id+' unavailable'));};
    child.once('error',failed);
    child.stdin.on('error',failed);
    child.stderr.resume();
    pending.push(new Promise<void>(done=>child.once('close',()=>{
      done(); failed(); seatsOnline.delete(child);
      if (!closing) {
        console.error('Validator '+id+' stopped. Remaining processes: '+seatsOnline.size);
        if (seatsOnline.size===0) void close();
      }
    })));
    let data='';
    const hello=(chunk:Buffer)=>{
      data+=chunk.toString('utf8');
      if (data.length>4096) return failed();
      if (!data.includes('\n')) return;
      child.stdout.off('data',hello);
      child.stdout.resume();
      try {
        const record=JSON.parse(data);
        if (record?.ready!==true || record.genesis!==enrollment.genesis ||
            record.port!==enrollment.rpcPort+id-1 || record.seat!==id) return failed();
        clearTimeout(timer);
        ready();
      } catch { failed(); }
    };
    child.stdout.on('data',hello);
    child.stdin.end(secret);
  });
  try {
    await Promise.all(Array.from({length:seats},(_,i)=>launch(i+1)));
    if (seatsOnline.size!==seats) throw Error('Committee startup interrupted');
    return {enrollment,close,closed};
  } catch(e) { await close();throw e; }
  finally {secret.fill(0);}
}
// This operation is deliberately local. There is no remotely callable treasury signer.
// Require the next sequence explicitly so retrying the same instruction cannot pay twice.
export function fundOnce(home:string, to:string, sequence:string, password=process.env.OTH_KEY_PASSWORD) {
  verifyRuntime();
  if (!/^[1-9][0-9]{0,15}$/.test(sequence) || !Number.isSafeInteger(Number(sequence)) ||
      !/^OTH[A-Za-z0-9]{30,100}$/.test(to) || !existsSync(join(home,'enrollment.oth')))
      throw Error('Expected an existing native Devnet, destination and next treasury sequence');
  const seats=Number(process.env.OTH_SEATS??4);
  const base=Number(process.env.OTH_PEER_PORT??23800);
  const {secret,chain,enrollment:e}=prepare(home,seats,base,password);
  try {
    const options={windowsHide:true,env:env(),timeout:90000,maxBuffer:1024*1024};
    const sign=spawnSync(executable,['node','sign',join(chain,'treasury'),e.commitment,sequence,to,'1000000000'],
      {...options,input:secret});
    if (sign.status!==0) throw Error('Native wallet refused the transfer');
    const id=JSON.parse(sign.stdout.toString('utf8')).id;
    const result=spawnSync(executable,['node','submit',String(e.rpcPort),e.genesis],{...options,input:sign.stdout});
    if(result.status!==0) throw Error('Transfer not confirmed. Check the original ID before retrying '+id);
    return {id,head:JSON.parse(result.stdout.toString('utf8'))};
  } finally {secret.fill(0);}
}

if (process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href) {
  if (process.argv.length===5 && process.argv[2]==='fund'){
    console.log(JSON.stringify(fundOnce(process.env.OTH_NATIVE_HOME??resolve('data-local-native-18'),process.argv[3],process.argv[4])));
  } else {
  if (process.argv.length!==2) throw Error('Usage: npm start or npm run fund -- ADDRESS SEQUENCE');
  const server = await startNative({home:process.env.OTH_NATIVE_HOME, seats:Number(process.env.OTH_SEATS??4),
    base:Number(process.env.OTH_PEER_PORT??23800)});
  console.log(JSON.stringify({mode:'native',publicLaunch:false,...server.enrollment}));
  for(const signal of ['SIGINT','SIGTERM'] as const) process.once(signal,()=>void server.close());
  await server.closed;
  }
}
