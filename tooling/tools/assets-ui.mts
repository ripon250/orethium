import {fixtureAddress, fixtureValue} from './fixture.mjs';
// End-to-end check with two freshly encrypted browser wallets and a dedicated
// four-validator test installation. No connection to the running preview.
import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {mkdtempDisposableSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {chromium} from 'playwright-core';
import {start} from '../server.mjs';
import {Orethium} from '../sdk/index.mjs';
import {verifySnapshot} from '../services/snapshot.mjs';
import {generateFastWallet,keyVersion,UNIT} from '../ledger/index.mjs';

const args = process.argv.slice(2);
assert.ok(!args.length || (args.length === 1 && args[0] === '--save'),'Expected [--save]');
const temp = mkdtempDisposableSync(join(process.env.OTH_TEST_TMP || tmpdir(),'oth-assets-'));
const settings = {port:0,dir:temp.path,hybridValidators:4,password:randomBytes(32).toString('hex')};
const password = randomBytes(24).toString('hex');
const checks = [], errors: string[] = [];
let app:Awaited<ReturnType<typeof start>>|undefined,browser,p: import('playwright-core').Page|undefined;
try {
  app = await start(settings);
  const rpc = new Orethium(app.url);
  const snapshot = () => rpc.request('snapshot');
  const first = await snapshot();
  assert.equal(first.state.height,0);
  assert.ok(first.keys.length === 4 && first.keys.every(key => keyVersion(key) === 4));
  browser = await chromium.launch({headless:true,channel:'chrome'});
  p = await browser.newPage({viewport:{width:1440,height:960},reducedMotion:'reduce'});
  p.setDefaultTimeout(15_000);
  p.on('pageerror',err=>errors.push(err.message));
  p.on('request',r=>{
    if (/^https?:/.test(r.url()) && !r.url().startsWith(fixtureValue(app).url+'/')) errors.push('External request');
  });
  const el = (selector: string) => fixtureValue(p).locator(selector).first();
  const click = (selector: string) => el(selector).click();
  const act = (key: string) => click('[data-do="'+key+'"]');
  const choose = (type: string) => click('[data-asset-mode="'+type+'"]');
  const visit = async (path: string) => {
    await fixtureValue(p).evaluate((path: string)=>{
      history.pushState({},'',path);
      window.dispatchEvent(new PopStateEvent('popstate'));
    },path);
    await el('h1').waitFor();
  };
  const fill = async (selector: string,values: Record<string,string>) => {
    const form = el(selector);
    for (const [key,value] of Object.entries(values)) {
      const field = form.locator('[name="'+key+'"]');
      if (await field.evaluate(node=>node.tagName === 'SELECT')) await field.selectOption(value);
      else await field.fill(value);
    }
    await form.locator('button:not([type=button])').first().click();
  };
  const submit = (type: string,d:Record<string,string>) => fill('[data-asset-form="'+type+'"]',d);
  const confirm = async () => {
    await act('confirm');
    await el('dialog .done').waitFor();
    await act('close');
  };
  const create = async () => {
    await visit('/wallet');
    await act('create');
    await fill('form[data-op=create]',{algorithm:'4',password,repeat:password});
    await fixtureValue(p).locator('dialog[open]').waitFor({state:'hidden'});
    await el('[data-do=send]').waitFor();
    return fixtureAddress(await el('.balancecard [title]').getAttribute('title'));
  };
  const switchWallet = async (address: string) => {
    await visit('/wallet');
    await el('[name=wallet]').selectOption(address);
    await fill('form[data-op=unlock]',{password});
    await el('[data-do=send]').waitFor();
    await visit('/tokens/controls?asset=LUME');
  };
  const capture = async (name: string) => {
    if (!process.env.OTH_QA_OUT) return;
    await fixtureValue(p).locator('#toast.show').waitFor({state:'detached'});
    await fixtureValue(p).evaluate(()=>{window.scrollTo({top:0,behavior:'instant'}); return document.fonts.ready;});
    await fixtureValue(p).waitForTimeout(360);
    await fixtureValue(p).screenshot({path:join(process.env.OTH_QA_OUT,'AssetControls-'+name+'.png'),fullPage:true});
  };
  const state = () => rpc.request('state');
  const token = async () => (await state()).tokens.LUME;
  await p.goto(app.url+'/tokens/controls');
  await el('.ac-start').waitFor();
  await capture('empty');
  const owner = await create(), spender = await create(), recipient = generateFastWallet().address;
  assert.notEqual(owner,spender);
  await switchWallet(owner);
  await click('.ac-start a[href="/tokens"]');
  await fill('form[data-op=createToken]',{symbol:'LUME',name:'Lume',supply:'1000'});
  await confirm();
  await click('.tabs a[href="/tokens/controls"]');
  await submit('approveToken',{spender:owner,amount:'75'});
  assert.match(fixtureValue(await el('#toast').textContent()),/different wallet/i);
  await submit('approveToken',{spender,amount:'75'});
  await confirm();
  const grant = async () => {
    const allowances=fixtureValue(fixtureValue(await token()).allowances);
    return fixtureValue(fixtureValue(allowances[owner])[spender]);
  };
  assert.equal((await grant()).remaining,75*UNIT);
  await click('[data-asset-op=edit]');
  await submit('approveToken',{amount:'80'});
  await confirm();
  assert.equal((await grant()).revision,2);
  checks.push('Owner review, self-approval refusal and revision-checked replacement');
  await switchWallet(spender);
  await click('[data-asset-op=spend]');
  await submit('transferFromToken',{to:recipient,amount:'81'});
  assert.match(fixtureValue(await el('#toast').textContent()),/allowance/i);
  await submit('transferFromToken',{amount:'21.5'});
  await confirm();
  assert.equal((await grant()).remaining,58_500_000);
  assert.equal(fixtureValue((await token())).balances[recipient],21_500_000);
  assert.equal(fixtureValue((await token())).balances[owner],978_500_000);
  assert.equal((await grant()).revision,3);
  checks.push('Separate approved wallet, cap refusal and delegated transfer to third address');
  await switchWallet(owner);
  await click('[data-asset-op=revoke]');
  await confirm();
  assert.equal((await grant()).revoked,true);
  assert.equal((await grant()).remaining,0);
  assert.equal((await grant()).revision,4);
  await switchWallet(spender);
  assert.equal(await p.locator('[data-asset-op=spend]').count(),0);
  await switchWallet(owner);
  checks.push('Revocation clears the outgoing cap and removes the spending control');
  await choose('lockToken');
  const at = Date.now()+7500;
  const unlockAt = new Date(at-60_000*new Date(at).getTimezoneOffset()).toISOString().slice(0,19);
  await submit('lockToken',{amount:'500',unlockAt});
  await confirm();
  assert.equal(fixtureValue((await token())).balances[owner],478_500_000);
  assert.equal(await el('[data-release]').isDisabled(),true);
  await choose('burnToken');
  await submit('burnToken',{amount:'500',confirmSymbol:'LUME'});
  assert.match(fixtureValue(await el('#toast').textContent()),/available/i);
  await submit('burnToken',{amount:'25.125',confirmSymbol:'LUM'});
  assert.match(fixtureValue(await el('#toast').textContent()),/exact uppercase/i);
  await submit('burnToken',{confirmSymbol:'LUME'});
  await confirm();
  assert.equal(fixtureValue((await token())).supply,974_875_000);
  assert.equal(fixtureValue((await token())).burned,25_125_000);
  checks.push('Liquid-only burn with exact symbol confirmation and current token supply');
  await capture('desktop');
  let layouts=0;
  const widths=[320,390,600,768,801,1024,1081,1280,1440];
  for (const width of widths) {
    await p.setViewportSize({width,height:920});
    for (const mode of ['approveToken','transferFromToken','lockToken','burnToken']) {
      await choose(mode);
      const overflow:(string|number)[][] = await p.evaluate(()=>[...document.querySelectorAll(
        'body,.tabs,.ac-console,.ac-overview,.ac-counts>div,.ac-editor,.ac-side,.ac-position,.ac-switch>button,.ac-console form,.ac-console .btn'
      )].filter(e=>e.clientWidth>0 && e.scrollWidth>e.clientWidth+2).map(e=>[e.className,e.scrollWidth-e.clientWidth]));
      assert.deepEqual(overflow,[],mode+' at '+width+'px '+JSON.stringify(overflow));
      layouts++;
    }
    if (width===390) await capture('mobile');
  }
  await p.waitForTimeout(Math.max(0,at+250-Date.now()));
  await click('[data-release]');
  await confirm();
  const final = await token();
  assert.deepEqual(fixtureValue(final).locks,{});
  assert.equal(fixtureValue(final).balances[owner],953_375_000);
  assert.equal(fixtureValue(fixtureValue(final).balances[owner])+fixtureValue(fixtureValue(final).balances[recipient]),fixtureValue(final).supply);
  checks.push('Owner-only timed release, exact closing balances and removal of spent lock');
  const last=await snapshot();
  const replay=verifySnapshot(last,first.blocks[0].hash);
  assert.equal(last.state.issued,first.state.issued);
  assert.equal(last.state.supply,first.state.supply);
  const txs=last.blocks.flatMap(b=>b.txs);
  assert.ok(txs.every(tx=>keyVersion(tx.publicKey)===4));
  assert.deepEqual(txs.map(tx=>tx.action.type),[
    'createToken','approveToken','approveToken','transferFromToken','revokeToken','lockToken','burnToken','unlockToken',
  ]);
  await browser.close(); browser = undefined;
  await app.close(); app = undefined;
  app = await start(settings);
  const restored=await new Orethium(app.url).request('snapshot');
  assert.equal(restored.tip,last.tip);
  assert.deepEqual(restored.state,last.state);
  checks.push('Suite 04 wallet transactions, four local validators, pinned replay and restart');
  assert.deepEqual(errors,[]);
  const report={capturedAt:new Date().toISOString(),verified:true,scope:'Disposable loopback node and desktop Chrome. Mobile widths are emulated.',
    validatorSuite:4,walletSuite:4,checks,widths,layouts,errors,replay,token:{
      symbol:fixtureValue(final).symbol,initial:fixtureValue(final).initialSupply,burned:fixtureValue(final).burned,supply:fixtureValue(final).supply,
      owner:fixtureValue(final).balances[owner],recipient:fixtureValue(final).balances[recipient],unitsPerToken:UNIT,
    },nativeIssuanceUnchanged:true};
  const output=JSON.stringify(report,null,2)+'\n';
  if (args.length) writeFileSync(new URL('../evidence/assets.json',import.meta.url),output);
  process.stdout.write(output);
} catch(error) {
  console.error(errors);
  if (p && !p.isClosed()) console.error(await p.locator('#toast,dialog .dialogerror').allTextContents());
  throw error;
} finally {
  await browser?.close();
  await app?.close();
  temp.remove();
}
