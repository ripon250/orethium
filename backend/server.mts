import {downloadHandler} from './services/downloads.mjs';
import {sendCompactBlock} from './services/compact10.mjs';
import {assert,body,slimBlock,securityHeaders,serveWeb} from './services/http.mjs';
import {integrationViews} from './services/connect.mjs';
import {specification} from './services/openapi.mjs';
import {identityService} from './services/identity.mjs';
import {miningRelay,serveMiningRelay} from './services/mining-relay.mjs';
import {openCatalog} from './services/catalog.mjs';
import {testnetBridge} from './services/testnet-bridge.mjs';
import {makePerformance} from './services/performance.mjs';
import {emissionStatus} from './ledger/emission.mjs';
import {openCommunity} from './services/community.mjs';
import {makeDrill} from './services/drill.mjs';
import { createServer } from 'node:http';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { join, resolve, dirname, basename } from 'node:path';
import { mkdirSync, existsSync, writeFileSync, readFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import {openVault,protect,unprotect} from './services/vault.mjs';
import { openMesh } from './network/mesh.mjs';
import { openGateway } from './services/gateway.mjs';
import { liveUpdates } from './services/stream.mjs';
import { checkContract, rpcBatch } from './services/rpc.mjs';
import {createBlindJobs,providerFile} from './services/blind-jobs.mjs';
import { checkpoint } from './services/snapshot.mjs';
import {
  createDevGenesis,
  generateWallet, generateEnvelopeWallet, keyVersion,
  validAddress,
  signTx,
  applyBlockAsync,
  UNIT,
} from './ledger/index.mjs';
import { examples } from './runtime/index.mjs';
const root = dirname(fileURLToPath(import.meta.url));
export const localDir =
  basename(dirname(root)) === 'outputs'
    ? resolve(root, '../../work/orethium-run-v12')
    : join(root, 'data-local-v12');
/**
 * @param {{blindProvider?: URL|import('./services/blind-jobs.mjs').AdditionProvider, companions?: () => object, hybridValidators?: boolean | number,
 *   password?: string, dir?: string, port?: number, testnetPort?: number, testnetGenesis?: string}} [options]
 */
export async function start({
  blindProvider,
  companions,
  hybridValidators = process.env.OTH_RUST_VALIDATOR === undefined ? false : 4,
  password = process.env.OTH_KEY_PASSWORD,
  dir = process.env.OTH_DATA || localDir,
  port = Number(process.env.OTH_PORT || 19748),
  testnetPort = Number(process.env.OTH_TESTNET_PORT ?? 19760),
  testnetGenesis = process.env.OTH_TESTNET_GENESIS,
}: {blindProvider?:URL|import('./services/blind-jobs.mjs').PrivateAddition,companions?:()=>object,hybridValidators?:boolean|number,password?:string,dir?:string,port?:number,testnetPort?:number,testnetGenesis?:string} = {}) {
  assert([false,true,3,4].includes(hybridValidators),'Invalid validator suite option');
  assert(!process.env.OTH_PROFILE||process.env.OTH_PROFILE==='devnet',
    'The local faucet server runs devnet only. Use an independently pinned operator gateway for testnet.');
  const pilot = testnetBridge(testnetPort,testnetGenesis);
  const history={hotBlocks:Number(process.env.OTH_HOT_BLOCKS??8),pruneEvery:Number(process.env.OTH_PRUNE_EVERY??0)};
  const validatorSuite=hybridValidators===true?3:(hybridValidators||0);
  providerFile(blindProvider);
  if(blindProvider && !(blindProvider instanceof URL)) assert(validatorSuite===4,'Private addition requires full hybrid validators');
  dir = resolve(dir);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const vault=openVault(dir,password);
  const filename=join(dir,'faucet.oth'), role='treasury', k=vault.derive(role);
  let treasury:ReturnType<typeof generateWallet>;
  try {
    if(!existsSync(filename)){
      assert(!vault.existing,'Missing encrypted treasury. Restore the complete vault and node directory.');
      const clear=Buffer.from(JSON.stringify(hybridValidators ? generateEnvelopeWallet(validatorSuite) : generateWallet()));
      try {writeFileSync(filename,protect(k,role,clear),{flag:'wx',mode:0o600})}finally{clear.fill(0)}
    }
    const clear=unprotect(k,role,readFileSync(filename,'utf8'));
    try{treasury=JSON.parse(clear.toString())}finally{clear.fill(0)}
    assert(keyVersion(treasury.publicKey)===validatorSuite,'This vault belongs to a different validator suite. Use its original network configuration.');
    if(vault.existing)assert(existsSync(join(dir,'network','committee.json')),'Enrolled committee is missing. Restore all node files.');
  }catch(error){vault.close();throw error}finally{k.fill(0)}
  const net = await openMesh({
    vault, hybridValidators, history,
    dir: join(dir, 'network'),
    genesis: (keys) => createDevGenesis(treasury.address, keys),
  }).catch(e=>{vault.close();throw e});
  const genesis = net.genesis();
  let gateway:ReturnType<typeof openGateway>,community:ReturnType<typeof openCommunity>;
  try {
    gateway = openGateway(join(dir, 'merchant.sqlite'), genesis.network);
    community=openCommunity(join(dir,'community.sqlite'),genesis.network);
  } catch (e) {
    gateway!?.close();
    await net.close();
    vault.close();
    throw e;
  }
  const started = Date.now();
  const drill=makeDrill(), performanceLab=makePerformance();
  const blindJobs=createBlindJobs({provider:blindProvider,
    current:()=>({network:genesis.network,tip:net.tipHash()})});
  const catalog=openCatalog(net,slimBlock);
  const integrations=integrationViews(net);
  let stream:ReturnType<typeof liveUpdates>;
  const token = randomBytes(24).toString('hex');
  let queued:Promise<unknown> = Promise.resolve(),
    depth = 0;
  function serialize<T>(fn:()=>Promise<T>) {
    assert(depth < 32, 'Please retry when the node queue clears');
    ++depth;
    const result = queued.then(fn).finally(() => {
      --depth;
    });
    queued = result.catch(() => {});
    return result;
  }
  let address!:string;
  const auth=identityService(()=>({network:genesis.network,origin:'http://'+address}));
  const status = () => {
    const state = net.state();
    return {
      chainId: state.chainId,
      profile:'devnet',genesis:net.block(0)!.hash,history:net.historyStats(),
      network: state.network,
      version: '0.11.0',
      ...(companions ? {companions:companions()} : {}),
      vault: vault.method,
      protection: 'AES-256-GCM',
      validatorSuite,
      recentPerformance: net.performance(),
      started,
      epoch: state.economy.epoch,
      networkBits: state.difficulty?.bits??18,
      height: state.height,
      supply: state.supply,
      issued: state.issued,
      emission: emissionStatus(state, Math.max(Date.now(),state.timestamp)),
      validators: net.status(),
      tip: net.tipHash(),
      treasury: treasury.address,
      quorum: 3,
      decimals: 6,
    };
  };
  function publish(block:import("./network/protocol.mjs").Block) {
    const slim = slimBlock(block);
    stream.publish('block', slim);
    return slim;
  }
  async function mutate(path:string, data:Record<string,unknown>) {
    if(path.startsWith('/api/auth/'))return auth(path,data as Parameters<typeof auth>[1]);
    const state = path==='/api/submit'?null:net.state();
    if(path==='/api/community')return community.mutate(data as Record<string,unknown> & Parameters<typeof community.mutate>[0]);
    if (path === '/api/benchmark'){
      assert(data.confirm==='hybrid-06' && Object.keys(data).length===1,'Confirm the isolated hybrid test');
      assert(!drill.snapshot().running,'The server test is still running');
      return performanceLab.launch();
    }
    if (path === '/api/drill'){
      assert(!performanceLab.snapshot().running,'The hybrid test is still running');
      assert(data.confirm==='local-servers' && Object.keys(data).length===1,'Confirm the isolated local test');
      return drill.launch();
    }
    if (path === '/api/validator') {
      assert(
        ['start', 'stop'].includes(data.mode as string) && [1, 2, 3, 4].includes(data.id as number),
        'Unknown validator',
      );
      await net[data.mode as 'start'|'stop'](data.id as number);
      stream.publish('validators');
      return net.status();
    }
    if (path === '/api/faucet') {
      assert(validAddress(data.to) && data.to !== treasury.address, 'Enter a valid OTH address');
      const tx = signTx(treasury, state!.accounts[treasury.address].nonce + 1, {
        type: 'transfer',
        network: state!.network,
        to: data.to,
        amount: 1000 * UNIT,
        memo: 'Local faucet',
      });
      return publish(await net.propose([tx]));
    }
    if (path === '/api/checkpoint') return publish(await net.propose([]));
    if (path === '/api/submit' || path === '/api/simulate') {
      assert(
        Array.isArray(data.txs) && data.txs.length > 0 && data.txs.length <= 256,
        'Submit 1 to 256 transactions',
      );
      if (path === '/api/simulate') {
        const after = await applyBlockAsync(
          state!,
          data.txs,
          state!.height + 1,
          Math.max(Date.now(), state!.timestamp + 1),
        );
        const from = data.txs[0].from;
        return {
          from,
          available: after.accounts[from]?.balance || 0,
          staked: after.accounts[from]?.staked || 0,
        };
      }
      return publish(await net.propose(data.txs));
    }
    if (path === '/api/contracts/verify') return checkContract(state!, data);
    if (path === '/api/gateway') {
      const id = gateway.create(data as Parameters<typeof gateway.create>[0], state!.height);
      return gateway.list(net.blocks(), null, id)[0];
    }
    throw Error('Unknown endpoint');
  }
  const serveBuild=downloadHandler(root);
  const relay=miningRelay(net,treasury.address);
  const server = createServer(async (req, res) => {
    function send(code:number, obj:unknown) {
      res.writeHead(code, {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store',
      });
      res.end(JSON.stringify(obj));
    }
    // The compatibility server may spend longer than a pooled client's
    // idle window signing or replaying blocks. End local API responses on
    // their own connection. Static site and upgrade requests are unaffected.
    if(req.url?.startsWith('/api/'))res.shouldKeepAlive=false;
    securityHeaders(res);
    try {
      if (req.headers.host !== address || req.socket.remoteAddress !== '127.0.0.1')
        return send(403, { error: 'Loopback origin required' });
      if (req.url === '/api/mining/worker')
        return await serveMiningRelay(req,res,send,relay);
      if (
        (req.headers.origin && req.headers.origin !== `http://${address}`) ||
        (req.headers['sec-fetch-site'] === 'cross-site' && req.headers['sec-fetch-mode'] !== 'navigate')
      )
        return send(403, { error: 'Loopback origin required' });
      const url = new URL(req.url!, `http://${address}`),
        path = url.pathname;
      const testnet=path.startsWith('/api/testnet/');
      if(testnet && (req.url!==path+url.search ||
        ![undefined,'none','same-origin'].includes(req.headers['sec-fetch-site'])))
        return send(403,{error:'Local site required'});
      if((req.method==='GET'||req.method==='HEAD') && ['/continuity','/continuity.html'].includes(path)){
        res.writeHead(302,{Location:'/network#continuity','Cache-Control':'no-store'});
        return res.end();
      }
      if((req.method==='GET'||req.method==='HEAD')&&(path==='/api/miner-download'||path==='/api/downloads'||path.startsWith('/api/downloads/')))
        return serveBuild(path,res,send,req.method==='HEAD');
      if (req.method === 'GET') {
        if(testnet)return await pilot(url,send);
        if(path.startsWith('/api/compact/'))return sendCompactBlock(path,net,res,send);
        if(path==='/api/openapi.json')return send(200,specification);
        const record=integrations.read(url)??catalog.read(url);
        if(record)return send(200,record);
        if(path==='/api/community')return send(200,community.list());
        if(path==='/api/benchmark')return send(200,performanceLab.snapshot());
        if(path==='/api/drill')return send(200,drill.snapshot());
        if(path==='/api/session')return send(200,{token});
        if(path==='/api/rehearsal'){
          const file=join(root,'evidence','continuity.json');
          return send(200,existsSync(file)?JSON.parse(readFileSync(file,'utf8')):{available:false});
        }
        if (path === '/api/performance') return send(200,net.performance());
        if (path === '/api/status') return send(200, status());
        if (path === '/api/state') {
          const state = net.state(),
            blocks = catalog.blocks();
          return send(200, {
            ...state,
            validators: net.status(),
            recentPerformance:net.performance(),validatorSuite,
            vault:vault.method,version:'0.11.0',nodeStarted:started,
            blocks,
            examples,
            token,
            serverTime: Date.now(),
            emission: emissionStatus(state, Math.max(Date.now(),state.timestamp)),
          });
        }
        if (path === '/api/snapshot') {
          res.setHeader(
            'Content-Disposition',
            'attachment; filename="orethium-' + net.height() + '.json"',
          );
          return send(200, checkpoint(net));
        }
        if (path === '/api/gateway') {
          const recipient = url.searchParams.get('recipient'),
            id = url.searchParams.get('id');
          assert(
            (recipient!==null||id!==null)&&url.searchParams.size===Number(recipient!==null)+Number(id!==null)&&
            (recipient===null||validAddress(recipient))&&
            (id===null||/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(id)),
            'Use a merchant address or invoice ID',
          );
          return send(200, gateway.list(net.blocks(), recipient, id));
        }
        if (path === '/api/committee') return send(200, { keys: net.publicKeys(), genesis });
        if (path.startsWith('/api/block/')) {
          const value = path.slice(11);
          const block = net.block(/^(0|[1-9][0-9]{0,14})$/.test(value)? Number(value):value.toLowerCase());
          return block ? send(200, block) : send(404, { error: 'Unknown block' });
        }
        if (path.startsWith('/api/account/')) {
          const a = path.slice(13);
          assert(validAddress(a), 'Invalid OTH address');
          return send(200, {
            address: a,
            ...(net.account(a) || { balance: 0, staked: 0, nonce: 0 }),
          });
        }
        if (path.startsWith('/api/')) return send(404, { error: 'Unknown endpoint' });
        return serveWeb(root,path,res,send);
      }
      if (req.method !== 'POST') return send(405, { error: 'Method not supported' });
      let data;
      if (req.headers['x-oth-local'] !== token)
        return send(403, { error: 'Session changed. Refresh this page.' });
      if (req.url === '/api/mining/session')
        return await serveMiningRelay(req,res,send,relay);
      try {
        data = await body(req, path === '/api/rpc', ['/api/submit','/api/simulate','/api/rpc'].includes(path)?3145728:1048576);
      } catch (e) {
        if (path === '/api/rpc' && e instanceof SyntaxError)
          return send(200, {
            jsonrpc: '2.0',
            error: { code: -32700, message: 'Parse error' },
            id: null,
          });
        throw e;
      }
      // Do not let an unavailable pilot block the development network's write queue.
      if(testnet)return await pilot(url,send,data);
      const result = await serialize(() =>
        path === '/api/rpc' ? rpcBatch(data, net, status, mutate, blindJobs, catalog, integrations) : mutate(path, data),
      );
      if (result === null) {
        res.writeHead(204);
        res.end();
        return;
      }
      send(200, result);
    } catch (error) {
      const msg = String(error instanceof Error ? error.message : "Local service unavailable");
      send(400, {
        error: /[A-Z]:\\|SQLITE|ENOENT|EACCES| at file:/i.test(msg)
          ? 'Local service unavailable'
          : msg.slice(0, 180),
      });
    }
  });
  server.maxConnections = 128;
  server.headersTimeout = 15000;
  server.requestTimeout = 45000;
  stream = liveUpdates(server, () => address, status);
  try {
    await new Promise<void>((ok, fail) => {
      server.once('error', fail);
      server.listen(port, '127.0.0.1', () => {
        const bound = server.address();
        if (!bound || typeof bound === 'string') return fail(Error('Expected loopback listener'));
        address = `127.0.0.1:${bound.port}`;
        ok();
      });
    });
  } catch (e) {
    stream.close();
    relay.close();
    await blindJobs.close();
    gateway.close(); community.close();
    await net.close();
    vault.close();
    throw e;
  }
  let closing:Promise<void>|undefined;
  async function shutdown() {
    stream.close();
    await new Promise((r) => server.close(r));
    relay.close();
    await queued;
    await blindJobs.close();
    await Promise.all([drill.close(),performanceLab.close()]);
    gateway.close(); community.close();
    await net.close();
    vault.close();
  }
  return {
    url: `http://${address}`,
    close: () => {
      closing ??= shutdown();
      return closing;
    },
  };
}
if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const {requireRustVotes}=await import('./network/runtime.mts');
  requireRustVotes();
  const node = await start({hybridValidators:4});
  console.log('Orethium local devnet at ' + node.url);
  for (const signal of ['SIGINT', 'SIGTERM'])
    process.once(signal, async () => {
      await node.close();
      process.exit(0);
    });
}
