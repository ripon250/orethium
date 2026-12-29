import {fixtureValue} from './fixture.mjs';
// Uses an isolated seven-seat fixture. Nothing on the preview is signed.
import {chromium} from 'playwright-core';
import assert from 'node:assert/strict';
import {mkdtempDisposableSync} from 'node:fs';
import {randomBytes} from 'node:crypto';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {runCommitteePilot} from './committee-pilot.mjs';
import {start} from '../server.mjs';
import {startGateway} from './gateway.mjs';
import {Orethium,signTx,generateFastWallet,UNIT,validAddress} from '../sdk/index.mjs';

const result=await runCommitteePilot({async onFounderOffline({origins,planPin,genesisHash:pin,network,wallet,submit,converge}){
  using temp=mkdtempDisposableSync(join(tmpdir(),'oth-browser-'));
  const app=await startGateway({profile:'testnet',dir:temp.path,origins,pin,planPin,port:0});
  let browser,site:Awaited<ReturnType<typeof start>>|undefined,disposable;
  try{
    const errors: string[]=[],node=new Orethium(app.url);
    browser=await chromium.launch({channel:process.env.OTH_CHROME||'chrome',headless:true});
    const p=await browser.newPage({acceptDownloads:true});
    p.on('pageerror',e=>errors.push(e.message));
    p.on('response',r=>{if(r.status()>=400)errors.push(r.url())});
    p.setDefaultTimeout(20000);
    await p.goto(app.url);
    await p.locator('#connection').getByText(/gateway/i).waitFor();
    const widths=[320,390,768,1440];
    for(const width of widths){
      await p.setViewportSize({width,height:900});
      assert(await p.evaluate(()=>document.body.scrollWidth<=innerWidth));
    }
    const pass=randomBytes(24).toString('hex');
    await p.locator('#new').click();
    await p.locator('#password').fill(pass);
    await p.locator('#open').click();
    await p.locator('#identity').getByText(/OTH[A-Za-z0-9]{30}/).waitFor();
    const from=(await p.locator('#identity').innerText()).split('\n')[0];
    assert(validAddress(from));
    const [download]=await Promise.all([p.waitForEvent('download'),p.locator('#backup').click()]);
    const file=join(temp.path,'backup.json');
    await download.saveAs(file);
    await p.locator('#lock').click();
    await p.reload();
    await p.locator('#connection').getByText(/gateway/i).waitFor();
    await p.locator('#restore').setInputFiles(file);
    await p.locator('#password').fill(pass);
    await p.locator('#open').click();
    await p.locator('#identity').getByText(/OTH[A-Za-z0-9]{30}/).waitFor();
    const b=await submit([signTx(wallet,1,{type:'transfer',network,to:from,amount:UNIT})]);
    await converge(b.height);
    await p.locator('#balance').getByText(/1\.000000 OTH/i).waitFor();
    const recipients=[generateFastWallet().address,generateFastWallet().address];
    await p.locator('#recipients').fill(recipients.map(a=>a+' 0.25').join('\n'));
    await p.locator('#send button').click();
    await p.locator('#confirm').click();
    await p.locator('#feedback').getByText(/Finalized/i).waitFor();
    assert.equal((await node.account(from)).balance,UNIT/2);
    for(const a of recipients)assert.equal((await node.account(a)).balance,UNIT/4);
    // Route the same pilot through an independent devnet and exercise the site's
    // normal navigation, CSRF session, signing, lock and receipt components.
    const demoWallet=generateFastWallet();
    const funding=await submit([signTx(wallet,2,{type:'transfer',network,to:demoWallet.address,amount:200*UNIT})]);
    await converge(funding.height);
    disposable=await startGateway({profile:'testnet',dir:join(temp.path,'pilot'),origins,pin,planPin,demoWallet,port:0});
    site=await start({dir:join(temp.path,'site'),port:0,password:randomBytes(24).toString('hex'),hybridValidators:4,
      testnetPort:Number(new URL(disposable.url).port),testnetGenesis:pin});
    const tip=async()=>(await (await fetch(fixtureValue(site).url+'/api/status')).json()).tip;
    const before=await tip();
    await p.goto(site.url);
    await p.locator('#validator-mesh[data-committee="7"] .meshPeer.captain').waitFor();
    assert.equal(await p.locator('#validator-mesh .meshPeer').count(),7);
    assert.equal(await p.locator('#validator-mesh .meshPeer.inactive').count(),1);
    await p.locator('[data-mesh="devnet"]').click();
    assert.equal(await p.locator('#validator-mesh .meshPeer').count(),4);
    await p.locator('[data-mesh="testnet"]').click();
    assert.equal(await p.locator('#validator-mesh .pilot-sync').count(),15);
    await p.locator('.ln-ready .ln-actions a[href="/wallet?net=testnet"]').click();
    await p.locator('#new:enabled').waitFor();
    await p.locator('#restore').setInputFiles(file);
    await p.locator('#password').fill(pass);
    await p.locator('#open').click();
    await p.locator('#balance').getByText(/0\.500000 OTH/i).waitFor();
    await p.locator('#faucet').click();
    await p.locator('#balance').getByText(/100\.500000 OTH/i).waitFor();
    await p.locator('.ct-links a[href^="/payments"]').click();
    await p.locator('#test-csv').waitFor();
    await p.locator('#test-csv').setInputFiles({name:'payout.csv',mimeType:'text/csv',
      buffer:Buffer.from('address,amount\n'+recipients.map(a=>a+',1').join('\n'))});
    await p.locator('#test-total').getByText(/2\.000000/).waitFor();
    await p.locator('#send button').click();
    await p.locator('#confirm').click();
    await p.locator('#receipt a').click();
    await p.locator('#result summary').getByText(/2 recipients/).waitFor();
    await p.locator('.ct-links a[href^="/network"]').click();
    await p.locator('#timeline').getByText(/Founder stopped/).waitFor();
    await p.locator('#advance').click();
    await p.locator('#timeline').getByText(/Five votes available/).waitFor();
    await p.locator('.ct-links a[href^="/wallet"]').click();
    await p.locator('#balance').getByText(/98\.500000 OTH/i).waitFor();
    await p.locator('.ct-picker a[href="/wallet"]').click();
    assert.equal(await p.locator('#new').count(),0);
    await p.locator('.ct-picker a[href*="testnet"]').click();
    await p.locator('#password').waitFor();
    assert.equal(await p.locator('#key-status').innerText(),'Locked');
    assert.equal(await tip(),before);
    assert.deepEqual(errors,[]);
    return {widths,backupAndRestore:true,liveBalance:true,payment:true,founderOffline:true,integratedWallet:true,isolatedDevnet:true,csvReceipt:true,meshSwitch:true};
  }finally{await browser?.close();await site?.close();await disposable?.close();await app.close()}
}});
console.log(JSON.stringify(result.application));
