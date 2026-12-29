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

const temp=mkdtempDisposableSync(join(tmpdir(),'oth-suite-'));
const errorLog:string[]=[], sizes=[1440,1024,768,390,320];
const output=process.env.OTH_SUITE_SHOTS;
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
  const go=async(p:import('playwright-core').Page,key: string)=>{
    await p.evaluate((key: string)=>{history.pushState({},'','/'+key);window.dispatchEvent(new PopStateEvent('popstate'))},key);
    await p.locator('.suite10').waitFor();
  };
  const shot=async(p:import('playwright-core').Page,key: string)=>{
    for(const width of sizes){
      await p.setViewportSize({width,height:930});
      await p.evaluate(()=>document.fonts.ready);
      if(key==='pulse'){
        const cards=await p.locator('.s-tile').evaluateAll(nodes=>nodes.map((n)=>({
          path:n.getAttribute('href'),height:n.querySelector('h3')?.getBoundingClientRect().height ?? Number.NaN,
        })));
        assert.deepEqual(cards.map(x=>x.path).sort(),[
          '/downloads','/orderbook','/liquidity','/checkout','/decisions','/security/shield','/commerce',
          '/names','/certificates','/notes','/connect','/proposals','/operations',
        ].sort(),'Network pulse app links');
        for(const card of cards)assert(card.height>0&&card.height<60,card.path+' heading height at '+width+' px');
      }
      const long=await p.evaluate(()=>Array.from(document.querySelectorAll('html,.suite10,.s-item,.s-nav,.s-grid,.suite10 .panel,.suite10 form,.s-overview,.s-tiles')).filter(n=>n.scrollWidth>n.clientWidth+2).map(n=>[n.tagName,n.className,n.scrollWidth-n.clientWidth]));
      assert.deepEqual(long,[],key+' '+width+' px '+JSON.stringify(long));
      if(output&&[1440,390].includes(width)){
        mkdirSync(output,{recursive:true});
        await p.locator('#toast.show').waitFor({state:'detached'});
        await p.evaluate(()=>window.scrollTo({top:0,behavior:'instant'}));
        if(width===390)await p.setViewportSize({width,height:await p.evaluate(()=>document.documentElement.scrollHeight)});
        await p.screenshot({path:join(output,key+'-'+width+'.png'),fullPage:true});
      }
      layouts++;
    }
    await p.setViewportSize({width:1440,height:960});
  };
  const sendForm=async(p:import('playwright-core').Page,kind: string,values:Record<string,string|{name:string;mimeType:string;buffer:Buffer}>={})=>{
    const f=p.locator('form[data-suite="'+kind+'"]').first();
    for(const [k,v] of Object.entries(values)){
      const n=f.locator('[name="'+k+'"]');
      if(typeof v==='string')await n.fill(v);else await n.setInputFiles(v);
    }
    await f.locator('button').last().click();
  };
  await go(p,'names');
  await sendForm(p,'registerName',{name:'riverside.oth'});
  await confirm(p,/riverside/i);
  await shot(p,'names');
  const resolved=await rpc.request('names/riverside.oth');
  assert.equal(resolved.owner,owner);
  await go(other,'names');
  await sendForm(other,'sendName',{name:'riverside.oth',amount:'7.25'});
  await confirm(other,/riverside/i);
  assert.equal(fixtureValue((await state()).accounts[owner]).balance,1007250000);
  await go(p,'certificates');
  const file={name:'sample.txt',mimeType:'text/plain',buffer:Buffer.from('Orethium test release')};
  await sendForm(p,'certifyFile',{file,title:'Local release'});
  await confirm(p,/local release/i);
  await sendForm(p,'match',{file});
  await p.locator('#s-match .s-item').waitFor();
  const record=fixtureValue(Object.values(fixtureValue((await state()).certificates))[0]);
  assert.equal((await rpc.request(`certificates/${record.digest}`)).items.length,1);
  await shot(p,'certificates');
  await p.locator('[data-suite=match] [name=file]').setInputFiles({...file,buffer:Buffer.from('Another file')});
  assert.equal(await p.locator('#s-match').textContent(),'');
  await p.locator('[data-saction=revokeFile]').click();
  await confirm(p,/revoke/i);
  await go(p,'connect');
  const download=p.waitForEvent('download');
  await sendForm(p,'makeRequest',{reference:'purchase-22',amount:'3.1'});
  const request=await download;
  await go(other,'connect');
  await other.locator('[name=request]').setInputFiles(await request.path());
  await sendForm(other,'requestPay');
  await confirm(other,/purchase-22/i);
  await shot(other,'connect');
  assert.equal(fixtureValue((await state()).accounts[owner]).balance,1010350000);
  await go(p,'notes');
  const sample=randomBytes(20).toString('hex');
  let key='';
  for(const page of [p,other])page.on('request',r=>{
    const data=r.url()+(r.postData()??'');
    if(data.includes(sample)||(key&&data.includes(key)))errorLog.push('Note cleartext or key sent');
  });
  await sendForm(p,'seal',{to:backup,note:sample});
  key=await p.locator('#s-sealed input').inputValue();
  await p.locator('[data-saction=sealedNote]').click();
  await confirm(p,/encrypted note/i);
  await go(other,'notes');
  await other.locator('[name=key]').first().waitFor();
  await sendForm(other,'open',{key});
  await other.locator('output.s-private').filter({hasText:sample}).waitFor();
  await other.locator('[name=key]').first().fill('replacement');
  assert.equal(await other.locator('output.s-private').first().textContent(),'');
  await go(other,'connect');
  await go(other,'notes');
  assert.equal(await other.locator('output.s-private').first().textContent(),'');
  await shot(other,'notes');
  const voter=generateFastWallet();
  await rpc.faucet(voter.address);
  await rpc.send(voter,{type:'stake',amount:5*UNIT,validator:1});
  while((await rpc.status()).height%10!==0)await rpc.request('checkpoint',{});
  await go(p,'proposals');
  await sendForm(p,'proposeChange',{title:'Independent node grants',summary:'Review grants for independent operators.',digest:record.digest});
  await confirm(p,/independent node/i);
  const changes=(await state()).changes;
  assert(changes && typeof changes==='object');
  const id=fixtureValue(Object.keys(changes)[0]);
  await rpc.send(voter,{type:'voteChange',id,yes:true});
  assert.equal((await rpc.request(`changes/${id}`)).yes,5*UNIT);
  await shot(p,'proposals');
  await go(p,'suite');
  await shot(p,'pulse');
  const proof=verifySnapshot(await rpc.request('snapshot'),pin);
  assert(proof.verified);
  assert.deepEqual(errorLog,[]);
  console.log(JSON.stringify({version:'0.11.0',isolated:true,hybridWallets:2,validators:4,transactions:proof.transactions,
    registeredName:true,paidByName:true,fileMatched:true,revoked:true,requestPaid:true,notesDecrypted:true,
    noKeyOrTextInRequests:true,stakeSnapshot:true,signedVote:true,replay:true,widths:sizes,layouts,errorLog},null,2));
}finally{
  await browser?.close();
  await app?.close();
  temp.remove();
}
