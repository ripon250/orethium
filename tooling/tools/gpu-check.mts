// Offline browser conformance test only. A fixed synthetic vector has no
// wallet, chain, reward, live challenge, recurring job or claim endpoint.
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {once} from 'node:events';
import {readFileSync} from 'node:fs';
import {createServer} from 'node:http';
import {chromium} from 'playwright-core';

const code=readFileSync(new URL('../web/gpu.js',import.meta.url));
const challenge=createHash('sha256')
  .update('Orethium dev-only WebGPU self test, no ledger or reward.').digest('hex');
function digest(hex: string,nonce: number) {
  const data=Buffer.alloc(36);
  data.write(hex,0,32,'hex');
  data.writeUInt32BE(nonce,32);
  return createHash('sha256').update(data).digest();
}
const known=54136;
const expectedDigest='00001b07d716c24636166feaca08da4a05c117e4e5eed479b367ed173b9a43a1';
assert.equal(digest(challenge,known).toString('hex'),expectedDigest);
/** @type {[string,number,number][]} */
const cases:[string,number,number][]=[
  [challenge,0,65536],
  [challenge,known,1],
  [challenge,known-64,64],
  [challenge,known-64,65],
  ['00'.repeat(32),0xffffffff,2],
  ['ff'.repeat(32),0x80000000,63],
  [challenge,known,0],
];
const vectors=cases.map(([hex,start,count])=>{
  let expected=null;
  for(let i=0;i<count;i++) {
    const nonce=(start+i)>>>0;
    if (digest(hex,nonce).readUInt32BE(0)>>>14===0) { expected=nonce;break; }
  }
  return {hex,start,count,expected};
});
assert.equal(vectors[0].expected,known);
const local=createServer((req,res)=>{
  res.setHeader('Cache-Control','no-store');
  res.setHeader('Content-Security-Policy',"default-src 'none'; script-src 'self'; connect-src 'none'");
  if (req.method==='GET' && req.url==='/gpu.js') {
    res.setHeader('Content-Type','text/javascript');
    return res.end(code);
  }
  if (req.method==='GET' && req.url==='/') {
    res.setHeader('Content-Type','text/html');
    return res.end('<!doctype html><title>Orethium WebGPU test</title><p>One bounded local shader check.</p>');
  }
  res.writeHead(404).end();
});
let browser,timeout;
try {
  local.listen(0,'127.0.0.1');
  await once(local,'listening');
  const socket=local.address();
  assert(socket && typeof socket==='object');
  const origin='http://127.0.0.1:'+socket.port;
  browser=await chromium.launch({channel:'chrome',headless:true});
  const page=await browser.newPage();
  const errors: string[]=[];
  page.on('pageerror',e=>errors.push(e.message));
  await page.route('**/*',route=>route.request().url().startsWith(origin+'/')
    ? route.continue() : route.abort());
  await page.goto(origin);
  const check=page.evaluate(async cases=>{
    /** @type {typeof import('../web/gpu.js')} */
    const {openGpu}:typeof import('../web/gpu.js')=await import(new URL('/gpu.js',location.origin).href);
    const gpu=await openGpu();
    const failed=async (fn:()=>Promise<unknown>)=>{
      try { await fn(); return false; } catch { return true; }
    };
    const actual=[];
    try {
      for (const {hex,start,count} of cases) actual.push(await gpu.scan(hex,start,count));
      const hex=cases[0].hex;
      /** @type {[string,number,number][]} */
      const invalid:[string,number,number][]=[
        [hex.toUpperCase(),0,1],[hex.slice(2),0,1],[hex,-1,1],[hex,0x100000000,1],
        [hex,1.5,1],[hex,0,-1],[hex,0,1.5],[hex,0,65537]
      ];
      const rejected=[];
      for (const args of invalid) rejected.push(await failed(()=>gpu.scan(...args)));
      const current=gpu.scan(hex,0,1);
      const parallelRejected=await failed(()=>gpu.scan(hex,0,1));
      await current;
      const cancelled=gpu.scan(hex,54136,1);
      gpu.close();
      const suppressed=await cancelled===null;
      const closedRejected=await failed(()=>gpu.scan(hex,0,1));
      return {name:gpu.name,software:gpu.software,actual,rejected,parallelRejected,suppressed,closedRejected};
    } finally { gpu.close(); }
  },vectors);
  const answer=await Promise.race([check,new Promise<never>((_,reject)=>{
    timeout=setTimeout(()=>reject(Error('Timed out running isolated WebGPU check')),30000);
  })]);
  assert.deepEqual(answer.actual,vectors.map(v=>v.expected));
  assert(answer.rejected.every(Boolean) && answer.parallelRejected && answer.suppressed && answer.closedRejected);
  assert.deepEqual(errors,[]);
  const report={
    capturedAt:new Date().toISOString(),node:process.version,chrome:browser.version(),
    scope:'Headless Chrome on loopback, synthetic SHA-256 input only. No wallet, transaction or reward claim.',
    adapter:{name:answer.name,software:answer.software,selection:'Default WebGPU adapter, no GPU launch overrides'},
    algorithm:'SHA-256(challenge[32] || uint32BE(nonce))',leadingZeroBits:18,
    maxCandidatesPerDispatch:65536,knownVector:{challenge,nonce:known,digest:expectedDigest},
    cases:vectors.map((v,i)=>({...v,actual:answer.actual[i]})),
    verified:{shaderExecuted:true,nodeCryptoAgreement:true,browserDigestAgreement:true,
      invalidInputsRejected:answer.rejected.length,overlapRejected:true,closeSuppressesResult:true,closedRejected:true},
    limits:'Functional checks only. Browser adapter labels may be incomplete. No sustained performance, power or profitability measurement.'
  };
  console.log(JSON.stringify(report,null,2));
} finally {
  clearTimeout(timeout);
  await browser?.close();
  if (local.listening) {
    local.closeAllConnections();
    await new Promise(done=>local.close(done));
  }
}
