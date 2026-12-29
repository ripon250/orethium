import {fixtureAddress, fixtureValue} from './fixture.mjs';
import {start} from '../server.mjs';
import {verifySnapshot} from '../services/snapshot.mjs';
import {generateWallet,quoteDetails} from '../ledger/index.mjs';
import {Orethium} from '../sdk/index.mjs';
import {chromium} from 'playwright-core';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {mkdtempDisposableSync} from 'node:fs';
import {randomBytes} from 'node:crypto';
import assert from 'node:assert/strict';

const dir=mkdtempDisposableSync(join(tmpdir(),'oth-studio-'));
let app=await start({dir:dir.path,port:0}),browser,page;
const checks=[],errors: string[]=[];
try{
 browser=await chromium.launch({headless:true,channel:'chrome'});
 page=await browser.newPage({viewport:{width:1440,height:900},reducedMotion:'reduce'});
 const p=page,L=(q: string)=>p.locator(q).first(),wait=(q: string)=>L(q).waitFor(),act=(id: string)=>L('[data-do="'+id+'"]').click();
 const rpc=new Orethium(app.url),state=()=>rpc.request('state'),password=randomBytes(18).toString('hex');
 p.setDefaultTimeout(6000);
 p.on('pageerror',e=>errors.push(e.message));p.on('request',r=>{if(/^https?:/.test(r.url())&&!r.url().startsWith(app.url+'/'))errors.push('Unexpected external network request')});
 await p.goto(app.url);await wait('h1');
 const visit=async (path: string)=>{await p.evaluate(x=>{history.pushState({},'',x);window.dispatchEvent(new PopStateEvent('popstate'))},path);await wait('h1')};
 async function fill(op: string,values:Record<string,string>={},submit=true){
   const f=L('form[data-op="'+op+'"]');
   for(const [k,v] of Object.entries(values)){
     const el=f.locator('[name="'+k+'"]');
     if(await el.evaluate(e=>e.tagName==='SELECT'))await el.selectOption(v);
     else await el.fill(v);
   }
   if(submit)await f.locator('button:not([type=button])').first().click();
 }
 async function done(){await wait('dialog .done');await act('close')}
 async function confirm(){await act('confirm');await done()}
 async function create(){
   await visit('/wallet');await act('create');await fill('create',{algorithm:'1',password,repeat:password});await p.locator('dialog[open]').waitFor({state:'hidden'});await wait('[data-do=send]');
   const address=fixtureAddress(await L('.balancecard [title]').getAttribute('title'));
   await act('claimFaucet');await done();return address;
 }
 async function pick(address: string){
   await visit('/wallet');await L('select[name=wallet]').selectOption(address);
   await fill('unlock',{password});await wait('[data-do=send]');
 }
 const a=await create(),b=await create(),c=generateWallet().address;
 assert.notEqual(a,b);
 const snap=async (name: string)=>{if(process.env.OTH_QA_OUT){await p.evaluate(()=>{window.scrollTo({top:0,behavior:'instant'});return document.fonts.ready});await p.waitForTimeout(5200);await p.screenshot({path:join(process.env.OTH_QA_OUT,name+'.png'),fullPage:true})}};
 await visit('/tokens');
 const file=async (k: string)=>{await L('[data-file='+k+']').setInputFiles(k==='logo'?'web/assets/horizon.png':'web/assets/studio.png');await wait('[data-upload='+k+'] img')};
 await L('[data-file=logo]').setInputFiles({name:'invalid.png',mimeType:'image/png',buffer:Buffer.from('incorrect')});
 await wait('.inlineerror:not(:empty)');await file('logo');
 await L('[data-remove=logo]').click();assert.equal(await p.locator('[data-upload=logo] img').count(),0);await file('logo');await file('banner');
 const info={name:'Aurora Network',symbol:'AURA',supply:'5000000',description:'A local community token supporting open source tools.',website:'https://example.org',x:'@aurora_test',telegram:'t.me/aurora_test',discord:'discord.gg/aurora',mode:'holders'};
 await fill('createToken',info,false);await visit('/learn');await visit('/tokens');
 assert.equal(await L('[name=symbol]').inputValue(),'AURA');assert.equal(await p.locator('.profiles a').count(),4);await snap('Studio');await p.setViewportSize({width:390,height:844});await snap('MobileStudio');await p.setViewportSize({width:1440,height:900});
 await fill('createToken',{website:'http://example.org'});assert.match(fixtureValue(await L('#toast').textContent()),/HTTPS/i);await fill('createToken',{website:'example.org'});
 assert.equal(await p.locator('dialog .profiles a').count(),4);assert.equal(await p.locator('dialog .tokenbio img').count(),2);
 await confirm();const initial=(await state()).tokens.AURA;
 assert.equal(fixtureValue(initial).feePolicy.mode,'holders');assert.equal(fixtureValue(initial).tiered,true);assert.equal(fixtureValue(initial).profile.website,'https://example.org/');
 for(const key of ['logo','banner'] as const)assert.match(fixtureValue(fixtureValue(initial).profile[key]),/^data:image\/webp;base64,/);
 checks.push('Malformed file and HTTP refusal, artwork replacement, draft persistence, signed WebP pair and four social links');
 await visit('/swap');await fill('createPool',{oth:'100',token:'1000000'});await confirm();
 await visit('/tokens');await fill('sendToken',{to:a,amount:'1000000'});await confirm();
 /** @type {[string,Record<string,string>,number][]} */
 const launches:[string,Record<string,string>,number][]=[['charity',{charity:c,charityName:'Local test fund'},100000],['split',{shares:a+' 70\n'+c+' 30'},30000],['creator',{},100000]];
 for(const [mode,extra,amount] of launches){
   const symbol=mode.slice(0,4).toUpperCase();
   await visit('/launchpad');
   await fill('launch',{name:mode+' sample',symbol,supply:'10000',token:'5000',oth:'40',schedule:'custom',creatorRate:'1',mode,...extra});
   await confirm();
   const st=await state();assert.equal(fixtureValue(st.tokens[symbol]).feePolicy.mode,mode);
   const before=st.accounts[mode==='creator'?b:c]?.balance||0;
   if(mode==='creator')await pick(a);
   await visit('/swap?market='+symbol);
   await fill('swap',{amount:'10'});assert.match(fixtureValue(await L('dialog').textContent()),/0\.1 OTH/);await confirm();
   const end=await state();assert.equal(fixtureValue(end.accounts[mode==='creator'?b:c]).balance-before,amount);
   assert.equal(fixtureValue(end.tokens[symbol]).creatorFees,100000);
   if(mode==='split')assert.equal(fixtureValue(end.tokens[symbol]).feePaid[a],70000);
   checks.push(mode+' market fee credited');
 }
 await visit('/swap?market=AURA');const pool=(await state()).pools.AURA;
 const q=quoteDetails(pool,'buy',10e6);
 await fill('swap',{amount:'10'});assert.match(fixtureValue(await L('dialog').textContent()),/0.95%/);await confirm();
 const gross=fixtureValue((await state()).tokens.AURA).creatorFees;assert.equal(gross,q.creatorFee);
 await visit('/swap?market=AURA');await fill('swap',{side:'sell',amount:'3000'});await confirm();
 while((await rpc.status()).height<30)await rpc.request('checkpoint',{});
 const token=fixtureValue((await state()).tokens.AURA);assert.ok(token.feePaid[a]&&token.feePaid[b]);assert.equal(token.feePaid[a]+token.feePaid[b]+token.feeVault,token.creatorFees);
 checks.push('Live tier cap, buy and sell, automatic lower-of-two snapshot holder rewards and residuals');
 await visit('/payments/batch');await fill('batchPay',{recipients:c+' 1\n'+c+' 2'});assert.match(fixtureValue(await L('#toast').textContent()),/row 2/i);
 const prior=fixtureValue((await state()).accounts[c]).balance;
 await fill('batchPay',{recipients:c+' 1\n'+b+' 2'});await confirm();assert.equal(fixtureValue((await state()).accounts[c]).balance-prior,1000000);
 checks.push('Distinct batch recipients, duplicate refusal, atomic settlement');
 const local=(ms: number)=>new Date(ms-60000*new Date(ms).getTimezoneOffset()).toISOString().slice(0,19);
 await visit('/payments/escrow');
 const startTime=Date.now()+4500;
 await fill('createEscrow',{to:b,amount:'2',unlockAt:local(startTime),expiresAt:local(startTime+90000)});await confirm();
 await pick(b);await p.waitForTimeout(Math.max(0,startTime-Date.now()+100));await visit('/payments/escrow');
 await act('claimEscrow');await confirm();assert.equal(fixtureValue(Object.values(fixtureValue((await state()).escrows))[0]).status,'claimed');
 checks.push('Two-wallet timed escrow and claim');
 await visit('/tokens?asset=AURA');await snap('Rewards');
 const snapshot=await rpc.request('snapshot'),proof=verifySnapshot(snapshot,snapshot.blocks[0].hash);
 let layouts=0;
 for(const width of [320,390,768,1060,1440]){
   await p.setViewportSize({width,height:860});
   for(const path of ['tokens','launchpad','tokens?asset=AURA','swap','payments/batch','payments/escrow','security','security/agility']){
     await visit('/'+path);
     if(path==='tokens')await fill('createToken',{mode:'split'},false);
     if(path==='launchpad')await fill('launch',{schedule:'custom',mode:'charity'},false);
     const over=await p.evaluate(()=>Array.from(document.querySelectorAll('body,.panel,.top,.stepname,.artboard,.assetline,.dropart,.deskbar,.previewfacts,.pickrate,.tabs,.profiles')).filter(x=>x.clientWidth>0&&x.scrollWidth>x.clientWidth+3).map(x=>[x.className,x.clientWidth,x.scrollWidth]));
     assert.deepEqual(over,[],path+' '+width+' '+JSON.stringify(over));layouts++;
   }
 }
 await p.evaluate(()=>{const key='orethium.local.v7.checkpoint';const record=localStorage.getItem(key);if(!record)throw Error('Expected checkpoint');const pin=JSON.parse(record);pin.tip='f'.repeat(64);localStorage.setItem(key,JSON.stringify(pin))});
 await p.reload();await wait('text=Network history changed');assert.equal(await p.locator('[data-do=confirm]').count(),0);
 checks.push('History mismatch stops browser signing');
 await browser.close();browser=null;await app.close();
 app=await start({dir:dir.path,port:0});
 const resumed=await new Orethium(app.url).request('snapshot');assert.equal(resumed.tip,snapshot.tip);assert.deepEqual(resumed.state,snapshot.state);assert.deepEqual(errors,[]);
 checks.push('Four-validator signature replay and state equality after restart');
 console.log(JSON.stringify({verified:true,layouts,checks,errors,height:proof.height,transactions:proof.transactions,votes:proof.votes,holderFees:token.creatorFees,holderPaid:token.feePaid[a]+token.feePaid[b],remainingVault:token.feeVault},null,2));
} catch(e){
 if(page&&!page.isClosed())console.error(await page.locator('#toast,dialog .dialogerror').allTextContents());
 throw e;
} finally{await browser?.close();await app?.close();dir.remove()}
