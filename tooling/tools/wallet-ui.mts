import {fixtureValue} from './fixture.mjs';
// Isolated recovery and stream test. No screen capture on key material.
import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {mkdtempDisposableSync,mkdirSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {chromium} from 'playwright-core';
import {start} from '../server.mjs';
import {Orethium,validAddress} from '../sdk/index.mjs';
import {generateFastWallet} from '../ledger/index.mjs';
import {recoverPhrase,sign} from '../client/browser.js';

const temp=mkdtempDisposableSync(join(tmpdir(),'oth-recovery-'));
const password=randomBytes(20).toString('hex');
const errors: string[]=[];
const sizes=[1440,1024,768,390,320];
const shots=process.env.OTH_WALLET_SHOTS;
let browser:import('playwright-core').Browser|undefined,app:Awaited<ReturnType<typeof start>>|undefined,account;
const secrets=[password];
try {
  app=await start({dir:temp.path,port:0,hybridValidators:4,password:randomBytes(24).toString('hex')});
  const api=new Orethium(app.url);
  const {network}=await api.status();
  browser=await chromium.launch({channel:'chrome',headless:true});
  async function client(url: URL){
    const p=await fixtureValue(browser).newPage({viewport:{width:1440,height:960},reducedMotion:'reduce'});
    p.setDefaultTimeout(11000);
    p.on('pageerror',e=>errors.push(e.message));
    p.on('request',r=>{
      if(!/^https?:/.test(r.url()))return;
      if(!r.url().startsWith(fixtureValue(app).url+'/')||url.protocol==='file:')errors.push('External request');
      const body=r.url()+(r.postData()||'');
      if(secrets.some(s=>body.includes(s)||body.includes(encodeURIComponent(s))))errors.push('Secret transmitted');
    });
    await p.goto(url.toString());
    return p;
  }
  const web=await client(new URL('/wallet',app.url));
  const click=(k: string)=>web.locator('[data-do="'+k+'"]:visible').first().click();
  const fill=async(op: string,data:Record<string,string>)=>{
    const form=web.locator('form[data-op="'+op+'"]');
    for(const [name,value] of Object.entries(data))await form.locator('[name="'+name+'"]').fill(value);
    await form.locator('button:not([type="button"])').first().click();
  };
  const widths=async(p:import('playwright-core').Page,id: string,safe=false)=>{
    for(const width of sizes){
      await p.setViewportSize({width,height:width<500?850:960});
      await p.evaluate(()=>document.fonts.ready);
      const issues=await p.evaluate(()=>[...document.querySelectorAll('html,body,dialog[open],.wo-metrics,.wo-words li,.wo-step,.wo-layout,.wo-grid,.wo-card,.panel,.btn,.wo-token,.wo-row,.wo-activity .lineitem,button,.hero')]
        .filter(x=>x.clientWidth>0&&x.scrollWidth>x.clientWidth+3).map(x=>[x.tagName,x.className,x.scrollWidth-x.clientWidth]));
      assert.deepEqual(issues,[],id+' at '+width+' px');
      if(safe&&shots&&[1440,390].includes(width)){
        assert.equal(await p.locator('[data-wo-private], [data-sensitive], [type=password]').count(),0);
        await p.locator('#toast.show').waitFor({state:'hidden'});
        mkdirSync(shots,{recursive:true});
        if(width===390&&id!=='Offline')await p.setViewportSize({width,height:await p.evaluate(()=>document.documentElement.scrollHeight)});
        await p.screenshot({path:join(shots,id+'-'+width+'.png'),fullPage:true});
      }
    }
  };
  const address=async()=>{
    await web.locator('[data-do=send]').waitFor();
    const value=await web.locator('.balancecard [title]').getAttribute('title');
    assert(value && validAddress(value));
    return value;
  };
  await web.locator('[data-do=words]').waitFor();
  await widths(web,'start',true);
  await click('words');
  await click('generate12');
  const phrase=(await web.locator('.wo-words li').allTextContents()).join(' ');
  secrets.push(phrase);
  assert.equal(phrase.split(' ').length,12);
  await widths(web,'phrase');
  await click('confirmWords');
  await fill('wordCheck',{phrase,password,repeat:password});
  const from=await address();
  account=(await recoverPhrase(phrase,password)).wallet;
  assert.equal(from,account.address);
  // A stale wallet picker must not bind an address absent from this vault.
  const other=generateFastWallet().address;
  await web.locator('.vault select[name=wallet]').evaluate((select,address:string)=>{
    if(!(select instanceof HTMLSelectElement))throw Error('Missing wallet picker');
    select.add(new Option('Unavailable wallet',address));
    select.value=address;
    select.dispatchEvent(new Event('change',{bubbles:true}));
  },other);
  assert.equal(await address(),from);
  assert.equal(await web.locator('.vault select[name=wallet]').inputValue(),from);
  assert.equal(await web.locator('.wo-native').getAttribute('href'),'/explorer/account/'+from);
  await api.faucet(from);
  await web.locator('.balancecard h2').filter({hasText:'1,000'}).waitFor();
  const action={type:'createToken',name:'Test credits',symbol:'AURA',supply:123456789,network};
  await api.submit([sign(account,1,action)]);
  await web.locator('.wo-token').filter({hasText:'123.456789'}).waitFor();
  await widths(web,'Wallet',true);
  await click('walletSendToken');
  const recipient=generateFastWallet().address;
  await fill('sendToken',{to:recipient,amount:'23.456789'});
  await click('confirm');
  await web.locator('dialog .done').waitFor();
  await click('close');
  assert.equal(fixtureValue((await api.request('state')).tokens.AURA).balances[recipient],23456789);
  await click('walletSnapshot');
  await fill('walletSnapshot',{address:from});
  const report=await web.locator('textarea.wo-address').inputValue();
  assert.deepEqual(JSON.parse(report).tokens,[['AURA',100000000]]);
  await web.keyboard.press('Escape');
  await click('manageKeys');
  await click('revealSecret');
  await web.locator('dialog input[type=checkbox]').check();
  await fill('revealSecret',{password:'wrong'});
  await web.locator('.dialogerror:not(:empty)').waitFor();
  assert.equal(await web.locator('dialog textarea').count(),0);
  await web.locator('dialog input[type=checkbox]').check();
  await fill('revealSecret',{password});
  const secret=await web.locator('dialog textarea').inputValue();
  secrets.push(secret);
  assert.ok(secret.startsWith('OTHSK1.04.'));
  await web.keyboard.press('Escape');
  await web.locator('[data-wo-private]').waitFor({state:'detached'});
  await click('lock');
  await click('importSecret');
  await fill('importSecret',{secret,password,repeat:password});
  assert.equal(await address(),from);
  await click('lock');
  await click('recoverWords');
  await fill('recoverWords',{phrase,password,repeat:password});
  assert.equal(await address(),from);
  const clean=async (p:import('playwright-core').Page)=>assert(await p.evaluate(values=>{
    const store=JSON.stringify([localStorage,sessionStorage]);
    return values.every((v: string)=>!store.includes(v));
  },secrets));
  await clean(web);
  for(const [type,value] of [['recover',phrase],['private',secret]]){
    const portable=await client(new URL('../wallets/extension/ui/index.html',import.meta.url));
    const press=(id: string)=>portable.locator('#'+id).click();
    const write=(id: string,val: string)=>portable.locator('#'+id).fill(val);
    const submit=()=>portable.locator('[type=submit]').click();
    await press(type);
    await write('material',value);
    await write('password',password);
    await write('confirm',password);
    await submit();
    assert.equal(await portable.locator('#address').textContent(),from);
    await press('balances');
    await write('json',report);
    await submit();
    await portable.locator('.panel').filter({hasText:'AURA'}).waitFor();
    if(type==='recover')await widths(portable,'Offline',true);
    await press('reveal');
    await write('password',password);
    await portable.locator('[type=checkbox]').check();
    await submit();
    assert.ok(await portable.locator('#plain').inputValue()===secret);
    await press('done');
    await clean(portable);
    await portable.close();
  }
  assert.deepEqual(errors,[]);
  console.log(JSON.stringify({webAndOffline:true,phraseRecovery:true,privateSeedRecovery:true,availableTokenSnapshot:true,
    liveNativeAndTokenUpdates:true,tokenTransfer:true,secretAbsentFromRequestsAndStorage:true,widths:sizes,errors},null,2));
}finally{
  account?.secretKey.fill(0);
  await browser?.close();
  await app?.close();
  temp.remove();
}
