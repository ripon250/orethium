// Exercise one pinned, disposable native site. Never reuse a personal ledger.
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {randomBytes,randomInt} from 'node:crypto';
import {once} from 'node:events';
import {mkdtempDisposableSync,readFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {executable,verifyRuntime} from '../network/runtime.mts';
import {startNative,fundOnce} from './devnet.mts';
import {generateFastWallet,signTx} from '../sdk/index.mjs';
import {blockType,packBlock,unpackBlock} from '../services/compact10.mjs';
import {verifyArchive} from '../sdk/light10.mjs';

type Page=import('playwright-core').Page;
const deadline=60000;
const routes=['/','/network','/explorer','/tokens','/developers','/faucet','/wallet','/mining','/staking',
  '/downloads','/apps','/operations','/nfts','/contracts','/governance','/pools','/invoices','/orders','/streams',
  '/milestones','/escrows','/names','/certificates','/changes','/agents','/checkout','/commerce','/community',
  '/connect','/decisions','/ecosystem','/handoff','/keys','/lab','/lab/progress','/launchpad','/learn',
  '/liquidity','/media','/merchant','/multisig','/notes','/operations/release','/operations/speed','/orderbook',
  '/payments','/payments/batch','/payments/escrow','/proposals','/roadmap','/security','/security/agility',
  '/security/safe','/security/shield','/security/sign-in','/sponsors','/suite','/swap','/tokens/collectibles',
  '/tokens/controls','/explorer/tokens','/explorer/blocks','/explorer/block/2','/explorer/transactions',
  '/explorer/accounts','/developers/node-roles','/tokens?asset=FRESH'];

// Both sites use the same disposable, pinned network. The standalone wallet
// still exposes the complete low-level action catalog on a separate origin.
async function serve(kind:'portal'|'site',genesis:string,rpcPort:number,run:(origin:string)=>Promise<void>,archive?:string){
  verifyRuntime();
  const sources=Array.from({length:4},(_,i)=>rpcPort+i).join(',');
  const child=spawn(executable,[kind,genesis,sources,'0','--supervised'],{
    windowsHide:true,env:{
      ...(process.platform==='win32'?{SystemRoot:process.env.SystemRoot}:{}),
      ...(archive&&kind==='site'?{OTH_SITE_DATA:archive,OTH_MARKET_ARCHIVE:'1'}:{})
    }
  });
  try{
    const [startup]=await once(child.stdout,'data',{signal:AbortSignal.timeout(30000)});
    const hello=JSON.parse(startup.toString());
    assert.equal(hello.genesis,genesis);
    assert.equal(hello.publicLaunch,false);
    assert.equal(hello.suite,4);
    assert(Number.isSafeInteger(hello.port)&&hello.port>1023&&hello.port<65536);
    await run('http://127.0.0.1:'+hello.port);
  }finally{
    if(child.exitCode===null&&child.signalCode===null){
      const closed=once(child,'close',{signal:AbortSignal.timeout(10000)});
      child.stdin.end();
      try{await closed}finally{
        if(child.exitCode===null&&child.signalCode===null)child.kill();
      }
    }
  }
}

async function siteRoutes(page:Page,origin:string,width:number){
  for(const path of routes){
    const response=await page.goto(origin+path);
    assert.equal(response?.status(),200,path);
    await page.locator('#header .brand').first().waitFor();
    await page.locator('#main .wrap:not(.pending)').first().waitFor();
    assert.doesNotMatch(await page.locator('#main').innerText(),/page not found|network checkpoint unavailable/i,path);
    if(['/nfts','/pools','/invoices','/orders','/streams','/milestones','/escrows','/changes'].includes(path)){
      const list=page.locator('[data-native-list]');
      await list.locator('.badge').filter({hasText:/Block #2/i}).waitFor();
      if(path==='/nfts')assert.match(await list.innerText(),/Mint/i);
      else assert.match(await list.innerText(),/no records on this page/i);
    }else if(path==='/apps'){
      await page.locator('#main a[href="/nfts"]').first().waitFor();
    }else if(path==='/'){
      assert.equal(await page.locator('.hero h1').count(),1);
      assert.match(await page.locator('.hero h1').innerText(),/orethium\s*layer one/i);
      assert.equal(await page.locator('.hero img').count(),0);
      assert.equal(await page.locator('.hero .spark').count(),52);
      assert.equal(await page.locator('.hero a[href="/wallet"]').count(),1);
    }else if(path==='/tokens'){
      assert.match(await page.locator('#main').innerText(),/FRESH/i);
    }else if(path==='/explorer'){
      const search=page.locator('.ex-search');
      await search.locator('input[name=value]').fill('FRESH');
      await search.locator('button').click();
      await page.waitForURL(origin+'/explorer/token/FRESH');
      await page.locator('#main').filter({hasText:/Fresh Coin/i}).waitFor();
    }else if(path==='/security'){
      await page.locator('[data-do=verifyTip]').click();
      await page.locator('#modal .done').filter({hasText:/valid signatures/i}).waitFor();
      await page.keyboard.press('Escape');
    }else if(path==='/developers'){
      await page.locator('#findguide').waitFor({state:'attached'});
    }
    const overflow=await page.evaluate(async()=>{
      await document.fonts.ready;
      return document.documentElement.scrollWidth-window.innerWidth;
    });
    assert(overflow<=1,path+' overflowed by '+overflow+'px at '+width);
  }
}

// Import the standalone portal's actual encrypted export into the restored
// site. Confirm one transaction and check independent receipt verification.
async function restoredWallet(page:Page,origin:string,address:string,password:string,backup:Buffer,to:string){
  const calls:{path:string;body:string}[]=[];
  let leaked=false;
  page.on('request',r=>{
    if(!r.url().startsWith(origin+'/'))return;
    const body=r.postData()||'';
    if((r.url()+body).includes(password)||body.includes('secretKey'))leaked=true;
    const path=new URL(r.url()).pathname;
    if(r.method()==='POST'&&(path==='/api/simulate'||path==='/api/submit'))calls.push({path,body});
  });
  await page.goto(origin+'/wallet');
  await page.locator('.wo-access [data-do=restore]').click();
  const restore=page.locator('form[data-op=restore]');
  await restore.locator('[type=file]').setInputFiles({name:'wallet.json',mimeType:'application/json',buffer:backup});
  await restore.locator('[name=password]').fill(password);
  await restore.locator('button').click();
  await page.locator('.wo-native').waitFor();
  assert.equal(await page.locator('.wo-native').getAttribute('href'),'/explorer/account/'+address);
  await page.locator('.wo-token').filter({hasText:/STUDIO/i}).waitFor();
  await page.locator('.wo-actions [data-do=send]').click();
  const transfer=page.locator('form[data-op=transfer]');
  await transfer.locator('[name=to]').fill(to);
  await transfer.locator('[name=amount]').fill('1.125');
  await transfer.locator('[name=memo]').fill('Cross-client payment');
  await transfer.locator('button').click();
  const confirm=page.locator('#modal [data-do=confirm]');
  await confirm.waitFor();
  assert.equal(calls.length,0);
  await confirm.click();
  await page.locator('#modal .done').filter({hasText:/Block #17/i}).waitFor();
  assert.deepEqual(calls.map(c=>c.path),['/api/simulate','/api/submit']);
  assert.equal(calls[0].body,calls[1].body);
  const tx=JSON.parse(calls[1].body).txs[0];
  assert.equal(tx.from,address);
  assert.equal(tx.action.to,to);
  assert.equal(tx.action.amount,1125000);
  assert.equal(Buffer.from(tx.publicKey,'base64')[0],4);
  assert.equal(leaked,false);
  await page.locator('#modal a[href="/explorer/tx/'+tx.id+'"]').waitFor();
  await page.keyboard.press('Escape');
  await page.locator('.wo-protect [data-do=lock]').click();
  await page.locator('.wo-locked').waitFor();
  const response=await fetch(origin+'/api/transaction/'+tx.id,{redirect:'error',signal:AbortSignal.timeout(deadline)});
  assert.equal(response.status,200);
  const receipt=await response.json();
  assert.equal(receipt.verified,true);
  assert.equal(receipt.height,17);
  assert.equal(receipt.tx.signature,tx.signature);
  assert(receipt.votes>=3);
  console.log(JSON.stringify({restoredWallet:true,clientImport:true,approvedTransfer:true,verifiedReceipt:true}));
}

// Exercise every wallet operation without signing any of the fixture intents.
// All submitted tests below use separately prepared actions on the new ledger.
async function reviewForms(page:import('playwright-core').Page,actions:string[],to:string,source:string){
  const names=await page.locator('#operation option').evaluateAll(options=>options.map(e=>(e as HTMLOptionElement).value));
  assert.equal(names.length,47);
  assert.deepEqual([...names].sort(),[...actions].sort());
  const owner=generateFastWallet().address;
  for(const type of names){
    await page.selectOption('#operation',type);
    await page.evaluate(({type,to,owner})=>{
      const id='B'.repeat(64);
      const values:Record<string,string>={
        to,spender:to,owner,recipient:to,name:type.endsWith('Name')?'studio.oth':'Demo asset',symbol:'STUDIO',
        outputSymbol:'OTHER',id:type==='call'?'CTR_'+id:id,revision:id,digest:'c'.repeat(64),previous:'',
        title:'Example',caption:'Public text',summary:'Proposal',message:'Never transmit this plaintext',
        memo:'Test payment',reference:'DEMO25',side:'buy',yes:'no',payments:to+' 1.25\n'+owner+' 2.5',
        uri:'https://example.com/asset',expected:'0',policy:'creator',tiered:'fixed'
      };
      const offset:Record<string,number>={startsAt:1,cliffAt:2,endsAt:3,unlockAt:1,expiresAt:4};
      for(const row of document.querySelectorAll<HTMLLabelElement>('#operation-fields > label')){
        if(row.hidden)continue;
        const key=row.id.slice(6),input=row.control;
        if(!(input instanceof HTMLInputElement||input instanceof HTMLTextAreaElement||input instanceof HTMLSelectElement))throw Error('Missing wallet field '+key);
        if(input.type==='file')continue;
        if(offset[key]){
          const d=new Date(Date.now()+offset[key]*3600000);
          input.value=new Date(d.getTime()-d.getTimezoneOffset()*60000).toISOString().slice(0,16);
        }else input.value=values[key]??(input instanceof HTMLSelectElement?input.value:'1');
        input.dispatchEvent(new Event('change',{bubbles:true}));
      }
    },{type,to,owner});
    if(type==='certifyFile')await page.setInputFiles('#op-certificate',{name:'example.txt',mimeType:'text/plain',buffer:Buffer.from('example')});
    if(type==='deploy')await page.setInputFiles('#op-code',{name:'demo.wasm',mimeType:'application/wasm',buffer:Buffer.from([0,97,115,109,1,0,0,0])});
    await page.click('#review');
    await page.waitForFunction(()=>document.querySelector('dialog')?.open||!(document.querySelector('#review') as HTMLButtonElement).disabled);
    assert(await page.locator('#approve').isVisible(),type+' '+await page.locator('#note').innerText());
    const intent=await page.locator('#intent').textContent()||'';
    const parsed=JSON.parse(intent);
    assert.equal(parsed.action.type,type);assert.equal(parsed.from,source);assert.equal(parsed.nonce,1);
    assert.equal(parsed.chainId,'orethium-local-1');
    assert(!intent.includes('secretKey')&&!intent.includes('Never transmit this plaintext'));
    if(type==='sealedNote'){
      assert.equal(Buffer.from(parsed.action.iv,'base64').length,12);
      assert.equal(Buffer.from(await page.locator('#secret').innerText(),'base64').length,32);
    }
    if(type==='multiTransfer')assert.deepEqual(parsed.action.payments,[{to,amount:1250000},{to:owner,amount:2500000}]);
    if(type==='voteChange')assert.equal(parsed.action.yes,false);
    assert(await page.evaluate(()=>document.documentElement.scrollWidth-window.innerWidth<=1),type+' overflowed');
    await page.click('#cancel');
    assert.equal(await page.locator('#intent').textContent(),'');
    assert.equal(await page.locator('#secret').textContent(),'');
  }
  await page.selectOption('#operation','multiTransfer');
  await page.fill('#op-payments',to+' 1\n'+to+' 2');
  await page.click('#review');
  assert.match(await page.locator('#note').innerText(),/duplicate/);
  assert(!await page.locator('#approve').isVisible());
  await page.selectOption('#operation','createToken');
}

async function browserCheck(site:string,origin:string,fund:(address:string)=>void,to:string,actions:string[]){
  const {chromium}=await import('playwright-core');
  const browser=await chromium.launch({channel:'chrome',headless:true});
  try{
    for(const width of [1440,390]){
      const page=await browser.newPage({viewport:{width,height:920}});
      const errors:string[]=[];
      page.on('pageerror',e=>errors.push(String(e)));
      page.on('response',r=>{if(r.status()>=400)errors.push(r.status()+' '+r.url())});
      page.setDefaultTimeout(deadline);
      await siteRoutes(page,site,width);
      if(width===390){
        await page.goto(origin+'/#create-token');
        await page.waitForFunction(()=>document.querySelector('#connection')?.textContent?.includes('Verified'));
        const password=randomBytes(24).toString('hex');
        await page.fill('#password',password);
        const backup=page.waitForEvent('download');
        await page.click('#create');
        const file=await backup;
        const sealed=readFileSync(await file.path());
        await file.delete();
        const address=await page.locator('#address').innerText();
        assert.match(address,/^OTH[A-Za-z2-7]{58}$/);
        fund(address);
        await page.waitForFunction(()=>document.querySelector('#balance')?.textContent==='1,000');
        const simulated:string[]=[],sent:string[]=[];
        page.on('request',request=>{
          if(request.url()!==origin+'/rpc'||request.method()!=='POST')return;
          const {method,params}=request.postDataJSON();
          if(method==='oth_simulateActions'||method==='oth_submitActions'){
            (method==='oth_simulateActions'?simulated:sent).push(JSON.stringify(params));
          }
        });
        await reviewForms(page,actions,to,address);
        assert.equal(simulated.length+sent.length,0);
        await page.fill('#asset-name','Native Studio');
        await page.selectOption('#op-policy','charity');
        await page.fill('#op-charity',to);
        await page.fill('#op-beneficiary','Studio charity');
        await page.locator('#operation-fields details summary').click();
        await page.fill('#op-website','https://example.com/studio');
        await page.fill('#op-x','https://x.com/example');
        await page.fill('#symbol','STUDIO');
        await page.fill('#fee','125');
        await page.fill('#amount','2.5');
        await page.click('#review');
        assert.match(await page.locator('#summary').textContent()||'',/2\.5 STUDIO\nCREATOR FEE 125 BPS/);
        await page.click('#send');
        await page.waitForFunction(()=>document.querySelector('#tokens')?.textContent?.includes('STUDIO  2.5'));
        await page.selectOption('#operation','sendToken');
        await page.fill('#symbol','STUDIO');
        await page.fill('#to',to);
        await page.fill('#amount','0.75');
        await page.click('#review');
        await page.waitForFunction(()=>document.querySelector('dialog')?.open||!(document.querySelector('#review') as HTMLButtonElement).disabled);
        assert(await page.locator('#approve').isVisible(),await page.locator('#note').innerText());
        assert.match(await page.locator('#summary').textContent()||'',/0\.75 STUDIO/);
        await page.click('#send');
        await page.waitForFunction(()=>document.querySelector('#tokens')?.textContent?.includes('STUDIO  1.75'));
        await page.selectOption('#operation','burnToken');
        await page.fill('#symbol','STUDIO');
        await page.fill('#amount','2');
        await page.click('#review');
        await page.click('#send');
        await page.waitForFunction(()=>document.querySelector('#note')?.textContent?.includes('rejected this simulation'));
        assert.equal(sent.length,2);
        assert.equal(simulated.length,3);
        await page.selectOption('#operation','multiTransfer');
        await page.fill('#op-payments',to+' 1.125\n'+generateFastWallet().address+' 0.875');
        await page.click('#review');
        assert.match(await page.locator('#summary').textContent()||'',/2 RECIPIENTS · 2 OTH TOTAL/);
        await page.click('#send');
        await page.waitForFunction(()=>document.querySelector('#balance')?.textContent==='998');
        await page.selectOption('#operation','registerName');
        await page.fill('#operation-name','studio.oth');
        await page.click('#review');
        await page.click('#send');
        // The receipt appears before the independent portfolio refresh. Wait
        // for both before reviewing a new transaction against the next nonce.
        const confirmed=async(height:number)=>{
          await page.waitForFunction(h=>{
            const note=document.querySelector('#note')?.textContent||'';
            if(/rejected|unconfirmed|state changed|mismatch|unavailable/i.test(note))
              throw Error('Wallet transaction did not finalize at height '+h+' · '+note.slice(0,80));
            return note.includes('Confirmed in block #'+h+' ')&&
              document.querySelector('#connection')?.textContent?.endsWith('Block '+h);
          },height);
        };
        await confirmed(7);
        await page.selectOption('#operation','publish');
        await page.fill('#op-title','Test publication');
        await page.fill('#op-caption','Public ledger test');
        await page.click('#review');
        await page.click('#send');
        await confirmed(8);
        const confirmNext=async(height:number)=>{
          await page.click('#review');
          await page.click('#send');
          await confirmed(height);
        };
        await page.selectOption('#operation','approveToken');
        await page.fill('#symbol','STUDIO');
        await page.fill('#op-spender',to);
        await page.fill('#amount','0.5');
        await page.fill('#op-expected','0');
        const expiry=new Date(Date.now()+3600000);
        await page.fill('#op-expiresAt',new Date(expiry.getTime()-expiry.getTimezoneOffset()*60000).toISOString().slice(0,16));
        await confirmNext(9);
        await page.selectOption('#operation','revokeToken');
        await page.fill('#symbol','STUDIO');
        await page.fill('#op-spender',to);
        await page.fill('#op-expected','1');
        await confirmNext(10);
        await page.selectOption('#operation','sealedNote');
        await page.fill('#to',to);
        await page.fill('#op-message','Disposable encrypted test message');
        await page.click('#review');
        const noteKey=await page.locator('#secret').innerText();
        await page.click('#send');
        await confirmed(11);
        assert(!sent.at(-1)?.includes('Disposable encrypted test message'));
        assert(!sent.at(-1)?.includes(noteKey));
        assert.equal(await page.locator('#secret').textContent(),'');
        const {openMemo}=await import('../web/portable.js');
        assert.equal(await openMemo(noteKey,JSON.parse(sent.at(-1)!)[1][0]),'Disposable encrypted test message');
        const createPool=async(symbol:string,token:string,block:number)=>{
          await page.selectOption('#operation','createPool');
          await page.fill('#symbol',symbol);
          await page.fill('#op-oth','100');
          await page.fill('#op-token',token);
          await confirmNext(block);
        };
        const buy=async(symbol:string,tiered:boolean,block:number)=>{
          await page.selectOption('#operation','swap');
          await page.fill('#symbol',symbol);
          await page.selectOption('#op-side','buy');
          await page.fill('#amount','1');
          await page.fill('#op-minOut','0.000001');
          await page.selectOption('#op-swapMode',tiered?'tiered':'fixed');
          assert.equal(await page.locator('#op-maxCreatorFeeMilliPct').isVisible(),tiered);
          if(tiered)await page.fill('#op-maxCreatorFeeMilliPct','950');
          await page.fill('#op-expiresAt',new Date(expiry.getTime()-expiry.getTimezoneOffset()*60000).toISOString().slice(0,16));
          await confirmNext(block);
          const action=JSON.parse(sent.at(-1)!)[1][0].action;
          assert.equal(action.maxCreatorFeeMilliPct,tiered?950:undefined);
        };
        await createPool('STUDIO','1',12);
        await buy('STUDIO',false,13);
        await page.selectOption('#operation','createToken');
        await page.fill('#asset-name','Tiered Example');
        await page.fill('#symbol','TIERED');
        await page.fill('#amount','1000');
        await page.selectOption('#op-tiered','tiered');
        await confirmNext(14);
        await createPool('TIERED','500',15);
        await buy('TIERED',true,16);
        assert.equal(simulated.length,14);
        assert.deepEqual(sent,simulated.filter((_,i)=>i!==2));
        console.log(JSON.stringify({walletForms:actions.length,swapModes:['fixed','tiered'],signedRpcBeforeApproval:0,signedSimulations:simulated.length,confirmed:sent.length,rejectedBeforeSubmit:1}));
        await page.click('#lock');
        assert.equal(await page.locator('#address').textContent(),'Open an encrypted wallet to continue.');
        console.log(JSON.stringify({wallet:true,issued:'2.5 STUDIO',transferred:'0.75 STUDIO',locked:true}));
        await restoredWallet(page,site,address,password,sealed,to);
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
      await serve('site',genesis,rpcPort,async origin=>{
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
          // Local rejection occurs before relay and is a definitive outcome.
          assert.equal((await submit(write,tip,[invalid])).error?.code,-32006);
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
        const state=await get('/api/state');
        assert.equal(state.nativeSite,true);
        assert.equal(state.validatorSuite,4);
        assert.equal(state.blocks.at(-1).hash,receipt.head.tip);
        assert.equal(state.blocks[0].hash,genesis);
        assert.equal(state.validators.length,4);
        assert(state.validators.every((v:{height:number;online:boolean})=>v.height===2&&v.online));
        assert.equal((await get('/api/tokens?sort=new')).items[0].symbol,'FRESH');
        assert.equal((await get('/api/tokens?sort=popular')).items[0].popularityRank,1);
        assert.equal((await get('/api/token/FRESH/holders')).total,2);
        const activity=await get('/api/token/FRESH/activity');
        assert.equal(activity.items[0].id,payment.id);
        const market=await get('/api/markets/archive');
        assert(market.enabled&&market.ready);
        assert.equal(market.tip,receipt.head.tip);
        assert.equal(market.indexedHeight,2);
        assert.equal(market.events,2);
        assert(market.bytes>0&&market.bytes<=market.maxBytes);
        const older=await get('/api/token/FRESH/activity?offset=1&limit=1&tip='+market.tip);
        assert.equal(older.items[0].id,token.id);
        assert.equal(older.total,2);
        // Replay the same pinned chain through both a fresh archive and the
        // ordinary display window. Results must match the live projection.
        for(const archive of [undefined,temp.path]){
          await serve('site',genesis,rpcPort,async replay=>{
            const read=async(path:string)=>{
              const response=await fetch(replay+path,{redirect:'error',signal:AbortSignal.timeout(10000)});
              assert.equal(response.status,200,path);
              return response.json();
            };
            const status=await read('/api/markets/archive');
            assert.equal(status.enabled,Boolean(archive));
            assert.equal(status.ready,Boolean(archive));
            assert.equal(status.tip,market.tip);
            assert.deepEqual(await read('/api/token/FRESH/activity?tip='+market.tip),activity);
            const popular='/api/tokens?sort=popular&tip='+market.tip;
            assert.deepEqual(await read(popular),await get(popular));
          },archive);
        }
        assert.equal((await get('/api/portfolio/'+to)).tokens.items[0].liquid,1500000);
        assert.equal((await get('/api/credits/2?address='+to)).items[0].txId,payment.id);
        assert.equal((await get('/api/transaction/'+payment.id)).verified,true);
        const committeeData=await get('/api/committee');
        for(const height of [0,1,2]){
          const block=await get('/api/block/'+height);
          assert.deepEqual(await get('/api/block/'+block.hash),block);
          const response=await fetch(origin+'/api/compact/'+height,{redirect:'error',signal:AbortSignal.timeout(deadline)});
          assert.equal(response.status,200);
          assert.equal(response.headers.get('content-type'),blockType);
          const frame=Buffer.from(await response.arrayBuffer());
          assert(frame.equals(packBlock(block)),'OCB1 result differs from the SDK');
          assert.deepEqual(unpackBlock(frame),block);
          const verified=await verifyArchive({pin:genesis,height,committeeData,frame,expectedHash:block.hash});
          assert.equal(verified.block.hash,block.hash);
        }
        for(const [path,code] of [['compact/00',400],['compact/2.1',400],['compact/3',404],['credits/2?height=1',400],['tokens?q=a&q=b',400],
          ['token/FRESH/activity?tip='+tip,400],['tokens?sort=popular&tip='+tip,400],['markets/archive?path=1',400]] as const){
          const response=await fetch(origin+'/api/'+path,{redirect:'error',signal:AbortSignal.timeout(10000)});
          assert.equal(response.status,code,path);
          await response.body?.cancel();
        }
        console.log(JSON.stringify({actions:actions.length,simulation:true,staleRejected:true,tampered:4,finalized:3,archiveReplay:true,archiveEvents:market.events}));
        if(process.argv.includes('--browser')){
          await serve('portal',genesis,rpcPort,portal=>
            browserCheck(origin,portal,address=>{fundOnce(home,address,'2',password)},to,actions));
          const portfolio=await get('/api/portfolio/'+to);
          assert.equal(portfolio.tokens.rows.find((token:{symbol:string})=>token.symbol==='STUDIO')?.balance,750000);
          // Both 1.125 OTH transfers plus 125 bps on the 1 OTH charity trade.
          const charity=(await get('/api/state')).tokens.STUDIO.feePaid[to];
          assert.equal(charity,12500);
          const latest=await get('/api/markets/archive');
          assert(latest.ready&&latest.events>market.events);
          assert.equal(latest.indexedHeight,latest.height);
          const history=await get('/api/token/STUDIO/activity?limit=1&offset=1&tip='+latest.tip);
          assert(history.total>1&&history.items.length===1);
          assert.equal(portfolio.native.liquid,2*1125000+charity);
          assert.equal((await get('/api/publications?kind=text')).items[0].tx.action.title,'Test publication');
          for(const symbol of ['STUDIO','TIERED']){
            const summary=(await get('/api/token/'+symbol)).token;
            assert.equal(summary.swaps,1);
            const q=await get('/api/quote/'+symbol+'?side=buy&amount=1000000&slippageBps=25');
            assert(q.out>0&&q.action.minOut>=q.out*.9975);
            assert.equal('maxCreatorFeeMilliPct' in q.action,symbol==='TIERED');
          }
          console.log(JSON.stringify({charity,portfolio:true,publication:true,quotes:2}));
        }
      },temp.path);
    }finally{await server.close()}
  }finally{temp.remove()}
}
await check();
