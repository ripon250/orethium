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
import {routeQuote} from '../sdk/connect.mjs';
import {verifySnapshot} from '../services/snapshot.mjs';
import {generateFastWallet,keyVersion,UNIT} from '../ledger/index.mjs';

const temp = mkdtempDisposableSync(join(process.env.OTH_TEST_TMP || tmpdir(),'oth-commerce-'));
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
    await fixtureValue(page).screenshot({path:join(process.env.OTH_QA_OUT,'Commerce-'+name+'.png'),fullPage:true});
  };
  const widths=[320,390,768,1024,1080,1440];
  let layouts=0;
  async function checkLayout(tag: string) {
    for(const width of widths) {
      await fixtureValue(page).setViewportSize({width,height:940});
      const overflow=await fixtureValue(page).evaluate(()=>[...document.querySelectorAll(
        'body,.cm-desk,.cm-desk .panel,.cm-nav,.cm-desk form,.cm-desk .btn,.cm-card,.cm-desk .kv,.cm-flow,.cm-desk label'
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
  assert(owner && owner.startsWith('OTH'));
  const issuer = generateFastWallet();
  await rpc.faucet(issuer.address);
  await rpc.send(issuer,
    {type:'transfer',to:owner,amount:50*UNIT},
    {type:'createToken',symbol:'NEBULA',name:'Test Nebula',supply:1000*UNIT,creatorFeeBps:200},
    {type:'createToken',symbol:'WAVE',name:'Test Wave',supply:1000*UNIT,tiered:true},
    {type:'createPool',symbol:'NEBULA',oth:10*UNIT,token:500*UNIT},
    {type:'createPool',symbol:'WAVE',oth:10*UNIT,token:500*UNIT},
    {type:'sendToken',symbol:'NEBULA',to:owner,amount:100*UNIT});
  const now = Date.now();
  await rpc.send(issuer,{type:'fundStream',symbol:'OTH',amount:2*UNIT,to:owner,reference:'Incoming grant',
    startsAt:now+2000,cliffAt:now+2000,endsAt:now+3000});
  await page.reload();
  await el('[name=password]').first().waitFor();
  await submit('form[data-op=unlock]',{password});
  await el('[data-do=send]').waitFor();
  assert.equal(await el('.wo-links a[href="/commerce"]').count(),1);
  const holdings=await rpc.portfolio(owner as `OTH${string}`);
  assert.equal(holdings.native.vesting,2*UNIT);
  assert.equal(holdings.native.balanceWithVesting,52*UNIT);
  assert.equal(holdings.native.balance,50*UNIT);
  await visit('/commerce');
  await submit('[data-book=stream]',{amount:'15',symbol:'NEBULA',to:issuer.address,reference:'Creator allocation'});
  await confirm();
  const streams=(await rpc.state()).streams;
  assert(streams && typeof streams==='object');
  const stream=Object.values(streams).find(s=>s.from===owner);
  assert(stream);
  assert.equal(stream.amount,15*UNIT);
  assert.equal(stream.symbol,'NEBULA');
  const grants=await rpc.portfolio(issuer.address);
  assert.equal(fixtureValue(grants.tokens.items.find(x=>x.symbol==='NEBULA')).vesting,15*UNIT);
  await checkLayout('Streams');
  await page.waitForTimeout(Math.max(0,now+3100-Date.now()));
  await visit('/commerce');
  await click('[data-settle=claimStream]');
  await confirm();
  assert.equal((await rpc.account(owner as `OTH${string}`)).balance,52*UNIT);

  await click('.cm-nav [href="/commerce?tab=milestone"]');
  await submit('[data-book=milestone]',{amount:'21',to:issuer.address,reference:'Three-stage commission'});
  await confirm();
  await click('[data-settle=releaseMilestone]');
  await confirm();
  const milestones=(await rpc.state()).milestones;
  assert(milestones && typeof milestones==='object');
  assert.equal(Object.values(milestones)[0].releases[0].amount,7*UNIT);
  await checkLayout('Milestones');

  await click('.cm-nav [href="/commerce?tab=swap"]');
  const quoteRequest={network:first.state.network,symbol:'NEBULA',outputSymbol:'WAVE',
    amount:2.5*UNIT,slippageBps:50};
  const before=await routeQuote(rpc,quoteRequest);
  const http=await rpc.request('route/NEBULA?outputSymbol=WAVE&amount=2500000&slippageBps=50');
  assert.equal(http.out,before.out);
  await set(el('[data-book=swap]'),'amount','2.5');
  await el('.cm-estimate .kv').first().waitFor();
  // An independent wallet changes the destination pool while the form has a draft.
  await rpc.send(issuer,{type:'swap',symbol:'WAVE',side:'buy',amount:UNIT,minOut:1,
    maxCreatorFeeMilliPct:950,expiresAt:Date.now()+60_000});
  const quote=await routeQuote(rpc,quoteRequest);
  assert.notEqual(quote.out,before.out);
  await el('.cm-estimate .kv').first().filter({hasText:(quote.out/UNIT)+' WAVE'}).waitFor();
  assert.equal(await el('[data-book=swap] [name=amount]').inputValue(),'2.5');
  await checkLayout('Swaps');
  await click('[data-book=swap] [type=submit]');
  assert.match(fixtureValue(await el('dialog').textContent()),/minimum via OTH/i);
  await confirm();
  const snapshot=await rpc.request('snapshot');
  const replay=verifySnapshot(snapshot,first.blocks[0].hash);
  assert.equal(snapshot.state.issued,first.state.issued);
  assert.equal(fixtureValue(snapshot.state.tokens.NEBULA).balances[owner],82.5*UNIT);
  assert.equal(fixtureValue(snapshot.state.tokens.WAVE).balances[owner],quote.out);
  assert.ok(snapshot.blocks.flatMap(b=>b.txs).every(tx=>keyVersion(tx.publicKey)===4));
  await browser.close(); browser=undefined;
  assert.deepEqual(errors,[]);
  await app.close(); app=undefined;
  app=await start(settings);
  const restored=await new Orethium(app.url).request('snapshot');
  assert.deepEqual(restored.state,snapshot.state);
  assert.equal(restored.tip,snapshot.tip);
  replica=await startReader({url:app.url,pin:first.blocks[0].hash,port:0,pollMs:60000});
  const follower=new Orethium(replica.url);
  const readerQuote=await routeQuote(follower,{network:first.state.network,symbol:'NEBULA',outputSymbol:'WAVE',
    amount:2.5*UNIT,slippageBps:50});
  const liveQuote=await new Orethium(app.url).request('route/NEBULA?outputSymbol=WAVE&amount=2500000&slippageBps=50');
  assert.equal(readerQuote.out,liveQuote.out);
  assert.equal(readerQuote.tip,snapshot.tip);
  assert.equal(fixtureValue((await follower.portfolio(issuer.address)).tokens.items.find(x=>x.symbol==='NEBULA')).vesting,15*UNIT);
  process.stdout.write(JSON.stringify({scope:'Isolated Chrome, hybrid wallet and four local validators',
    verified:true,widths,layouts,replay,restored:true,readerQuoteMatched:true,errors},null,2)+'\n');
} catch(error) {
  console.error(errors);
  if(page && !page.isClosed())console.error(await page.locator('#toast,dialog .dialogerror').allTextContents());
  throw error;
} finally {
  await browser?.close();
  await replica?.close();
  await app?.close();
  temp.remove();
}
