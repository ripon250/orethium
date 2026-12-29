// Exercise one pinned, disposable native site. Never reuse a personal ledger.
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {randomBytes,randomInt} from 'node:crypto';
import {once} from 'node:events';
import {mkdtempDisposableSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {executable,verifyRuntime} from '../network/runtime.mts';
import {startNative,fundOnce} from './devnet.mts';
import {generateFastWallet,signTx} from '../sdk/index.mjs';

async function browserCheck(origin:string,fund:(address:string)=>void,to:string){
  const {chromium}=await import('playwright-core');
  const browser=await chromium.launch({channel:'chrome',headless:true});
  try{
    for(const width of [1440,390]){
      const page=await browser.newPage({viewport:{width,height:920}});
      const errors:string[]=[];
      page.on('pageerror',e=>errors.push(String(e)));
      page.on('response',r=>{if(r.status()>=400)errors.push(r.status()+' '+r.url())});
      page.setDefaultTimeout(15000);
      const routes=['/','/network','/explorer','/tokens','/developers','/faucet','/wallet','/mining','/staking'];
      for(const path of routes){
        await page.goto(origin+path);
        await page.waitForFunction(()=>document.querySelector('#connection')?.textContent?.includes('Verified'));
        if(path==='/'){
          assert.equal(await page.locator('.hero h1').count(),1);
          assert.equal(await page.locator('.hero img').count(),0);
        }else if(path==='/tokens'){
          assert.match(await page.locator('#entries').innerText(),/FRESH/);
        }else if(path==='/explorer'){
          await page.fill('#term','FRESH');
          await page.locator('button[type=submit]').click();
          await page.waitForFunction(()=>document.querySelector('#answer')?.textContent?.includes('FRESH'));
        }
        const overflow=await page.evaluate(()=>document.documentElement.scrollWidth-window.innerWidth);
        assert(overflow<=1,path+' overflowed by '+overflow+'px at '+width);
      }
      if(width===390){
        await page.goto(origin+'/wallet#create-token');
        await page.fill('#password',randomBytes(24).toString('hex'));
        const backup=page.waitForEvent('download');
        await page.click('#create');
        const file=await backup;
        await file.delete();
        const address=await page.locator('#address').innerText();
        assert.match(address,/^OTH[A-Za-z2-7]{58}$/);
        fund(address);
        await page.waitForFunction(()=>document.querySelector('#balance')?.textContent==='1,000');
        await page.fill('#asset-name','Native Studio');
        await page.fill('#symbol','STUDIO');
        await page.fill('#fee','125');
        await page.fill('#amount','2.5');
        await page.click('#review');
        assert.match(await page.locator('#summary').textContent()||'',/2\.5 STUDIO\nCREATOR FEE 125 BPS/);
        await page.click('#send');
        await page.waitForFunction(()=>document.querySelector('#tokens')?.textContent?.includes('STUDIO  2.5'));
        await page.selectOption('#operation','sendToken');
        await page.fill('#to',to);
        await page.fill('#amount','0.75');
        await page.click('#review');
        assert.match(await page.locator('#summary').textContent()||'',/0\.75 STUDIO/);
        await page.click('#send');
        await page.waitForFunction(()=>document.querySelector('#tokens')?.textContent?.includes('STUDIO  1.75'));
        await page.click('#lock');
        assert.equal(await page.locator('#address').textContent(),'Open an encrypted wallet to continue.');
        console.log(JSON.stringify({wallet:true,issued:'2.5 STUDIO',transferred:'0.75 STUDIO',locked:true}));
      }
      await page.close();
      assert.deepEqual(errors,[]);
      console.log(JSON.stringify({width,routes:routes.length,pageErrors:errors.length}));
    }
  }finally{await browser.close()}
}

async function check(){
  const temp=mkdtempDisposableSync(join(tmpdir(),'oth-site-'));
  const base=randomInt(24000,40000);
  const home=join(temp.path,'private');
  const password=randomBytes(32).toString('hex');
  process.env.OTH_SEATS='4';
  process.env.OTH_PEER_PORT=String(base);
  try{
    const server=await startNative({home,seats:4,base,password});
    try{
      const {genesis,rpcPort,network}=server.enrollment;
      const sender=generateFastWallet(),to=generateFastWallet().address;
      fundOnce(home,sender.address,'1',password);
      verifyRuntime();
      const child=spawn(executable,['site',genesis,[rpcPort,rpcPort+1].join(','),'0','--supervised'],{windowsHide:true});
      try{
        const [startup]=await once(child.stdout,'data',{signal:AbortSignal.timeout(30000)});
        const hello=JSON.parse(startup.toString());
        assert.equal(hello.genesis,genesis);
        assert.equal(hello.publicLaunch,false);
        const origin='http://127.0.0.1:'+hello.port;
        const get=async(path:string)=>{
          const res=await fetch(origin+path,{redirect:'error',signal:AbortSignal.timeout(10000)});
          assert.equal(res.status,200,path);return res.json();
        };
        const submit=async(method:string,tip:string,rows:unknown[])=>{
          const response=await fetch(origin+'/rpc',{method:'POST',redirect:'error',signal:AbortSignal.timeout(60000),
            headers:{'content-type':'application/json',origin,'sec-fetch-site':'same-origin','x-oth-portal':'1'},
            body:JSON.stringify({id:1,jsonrpc:'2.0',method,params:[tip,rows]})});
          assert.equal(response.status,200,method);
          return response.json();
        };
        const before=await get('/api/overview');
        assert.equal(before.head.network,network);
        assert.equal(before.stake.seats.length,4);
        assert.equal(before.stake.quorum,3);
        assert.equal(before.head.height,1);
        const tip=before.head.tip,simulate='oth_simulateActions',write='oth_submitActions';
        const actions=(await get('/api/capabilities')).actions;
        assert(actions.includes('createToken')&&actions.includes('issueNft')&&!actions.includes('limit'));
        const token=signTx(sender,1,{network,type:'createToken',name:'Fresh Coin',symbol:'FRESH',supply:5000000,creatorFeeBps:75});
        const payment=signTx(sender,2,{network,type:'sendToken',symbol:'FRESH',to,amount:1500000});
        const nft=signTx(sender,3,{network,type:'issueNft',name:'Mint',uri:''});
        const rows=[token,payment,nft];
        const preview=(await submit(simulate,tip,rows)).result;
        assert.equal(preview?.simulation,true);
        assert.equal(preview.submitted,false);
        assert.equal(preview.head.tip,tip);
        for(const offset of [1,3310]){
          const bytes=Buffer.from(token.signature,'base64');
          bytes[offset]^=1;
          const invalid={...token,signature:bytes.toString('base64')};
          assert.equal((await submit(simulate,tip,[invalid])).error?.code,-32005);
          assert.equal((await submit(write,tip,[invalid])).error?.code,-32004);
        }
        assert.equal((await get('/api/head')).head.tip,tip);
        assert.equal((await get('/api/tokens')).tokens.rows.length,0);
        const receipt=(await submit(write,tip,rows)).result;
        assert.deepEqual(receipt?.ids,rows.map(row=>row.id));
        assert.equal(receipt.head.height,2);
        assert.equal((await submit(simulate,tip,rows)).error?.code,-32003);
        assert.equal((await submit(write,tip,rows)).error?.code,-32003);
        assert.equal((await get('/api/token/FRESH')).token.creatorFeeBps,75);
        assert.equal((await get('/api/portfolio/'+to)).tokens.rows[0].balance,1500000);
        assert.equal((await get('/api/nfts/'+sender.address)).nfts.rows[0].id,nft.id);
        assert.equal((await get('/api/receipt/'+payment.id)).status,'finalized');
        assert.equal((await get('/api/overview')).head.tip,receipt.head.tip);
        console.log(JSON.stringify({actions:actions.length,simulation:true,staleRejected:true,tampered:4,finalized:3}));
        if(process.argv.includes('--browser')){
          await browserCheck(origin,address=>{fundOnce(home,address,'2',password)},to);
          const portfolio=await get('/api/portfolio/'+to);
          assert.equal(portfolio.tokens.rows.find((token:{symbol:string})=>token.symbol==='STUDIO')?.balance,750000);
        }
      }finally{
        if(child.exitCode===null&&child.signalCode===null){
          const closed=once(child,'close',{signal:AbortSignal.timeout(10000)});
          child.stdin.end();
          await closed;
        }
      }
    }finally{await server.close()}
  }finally{temp.remove()}
}
await check();
