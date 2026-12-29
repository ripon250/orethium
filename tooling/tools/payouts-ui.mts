import {fixtureAddress, fixtureValue} from './fixture.mjs';
import {start} from '../server.mjs';
import {verifySnapshot} from '../services/snapshot.mjs';
import {Orethium,generateFastWallet} from '../sdk/index.mjs';
import {chromium} from 'playwright-core';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {mkdtempDisposableSync} from 'node:fs';
import {randomBytes} from 'node:crypto';
import assert from 'node:assert/strict';

const dir=mkdtempDisposableSync(join(tmpdir(),'oth-payouts-'));
let app:Awaited<ReturnType<typeof start>>|undefined,browser,p: import('playwright-core').Page|undefined;
const errors: string[]=[],widths=[320,390,768,1024,1440];
const screenshots=process.env.OTH_QA_OUT;
try {
  app=await start({dir:dir.path,port:0,password:randomBytes(24).toString('hex'),hybridValidators:4});
  const rpc=new Orethium(app.url),pin=(await rpc.block(0)).hash,password=randomBytes(20).toString('hex');
  browser=await chromium.launch({headless:true,channel:'chrome'});
  p=await browser.newPage({viewport:{width:1440,height:990},reducedMotion:'reduce'});
  p.setDefaultTimeout(16000);
  p.on('pageerror',e=>errors.push(e.message));
  p.on('request',r=>{if(/^https?:/.test(r.url())&&!r.url().startsWith(fixtureValue(app).url+'/'))errors.push('External request')});
  const L=(q: string)=>fixtureValue(p).locator(q).first(),wait=(q: string)=>L(q).waitFor(),act=(id: string)=>L('[data-do="'+id+'"]').click();
  const visit=async (path: string)=>{
    await fixtureValue(p).evaluate(x=>{history.pushState({},'',x);window.dispatchEvent(new PopStateEvent('popstate'));window.scrollTo(0,0)},path);
    await wait('h1');
  };
  const snap=async (name: string)=>{
    if(!screenshots)return;
    await fixtureValue(p).evaluate(()=>{window.scrollTo({top:0,behavior:'instant'});return document.fonts.ready});
    await fixtureValue(p).waitForTimeout(450);
    await fixtureValue(p).screenshot({path:join(screenshots,name+'.png'),animations:'disabled'});
  };
  async function widthsTest(prefix: string){
    for(const width of widths){
      await fixtureValue(p).setViewportSize({width,height:width===390?1180:990});
      await fixtureValue(p).waitForTimeout(160);
      const delta=await fixtureValue(p).evaluate(()=>document.documentElement.scrollWidth-innerWidth);
      assert.ok(delta<=1,prefix+' overflow '+delta+' on '+width);
      if(width===1440||width===390)await snap(prefix+(width===390?'Mobile':''));
    }
  }
  async function submit(op: string,values:Record<string,string>={}){
    const f=L('form[data-op="'+op+'"]');
    for(const [k,v] of Object.entries(values))await f.locator('[name="'+k+'"]').fill(v);
    await f.locator('button:not([type=button])').first().click();
  }
  async function done(){await wait('dialog .done');await act('close')}
  await p.goto(app.url);await wait('h1');await snap('Home06');
  await visit('/operations/speed');await wait('#runfast');
  await widthsTest('Speed');
  await visit('/wallet');await act('create');
  assert.equal(await L('[name=algorithm]').inputValue(),'4');
  await submit('create',{password,repeat:password});
  await wait('[data-do=send]');
  const owner=fixtureAddress(await L('.balancecard [title]').getAttribute('title'));
  await act('claimFaucet');await done();
  const addresses=Array.from({length:64},()=>generateFastWallet().address);
  const r=addresses[0],s=addresses[1];
  await visit('/payments/batch');
  assert.equal(await L('[name=delivery]').inputValue(),'multi');
  await submit('batchPay',{recipients:r+' 1\n'+r+' 2'});
  assert.match(fixtureValue(await L('#toast').textContent()),/row 2/i);
  const csv='address,amount\n'+addresses.map(a=>a+',0.75').join('\n');
  await L('[name=csv]').setInputFiles({name:'Community.csv',mimeType:'text/csv',buffer:Buffer.from(csv)});
  await p.waitForFunction(()=>/64 recipients/i.test(document.querySelector('[data-payout-preview]')!.textContent));
  await L('[name=memo]').fill('Community round 01');
  await p.waitForFunction(()=>!document.querySelector('#toast')?.classList.contains('show'));
  await widthsTest('Payouts');
  await submit('batchPay');
  await wait('dialog [data-payout-total]');
  assert.equal(await p.locator('dialog [data-payout]').count(),64);
  await snap('PayReview');await act('confirm');
  await wait('dialog .done');
  assert.equal(await p.locator('dialog [data-payout]').count(),64);
  await snap('Paid06');await act('close');
  const first=await rpc.block(2);
  assert.equal(first.txs.length,1);
  assert.equal(first.txs[0].action.type,'multiTransfer');
  await visit('/explorer/tx/'+first.txs[0].id);
  await wait('[data-payout-total]');
  assert.equal(await p.locator('[data-payout]').count(),64);
  await visit('/payments/batch');
  await L('[name=delivery]').selectOption('individual');
  await submit('batchPay',{recipients:r+' 1\n'+s+' 2'});
  await act('confirm');await done();
  const snapshot=await rpc.request('snapshot'),verified=verifySnapshot(snapshot,pin);
  const accounts=snapshot.state.accounts;
  assert.equal(verified.transactions,4);
  assert.equal(verified.votes,12);
  assert.equal(fixtureValue(accounts[owner]).balance,949e6);
  for(const [i,key] of addresses.entries())assert.equal(fixtureValue(accounts[key]).balance,750000+(i===0?1e6:i===1?2e6:0));
  const stats=await rpc.request('performance');
  assert.equal(stats.transactions,4);assert.equal(stats.credits,67); // Faucet + 64 payout rows + two transfers.
  await visit('/operations/speed');await wait('#runfast');
  await assert.rejects(rpc.request('benchmark',{confirm:'hybrid-06',other:true}),/confirm/i);
  await L('#runfast').click();await L('#startfast').click();await wait('.v-new.measuring');
  await assert.rejects(rpc.request('benchmark',{confirm:'hybrid-06'}),/already/i);
  await assert.rejects(rpc.request('drill',{confirm:'local-servers'}),/running/i);
  await p.waitForFunction(()=>document.querySelector('[data-finished]')||document.querySelector('#fast-result')?.textContent.includes('incomplete'),null,{timeout:310000});
  await wait('[data-finished]');await snap('SpeedRun');
  const [download]=await Promise.all([p.waitForEvent('download'),L('#latestfast').click()]);
  const data=await download.createReadStream();
  const chunks=[];for await (const chunk of data)chunks.push(chunk);
  const report=JSON.parse(Buffer.concat(chunks).toString('utf8'));
  assert.ok(report.verified&&report.suite===4);
  assert.equal((await rpc.status()).tip,verified.tip);
  assert.deepEqual(errors,[]);
  console.log(JSON.stringify({version:'0.11.0',capturedAt:new Date().toISOString(),widths,errors,
    transactions:4,credits:67,faucetCredits:1,votes:12,validatedBalances:65,duplicateRejected:true,csvRows:64,
    explorerRows:64,isolatedBenchmark:true,extraArgumentsRejected:true,parallelRunRejected:true,
    downloadedReportVerified:report.verified,benchmarkCapturedAt:report.capturedAt},null,2));
} catch(error){
  if(p)console.error(p.url(),errors,await p.locator('.dialogerror,#toast,#fast-result').allTextContents().catch(()=>[]));
  throw error;
} finally {await browser?.close();await app?.close();dir.remove()}
