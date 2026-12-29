import {fixtureValue} from './fixture.mjs';
import { miningChallenge, validProof } from '../ledger/mining.mjs';
import qrReader from 'jsqr';
const jsQR = 'default' in qrReader ? qrReader.default : qrReader;
import { PNG } from 'pngjs';
import { start } from '../server.mjs';
import { validAddress, Orethium, generateFastWallet as generateWallet } from '../sdk/index.mjs';
import { verifySnapshot } from '../services/snapshot.mjs';
import { chromium } from 'playwright-core';
import { mkdtempDisposableSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import assert from 'node:assert/strict';
// Create seven available reward slots on a throwaway chain. Only the four
// disposable validators see the earlier clock while certifying block 1.
// The real system clock, node source and live ledger are untouched.
const dir=mkdtempDisposableSync(join(tmpdir(),'field-ui-'));
const options={dir:dir.path,port:0,hybridValidators:4,password:randomBytes(24).toString('hex')};
const original=process.env.NODE_OPTIONS;
let seed;
try {
  const testClock='const real=Date.now; Date.now=()=>real()-3640000;';
  process.env.NODE_OPTIONS='--import=data:text/javascript;base64,'+Buffer.from(testClock).toString('base64');
  seed=await start(options);
  await new Orethium(seed.url).request('checkpoint',{});
} finally {
  if(original===undefined)delete process.env.NODE_OPTIONS;
  else process.env.NODE_OPTIONS=original;
  await seed?.close();
}
const app=await start(options);
let browser;
try {
  const rpc = new Orethium(app.url),
    errors: string[] = [];
  browser = await chromium.launch({ channel: 'chrome', headless: true });
  const p = await browser.newPage({ viewport: { width: 1366, height: 850 }, reducedMotion: 'reduce' });
  p.on('pageerror', (e) => errors.push(e.message));
  p.setDefaultTimeout(9500);
  const visible = async (sel: string) => p.locator(sel).first().waitFor();
  const act = async (op: string) => p.locator(`[data-do="${op}"]`).first().click();
  const visit = async (route: string) => {
    await p.evaluate((link) => {
      history.pushState({}, '', link);
      window.dispatchEvent(new PopStateEvent('popstate'));
    }, route);
    await visible('h1');
  };
  const fill = async (op: string, values:Record<string,string> = {}) => {
    const f = p.locator(`form[data-op="${op}"]`).first();
    for (const [name, v] of Object.entries(values)) {
      const input = f.locator(`[name="${name}"]`);
      if (await input.evaluate((el) => el.tagName === 'SELECT')) await input.selectOption(v);
      else await input.fill(v);
    }
    await f.locator('button').first().click();
  };
  const done = async () => {
    await visible('dialog[open] .done');
    await act('close');
  };
  const confirm = async () => {
    await act('confirm');
    await done();
  };
  const send = async (op: string, d:Record<string,string>) => {
    await fill(op, d);
    await confirm();
  };
  const password = randomBytes(16).toString('hex');
  async function create() {
    await visit('/wallet');
    await act('create');
    await fill('create', { password, repeat: password });
    await p.locator('dialog[open]').waitFor({ state: 'hidden' });
    await visible('[data-do=send]');
    const address = fixtureValue(await p.locator('.balancecard [title]').getAttribute('title'));

    assert(validAddress(address),'Expected a valid mixed-case OTH address');
    return address;
  }
  const results:Record<string,unknown> & {errors:string[],scope:string} = {
    cpu: null,
    gpu: null,
    errors,
    scope:
      'Disposable localhost wallet only. Explicitly started continuous mining with a historical first test block via headless Chrome. No public funds.',
  };
  try {
    await p.goto(app.url);
    await visible('.meshcard');
    const a = await create(),
      second = generateWallet().address;
    await visit('/mining');
    assert.equal((await rpc.account(a)).balance, 0);
    const { emission } = await rpc.status();
    assert.equal(emission.premine, 200_000_000_000_000);
    assert.equal(emission.issued, emission.premine);
    assert.equal(emission.mineable, 800_000_000_000_000);
    assert.equal(emission.reward, 3_802_570_652);
    assert.equal(await p.locator('#reward-chart rect').count(), 25);
    const slider = p.locator('#mining-year');
    await slider.press('End');
    assert.equal(await p.locator('#era-reward').textContent(), '0.000227');
    assert.equal(await p.locator('#era-cumulative').textContent(), '800,000,000 OTH');
    assert.ok(await p.locator('#era-next').isDisabled());
    await p.locator('#era-previous').click();
    assert.equal(await slider.inputValue(), '24');
    await p.locator('[data-era="2"]').click();
    assert.equal(await slider.inputValue(), '2');
    assert.equal(await p.locator('#era-reward').textContent(), '1,901.285326');
    await p.locator('#era-current').click();
    assert.equal(await slider.inputValue(), '1');
    const download = p.waitForEvent('download');
    await p.locator('#schedule-export').click();
    const exported = JSON.parse(readFileSync(await (await download).path(), 'utf8'));
    assert.equal(exported.eras.length, 25);
    assert.equal(exported.eras.reduce((n: number, e:{budget:number}) => n + e.budget, 0), emission.mineable);
    assert.equal(exported.premine, emission.premine);
    results.schedule = { eras: exported.eras.length, checkedEras: [1,2,24,25], export: true };
    const label = () => p.locator('#rig-label').innerText();
    await p.evaluate(() => {
      document.getElementById('minestart')!.click();
      document.getElementById('minestop')!.click();
    });
    assert.match(await label(), /stopped/i);
    for (const mode of ['cpu','gpu']) {
      await p.locator('[data-miner='+mode+']').click();
      const before=await rpc.account(a),net=await rpc.status();
      await p.locator('#minestart').click();
      await p.waitForFunction(()=>+document.getElementById('mine-count')!.textContent>=2 ||
        document.querySelector('.minewrap')!.getAttribute('data-active')==='false',null,{timeout:90000});
      assert.equal(await p.locator('#mine-count').innerText(),'2',await p.locator('#minehint').innerText());
      await p.locator('#minestop').click();
      assert.equal(await p.locator('dialog[open]').count(),0);
      const after=await rpc.account(a);
      assert.equal(after.nonce,before.nonce+2);
      assert.equal(after.balance,before.balance+2*emission.reward);
      for(let i=1;i<=2;i++){
        const block=await rpc.block(net.height+i);
        const [tx]=block.txs;
        assert.equal(tx.action.type,'mine');
        assert.equal(tx.from,a);
        assert.ok(validProof(miningChallenge(net.network,a,before.nonce+i,net.epoch),tx.action.solution));
        assert.ok(block.votes.length>=3);
      }
      results[mode]={continuousClaims:2,proofVerified:true,rewardAtomic:emission.reward,autoCredit:true};
    }
    await p.locator('[data-miner=phone]').click();
    await p.locator('#workqr[src]').waitFor();
    const img = PNG.sync.read(
      Buffer.from(fixtureValue((await p.locator('#workqr').getAttribute('src'))).split(',')[1], 'base64'),
    );
    const work = JSON.parse(fixtureValue(jsQR(new Uint8ClampedArray(img.data), img.width, img.height)).data);
    assert.deepEqual(work, {
      format: 'OTH-WORK-1',
      network: (await rpc.status()).network,
      from: a,
      nonce: 5,
      epoch: 0,
    });
    results.jobQr = 'Decoded and matched account, network, nonce and epoch';
    const hash = miningChallenge(work.network, work.from, work.nonce, work.epoch);
    let bad = 0;
    while (validProof(hash, bad)) bad++;
    await p.locator('#solution').fill(String(bad));
    await p.locator('#mineclaim').click();
    await p.waitForFunction(() => /invalid proof/i.test(document.querySelector('#toast')!.textContent));
    assert.equal((await rpc.account(a)).nonce, 4);
    results.badReturnRejected = true;
    const phone = await browser.newPage({
      viewport: { width: 390, height: 844 },
      isMobile: true,
      hasTouch: true,
    });
    await phone.goto(new URL('../miners/phone.html', import.meta.url).href);
    await phone
      .locator('#file')
      .setInputFiles({ name: 'work.png', mimeType: 'image/png', buffer: PNG.sync.write(img) });
    await phone.locator('#review').waitFor({ timeout: 8000 });
    assert.equal(await phone.locator('#recipient').textContent(), a);
    await phone.locator('#start').click();
    await phone.locator('#result').waitFor({ timeout: 58000 });
    const proof = await phone.locator('#proof').innerText();
    assert.ok(validProof(hash, Number(proof)));
    await phone.close();
    await p.locator('#solution').fill(proof);
    await p.locator('#mineclaim').click();
    await visible('dialog[open]');
    await confirm();
    assert.equal((await rpc.account(a)).mined, 5 * emission.reward);
    const claimed = (await rpc.status()).emission;
    assert.equal(claimed.mined, 5 * emission.reward);
    assert.equal(claimed.issued, emission.premine + claimed.mined);
    assert.equal(claimed.remaining + claimed.mined, emission.mineable);
    results.phone = {
      client: 'Standalone HTML in a 390px Chromium viewport',
      qrImageImported: true,
      verified: true,
      rewardAtomic: emission.reward,
      physicalDevice: false,
    };
    await visit('/mining');
    await p.locator('[data-miner=phone]').click();
    await p.locator('#minestart').click();
    await p.getByText('Save pairing file').waitFor();
    await p.locator('#workqr[src]').waitFor();
    const paired=await browser.newPage({viewport:{width:390,height:844}});
    await paired.goto(new URL('../miners/phone.html',import.meta.url).href);
    const pairing=Buffer.from(fixtureValue((await p.locator('#workqr').getAttribute('src'))).split(',')[1],'base64');
    await paired.locator('#file').setInputFiles({name:'pair.png',mimeType:'image/png',buffer:pairing});
    await paired.locator('#review').waitFor({timeout:8000});
    assert.equal(await paired.locator('#recipient').textContent(),a);
    await paired.locator('#start').click();
    try{
      await paired.waitForFunction(()=>document.getElementById('claims')!.textContent==='2'||
        document.getElementById('start')!.matches(':enabled'),null,{timeout:110000});
      assert.equal(await paired.locator('#claims').innerText(),'2');
      await p.waitForFunction(()=>/waiting/i.test(document.getElementById('rig-label')!.textContent));
      assert.equal(await p.locator('.minewrap').getAttribute('data-active'),'true');
      assert.equal((await rpc.account(a)).mined,emission.unlocked);
      assert.equal((await rpc.status()).emission.canMine,false);
      await paired.locator('#stop').click();
      await p.locator('#minestop').click();
      results.paired={automaticClaims:2,waiting:true,hybrid:true,minerStopped:true};
    }catch(e){
      console.error(await paired.locator('#state,#message').allTextContents());
      throw e;
    }finally{await paired.close()}
    await visit('/wallet');
    await act('send');
    await send('transfer', { to: second, amount: '0.125' });
    assert.equal((await rpc.account(second)).balance, 125000);
    results.spentFromMinedAtomic = 125000;
    await visit('/community');
    const signup = p.locator('#community-form');
    await signup.locator('[name="alias"]').fill('Test reviewer');
    await signup.locator('[name="focus"]').selectOption('wallet');
    await signup.locator('[type=submit]').first().click();
    await p.waitForFunction(() =>
      document.querySelector('#community-list')!.textContent.includes('Test reviewer'),
    );
    assert.equal((await rpc.request('community')).revision, 1);
    results.communityIntake = true;
    await visit('/operations/speed');
    await p.locator('[data-measure="0"]').click();
    assert.match(await p.locator('#measurement').innerText(), /295\.96/);
    await p.locator('[data-measure="1"]').click();
    await visit('/operations');
    const prior = await rpc.status();
    await p.locator('#drill').click();
    await p.locator('#testnow').click();
    await p.waitForFunction(
      () => /test passed/i.test(document.getElementById('drillnote')!.innerText),
      null,
      { timeout: 80000 },
    );
    const test = await rpc.request('drill');
    assert(test.last?.passed);
    assert.equal(test.last.report.verified.certificateReplay, true);
    assert.equal((await rpc.status()).tip, prior.tip);
    results.drillIsolation = true;
    let screens = 0;
    for (const width of [320, 390, 768, 1024, 1440]) {
      await p.setViewportSize({ width, height: 840 });
      for (const path of [
        '/',
        '/mining',
        '/operations',
        '/operations/speed',
        '/operations/release',
        '/community',
        '/network',
        '/wallet',
        '/lab',
        '/roadmap',
      ]) {
        await visit(path);
        if (path === '/mining') {
          await p.locator('[data-miner=phone]').click();
          await p.locator('#mining-year').press('End');
          assert.equal(await p.locator('#era-reward').textContent(), '0.000227');
          assert.deepEqual(await p.evaluate(() =>
            [...document.querySelectorAll('.emissions,.emission-grid,.era-preview,.emission-chart,.rigpanel')]
              .filter(el => el.scrollWidth > el.clientWidth + 1).map(el => el.className)
          ), [], 'Mining panel overflow at ' + width);
        }
        if (path === '/community') await p.locator('#community-form [name=alias]').waitFor();
        const gap = await p.evaluate(async () => {
          await document.fonts.ready;
          return document.documentElement.scrollWidth - innerWidth;
        });
        assert.ok(gap <= 1, path + ' exceeds ' + width + ' by ' + gap);
        screens++;
      }
    }
    results.responsiveLayouts = screens;
    results.replay = verifySnapshot(await rpc.request('snapshot'), (await rpc.block(0)).hash);
    assert.deepEqual(errors, []);
    console.log(JSON.stringify(results, null, 2));
  } catch (e) {
    console.error(
      p.url(),
      errors,
      (await p.locator('#minehint,#drillnote,dialog .dialogerror,#toast').allTextContents()).join(' / '),
    );
    throw e;
  }
} finally {
  await browser?.close();
  await app.close();
  dir.remove();
}
