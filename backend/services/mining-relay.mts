import type {Send, ReadNetwork} from './http.mjs';
interface Entry {
  id:string;token:string;from:string;expires:number;claims:number;earned:number;
  nonce?:number;epoch?:number;bits?:number;solution?:number|null;offeredBits?:number;nextUnlockAt?:number|null;
}
interface Snapshot {
  network:string;timestamp:number;economy:{startedAt:number|null,mined:number,epoch:number};issued:number;bits:number;
}
type SessionMessage = {op:'open',from:string}|{op:'close',id:string}|{op:'poll',id:string,claims:number,earned:number};
import {randomBytes} from 'node:crypto';
import {validAddress} from '../ledger/signatures.mjs';
import {MINING_BITS, MINING_CAP, miningChallenge, validProof} from '../ledger/mining.mjs';
import {emissionStatus} from '../ledger/emission.mjs';
import {body} from './http.mjs';

const IDLE_MS = 60_000;
const MAX_SESSIONS = 32;
const origins = new Set(['null','https://appassets.androidplatform.net']);
const secret = () => randomBytes(32).toString('hex');
const exact = (value:object, fields:string[]) => value && Object.getPrototypeOf(value) === Object.prototype &&
  Object.keys(value).length === fields.length && fields.every(key => Object.hasOwn(value,key));
const units = (n:number) => Number.isSafeInteger(n) && n >= 0 && !Object.is(n,-0);

class RelayError extends Error {
  declare status:number;
  constructor(status:number,message:string) { super(message); this.status = status }
}
function requireField(ok:unknown):asserts ok {
  if (!ok) throw new RelayError(400,'Invalid mining relay request');
}

// Two independent capabilities. A worker can only read public work and return
// a candidate. Only the wallet can renew a session or retrieve a candidate.
// The relay has no signer, transaction submission, or storage interface.
export function miningRelay(net:Pick<ReadNetwork,"state"|"tipHash"|"account">, treasury:string, now = Date.now) {
  const sessions = new Map<string,Entry>(), workers = new Map<string,Entry>();
  function remove(session:Entry) {
    sessions.delete(session.id);
    workers.delete(session.token);
  }
  function expire(at = now()) {
    for (const entry of sessions.values()) if (at >= entry.expires) remove(entry);
  }
  const timer = setInterval(expire,IDLE_MS).unref();
  function close() {
    clearInterval(timer);
    sessions.clear();
    workers.clear();
  }

  // Cache only the compact fields needed for a challenge. A new tip can
  // change the target without consuming this account's nonce.
  let tip:string|undefined, snapshot:Snapshot|undefined;
  function current(entry:Entry, at:number) {
    const hash = net.tipHash();
    if (tip !== hash || !snapshot) {
      const {network,timestamp,economy:{startedAt,mined,epoch},issued,difficulty} = net.state();
      snapshot = {network,timestamp,economy:{startedAt,mined,epoch},issued,bits:difficulty?.bits ?? MINING_BITS};
      tip = hash;
    }
    const {network,timestamp,economy,bits} = snapshot;
    const nonce = (net.account(entry.from)?.nonce ?? 0) + 1;
    const epoch = economy.epoch;
    if (nonce !== entry.nonce || epoch !== entry.epoch || bits !== entry.bits) {
      Object.assign(entry,{nonce,epoch,bits,solution:null});
    }
    const emission = emissionStatus(snapshot,Math.max(timestamp,at));
    entry.nextUnlockAt = emission.nextUnlockAt;
    if (!emission.canMine) return null;
    return {format:'OTH-WORK-1',network,from:entry.from,nonce,epoch,
      ...(bits > MINING_BITS ? {networkBits:bits} : {})};
  }
  function lookup(map:Map<string,Entry>,key:string) {
    const entry = map.get(key);
    if (!entry) throw new RelayError(403,'Mining pairing unavailable or expired. Pair again in the wallet.');
    return entry;
  }
  function session(data:SessionMessage) {
    const at = now();
    expire(at);
    if (data?.op === 'open') {
      requireField(exact(data,['op','from']) && validAddress(data.from) && data.from !== treasury);
      if (sessions.size >= MAX_SESSIONS) throw new RelayError(429,'Close another mining session or wait one minute');
      const id = secret(), token = secret();
      const entry = {id,token,from:data.from,expires:at+IDLE_MS,claims:0,earned:0};
      sessions.set(id,entry);
      workers.set(token,entry);
      return {id,token};
    }
    if (data?.op === 'close') {
      requireField(exact(data,['op','id']));
      remove(lookup(sessions,data.id));
      return {closed:true};
    }
    requireField(data?.op === 'poll' && exact(data,['op','id','claims','earned']) &&
      units(data.claims) && units(data.earned) && data.earned <= MINING_CAP && data.claims <= data.earned);
    const entry = lookup(sessions,data.id);
    const job = current(entry,at);
    Object.assign(entry,{claims:data.claims,earned:data.earned,expires:at+IDLE_MS});
    return {job,solution:job ? entry.solution : null,...(job ? {} : {nextUnlockAt:entry.nextUnlockAt})};
  }
  function worker(data:{token:string,nonce:number,epoch:number,solution:number}) {
    const at = now();
    expire(at);
    const submit = exact(data,['token','nonce','epoch','solution']);
    requireField(exact(data,['token']) || (submit && units(data.nonce) && data.nonce >= 1 &&
      units(data.epoch) && units(data.solution) && data.solution <= 0xffffffff));
    const entry = lookup(workers,data.token);
    const job = current(entry,at);
    if (submit) {
      if (!job || job.nonce !== data.nonce || job.epoch !== data.epoch ||
          (entry.offeredBits !== undefined && entry.offeredBits !== entry.bits) ||
          (entry.solution !== null && entry.solution !== data.solution)) {
        throw new RelayError(409,'Work changed or already pending. Poll for a new job.');
      }
      const challenge = miningChallenge(job.network,job.from,job.nonce,job.epoch);
      if (!validProof(challenge,data.solution,entry.bits)) throw new RelayError(400,'Invalid mining proof');
      entry.solution = data.solution;
    } else if (job && entry.solution === null) entry.offeredBits = entry.bits;
    return {job:entry.solution === null ? job : null,claims:entry.claims,earned:entry.earned,
      ...(job ? {} : {nextUnlockAt:entry.nextUnlockAt})};
  }
  return {session,worker,close};
}

// Called only for the exact two paths, after loopback/Host checks. The wallet
// path also requires the regular same-origin checks and X-OTH-Local header.
export async function serveMiningRelay(req:import("node:http").IncomingMessage,res:import("node:http").ServerResponse,send:Send,relay:ReturnType<typeof miningRelay>) {
  const isWorker = req.url === '/api/mining/worker';
  if (isWorker) {
    const h = req.headers, origin = h.origin;
    if ((origin !== undefined && !origins.has(origin)) ||
        (origin === undefined && h['sec-fetch-site'] === 'cross-site') ||
        ['cookie','authorization','proxy-authorization','x-oth-local'].some(k => h[k] !== undefined)) {
      return send(403,{error:'Use a paired miner without browser credentials'});
    }
    res.setHeader('Vary','Origin');
    if (origin !== undefined) res.setHeader('Access-Control-Allow-Origin',origin);
    if (req.method === 'OPTIONS') {
      const headers = h['access-control-request-headers']?.toLowerCase().split(',') ?? [];
      if (!origin || h['access-control-request-method'] !== 'POST' ||
          headers.some(name => name.trim() !== 'content-type')) {
        return send(403,{error:'Only a JSON worker POST is allowed'});
      }
      res.setHeader('Access-Control-Allow-Methods','POST');
      res.setHeader('Access-Control-Allow-Headers','Content-Type');
      if (h['access-control-request-private-network'] === 'true')
        res.setHeader('Access-Control-Allow-Private-Network','true');
      res.writeHead(204,{'Cache-Control':'no-store'});
      return res.end();
    }
  }
  if (req.method !== 'POST') return send(405,{error:'POST required'});
  let data;
  try { data = await body(req,false,4096) }
  catch { return send(400,{error:'Expected a JSON object of at most 4096 bytes'}) }
  try { return send(200,isWorker ? relay.worker(data) : relay.session(data)) }
  catch (error) {
    if (error instanceof RelayError) return send(error.status,{error:error.message});
    return send(503,{error:'Mining relay unavailable'});
  }
}
