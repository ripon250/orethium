// Disposable Chrome contexts, ephemeral loopback listeners and temporary data.
import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {mkdtempDisposableSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {chromium} from 'playwright-core';
import {Orethium,generateFastWallet} from '../sdk/index.mjs';
import {start} from '../server.mjs';
import {startMirror} from '../services/mirror.mjs';

using temp=mkdtempDisposableSync(join(tmpdir(),'oth-pruned-ui-'));
const writer=await start({dir:join(temp.path,'writer'),port:0,hybridValidators:4,password:randomBytes(32).toString('hex')});
let app:Awaited<ReturnType<typeof startMirror>>|undefined,browser,checks=0;
const issues=[],widths=[390,1440];
try{
  const node=new Orethium(writer.url),payer=generateFastWallet(),to=generateFastWallet().address;
  const pin=(await node.block(0)).hash;
  await node.faucet(payer.address);
  await node.send(payer,{type:'createToken',symbol:'TIDE',name:'Tide',supply:1_000_000e6,tiered:true});
  await node.send(payer,{type:'createPool',symbol:'TIDE',token:200_000e6,oth:10e6});
  await node.send(payer,{type:'transfer',to,amount:100});
  const latest=await node.send(payer,{type:'swap',symbol:'TIDE',side:'buy',amount:1e6,minOut:1,
    maxCreatorFeeMilliPct:950,expiresAt:Date.now()+600000});
  app=await startMirror({dir:join(temp.path,'mirror'),mode:'pruned',retain:2,pin,sources:[writer.url],port:0,pollMs:60000});
  browser=await chromium.launch({channel:'chrome',headless:true});
  const pages=[];
  const trustedOrigin=app.url;
  for(const width of widths){
    const page=await browser.newPage({viewport:{width,height:920},isMobile:width===390,reducedMotion:'reduce'});
    pages.push(page);
    page.setDefaultTimeout(7000);
    page.on('pageerror',error=>issues.push(error.message));
    page.on('request',r=>{if(/^https?:/.test(r.url())&&!r.url().startsWith(trustedOrigin+'/'))issues.push('Remote request')});
    for(const route of ['','/blocks','/block/2','/block/4','/transactions','/tx/'+latest.txs[0].id,
      '/account/'+to,'/tokens','/popular','/token/TIDE']){
      await page.goto(app.url+'/explorer'+route);
      await page.locator('.ex-root [data-retention]').waitFor();
      if(route.startsWith('/tx/'))await page.locator('[data-ex-proof][data-checked=yes]').waitFor();
      if(route==='/block/2')await page.getByText('Block pruned').waitFor();
      if(route==='/popular')await page.getByText('Full history required').waitFor();
      if(route==='/token/TIDE')await page.locator('.ex-table tbody tr').first().waitFor();
      await page.evaluate(()=>document.fonts.ready);
      const overflow=await page.evaluate(()=>[...document.querySelectorAll('.ex-root,.ex-card,.ex-table,.ex-header,.ex-tools,.ex-pager')]
        .filter(el=>el.scrollWidth>el.clientWidth+2).map(el=>el.className));
      if(overflow.length)issues.push({width,route,overflow});
      if(!route&&process.env.OTH_QA_OUT)await page.screenshot({path:join(process.env.OTH_QA_OUT,'Mirror-'+width+'.png')});
      checks++;
    }
  }
  // The previous browser checkpoint is now older than both retained blocks.
  for(let i=0;i<3;i++)await node.send(payer,{type:'transfer',amount:10,to});
  await app.sync();
  for(const page of pages){
    await page.goto(app.url+'/explorer');
    await page.locator('[data-retention]').filter({hasText:'#7–#8'}).waitFor();
    await page.evaluate(()=>{
      const key='orethium.local.v7.checkpoint';
      const saved=JSON.parse(localStorage.getItem(key)!);
      localStorage.setItem(key,JSON.stringify({...saved,height:5,tip:'0'.repeat(64)}));
    });
    await page.reload();
    await page.getByText('Network history changed').waitFor();
  }
  assert.deepEqual(issues,[]);
  console.log(JSON.stringify({widths,checks,retained:2,checkpointAfterPruning:true,wrongCheckpointRejected:true,issues}));
}catch(error){
  console.error(issues);
  for(const context of browser?.contexts()??[])for(const page of context.pages())
    console.error(page.url(),(await page.locator('body').innerText()).slice(0,300));
  throw error;
}finally{await browser?.close();await app?.close();await writer.close()}
