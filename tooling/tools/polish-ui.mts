import {fixtureValue} from './fixture.mjs';
// Visual regression checks against an already running local node. Read-only browser profile.
import assert from 'node:assert/strict';
import {chromium} from 'playwright-core';
import {writeFileSync} from 'node:fs';
import {join} from 'node:path';
const origin='http://127.0.0.1:'+(process.env.OTH_PORT||19748);
const destination=process.env.OTH_QA_OUT;
const browser=await chromium.launch({channel:'chrome',headless:true});
const errors: Array<string|object>=[],widths=[1440,1024,768,390,320];
const result={version:'0.11.0',widths,scope:'Desktop Chrome with viewport emulation',headers:0,searchStates:0,questions:0,links:0,errors};
try{
  const page=await browser.newPage({reducedMotion:'reduce'});
  page.setDefaultTimeout(5500);
  page.on('pageerror',e=>errors.push(e.message));
  page.on('request',r=>{if(/^https?:/.test(r.url())&&(!r.url().startsWith(origin+'/')||r.method()!=='GET'))errors.push('Unexpected request')});
  const L=(s: string)=>page.locator(s).first();
  const visit=async (path: string)=>{
    await page.goto(origin+path);
    await L(path==='/'?'.hero .heroText h1':'.ex-header h1').waitFor();
    await page.evaluate(()=>document.fonts.ready);
  };
  for(const width of widths){
    await page.setViewportSize({width,height:width<600?850:960});
    const save=async(name:string,selector?:string)=>{
      if(!destination||![1440,390].includes(width))return;
      const options={path:join(destination,'Preview'+width+'-'+name+'.png'),animations:/** @type {const} */ ('disabled') as const};
      if(selector)await L(selector).screenshot(options);else await page.screenshot(options);
    };
    await visit('/explorer');
    const reference=fixtureValue((await L('.ex-header').boundingBox())).height;
    await save('explorer');
    for(const path of ['/developers','/learn','/','/media','/explorer/popular','/explorer/tokens','/security','/security/sign-in','/tokens','/tokens/controls','/network','/wallet','/ecosystem','/operations/release','/staking','/payments','/faucet']){
      await visit(path);
      const output=await page.evaluate(()=>{
        const head=document.querySelector('#main .hero, #main .ex-header');
        if(!head)throw Error('Expected page header');
        const visible=(s: string)=>[...document.querySelectorAll(s)].filter(e=>e.getClientRects().length>0);
        const links=visible('a.textlink,a.ex-go,a.btn,.walkfoot button');
        const over=visible('body,main,.heroText,.hero .actions,.ex-header,.article,.guide-copy,.docsearch,.walkfoot,.walktext,.question-list,.fact-note,.learnpanel,.sectionline,.booknav,.rowtitle,a.btn,.textlink,.ex-go,.foot')
          .filter(el=>el.clientWidth>0&&el.scrollWidth>el.clientWidth+3).map(el=>[el.className,el.scrollWidth-el.clientWidth]);
        const plain=links.filter(a=>parseFloat(getComputedStyle(a).borderTopWidth)<1).map(a=>a.className);
        return {height:head.getBoundingClientRect().height,subtitle:head.querySelectorAll('p').length,links:links.length,over,plain};
      });
      result.headers++;result.links+=output.links;
      if(output.over.length||output.plain.length)errors.push({path,width,output});
      if(path==='/'){
        assert(output.height>reference*1.5,'Home must retain its full hero');
        assert(await L('.heroText p').isVisible());
        assert.equal(await L('.heroText h1 span').textContent(),'Layer one.');
        assert.equal(await page.locator('.hero img[src$="/oth.png"], .hero a[href="/mining"]').count(),0);
        assert(await L('#header .brand img').evaluate(img=>img instanceof HTMLImageElement&&img.naturalWidth>0));
        assert(await L('.coinstrip[href="/mining"]').isVisible());
        assert.equal(await page.locator('.livepulse[href="/network"] .equalizer i').count(),4);
        assert.deepEqual(await page.locator('.hero .actions a').evaluateAll(links=>links.map(a=>a instanceof HTMLAnchorElement ? a.pathname : null)),['/wallet','/explorer','/faucet']);
      }else if(output.height>reference+2||output.subtitle)errors.push({path,width,output});
      if(path==='/developers'){
        await save('docs');
        if(await L('.docToggle').isVisible())await L('.docToggle').click();
        const search=L('#findguide'),wrap=L('.docsearch');
        const inspect=async()=>{
          await page.waitForTimeout(230);
          const state=await search.evaluate(el=>{
            if(!el.parentElement)throw Error('Missing search container');
      const css=getComputedStyle(el),box=getComputedStyle(el.parentElement);
            return {background:css.backgroundColor,border:css.borderWidth,shadow:css.boxShadow,outline:css.outlineStyle,edge:box.borderColor};
          });
          assert.equal(state.background,'rgba(0, 0, 0, 0)');
          assert.equal(state.border,'0px');assert.equal(state.shadow,'none');assert.equal(state.outline,'none');
          result.searchStates++;
          return state.edge;
        };
        await page.mouse.move(2,2);
        const idle=await inspect();
        await search.hover();
        const hover=await inspect();
        assert.notEqual(hover,idle);
        await wrap.click({position:{x:17,y:20}});
        assert(await search.evaluate(e=>document.activeElement===e));
        assert.notEqual(await inspect(),hover);
        await save('search', '.docsearch');
        await search.fill('Sign a private file');
        await L('#results a[href="/developers/file-proofs"]').click();
        await L('.article h2').waitFor();
        assert.equal(await L('.article h2').textContent(),'Sign a private file');
      }else if(path==='/learn'){
        await save('learn');
        await save('facts','.learnpanel');
        await save('flow','.stellarIntro');
        await save('faq','.question-list');
        const totalQuestions=await page.locator('.question-list details').count();
        assert.ok(totalQuestions>=10,'Expected the complete FAQ');
        for(let i=0;i<totalQuestions;i++){
          const item=page.locator('.question-list details').nth(i);
          if(!await item.evaluate(e=>e instanceof HTMLDetailsElement&&e.open))await item.locator('summary').click();
          assert(await item.locator('p').isVisible());
          await item.locator('summary').click();
          assert(!await item.locator('p').isVisible());
          result.questions++;
        }
        await L('[data-next-phase]').click();
        assert.equal(await page.locator('.walktext>div:visible').count(),1);
      }else if(['/','/media','/wallet','/tokens/controls','/explorer/popular'].includes(path)){
        await save(path==='/'?'home':path.slice(1).replace('/','-'));
      }
    }
  }
  console.log(JSON.stringify(result,null,2));
  assert.deepEqual(errors,[]);
  if(process.argv.includes('--save'))writeFileSync(new URL('../evidence/polish.json',import.meta.url),JSON.stringify(result,null,2)+'\n');
}finally{await browser.close()}
