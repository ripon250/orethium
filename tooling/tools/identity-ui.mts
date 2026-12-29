import {fixtureAddress, fixtureValue} from './fixture.mjs';
// Browser session checks run exclusively on fresh loopback validators.
// Only aggregate results are saved. Addresses, prompts, proofs and handles
// belong to this disposable browser profile and never enter the report.
import {chromium} from 'playwright-core';
import {randomBytes} from 'node:crypto';
import {mkdtempDisposableSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import assert from 'node:assert/strict';
import {start} from '../server.mjs';
import {Orethium,validAddress} from '../sdk/index.mjs';
import {loginStatement} from '../web/proof-format.js';
import {verifyLogin} from '../sdk/proofs.mjs';

const random=()=>randomBytes(32).toString('hex');
const dir=mkdtempDisposableSync(join(tmpdir(),'oth-identity-ui-'));
const widths=[1440,390,320,768,1024];
const errors: string[]=[],requests: string[]=[];
let app:Awaited<ReturnType<typeof start>>|undefined,browser,page: import('playwright-core').Page,node:Orethium,address: string,network: string,layouts=0;
const el=(q: string)=>page.locator(q).first();
const action=(name: string)=>el('[data-identity="'+name+'"]');
const wallet=()=>el('#header .right a[href="/wallet"]').click();
async function security() {
  await el('#main a[href="/security"]').click();
  await el('#main a[href="/security/sign-in"]').click();
  await action('begin').waitFor();
}
async function checkLayout(screen?:string) {
  for(const width of widths) {
    await page.setViewportSize({width,height:width<600?844:940});
    await page.evaluate(()=>document.fonts.ready);
    const issue=await page.evaluate(()=>[...document.querySelectorAll(
      'body,#main .split,#main .panel,#main .kv,#identity-check,#identity-check .actions'
    )].filter(node=>node.clientWidth&&node.scrollWidth>node.clientWidth+2)
      .map(node=>[node.className,node.clientWidth,node.scrollWidth]));
    assert.deepEqual(issue,[],'Overflow at '+width+' px '+JSON.stringify(issue));
    layouts++;
    if(screen&&process.env.OTH_QA_OUT&&(width===1440||width===390)) {
      await page.evaluate(()=>window.scrollTo({top:0,behavior:'instant'}));
      await el('#toast.show').waitFor({state:'hidden'});
      if(width===390) await page.setViewportSize({width,height:await page.evaluate(
        ()=>Math.max(844,Math.round(document.querySelector('#main .split')!.getBoundingClientRect().bottom+100)))});
      await page.screenshot({path:join(process.env.OTH_QA_OUT,screen+(width===390?'Mobile':'')+'.png')});
    }
  }
  await page.setViewportSize({width:1440,height:940});
}
async function auth(method: string,trigger:()=>Promise<void>) {
  const response=page.waitForResponse(r=>r.url()===fixtureValue(app).url+'/api/auth/'+method,{timeout:60000});
  await trigger();
  const r=await response;
  assert.equal(r.status(),200,'Unexpected '+method+' response');
  return {result:await r.json(),body:r.request().postDataJSON()};
}
async function challenge() {
  const {result,body}=await auth('challenge',()=>action('begin').click());
  const c=result.challenge;
  assert.deepEqual(Object.keys(body).sort(),['address','publicKey']);
  assert.equal(c.format,'OTH-LOGIN-1');
  assert(c.address===address&&c.origin===fixtureValue(app).url&&c.network===network);
  assert.equal(c.message,loginStatement);
  assert.equal(c.file,null);
  assert.equal(result.expiresAt-c.createdAt,120000);
  assert.match(c.nonce,/^[0-9a-f]{64}$/);
  await action('confirm').waitFor();
  assert(fixtureValue((await el('#identity-check').textContent())).includes(loginStatement));
  assert.equal(await el('#identity-check .pair [title]').getAttribute('title'),c.nonce);
  return c;
}
async function approve(c:{nonce:string}) {
  const {result,body}=await auth('verify',()=>action('confirm').click());
  const {proof}=body;
  assert.deepEqual(Object.keys(body),['proof']);
  assert(proof.nonce===c.nonce&&proof.origin===fixtureValue(app).url&&proof.network===network);
  assert.equal(Buffer.from(proof.signature,'base64').length,38974);
  assert.equal(Buffer.from(proof.signature,'base64')[0],4);
  const signer=await verifyLogin(proof,{network,origin:fixtureValue(app).url});
  assert(signer.verified&&signer.address===address);
  assert(result.address===address&&result.origin===fixtureValue(app).url&&result.network===network);
  assert.equal(result.scope,'identity:read');
  assert(typeof result.session==='string'&&result.session.length===64);
  const ttl=result.expiresAt-Date.now();
  assert(ttl>0&&ttl<=600000);
  await action('check').waitFor();
  assert.equal(await el('#identity-check .pair [title]').getAttribute('title'),address);
  const {result:checked}=await auth('session',()=>action('check').click());
  assert(checked.expiresAt===result.expiresAt&&checked.address===address);
  assert.equal(checked.scope,'identity:read');
  await page.getByText('Session verified.',{exact:true}).waitFor();
  // Check only for the test handle. Do not copy browser storage to the runner.
  assert.equal(await page.evaluate((token: string)=>{
    const stored=(s:Storage)=>Object.values(s).some(value=>value.includes(token));
    return stored(localStorage)||stored(sessionStorage)||document.body.innerText.includes(token);
  },result.session),false);
  return result.session;
}
async function signedOut(token:string,trigger:()=>Promise<void>) {
  const {result,body}=await auth('logout',trigger);
  assert(result.signedOut&&body.session===token);
  await assert.rejects(node.session(token),/Invalid|expired|already used/i);
}
try {
  app=await start({dir:dir.path,port:0,password:random(),hybridValidators:4});
  node=new Orethium(app.url);
  const initial=await node.status();
  network=initial.network;
  assert.equal(initial.validatorSuite,4);
  browser=await chromium.launch({channel:'chrome',headless:true});
  page=await browser.newPage({viewport:{width:1440,height:940},reducedMotion:'reduce'});
  page.setDefaultTimeout(15000);
  page.on('pageerror',err=>errors.push(err.message));
  page.on('response',r=>{if(r.status()>=400)errors.push('Unexpected HTTP '+r.status())});
  page.on('request',req=>{
    if(/^https?:/.test(req.url())&&!req.url().startsWith(fixtureValue(app).url+'/'))errors.push('External request');
    if(req.method()!=='POST')return;
    requests.push(new URL(req.url()).pathname);
    if(/"password"|"secretKey"|"privateKey"/.test(req.postData()||''))errors.push('Unexpected private field');
  });
  await page.goto(app.url+'/security/sign-in');
  await el('#main a[href="/wallet"]').waitFor();
  assert.equal(await page.locator('[data-identity]').count(),0);
  await checkLayout();
  await el('#main a[href="/wallet"]').click();
  await el('[data-do=create]').click();
  const form=el('form[data-op=create]'),pass=random();
  assert.equal(await form.locator('[name=algorithm]').inputValue(),'4');
  await form.locator('[name=password]').fill(pass);
  await form.locator('[name=repeat]').fill(pass);
  await form.locator('button:not([type=button])').first().click();
  await el('[data-do=send]').waitFor({timeout:60000});
  address=fixtureAddress(await el('.balancecard [title]').getAttribute('title'));
  assert(validAddress(address));
  await security();
  await checkLayout();
  const cancelled=await challenge();
  await action('cancel').click();
  await action('begin').waitFor();
  assert.equal(requests.filter(path=>path==='/api/auth/verify').length,0);
  const c=await challenge();
  assert(c.nonce!==cancelled.nonce);
  await checkLayout('SignInChallenge');
  const first=await approve(c);
  await checkLayout('SignInSession');
  // Hold one check open on a view that is about to be unmounted. Its
  // eventual failure must not revoke a newer session on the same account.
  const queued=Promise.withResolvers<import("playwright-core").Route>();
  await page.route('**/api/auth/session',route=>{queued.resolve(route)},{times:1});
  await action('check').click();
  const delayed=await queued.promise;
  await wallet();
  await el('#main a[href="/security"]').click();
  await el('#main a[href="/security/sign-in"]').click();
  await signedOut(first,()=>action('end').click());
  await action('begin').waitFor();
  const second=await approve(await challenge());
  assert(first!==second);
  const failed=page.waitForEvent('requestfailed',r=>r===delayed.request());
  await delayed.abort();
  await failed;
  await page.evaluate(()=>new Promise<void>(resolve=>requestAnimationFrame(()=>requestAnimationFrame(()=>resolve()))));
  const {body}=await auth('session',()=>action('check').click());
  assert.equal(body.session,second);
  await wallet();
  await signedOut(second,()=>el('[data-do=lock]').click());
  await el('form[data-op=unlock]').waitFor();
  const final=await node.status(),current=await node.account(address);
  assert.equal(final.tip,initial.tip);
  assert.equal(final.height,0);
  assert.equal(current.balance,0);
  assert.equal(current.nonce,0);
  assert(requests.every(path=>path.startsWith('/api/auth/')));
  assert.deepEqual(errors,[]);
  const result={version:initial.version,browser:'Chromium',validators:4,physicalHosts:1,
    walletSuite:4,scope:'identity:read',widths,layouts,challengeLifetimeSeconds:120,
    cancelWithoutSigning:true,distinctChallenges:true,signaturesVerified:true,sessionChecks:3,staleCheckIgnored:true,
    logoutRevoked:true,walletLockRevoked:true,handleAbsentFromBrowserStorage:true,
    noLedgerChanges:true,onlyIdentityPosts:true,errors};
  const text=JSON.stringify(result,null,2)+'\n';
  if(process.argv.includes('--save'))writeFileSync(new URL('../evidence/identity.json',import.meta.url),text);
  console.log(text);
}finally{
  await browser?.close();
  await app?.close();
  dir.remove();
}
