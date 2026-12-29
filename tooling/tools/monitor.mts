// Read-only health snapshots for one local Orethium instance. Only the public
// homepage and status endpoint are queried. The write token is never requested.
import {get} from 'node:http';
import {parseArgs} from 'node:util';
import {setTimeout as delay} from 'node:timers/promises';
import {PREMINE, SUPPLY, UNIT, emissionStatus} from '../ledger/emission.mjs';
import {isDeepStrictEqual} from 'node:util';

const usage = 'node tools/monitor.mjs [http://127.0.0.1:19748] [--once] [--interval 5]';
let options;
try {
  options = parseArgs({
    allowPositionals:true, options:{
      once:{type:'boolean'}, interval:{type:'string',default:'5'}, help:{type:'boolean',short:'h'},
    },
  });
} catch {
  console.error(usage);
  process.exit(2);
}
if (options.values.help) {
  console.log(usage + '\nInterval in seconds, from 1 to 3600. Output is one JSON object per poll.');
  process.exit(0);
}
const raw = options.positionals[0] ?? 'http://127.0.0.1:19748';
const interval = Number(options.values.interval);
if (options.positionals.length > 1 || !/^http:\/\/(127\.0\.0\.1|localhost)(?::[1-9]\d{0,4})?\/?$/i.test(raw) ||
    !Number.isInteger(interval) || interval < 1 || interval > 3600) {
  console.error('Use an IPv4 loopback HTTP origin and an interval of 1–3600 seconds.\n' + usage);
  process.exit(2);
}
let port: string|number;
try { port = Number(new URL(raw).port || 80); }
catch { console.error('Invalid local port.\n' + usage); process.exit(2); }
const origin = 'http://127.0.0.1:' + port;
const stopping = new AbortController();
for (const name of ['SIGTERM', 'SIGINT']) process.once(name, () => stopping.abort());

function read(path:string, expected:string) {
  // Force literal IPv4 loopback. No redirect following, DNS, cookies or write headers.
  return new Promise<string>((resolve,reject) => {
    const request = get({
      hostname:'127.0.0.1', port, path, agent:false,
      signal:AbortSignal.any([stopping.signal,AbortSignal.timeout(4000)]),
    }, response => {
      response.on('error',reject);
      if (response.statusCode !== 200 || response.headers['content-type']?.split(';')[0] !== expected) {
        response.destroy();
        return reject(new Error('Unexpected local response'));
      }
      const chunks:Buffer[] = [];
      let length = 0;
      response.on('data',chunk => {
        length += chunk.length;
        if (length > 256*1024) response.destroy(new Error('Response too large'));
        else chunks.push(chunk);
      });
      response.once('end',() => resolve(Buffer.concat(chunks).toString('utf8')));
    });
    request.on('error',reject);
  });
}

const peers = [1,2,3,4];
const isHash = (x: string) => typeof x === 'string' && /^[a-f0-9]{64}$/.test(x);
function describe(status:Awaited<ReturnType<import('../sdk/index.mjs').Orethium['status']>>) {
  const {chainId,network,tip,supply,issued,emission,epoch,height,quorum,validators} = status;
  if (chainId !== 'orethium-local-1' || !isHash(network) || !isHash(tip) ||
      !Number.isSafeInteger(supply) || status.decimals !== 6 || quorum !== 3 ||
      !Number.isSafeInteger(issued) || !Number.isSafeInteger(emission?.mined) ||
      !Number.isSafeInteger(emission.startedAt) || !Number.isSafeInteger(emission.asOf) ||
      !Number.isSafeInteger(height) || height < 0 || typeof epoch!=='number' || !Number.isSafeInteger(epoch) || epoch < 0 ||
      !Array.isArray(validators) || validators.length !== 4 ||
      !peers.every(id => validators.some(v => v.id === id && Array.isArray(v.links) &&
        Number.isSafeInteger(v.height) && typeof v.online === 'boolean'))) throw Error('Invalid local status');
  const online = validators.filter(v => v.online);
  const current = online.filter(v => v.height === height);
  const linked = (a:typeof online[number],b:typeof online[number]) => a.links.includes(b.id) && b.links.includes(a.id);
  let links = 0;
  for (const a of online) for (const b of online) {
    if (a.id < b.id && linked(a,b)) links++;
  }
  // A majority requires three mutually linked validators at the reported tip.
  // Two disjoint pairs can have four live processes and still lack quorum.
  const connectedQuorum = peers.some(excluded => {
    const trio = current.filter(v => v.id !== excluded);
    return trio.length === quorum && trio.every(a => trio.every(b => a===b || linked(a,b)));
  });
  const leaders = current.filter(v => v.leader === true).map(v => v.id);
  const hybrid = online.length > 0 && online.every(v => v.transport === 'TLSv1.3' && v.group === 'X25519MLKEM768');
  const {startedAt, mined, asOf} = emission;
  const projection = emissionStatus({issued, economy:{startedAt, mined}},asOf);
  const issuanceMatches = issued === PREMINE + mined && mined >= 0 && mined <= projection.unlocked &&
    isDeepStrictEqual(projection,emission);
  return {
    network, height, tip, epoch, supplyOth:supply/UNIT, supplyMatches:supply === SUPPLY,
    issuedOth:issued/UNIT, minedOth:mined/UNIT, era:projection.era, miningClosed:projection.closed, issuanceMatches,
    online:online.length, atTip:current.length, links, expectedLinks:6, quorum, connectedQuorum,
    leader:leaders.length===1 ? leaders[0] : null, hybrid,
    validatorSuite:status.validatorSuite, hybridVotesRequired:[3,4].includes(status.validatorSuite),
    recentPerformance:status.recentPerformance,
    peerHeights:peers.map(id=>{
      const peer=validators.find(v=>v.id===id);
      if(!peer)throw Error('Missing validator status');
      return peer.height;
    }),
    offline:validators.filter(v=>!v.online).map(v=>v.id),
  };
}

async function sample() {
  const [page, api] = await Promise.allSettled([
    read('/', 'text/html'), read('/api/status','application/json').then(JSON.parse).then(describe),
  ]);
  const web = page.status === 'fulfilled' && /orethium/i.test(page.value);
  if (api.status !== 'fulfilled') {
    return {health:'unavailable', web, api:false as const, reason:api.reason?.code ?? 'Invalid response'};
  }
  const stats = api.value;
  let health = 'healthy';
  if (!stats.connectedQuorum || !stats.supplyMatches || !stats.issuanceMatches ||
      !stats.leader || !stats.hybrid || !stats.hybridVotesRequired) health = 'critical';
  else if (!web || stats.atTip !== 4 || stats.links !== stats.expectedLinks) health = 'degraded';
  return {health,web,api:true as const,...stats};
}

type HealthSample=Awaited<ReturnType<typeof sample>>;
function events(previous:HealthSample|undefined,current:HealthSample) {
  if (!previous) return ['initial'];
  const changes = [];
  if (previous.health !== current.health) changes.push('health');
  if (previous.web !== current.web) changes.push('web');
  if (previous.api !== current.api) changes.push('api');
  if (previous.api && current.api) {
    if (previous.network !== current.network) changes.push('installation');
    if (previous.tip !== current.tip) changes.push('tip');
    if (previous.epoch !== current.epoch) changes.push('epoch');
    if (previous.leader !== current.leader) changes.push('leader');
    if (previous.links !== current.links || previous.atTip !== current.atTip ||
        previous.connectedQuorum !== current.connectedQuorum || previous.hybrid !== current.hybrid ||
        previous.validatorSuite !== current.validatorSuite ||
        String(previous.offline) !== String(current.offline)) changes.push('mesh');
    if (previous.supplyOth !== current.supplyOth) changes.push('supply');
    if (previous.issuedOth !== current.issuedOth || previous.era !== current.era ||
        previous.miningClosed !== current.miningClosed) changes.push('issuance');
  }
  return changes.length ? changes : ['heartbeat'];
}

let previous;
while (!stopping.signal.aborted) {
  const stats = await sample();
  if (stopping.signal.aborted) break;
  console.log(JSON.stringify({at:new Date().toISOString(), origin, events:events(previous,stats), ...stats}));
  previous = stats;
  if (options.values.once) {
    process.exitCode = stats.health === 'healthy' ? 0 : 1;
    break;
  }
  try { await delay(interval*1000,undefined,{signal:stopping.signal}); }
  catch (err) { if (!(err instanceof Error) || err.name !== 'AbortError') throw err; }
}
