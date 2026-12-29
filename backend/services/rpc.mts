import type {ReadNetwork} from './http.mjs';
import type {Block} from '../network/protocol.mjs';
import type {DevState} from '../records.mjs';
type RpcId = number|string|null;
type ContractQuery = {id?:string;code?:string;input?:number};
type RpcNet = ReadNetwork & {blocks?():Block[]};
type RpcParams = ContractQuery & {height?:number,address?:string} & Record<string,unknown>;
interface RpcRequest {jsonrpc?:string;method?:string;id?:RpcId;params?:RpcParams}
type Catalog = ReturnType<typeof import('./catalog.mjs').openCatalog>;
type Views = ReturnType<typeof import('./connect.mjs').integrationViews>;
type BlindJobs = ReturnType<typeof import('./blind-jobs.mjs').createBlindJobs>;
type Mutate=(path:string,data:RpcParams)=>Promise<unknown>;
import {integrationMethod} from './connect.mjs';
import {catalogMethod} from './catalog.mjs';
import { validAddress } from '../ledger/index.mjs';
import { inspect, deploy, call } from '../runtime/index.mjs';
import { createHash } from 'node:crypto';
import { blindMethod } from './blind-jobs.mjs';
function checkContract(state:Pick<DevState,"contracts">, data:ContractQuery) {
  const record = typeof data.id==='string' && Object.hasOwn(state.contracts, data.id) ? state.contracts[data.id] : null;
  if (!record) throw Error('Unknown program ID');
  // Only omission requests ledger inspection. An empty or invalid submission
  // must fail the same module validation as any other caller-supplied bytes.
  const supplied = Object.hasOwn(data,'code');
  const code = supplied ? data.code! : record.code;
  const id = deploy({}, record.owner, code, record.name);
  const matches = id === record.id && code === record.code;
  const details = inspect(code);
  const report:{matches:boolean,source:string,details:typeof details,id:string,sha3:string,before?:number,after?:number} = {
    matches,
    source: supplied ? 'submitted bytes' : 'ledger',
    details,
    id,
    sha3: createHash('sha3-256').update(Buffer.from(code, 'base64')).digest('hex'),
  };
  if (matches && data.input !== undefined) {
    report.before = record.value;
    report.after = call(structuredClone(state.contracts), record.owner, id, data.input);
  }
  return report;
}
async function rpcBatch(input:RpcRequest|RpcRequest[], net:RpcNet, status:()=>object, mutate:Mutate|null, blindJobs:BlindJobs|null, catalog:Catalog|null, integrations:Views|null) {
  const error = (code:number, message:string, id:RpcId = null) => ({ jsonrpc: '2.0', error: { code, message }, id });
  async function run(req:RpcRequest) {
    if (
      !req ||
      typeof req !== 'object' ||
      req.jsonrpc !== '2.0' ||
      typeof req.method !== 'string' ||
      (req.id != null && typeof req.id !== 'string' && !Number.isSafeInteger(req.id))
    )
      return error(-32600, 'Invalid Request');
    const { id, method, params = {} } = req;
    if(!mutate && (blindMethod(method)||['oth_submit','oth_simulate'].includes(method)))
      return id===undefined?null:error(-32601,'Read-only replica',id);
    if (blindMethod(method)) {
      // Keep submissions correlated. Avoid queueing anonymous notifications
      // or reflecting arbitrary data through IDs and error messages.
      if (id === undefined) return null;
      if ((!Number.isSafeInteger(id) && !(typeof id==='string' && /^[a-zA-Z0-9_-]{1,32}$/.test(id))) ||
          Object.keys(req).some(k => !['jsonrpc','id','method','params'].includes(k)))
        return error(-32600,'Invalid blind proof request');
      if (!blindJobs) return error(-32000,'Blind proof service unavailable',id);
      try { return {jsonrpc:'2.0', id, result:blindJobs.dispatch(method,params)}; }
      catch (e) {
        const allowed = ['Wrong network or stale tip','Blind proof queue full','Repeated job nonce',
          'Unknown or expired job','Verified result unavailable','Blind proof service unavailable'];
        return error(-32602,e instanceof Error && allowed.includes(e.message) ? e.message : 'Invalid confidential envelope',id);
      }
    }
    if (!params || Array.isArray(params) || typeof params !== 'object')
      return id === undefined ? null : error(-32602, 'Use named parameters', id);
    let result;
    try {
      if(Array.isArray(input)&&input.length>1&&['oth_block','oth_transaction','oth_publication','oth_receipt'].includes(method))
        throw Error('Request one full record per call');
      if(integrationMethod(method)&&integrations)result=integrations.query(method,params as Record<string,string|number>);
      else if(catalogMethod(method)&&catalog)result=catalog.query(method,params);
      else switch (method) {
        case 'oth_status':
          result = status();
          break;
        case 'oth_recentPerformance':
          result = net.performance();
          break;
        case 'oth_block':
          if (!Number.isSafeInteger(params.height) || params.height! < 0)
            throw Error('Expected a height');
          result = net.block(params.height!) ?? null;
          break;
        case 'oth_transaction':
          if (typeof params.id!=='string'||!/^[a-f0-9]{64}$/i.test(params.id)) throw Error('Expected a transaction ID');
          result = null;
          if(catalog){
            const record=catalog.location(params.id);
            if(record)result=record;
            break;
          }
          for (const b of net.blocks!()) {
            const tx = b.txs.find((t) => t.id === params.id!.toUpperCase());
            if (tx) {
              result = { transaction: tx, height: b.height, hash: b.hash };
              break;
            }
          }
          break;
        case 'oth_account':
          if (!validAddress(params.address)) throw Error('Invalid address');
          result = net.account(params.address) ?? { nonce: 0, balance: 0, staked: 0 };
          break;
        case 'oth_economy':
          result = net.state().economy;
          break;
        case 'oth_verifyContract':
          result = checkContract(net.state(), params);
          break;
        case 'oth_simulate':
        case 'oth_submit':
          result = await mutate!('/api/' + method.slice(4), params);
          break;
        default:
          return id === undefined ? null : error(-32601, 'Method not found', id);
      }
      return id === undefined ? null : { jsonrpc: '2.0', id, result };
    } catch (e) {
      return id === undefined ? null : error(-32602, String(e instanceof Error ? e.message : "Invalid RPC request").slice(0, 180), id);
    }
  }
  if (!Array.isArray(input)) return run(input);
  if (input.length < 1 || input.length > 16) return error(-32600, 'Expected 1 to 16 requests');
  const replies = [];
  for (const req of input) {
    const r = await run(req);
    if (r) replies.push(r);
  }
  return replies.length ? replies : null;
}
export { checkContract, rpcBatch };
