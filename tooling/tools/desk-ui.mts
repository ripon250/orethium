import {fixtureAddress, fixtureValue} from './fixture.mjs';
// Temporary devnet and browser profile. Every wallet and transaction is disposable.
import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {mkdtempDisposableSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {chromium} from 'playwright-core';
import {start} from '../server.mjs';
import {startReader} from '../services/reader.mjs';
import {Orethium} from '../sdk/index.mjs';
import {verifySnapshot} from '../services/snapshot.mjs';
import {generateFastWallet,keyVersion,UNIT} from '../ledger/index.mjs';

const temp = mkdtempDisposableSync(join(process.env.OTH_TEST_TMP || tmpdir(),'oth-desk-'));
const settings = {port:0,dir:temp.path,hybridValidators:4,password:randomBytes(32).toString('hex')};
const password = randomBytes(24).toString('hex');
const errors: string[] = [];
let app,browser,page: import('playwright-core').Page|undefined,replica;
try {
  app = await start(settings);
  const rpc = new Orethium(app.url);
  const first = await rpc.request('snapshot');
  assert.equal(first.state.height,0);
  assert.ok(first.keys.length===4 && first.keys.every(key=>keyVersion(key)===4));
  browser = await chromium.launch({headless:true,channel:'chrome'});
  page = await browser.newPage({viewport:{width:1440,height:960},reducedMotion:'reduce'});
  page.setDefaultTimeout(12_000);
  page.on('pageerror',err=>errors.push(err.message));
  page.on('request',r=>{
    if (/^https?:/.test(r.url()) && !r.url().startsWith(rpc.url+'/')) errors.push('External request');
  });
  const el = (selector: string)=>fixtureValue(page).locator(selector);
  const click = (selector: string)=>el(selector).click();
  const act = (key: string)=>click('[data-do="'+key+'"]');
  const visit = async (path: string) => {
    await fixtureValue(page).evaluate((path: string)=>{
      history.pushState({},'',path);
      window.dispatchEvent(new PopStateEvent('popstate'));
    },path);
    await el('h1').waitFor();
  };
  const set = async (form: import('playwright-core').Locator,name: string,value:string) => {
    const field = form.locator('[name="'+name+'"]');
    if(await field.evaluate(node=>node.tagName==='SELECT'))await field.selectOption(value);
    else await field.fill(value);
  };
  const submit = async (selector: string,values: Record<string,string>) => {
    const form=el(selector);
    for(const [key,value] of Object.entries(values))await set(form,key,value);
    await form.locator('button:not([type=button])').first().click();
  };
  const confirm = async () => {
    await act('confirm');
    await el('dialog .done').waitFor();
    await click('dialog .btn.primary[data-do="close"]');
  };
  const capture = async (name: string) => {
    if(!process.env.OTH_QA_OUT)return;
    await el('#toast.show').waitFor({state:'detached'});
    await fixtureValue(page).evaluate(()=>{ window.scrollTo({top:0,behavior:'instant'});return document.fonts.ready; });
    await fixtureValue(page).screenshot({path:join(process.env.OTH_QA_OUT,'Desk-'+name+'.png'),fullPage:true,
      mask:[el('#export-key'),el('[data-desk=read] [name=key]'),el('#read-result')]});
  };
  const widths=[320,390,768,1024,1080,1440];
  let layouts=0;
  async function checkLayout(tag: string) {
    for(const width of widths) {
      await fixtureValue(page).setViewportSize({width,height:940});
      const overflow=await fixtureValue(page).evaluate(()=>[...document.querySelectorAll(
        'body,.trade11,.pair11,.trade11 article,.trade11 input,.trade11 textarea,.trade11 select,.trade11 .btn,.trade11 .row11,.trade11 form'
      )].filter(e=>e.clientWidth>0 && e.scrollWidth>e.clientWidth+2).map(e=>[e.className,e.scrollWidth-e.clientWidth]));
      assert.deepEqual(overflow,[],tag+' at '+width+'px '+JSON.stringify(overflow));
      layouts++;
      if(width===390 || width===1440)await capture(tag+'-'+width);
    }
  }
  await page.goto(app.url+'/commerce?tab=swap');
  await el('.cm-start').waitFor();
  await checkLayout('Empty');
  await visit('/wallet');
  await act('create');
  await submit('form[data-op=create]',{algorithm:'4',password,repeat:password});
  await el('dialog[open]').waitFor({state:'hidden'});
  await el('[data-do=send]').waitFor();
  const owner = fixtureAddress(await el('.balancecard [title]').getAttribute('title'));
  const issuer = generateFastWallet();
  await rpc.faucet(issuer.address);
  await rpc.send(issuer,
    {type:'transfer',to:owner,amount:50*UNIT},
    {type:'createToken',symbol:'NEBULA',name:'Test Nebula',supply:1000*UNIT,creatorFeeBps:200},
    {type:'createToken',symbol:'WAVE',name:'Test Wave',supply:1000*UNIT,tiered:true},
    {type:'createPool',symbol:'NEBULA',oth:10*UNIT,token:500*UNIT},
    {type:'createPool',symbol:'WAVE',oth:10*UNIT,token:500*UNIT},
    {type:'sendToken',symbol:'NEBULA',to:owner,amount:100*UNIT});
  await page.reload();
  await submit('form[data-op=unlock]',{password});
  await el('[data-do=send]').waitFor();
  await visit('/orderbook');
  await submit('[data-desk=order]',{side:'Buy',token:'2',oth:'1'});
  await confirm();
  await checkLayout('open');
  const order=(await rpc.request('orderbook/NEBULA')).items[0];
  assert.equal(order.maker,owner);
  await visit('/wallet');
  await el('.wo-metrics').filter({hasText:'Order escrow'}).waitFor();
  const fill=await rpc.send(issuer,{type:'fillOrder',symbol:'NEBULA',id:order.id,token:2*UNIT,oth:UNIT,side:'buy',
    expiresAt:Date.now()+60000,maxCreatorFeeMilliPct:2000});
  await el('.wo-activity a[href="/explorer/tx/'+fill.txs[0].id+'"]').waitFor();
  assert.doesNotMatch(fixtureValue(await el('.wo-metrics').textContent()),/Order escrow/i);
  await visit('/orderbook');
  assert.equal((await rpc.request('orderbook/NEBULA')).total,0);
  await el('[data-task=cancelOrder]').waitFor({state:'hidden'});
  await visit('/liquidity');
  await submit('[data-desk=position]',{direction:'Add',shares:'1000'});
  await confirm();
  await checkLayout('position');
  await submit('[data-desk=position]',{direction:'Remove',shares:'1000'});
  await confirm();
  await visit('/checkout');
  await submit('[data-desk=counter]',{recipient:owner,reference:'Desk 22',amount:'2.5',count:'4'});
  await el('dialog .qr').waitFor();
  await page.keyboard.press('Escape');
  const inv=(await rpc.request(`gateway?recipient=${owner}`))[0];
  assert.equal(inv.units,10*UNIT);
  await rpc.send(issuer,{type:'transfer',amount:10*UNIT,to:owner,memo:inv.memo});
  const paid=(await rpc.request(`gateway?recipient=${owner}`))[0];
  assert.equal(paid.status,'paid');
  const [dl]=await Promise.all([page.waitForEvent('download'),submit('[data-desk=statement]',{scope:'Paid'})]);
  const key=fixtureValue(fixtureValue(await el('#export-key').textContent()).split(' ').at(-1));
  await el('[data-desk=read] [type=file]').setInputFiles(await dl.path());
  await submit('[data-desk=read]',{key});
  await el('#read-result').getByText(/Desk 22/).waitFor();
  await checkLayout('statement');
  await el('[data-desk=read] [name=key]').fill('replacement');
  assert.equal(await el('#read-result').textContent(),'');
  await visit('/decisions');
  await checkLayout('decisions');
  const snapshot=await rpc.request('snapshot');
  const replay=verifySnapshot(snapshot,first.blocks[0].hash);
  await browser.close();browser=undefined;
  assert.deepEqual(errors,[]);
  await app.close();app=undefined;
  app=await start(settings);
  assert.deepEqual((await new Orethium(app.url).request('snapshot')).state,snapshot.state);
  replica=await startReader({url:app.url,pin:first.blocks[0].hash,port:0,pollMs:60000});
  const follower=new Orethium(replica.url);
  assert.deepEqual(await follower.request('orderbook/NEBULA'),await new Orethium(app.url).request('orderbook/NEBULA'));
  console.log(JSON.stringify({scope:'Disposable two-wallet desk, position change, checkout and statement',verified:true,widths,layouts,replay,restored:true,reader:true,errors},null,2));
} catch(error) {
  if(page&&!page.isClosed())console.error(await page.locator('#toast,dialog .dialogerror').allTextContents());
  throw error;
} finally {
  await browser?.close();await replica?.close();await app?.close();temp.remove();
}
