import {fixtureAddress, fixtureValue} from './fixture.mjs';
// Disposable, local-only end-to-end exercise for the publication and proof UI.
// Pass OTH_QA_OUT for screenshots or --save to replace the public test summary.
import {chromium} from 'playwright-core';
import assert from 'node:assert/strict';
import {randomBytes,createHash} from 'node:crypto';
import {mkdtempDisposableSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {start} from '../server.mjs';
import {Orethium,generateFastWallet,validAddress} from '../sdk/index.mjs';
import {verifyTx} from '../ledger/index.mjs';
import {verifySnapshot} from '../services/snapshot.mjs';
import {matchPublication} from '../web/publication.js';

const dir=mkdtempDisposableSync(join(tmpdir(),'oth-media-ui-'));
const random=()=>randomBytes(28).toString('hex');
const widths=[1440,390,320,768,1024];
const sha=(buffer: import('node:crypto').BinaryLike)=>createHash('sha256').update(buffer).digest('hex');
const errors: string[]=[],posts=[],publicationReads:string[]=[],publications:object[]=[],proofs:object[]=[];
const out=process.env.OTH_QA_OUT;
let app:Awaited<ReturnType<typeof start>>|undefined,page: import('playwright-core').Page|undefined,browser,node:Orethium,layouts=0,account: string,recipient;
const select=(q: string)=>fixtureValue(page).locator(q).first();
const click=(q: string)=>select(q).click();
const wait=(q: string,timeout=12000)=>select(q).waitFor({timeout});
const command=(operation: string)=>click('[data-do="'+operation+'"]');
const mode=(name: string)=>click('[data-md-mode="'+name+'"]');
const field=(name: string,suffix='')=>select('#md-compose [name="'+name+'"]'+suffix);
type MediaFile={name:string;mimeType:string;buffer:Buffer};
const upload=(form: string,name: string,file:MediaFile|null)=>select('#md-'+form+' input[name="'+name+'"]').setInputFiles(file??[]);
const visit=async (path: string)=>{
  // Navigate in the same wallet session from any route.
  await fixtureValue(page).evaluate(next=>{
    history.pushState({},'',next);
    dispatchEvent(new PopStateEvent('popstate'));
  },path);
  await wait('#mediaStudio');
};
const done=async ()=>{
  await wait('#modal[open] .done',90000);
  assert.match(fixtureValue(await select('#modal').textContent()),/4\s*\/\s*4/);
  await command('close');
};
async function download(clicker:()=>Promise<void>) {
  const event=fixtureValue(page).waitForEvent('download',{timeout:90000});
  await clicker();
  const artifact=await event,stream=await artifact.createReadStream(),chunks=[];
  for await(const chunk of stream) chunks.push(chunk);
  return {name:artifact.suggestedFilename(),buffer:Buffer.concat(chunks)};
}
async function layout(label: string,screen='') {
  for(const width of widths) {
    await fixtureValue(page).setViewportSize({width,height:width<600?844:960});
    await fixtureValue(page).evaluate(()=>document.fonts.ready);
    const overflow=await fixtureValue(page).evaluate(()=>[...document.querySelectorAll(
      'body,#mediaStudio,#mediaStudio .panel,.md-tabs,.md-types,.md-author,.md-summary,.md-review-actions,.md-grid,.md-item,.md-checks,.md-view,dialog[open],dialog[open] form,#mediaStudio form'
    )].filter(el=>el.clientWidth&&el.scrollWidth>el.clientWidth+3)
      .map(el=>[el.id,el.className,el.clientWidth,el.scrollWidth]));
    assert.deepEqual(overflow,[],label+' at '+width+'px '+JSON.stringify(overflow));
    layouts++;
    if(screen&&out&&(width===1440||width===390)){
      await fixtureValue(page).evaluate(()=>window.scrollTo({top:0,behavior:'instant'}));
      await fixtureValue(page).locator('#toast.show').waitFor({state:'hidden'});
      const proofReview=screen==='MediaProof';
      if(width===390)await fixtureValue(page).setViewportSize({width,height:proofReview?1000:
        await fixtureValue(page).evaluate(()=>document.documentElement.scrollHeight)});
      await fixtureValue(page).screenshot({path:join(out,screen+(width===390?'Mobile':'')+'.png'),fullPage:!proofReview});
    }
  }
  await fixtureValue(page).setViewportSize({width:1440,height:960});
}
// Generate a short silent test signal in Chromium. Neither camera nor
// microphone access is needed. The same frame supplies a real PNG fixture.
async function fixtures() {
  const {image,video}=await fixtureValue(page).evaluate(async ()=>{
    const canvas=document.createElement('canvas');
    canvas.width=720;canvas.height=390;
    const context=canvas.getContext('2d');
    if (!context) throw Error('Canvas 2D unavailable');
    const ctx=context;
    function draw(t: number) {
      const sky=ctx.createLinearGradient(0,0,0,390);
      ['#0b163b','#443081','#d47291','#16193f'].forEach((v,i)=>sky.addColorStop(i/3,v));
      ctx.fillStyle=sky;ctx.fillRect(0,0,720,390);
      ctx.fillStyle='#e5edff';
      for(let i=0;i<140;i++) ctx.fillRect((173*i+27)%713,3+(i*139)%179,1+i%2,1+i%2);
      ctx.fillStyle='#ffd387';
      ctx.beginPath();ctx.arc(510+24*t,171,75,0,Math.PI*2);ctx.fill();
      for(let j=0;j<6;j++){
        ctx.fillStyle=['#765aa8','#6759a7','#483d86','#28285b','#19204a','#101936'][j];
        ctx.beginPath();ctx.moveTo(0,390);
        for(let x=0;x<722;x+=2) ctx.lineTo(x,221+24*j+22*Math.sin(x/50+j*.9+t)+17*Math.cos(x/71+j*.7)+9*Math.sin(x/16));
        ctx.lineTo(720,390);ctx.fill();
      }
      ctx.fillStyle='#b3ffed';ctx.font='20px monospace';ctx.fillText('OTH   /   07',44,65);
      ctx.fillStyle='#fff7ef';ctx.font='bold 46px monospace';ctx.fillText('AURORA',42,125);
    }
    draw(0);
    const image=canvas.toDataURL('image/png').split(',')[1];
    const stream=canvas.captureStream(15),chunks:Blob[]=[];
    const capture=new MediaRecorder(stream,{mimeType:'video/webm;codecs=vp8',videoBitsPerSecond:800000});
    const stopped=new Promise((resolve,reject)=>{
      capture.onstop=resolve;capture.onerror=e=>reject(e.error);capture.ondataavailable=e=>chunks.push(e.data);
    });
    // A busy encoder can still be starting when the final canvas frame is
    // drawn. Wait for actual encoded data, then check the clip before upload.
    try {
      capture.start(200);
      const deadline=performance.now()+15000;
      for(let frame=0;frame<16 || !chunks.some(chunk=>chunk.size>0);frame++){
        if(performance.now()>deadline)throw Error('No WebM data from the test recorder');
        draw((frame%16)/15);
        await new Promise(resolve=>setTimeout(resolve,70));
      }
      capture.stop();
      await stopped;
    } finally {
      if(capture.state!=='inactive')capture.stop();
      stream.getTracks().forEach(t=>t.stop());
    }
    const clip=new Blob(chunks,{type:'video/webm'});
    const video=document.createElement('video');
    const source=URL.createObjectURL(clip);
    try {
      await new Promise<void>((resolve,reject)=>{
        const timer=setTimeout(()=>reject(Error('WebM fixture metadata timed out')),12000);
        video.onloadedmetadata=()=>{ clearTimeout(timer); resolve(); };
        video.onerror=()=>{ clearTimeout(timer); reject(Error('Invalid WebM fixture '+clip.size+' bytes')); };
        video.src=source;
      });
      if(video.videoWidth!==canvas.width || video.videoHeight!==canvas.height)
        throw Error('Wrong dimensions in WebM fixture');
    } finally {
      video.removeAttribute('src');
      video.load();
      URL.revokeObjectURL(source);
    }
    const url=await new Promise<string>((ok,bad)=>{
      const reader=new FileReader();reader.onload=()=>typeof reader.result==='string'?ok(reader.result):bad(Error('Expected a data URL'));reader.onerror=bad;
      reader.readAsDataURL(clip);
    });
    return {image,video:url.split(',')[1]};
  });
  return {
    image:{name:'aurora.png',mimeType:'image/png',buffer:Buffer.from(image,'base64')},
    video:{name:'aurora.webm',mimeType:'video/webm',buffer:Buffer.from(video,'base64')}
  };
}
async function publication(kind:'text'|'image'|'video',file:MediaFile|null,title:string,caption:string,to?:string) {
  await wait('#md-compose');
  await click('[data-md-kind="'+kind+'"]');
  const count=posts.length;
  await field('title').fill(title);
  await field('caption').fill(caption);
  if(to)await field('recipient').fill(to);
  if(file){
    if(kind==='image'){
      await upload('compose','asset',{...file,buffer:Buffer.alloc(384*1024+1)});
      await wait('#md-compose .md-error:not(:empty)');
    }
    await upload('compose','asset',{...file,buffer:Buffer.from('uncoded content')});
    await wait('#md-compose .md-error:not(:empty)');
    assert.match(fixtureValue(await select('#md-compose .md-error').textContent()),/Cannot preview/);
    assert.equal(await select('#md-preview [src]').count(),0);
    const fileLabel='Design &amp; <b>draft</b>.'+(kind==='image'?'png':'webm');
    await upload('compose','asset',{...file,name:fileLabel});
    const label=select('#md-preview small bdi');
    assert.equal(await label.textContent(),fileLabel);
    assert.equal(await label.locator('*').count(),0);
    await upload('compose','asset',file);
    await wait('#md-preview .md-picture');
    await fixtureValue(page).waitForFunction(()=>{
      const el=document.querySelector('#md-preview .md-picture');
      return el?.getAttribute('src')?.startsWith('blob:'+location.origin+'/') &&
        (el instanceof HTMLImageElement ? el.naturalWidth>0 : el instanceof HTMLVideoElement && el.videoWidth>0);
    });
  }
  if(kind==='text') {
    const copy=select('#md-preview [data-md-caption]');
    assert.equal(await copy.textContent(),caption);
    assert.equal(await copy.locator('*').count(),0);
    await click('#md-compose [type=submit]');
    assert.equal(await fixtureValue(page).locator('#modal[open]').count(),0);
    await field('consent').check();
    await field('recipient').fill('OTHbad');
    assert.equal(await field('consent').isChecked(),false);
    await field('consent').check();
    await click('#md-compose [type=submit]');
    await wait('#md-compose .md-error:not(:empty)');
    await field('recipient').fill(fixtureValue(to));
  }
  await field('consent').check();
  await layout(kind+' preview',kind==='image'?'MediaStudio':'');
  await click('#md-compose [type=submit]');
  await wait('#modal[open] [data-do=confirm]');
  assert.ok(fixtureValue((await select('#modal').textContent())).includes(title));
  assert.equal(posts.length,count,'Nothing published before approval');
  await layout(kind+' review');
  await command('confirm');
  await done();
  const {height}=await node.status();
  const block=await node.block(height),tx=block.txs[0];
  assert.equal(block.votes.length,4);
  assert.equal(tx.from,account);
  assert.equal(tx.action.kind,kind);
  assert.equal(tx.action.title,title);
  assert.equal(tx.action.caption,caption);
  assert.equal(tx.action.recipient||'',to||'');
  assert(verifyTx(tx));
  assert(await matchPublication(tx.action));
  const source=file?file.buffer:Buffer.from(caption);
  assert.equal(sha(source),tx.action.digest);
  assert.equal(tx.action.size,source.length);
  const compact=await node.state();
  const item=fixtureValue(fixtureValue(compact.blocks.at(-1)).txs[0]).action;
  assert(!item.data,'The feed must not include publication bytes');
  await wait('.md-item[href="/media/'+tx.id+'"]');
  assert(!publicationReads.includes(tx.id),'No implicit media lookups in the feed');
  await click('.md-item[href="/media/'+tx.id+'"]');
  await wait('#md-detail .md-valid');
  assert.equal(await select('#md-detail h2').textContent(),title);
  if(caption)assert.equal(await select('#md-detail .md-message').textContent(),caption);
  if(file){
    await fixtureValue(page).waitForFunction(()=>{
      const el=document.querySelector('#md-detail .md-picture');
      return el instanceof HTMLImageElement ? el.naturalWidth>0 : el instanceof HTMLVideoElement && el.videoWidth>0;
    });
  }
  await layout(kind+' detail',kind==='image'?'MediaRecord':'');
  const content=await download(()=>click('#md-detail [download]'));
  assert.deepEqual(content.buffer,source);
  publications.push({kind,bytes:source.length,votes:block.votes.length,matched:true,downloadExact:true});
  await click('.md-back');
  return tx.id;
}

async function portable(file:MediaFile|null) {
  const msg=file?'I approve the attached image for this local demonstration.':'I drafted the caption.\nOrethium · 07';
  await mode('sign');
  await select('#md-proof [name=message]').fill(msg);
  await upload('proof','file',file);
  await click('#md-proof [type=submit]');
  await wait('#md-proof-review[open]');
  const review=await select('#md-review-summary').textContent();
  for(const item of [msg,account,fixtureValue(app).url,...(file?[sha(file.buffer)]:[])]) assert(fixtureValue(review).includes(item));
  await click('[data-md-cancel]');
  await select('#md-proof-review').waitFor({state:'hidden'});
  await click('#md-proof [type=submit]');
  await wait('#md-proof-review[open]');
  await layout('proof review',file?'MediaProof':'');
  const saved=await download(()=>click('[data-md-sign]'));
  await wait('#md-signed:not([hidden])');
  const packet=JSON.parse(saved.buffer.toString('utf8'));
  assert.equal(packet.message,msg);
  assert.equal(packet.address,account);
  assert.equal(packet.origin,fixtureValue(app).url);
  assert.equal(packet.network,(await node.status()).network);
  assert.equal(packet.format,'OTH-PROOF-1');
  assert.equal(Buffer.from(packet.signature,'base64').length,38974);
  if(file)assert.deepEqual(packet.file,{digest:sha(file.buffer),size:file.buffer.length});
  else assert.equal(packet.file,null);
  await mode('verify');
  const check=async (data:unknown,asset:MediaFile|null,pass: boolean)=>{
    await upload('verify','proof',{name:saved.name,mimeType:'application/json',buffer:Buffer.from(JSON.stringify(data))});
    await upload('verify','file',asset);
    await click('#md-verify [type=submit]');
    if(!pass) {
      await wait('#md-verify .md-error:not(:empty)');
      assert(!(await select('#md-verified').isVisible()));
    }else{
      await wait('#md-verified .md-valid',60000);
      assert(fixtureValue((await select('#md-verified').textContent())).includes(account));
      assert.equal(await select('#md-verified .md-message').textContent(),msg);
    }
  };
  await check({...packet,origin:'http://127.0.0.1:123'},file,false);
  await check({...packet,network:'0'.repeat(64)},file,false);
  await check({...packet,message:msg+'!'},file,false);
  await check({...packet,format:'OTH-LOGIN-1'},file,false);
  if(file){
    await check(packet,null,false);
    const buffer=Buffer.from(file.buffer);
    buffer[buffer.length-1]^=1;
    await check(packet,{...file,buffer},false);
  }
  await check(packet,file,true);
  await layout('verified proof',file?'VerifiedProof':'');
  if(file){
    await click('#md-verify .md-drop:nth-of-type(2) button');
    assert.equal(await select('#md-verified').isVisible(),false);
    assert.equal(await select('#md-verify [name=file]').inputValue(),'');
  }
  proofs.push({hasFile:!!file,verified:true,originBound:true,networkBound:true,
    changedStatementRejected:true,loginPurposeRejected:true,signatureBytes:38974});
  return {saved,file};
}
try {
  app=await start({dir:dir.path,port:0,hybridValidators:4,password:random()});
  node=new Orethium(app.url);
  const first=await node.status();
  assert.equal(first.validatorSuite,4);
  const genesis=first.tip;
  recipient=generateFastWallet().address;
  browser=await chromium.launch({headless:true,channel:'chrome'});
  page=await browser.newPage({viewport:{width:1440,height:960},acceptDownloads:true,reducedMotion:'reduce'});
  page.setDefaultTimeout(12000);
  page.on('pageerror',e=>errors.push(e.message));
  page.on('request',r=>{
    const url=r.url();
    if(/^https?:/.test(url)&&!url.startsWith(fixtureValue(app).url+'/'))errors.push('External request');
    if(url.includes('/api/publication/'))publicationReads.push(fixtureValue(url.split('/').at(-1)));
    if(r.method()==='POST') {
      posts.push(new URL(url).pathname);
      if(/"secretKey"|"privateKey"|"password"|"proofFile"/.test(r.postData()||''))errors.push('Unexpected private field');
    }
  });
  page.on('response',r=>{if(r.status()>=400)errors.push('HTTP '+r.status()+' '+new URL(r.url()).pathname)});
  await page.goto(app.url+'/wallet');
  await wait('[data-do=create]');
  await command('create');
  const pass=random();
  const form=select('form[data-op=create]');
  await form.locator('[name=password]').fill(pass);
  await form.locator('[name=repeat]').fill(pass);
  await form.locator('button:not([type=button])').first().click();
  await wait('[data-do=send]',60000);
  account=fixtureAddress(await select('.balancecard [title]').getAttribute('title'));
  assert(validAddress(account));
  await command('claimFaucet');
  await done();
  await visit('/media');
  const {image,video}=await fixtures();
  const before=(await node.status()).tip,requests=posts.length;
  await portable(null);
  const verified=await portable(image);
  assert.equal((await node.status()).tip,before);
  assert.equal(posts.length,requests,'Portable proofs must not reach the server');
  await mode('post');
  const firstPost=await publication('text',null,'A note for the community','A public note · 07\nKeep <strong>markup</strong> as text.',recipient);
  const imageID=await publication('image',image,'Aurora over Orethium','Digital artwork · Local devnet preview');
  await publication('video',video,'Light in motion','A short, silent test clip.');
  assert.equal(await page.locator('.md-item').count(),3);
  await select('#md-filter').fill(recipient);
  assert.equal(await page.locator('.md-item').count(),1);
  assert.equal(await select('.md-item').getAttribute('href'),'/media/'+firstPost);
  await select('#md-filter').fill(recipient.toLowerCase());
  assert.equal(await page.locator('.md-item').count(),0);
  await click('#md-mine');
  assert.equal(await page.locator('.md-item').count(),3);
  // A changed response must never become a preview or a download.
  await page.route('**/api/publication/'+imageID,async route=>{
    const response=await route.fetch(),json=await response.json();
    const a=json.publication.tx.action;
    a.data=a.data.slice(0,72)+(a.data[72]==='A'?'B':'A')+a.data.slice(73);
    await route.fulfill({response,json});
  });
  await click('.md-item[href="/media/'+imageID+'"]');
  await wait('#md-detail .md-error');
  assert.equal(await page.locator('#md-detail :is(img,video,[download])').count(),0);
  await page.goto(app.url+'/media');
  await wait('#md-compose');
  await mode('verify');
  await upload('verify','proof',{...verified.saved,mimeType:'application/json'});
  await upload('verify','file',verified.file);
  await click('#md-verify [type=submit]');
  await wait('#md-verified .md-valid',60000);
  const snapshot=await node.request('snapshot');
  const replay=verifySnapshot(snapshot,genesis);
  assert.equal(replay.transactions,4);
  assert.equal(replay.votes,16);
  assert.deepEqual(errors,[]);
  const summary={version:first.version,browser:'Chromium',suite:4,validators:4,physicalHosts:1,
    widths,layouts,publications,proofs,proofsStayedLocal:true,proofVerifiedWhileLocked:true,
    changedAttachmentRejected:true,missingAttachmentRejected:true,reviewCanCancel:true,
    consentRequired:true,recipientChecks:true,compactFeed:true,accountFilter:true,corruptMediaWithheld:true,
    replay:{transactions:replay.transactions,votes:replay.votes},errors};
  const json=JSON.stringify(summary,null,2)+'\n';
  if(process.argv.includes('--save'))writeFileSync(new URL('../evidence/media-ui.json',import.meta.url),json);
  console.log(json);
}catch(error){
  if(page&&!page.isClosed())console.error({errors,route:new URL(page.url()).pathname,
    alerts:await page.locator('.md-error:visible,.dialogerror:visible,#toast.show').allTextContents()});
  throw error;
}finally{
  await browser?.close();
  await app?.close();
  dir.remove();
}
