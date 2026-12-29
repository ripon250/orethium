// Run with the project development dependencies and Chrome installed.
import assert from 'node:assert/strict';
import {mkdtempDisposableSync,readFileSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {chromium} from 'playwright-core';
import {start} from '../server.mjs';
import {Orethium} from '../sdk/index.mjs';
import {check} from './agility.mjs';

const dir=mkdtempDisposableSync(join(tmpdir(),'oth-agility-ui-'));
let browser, app;
try {
  app=await start({port:0,dir:dir.path});
  const node=new Orethium(app.url);
  await node.request('checkpoint',{});
  const initial=await node.status();
  browser=await chromium.launch({channel:'chrome',headless:true});
  const page=await browser.newPage({viewport:{width:1380,height:920}});
  page.setDefaultTimeout(10000);
  const errors: string[]=[];
  page.on('pageerror',e=>errors.push(e.message));
  page.on('response',r=>{if(r.status()>=400) errors.push(r.url())});
  await page.goto(app.url+'/security/agility');
  await page.locator('#ag-issue').click();
  const state=async (s: string)=>page.locator('.ag-result[data-state='+s+']').waitFor();
  await state('pass');
  const expected=await page.locator('#ag-fingerprint').inputValue();
  const download=async (field: string)=>{
    const [result]=await Promise.all([
      page.waitForEvent('download'), page.locator('#ag-'+field+'-save').click()
    ]);
    return await result.path();
  };
  const pin=await download('pin'),receipt=await download('proof');
  const report=check(JSON.parse(readFileSync(pin,'utf8')),JSON.parse(readFileSync(receipt,'utf8')),expected);
  assert.equal(report.tip,initial.tip);
  await page.reload();
  await page.locator('#ag-pin').setInputFiles(pin);
  await page.locator('#ag-proof').setInputFiles(receipt);
  const input=page.locator('#ag-expected');
  await input.fill(expected);
  await page.locator('#ag-verify').click();
  await state('pass');
  assert.equal(await page.locator('#ag-current').textContent(),report.current);
  const widths=[320,390,768,1024,1380];
  for(const width of widths){
    await page.setViewportSize({width,height:900});
    await page.evaluate(()=>document.fonts.ready);
    assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1),
      'Overflow at '+width);
  }
  await input.fill((expected[0]==='a'?'b':'a')+expected.slice(1));
  await page.locator('#ag-verify').click();
  await state('error');
  assert.equal(await page.locator('#ag-checked').isVisible(),false);
  assert.equal((await node.status()).tip,initial.tip);
  assert.deepEqual(errors,[]);
  console.log(JSON.stringify({newKeys:true,fileRoundTrip:true,wrongPinRejected:true,
    tipUnchanged:true,widths,errors,nativeChecked:report.nativeSignaturesChecked},null,2));
} finally {
  await browser?.close();
  await app?.close();
  dir.remove();
}
