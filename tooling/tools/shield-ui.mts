import {fixtureAddress, fixtureValue} from './fixture.mjs';
// Isolated two-wallet browser check. The running preview and personal profiles
// never participate. Only public fixture data is captured, when requested.
import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {mkdtempDisposableSync,mkdirSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {chromium} from 'playwright-core';
import {start} from '../server.mjs';
import {Orethium} from '../sdk/index.mjs';
import {verifySnapshot} from '../services/snapshot.mjs';
import {UNIT,generateFastWallet} from '../ledger/index.mjs';

const temp=mkdtempDisposableSync(join(tmpdir(),'oth-shield-'));
const errorLog:string[]=[], sizes=[1440,1024,768,390,320];
const output=process.env.OTH_SHIELD_SHOTS;
let app:Awaited<ReturnType<typeof start>>|undefined,browser:import('playwright-core').Browser|undefined,layouts=0;
try {
  app=await start({dir:temp.path,port:0,hybridValidators:4,password:randomBytes(28).toString('hex')});
  const rpc=new Orethium(app.url);
  const state=()=>rpc.request('state');
  const initial=await rpc.request('snapshot');
  const pin=initial.blocks[0].hash;
  assert.equal(initial.blocks.length,1);
  browser=await chromium.launch({channel:'chrome',headless:true});
  const create=async()=>{
    const p=await fixtureValue(browser).newPage({viewport:{width:1440,height:960},reducedMotion:'reduce'});
    const pwd=randomBytes(24).toString('hex');
    p.setDefaultTimeout(14_000);
    p.on('pageerror',e=>errorLog.push(e.message));
    p.on('request',r=>{
      if (/^https?:/.test(r.url())&&!r.url().startsWith(fixtureValue(app).url+'/')) errorLog.push('Unexpected external request');
      if((r.url()+(r.postData()??'')).includes(pwd)) errorLog.push('Password was sent');
    });
    await p.goto(fixtureValue(app).url+'/wallet');
    await p.locator('[data-do=create]:visible').first().click();
    const form=p.locator('form[data-op=create]');
    await form.locator('[name=algorithm]').selectOption('4');
    for (const name of ['password','repeat']) await form.locator('[name='+ name +']').fill(pwd);
    await form.locator('button:not([type=button])').first().click();
    await p.locator('[data-do=send]').first().waitFor();
    const address=fixtureAddress(await p.locator('.balancecard [title]').first().getAttribute('title'));
    await rpc.faucet(address);
    await p.locator('.balancecard h2').filter({hasText:'1,000'}).waitFor();
    await p.evaluate(()=>{
      history.pushState({},'','/security/shield');
      window.dispatchEvent(new PopStateEvent('popstate'));
    });
    await p.locator('#shieldDesk').waitFor();
    return {p,address};
  };
  const layoutsFor=async(p:import('playwright-core').Page,label: string)=>{
    for(const width of sizes){
      await p.setViewportSize({width,height:960});
      await p.evaluate(()=>document.fonts.ready);
      const violations=await p.evaluate(()=>[...document.querySelectorAll(
        'html, body, #shieldDesk, #shieldDesk :is(.sh-panel,.sh-controls,.sh-check,.sh-band,.sh-record,form,.btn,.sh-split)'
      )].filter(n=>n.clientWidth>0 && n.scrollWidth>n.clientWidth+3)
        .map(n=>[n.className,n.scrollWidth-n.clientWidth]));
      assert.deepEqual(violations,[],label+' '+width+' px '+JSON.stringify(violations));
      layouts++;
      if(output && [1440,390].includes(width)){
        mkdirSync(output,{recursive:true});
        assert.equal(await p.locator('dialog[open], [type=password], [data-sensitive]').count(),0);
        await p.locator('#toast.show').waitFor({state:'detached'});
        if(width===390) await p.setViewportSize({width,height:await p.evaluate(()=>document.documentElement.scrollHeight)});
        await p.evaluate(()=>window.scrollTo({top:0,behavior:'instant'}));
        await p.screenshot({path:join(output,'shield-'+label+'-'+width+'.png'),fullPage:true});
      }
    }
  };
  const fill=async(p:import('playwright-core').Page,type: string,data:Record<string,string>)=>{
    const form=p.locator('form[data-shield-form='+type+']');
    for (const [name,value] of Object.entries(data)) {
      const el=form.locator('[name='+name+']');
      if (name==='delayMs') await el.selectOption(value);
      else await el.fill(value);
    }
    await form.locator('button[type=submit]').click();
  };
  const confirm=async(p:import('playwright-core').Page,expected: RegExp)=>{
    const modal=p.locator('dialog[open]');
    await modal.locator('[data-do=confirm]').waitFor();
    assert.match(await modal.innerText(),expected);
    await modal.locator('[data-do=confirm]').click();
    await modal.locator('.done').waitFor();
    await modal.locator('[data-do=close]').first().click();
    await modal.waitFor({state:'hidden'});
  };
  const {p,address:owner}=await create();
  const {p:other,address:backup}=await create();
  const recipient=generateFastWallet().address;
  await fill(p,'shieldSend',{to:'invalid',amount:'1'});
  await p.locator('#toast.show').filter({hasText:/capitalization/i}).waitFor();
  assert.equal(await p.locator('dialog[open]').count(),0);
  await fill(p,'shieldSend',{to:recipient,amount:'12.5',delayMs:'custom',seconds:'600'});
  await confirm(p,/reserves OTH/i);
  assert.equal(fixtureValue((await state()).accounts[owner]).balance,987.5*UNIT);
  await fill(p,'shieldAdd',{to:recipient});
  await confirm(p,/24 hours/i);
  await fill(p,'shieldNominate',{backup});
  await confirm(p,/take over/i);
  await other.locator('.sh-role').waitFor();
  await other.locator('button[data-shield-action]').filter({hasText:'Accept role'}).click();
  await confirm(other,/suspend/i);
  await p.locator('.sh-row').filter({hasText:'Retire key'}).filter({hasText:/Ready /i}).waitFor();
  await p.locator('[data-shield-refresh]').click();
  await layoutsFor(p,'reserved');
  await p.locator('button[data-shield-action]').filter({hasText:'Cancel send'}).click();
  await confirm(p,/return the reserved/i);
  await p.locator('button[data-shield-action]').filter({hasText:'Remove'}).click();
  await confirm(p,/loses trusted/i);
  await p.locator('button[data-shield-action]').filter({hasText:'Retire key'}).click();
  await confirm(p,/remove this standby/i);
  const final=await state();
  assert.equal(fixtureValue(final.accounts[owner]).balance,1000*UNIT);
  assert.equal(fixtureValue(final.accounts[owner]).spentToday,12.5*UNIT);
  assert.deepEqual(fixtureValue(fixtureValue(final.accounts[owner]).shield).contacts,{});
  assert.equal(fixtureValue(fixtureValue(final.accounts[owner]).shield).standby,null);
  assert.equal(fixtureValue(Object.values(fixtureValue(final.shieldSends))[0]).status,'cancelled');
  const proof=verifySnapshot(await rpc.request('snapshot'),pin);
  assert.ok(proof.verified);
  await layoutsFor(p,'cancelled');
  assert.deepEqual(errorLog,[]);
  console.log(JSON.stringify({isolated:true,hybridWallets:2,validators:4,checked:proof.transactions,
    cancelAndRefund:true,contactAddedAndRemoved:true,standbyAcceptedAndRetired:true,
    replay:true,widths:sizes,layouts,errorLog},null,2));
}finally{
  await browser?.close();
  await app?.close();
  temp.remove();
}
