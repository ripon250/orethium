import {fixtureValue} from './fixture.mjs';
// Exercise browser wallets against disposable validators. Keep encrypted
// downloads in memory and emit only aggregate, reproducible public results.
import {start} from '../server.mjs';
import {verifySnapshot} from '../services/snapshot.mjs';
import {authenticatedSigner, generateEnvelopeWallet, verifyTx} from '../ledger/index.mjs';
import {Orethium,validAddress} from '../sdk/index.mjs';
import {chromium} from 'playwright-core';
import {join,resolve} from 'node:path';
import {tmpdir} from 'node:os';
import {mkdtempDisposableSync} from 'node:fs';
import {randomBytes} from 'node:crypto';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import assert from 'node:assert/strict';

const dir=mkdtempDisposableSync(join(tmpdir(),'oth-wallet-'));
const rand=()=>randomBytes(24).toString('hex');
const widths=[1440,390],errors: string[]=[],post: string[]=[];
/** @type {Awaited<ReturnType<typeof start>> | undefined} */
let app:Awaited<ReturnType<typeof start>> | undefined;
/** @type {import('playwright-core').Page | undefined} */
let page:import('playwright-core').Page | undefined;
function activePage(){if (!page) throw Error('Wallet page is closed');return page;}
let browser:import('playwright-core').Browser|undefined,layouts=0;
const L=(q: string)=>activePage().locator(q).first();
const wait=(q: string)=>L(q).waitFor();
const act=(id: string)=>L('[data-do="'+id+'"]').click();

async function freshWalletPage() {
  // Each restore starts in its own fresh storage partition.
  await page?.close();
  page=await fixtureValue(browser).newPage({viewport:{width:1440,height:900},reducedMotion:'reduce',acceptDownloads:true});
  activePage().setDefaultTimeout(12000);
  activePage().on('pageerror',e=>errors.push(e.message));
  activePage().on('request',r=>{
    if(/^https?:/.test(r.url())&&!r.url().startsWith(fixtureValue(app).url+'/'))errors.push('Unexpected external request');
    if(r.method()==='POST')post.push(r.postData()??'');
  });
  activePage().on('response',r=>{if(r.status()>=400)errors.push('HTTP '+r.status())});
  await activePage().goto(fixtureValue(app).url+'/wallet');
  await wait('[data-do=create]');
  assert.equal(await activePage().locator('form[data-op=unlock]').count(),0);
}
async function fill(op:string,values:Record<string,string|{name:string,mimeType:string,buffer:Buffer}>) {
  const f=L('form[data-op="'+op+'"]');
  for(const [k,v] of Object.entries(values)) {
    const el=f.locator('[name="'+k+'"]');
    if(k==='file')await el.setInputFiles(v);
    else if(typeof v!=='string')throw Error('Expected a text field');
    else if(k==='algorithm')await el.selectOption(v);
    else await el.fill(v);
  }
  await f.locator('button:not([type=button])').first().click();
}
async function checkWidths(name: string) {
  for(const width of widths) {
    await activePage().setViewportSize({width,height:width===390?844:900});
    await activePage().evaluate(()=>document.fonts.ready);
    const over=await activePage().evaluate(()=>Array.from(document.querySelectorAll(
      'body, .panel, .balancecard, .top, dialog[open], dialog[open] form, .actions, .chainproof, .ag-intro, .ag-hero'
    )).filter(x=>x.clientWidth>0&&x.scrollWidth>x.clientWidth+3)
      .map(x=>[x.className,x.clientWidth,x.scrollWidth]));
    assert.deepEqual(over,[],name+' at '+width+' px '+JSON.stringify(over));
    layouts++;
  }
  await activePage().setViewportSize({width:1440,height:900});
}
async function snap(name: string) {
  if(!process.env.OTH_QA_OUT)return;
  await activePage().evaluate(()=>{window.scrollTo({top:0,behavior:'instant'});return document.fonts.ready});
  await activePage().locator('#toast.show').waitFor({state:'hidden'});
  await activePage().screenshot({path:join(process.env.OTH_QA_OUT,name+'.png'),fullPage:name==='HybridAccount'});
}
async function done() {
  await L('dialog[open] .done').waitFor({timeout:90000});
  assert.match(fixtureValue(await L('dialog[open]').textContent()),/4\s*\/\s*4/);
  await act('close');
}
async function walletAddress() {
  await L('dialog[open]').waitFor({state:'hidden',timeout:60000});
  await wait('[data-do=send]');
  const address=fixtureValue(await L('.balancecard [title]').getAttribute('title'));
  assert(validAddress(address));
  return address;
}
async function checkCommittee(block:import('../sdk/index.mjs').Block) {
  await L('a[href="/security"]:visible').click();
  await wait('[data-do=verifyTip]');
  assert.match(fixtureValue(await L('.chainproof').textContent()),/Two signatures per vote/i);
  assert.match(fixtureValue(await L('.chainproof').textContent()),/192f/i);
  await checkWidths('committee');
  await snap('Committee');
  // Include both key families and the action below the fold in the preview.
  // checkWidths separately exercises the 390 × 844 mobile viewport.
  await activePage().setViewportSize({width:390,height:1130});
  await snap('CommitteeMobile');
  await activePage().setViewportSize({width:1440,height:900});
  await act('verifyTip');
  await wait('dialog[open] .done');
  const popup=fixtureValue(await L('dialog[open]').textContent());
  assert.match(popup,/Certificate checked/i);
  assert.equal(await L('dialog[open] .done b').textContent(),'8 valid signatures');
  assert.match(popup,/4\s*\/\s*4/);
  assert.match(popup,/Hybrid.*2\s+of\s+2/);
  assert(popup.includes('#'+block.height));
  assert.equal(await L('dialog[open] .pair [title]').getAttribute('title'),block.hash);
  await checkWidths('certificate');
  await snap('Certificate');
  await act('close');
  return {height:block.height,votes:block.votes.length,validSignatures:8,hashMatches:true};
}
const profiles={
  1:['ML-DSA-65',1953,3310],
  2:['SLH-DSA-SHA2-128s',33,7857],
  3:['ML-DSA-65 + SLH-DSA-SHA2-128s',1985,11166],
  4:['ML-DSA-65 + SLH-DSA-SHA2-192f',2001,38974],
} as const;
async function runCommittee(validatorTag:3|4,tags:(keyof typeof profiles)[]) {
  let certificate;
  const suites=[];
  const options={dir:join(dir.path,'committee-'+validatorTag),port:0,password:rand(),
    hybridValidators:validatorTag===3?true:validatorTag};
  app=await start(options);
  const rpc=new Orethium(fixtureValue(app).url);
  const genesis=(await rpc.block(0)).hash;
  const recipient=generateEnvelopeWallet(validatorTag).address;
  for(const tag of tags) {
    const [algorithm,keyBytes,signatureBytes]=profiles[tag];
    await freshWalletPage();
    await act('create');
    assert.equal(await L('select[name=algorithm]').inputValue(),String(validatorTag));
    assert.deepEqual(await L('select[name=algorithm]').evaluate(e=>e instanceof HTMLSelectElement ? Array.from(e.options,o=>Number(o.value)) : null),tags);
    if(tag!==validatorTag)await L('select[name=algorithm]').selectOption(String(tag));
    await checkWidths('algorithm selection');
    if(tag===4)await snap('Hybrid');
    const password=rand();
    await fill('create',{password,repeat:password});
    const address=await walletAddress();
    await act('claimFaucet');
    await done();
    assert.equal((await rpc.account(address)).balance,1_000_000_000);
    const downloading=activePage().waitForEvent('download');
    await act('backup');
    const stream=await (await downloading).createReadStream(),chunks=[];
    for await(const part of stream)chunks.push(part);
    const buffer=Buffer.concat(chunks),backup=JSON.parse(buffer.toString("utf8"));
    assert.deepEqual(Object.keys(backup).sort(),['address','data','format','iv','salt']);
    assert.equal(backup.format,'OTH-LOCAL-2-'+tag);
    assert.equal(backup.address,address);
    assert(!buffer.includes(password));
    await freshWalletPage();
    await act('restore');
    const file={name:'budget.wallet.json',mimeType:'application/json',buffer};
    await fill('restore',{file,password:rand()});
    await wait('dialog .dialogerror:not(:empty)');
    assert.match(fixtureValue(await L('dialog .dialogerror').textContent()),/wrong password/i);
    assert.equal(await activePage().locator('[data-do=send]').count(),0);
    await fill('restore',{file,password});
    assert.equal(await walletAddress(),address);
    await act('send');
    await fill('transfer',{to:recipient,amount:'4.230001',memo:'Wallet test '+tag});
    await wait('dialog[open] [data-do=confirm]');
    assert.match(fixtureValue(await L('dialog[open]').textContent()),/4\.230001/);
    await checkWidths('review');
    const requests: string[]=[];
    const observe=(r:import('playwright-core').Request)=>requests.push(new URL(r.url()).pathname);
    activePage().on('request',observe);
    await act('confirm');
    await done();
    activePage().off('request',observe);
    const simulate=requests.indexOf('/api/simulate');
    for(const path of ['/api/committee','/api/block/'+(suites.length*2+1)])
      assert(requests.indexOf(path)>=0&&requests.indexOf(path)<simulate,'Certificate fetch before simulation');
    await checkWidths('funded wallet');
    if(tag===4)await snap('HybridAccount');
    if(tag===2) {
      await L('a[href="/security/safe"]').click();
      await wait('#safeDesk .safelocked');
      assert.equal(await activePage().locator('#safeKeyForm').count(),0);
      await checkWidths('SLH-only wallet cannot use savings');
    }
    const st=await rpc.state();
    const block=await rpc.block(st.height);
    assert.equal(block.votes.length,4);
    assert.equal(block.txs.length,1);
    const tx=block.txs[0],keys=Buffer.from(tx.publicKey,'base64'),sig=Buffer.from(tx.signature,'base64');
    assert.equal(tx.from,address);
    assert.equal(tx.action.to,recipient);
    assert.equal(tx.action.amount,4_230_001);
    assert.equal(tx.nonce,1);
    assert.equal(authenticatedSigner(tx),address);
    assert.equal(keys[0],tag);
    assert.equal(sig[0],tag);
    assert.equal(keys.length,keyBytes);
    assert.equal(sig.length,signatureBytes);
    assert.equal(fixtureValue(st.accounts[address]).balance,995_769_999);
    assert.equal(fixtureValue(st.accounts[recipient]).balance,4_230_001*(suites.length+1));
    if(tag>=3)assert.equal(fixtureValue(st.accounts[address]).requireHybrid,true);
    if(tag===4) {
      assert.equal(fixtureValue(st.accounts[address]).requireFast,true);
      certificate=await checkCommittee(block);
    }
    for(const i of tag>=3?[1,3310]:[1]) {
      const altered=Buffer.from(sig);
      altered[i]^=1;
      assert(!verifyTx({...tx,signature:altered.toString('base64')}));
    }
    const storage=await activePage().evaluate(()=>JSON.stringify([localStorage,sessionStorage]));
    assert(!storage.includes(password));
    assert(post.every(body=>!body.includes(password)&&!body.includes(backup.data)));
    assert.equal(post.filter(body=>body.includes(tx.id)).length,2);
    suites.push({tag,algorithm,keyBytes,signatureBytes,encryptedBackupRestored:true,
      wrongPasswordRejected:true,amountMicroOTH:tx.action.amount,verified:true,votes:block.votes.length,
      modifiedComponentsRejected:tag>=3?2:1});
  }
  const snapshot=await rpc.request('snapshot');
  for(const key of snapshot.keys) {
    const raw=Buffer.from(key,'base64');
    assert.equal(raw.length,profiles[validatorTag][1]);
    assert.equal(raw[0],validatorTag);
  }
  for(const block of snapshot.blocks.slice(1))for(const {signature} of block.votes) {
    const raw=Buffer.from(signature,'base64');
    assert.equal(raw.length,profiles[validatorTag][2]);
    assert.equal(raw[0],validatorTag);
  }
  const proof=verifySnapshot(snapshot,genesis);
  assert.equal(proof.transactions,tags.length*2);
  assert.equal(proof.votes,tags.length*8);
  await activePage().close();page=undefined;
  await app.close();app=undefined;
  app=await start(options);
  const replay=await new Orethium(fixtureValue(app).url).request('snapshot');
  assert.deepEqual(replay.state,snapshot.state);
  assert.equal(replay.tip,snapshot.tip);
  if(process.env.OTH_QA_RUST) {
    const {stdout}=await promisify(execFile)(resolve(process.env.OTH_QA_RUST),['verify',genesis],
      {env:{...process.env,OTH_PORT:new URL(fixtureValue(app).url).port},windowsHide:true});
    assert.match(stdout,/PINNED GENESIS/);
    assert(stdout.includes(replay.tip));
    assert.match(stdout,new RegExp('TX SIGS\\s+'+proof.transactions+'\\b'));
    assert.match(stdout,new RegExp('VOTES\\s+'+proof.votes+'\\b'));
  }
  await app.close();app=undefined;
  return {defaultTag:validatorTag,suites,validators:4,validatorTag,certificate,preflightCommitteeChecks:suites.length,
    height:proof.height,transactions:proof.transactions,votes:proof.votes,restartMatches:true,
    noPasswordsOrEncryptedBackupsInRequests:true,rustPinnedHistoryVerified:!!process.env.OTH_QA_RUST};
}
async function finish(){await browser?.close();await app?.close()}
async function logFailure(){if(page&&!activePage().isClosed())console.error(await activePage().locator('#toast,dialog .dialogerror').allTextContents())}
try {
  browser=await chromium.launch({headless:true,channel:'chrome'});
  const fast=await runCommittee(4,[4,3]);
  const compatibility=await runCommittee(3,[3,1,2]);
  assert.deepEqual(errors,[]);
  console.log(JSON.stringify({verified:true,browser:'Chrome',widths,layouts,...fast,
    compatibility:{...compatibility,slhOnlySavingsGuard:true},errors},null,2));
} catch(e) {
  await logFailure();
  throw e;
} finally {
  await finish();
  dir.remove();
}
