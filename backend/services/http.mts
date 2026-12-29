import type {Transaction, DevState, Account} from '../records.mjs';
import type {Block, Committee} from '../network/protocol.mjs';
export type Send = (code:number,value?:unknown)=>void;
export type SlimTransaction = Pick<Transaction,'from'|'id'|'nonce'> & {
  action:Transaction['action'] & {part?:number};
  paymentStatus?:'staged'|'settled'; settlementHeight?:number;
};
export type SlimBlock = Omit<Block,'txs'|'votes'> & {txs:SlimTransaction[],votes:number[]};
export interface ReadNetwork {
  height():number;
  tipHash():string;
  publicKeys():string[];
  state():DevState;
  genesis():DevState;
  account(address:string):Account|undefined;
  block(key:string|number):Block|undefined;
  firstHeight?():number;
  committeeAt?(height:number):Committee;
  performance():object;
}
import {join,extname} from 'node:path';
import {existsSync,readFileSync} from 'node:fs';
const mime:Record<string,string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.css': 'text/css; charset=utf-8',
  '.woff2': 'font/woff2',
  '.txt': 'text/plain',
};
const sanitize = ({from,id,nonce,action}:Transaction):SlimTransaction => {
  if(action.type==='publish'){
    const {data,...record}=action;
    return {from,id,nonce,action:record};
  }
  // Images already live on state.tokens. Avoid sending two copies in every refresh.
  if (action.type === 'createToken' && action.profile) {
    const {logo,banner,...profile}=action.profile as {logo?:string,banner?:string};
    return {from,id,nonce,action:{...action,profile}};
  }
  return {from,id,nonce,action};
};
const slimBlock = (b:Block):SlimBlock => ({ ...b, txs: b.txs.map(sanitize), votes: b.votes.map((v) => v.id) });
function assert(ok:unknown, message:string):asserts ok {
  if (!ok) throw Error(message);
}
async function body(req:import('node:http').IncomingMessage, batch = false, limit=1048576) {
  assert(req.headers['content-type']?.split(';')[0] === 'application/json', 'Expected JSON');
  const chunks = [];
  let bytes = 0;
  for await (const c of req) {
    bytes += c.length;
    assert(bytes <= limit, 'Request too large');
    chunks.push(c);
  }
  const obj = JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(Buffer.concat(chunks)));
  assert(batch || (obj && Object.getPrototypeOf(obj) === Object.prototype), 'Expected a JSON object');
  return obj;
}
function securityHeaders(res:import('node:http').ServerResponse){
  res.setHeader('Permissions-Policy','camera=(), microphone=(), geolocation=(), payment=()');
  res.setHeader('Cross-Origin-Opener-Policy','same-origin');
    res.setHeader(
      'Content-Security-Policy',
      "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data: blob:; media-src 'self' blob:; object-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'; connect-src 'self'",
    );
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
    res.setHeader('X-Frame-Options', 'DENY');
}
function serveWeb(root:string,path:string,res:import("node:http").ServerResponse,send:Send){
  let file = path.slice(1);
  if (!file || !file.includes('.')) file = 'index.html';
  if (!/^(?:(?:assets|fonts)\/)?[\w.-]+$/.test(file) || !Object.hasOwn(mime, extname(file)))
    return send(404, { error: 'Missing file' });
  const location = join(root, 'web', file);
  if (!existsSync(location)) return send(404, { error: 'Missing file' });
  const bytes = readFileSync(location);
  res.writeHead(200, {
    'Content-Type': mime[extname(file)],
    'Cache-Control': /^(assets|fonts)\//.test(file) ? 'private,max-age=3600' : 'no-cache',
    'Content-Length': bytes.length,
  });
  return res.end(bytes);
}
export {assert,slimBlock,body,securityHeaders,serveWeb};
