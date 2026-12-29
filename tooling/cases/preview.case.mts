import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempDisposableSync,existsSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {randomBytes} from 'node:crypto';
import {setTimeout as pause} from 'node:timers/promises';
import {startPreview} from '../tools/preview.mjs';
import {Orethium,generateFastWallet} from '../sdk/index.mjs';

const readerTip=(reader:{online:boolean;tip?:string})=>reader.tip;
const endpoint=(port: number)=>'http://127.0.0.1:'+port;
function isolated(dir: string){
  return {dir:join(dir,'node'),port:0,poolDir:join(dir,'pool'),readerPort:0,dashboardPort:0,
    password:randomBytes(24).toString('hex'),poolPassword:randomBytes(24).toString('hex')};
}
test('local preview starts three services, reports verified changes, and restarts with the saved pin',async()=>{
  const temp=mkdtempDisposableSync(join(tmpdir(),'oth-preview-'));
  const settings=isolated(temp.path);
  let app;
  try {
    app=await startPreview(settings);
    const client=new Orethium(app.url);
    const base=await client.status();
    assert(base.companions);
    const {pool,reader}=base.companions;
    assert(pool?.online&&reader.online&&reader.connected&&reader.port&&pool.port);
    assert.equal(reader.tip,base.tip);
    assert.deepEqual(Object.keys(pool).sort(),['at','online','port']);
    const mirror=new Orethium(endpoint(reader.port));
    const url=endpoint(pool.port)+'/api/rounds';
    const view=await fetch(url).then(r=>r.json());
    assert.equal(view.network,base.network);
    assert.equal(view.stats.rounds,0);
    assert.equal(view.stats.enrolled,0);
    assert.equal((await mirror.network()).genesis,app.pin);
    const account=generateFastWallet().address;
    await client.faucet(account);
    const tip=(await client.status()).tip;
    for(let wait=0;wait<60&&readerTip(app.companions().reader)!==tip;wait++)await pause(200);
    assert.equal(readerTip(app.companions().reader),tip);
    assert.equal((await mirror.account(account)).balance,1000e6);
    const pin=app.pin;
    await app.close();
    await assert.rejects(mirror.status());
    await assert.rejects(fetch(url));
    await assert.rejects(startPreview({...settings,expectedGenesis:'f'.repeat(64)}),/OTH_GENESIS/);
    app=await startPreview({...settings,expectedGenesis:pin});
    assert.equal(readerTip(app.companions().reader),tip);
    assert.equal(app.pin,pin);
    await app.close();
    await assert.rejects(startPreview({...settings,dir:join(temp.path,'another-ledger')}),/pool preview/);
  }finally{await app?.close();temp.remove()}
});
test('supervised preview refuses ambiguous ports or mismatched pin before creating a ledger',async()=>{
  const temp=mkdtempDisposableSync(join(tmpdir(),'oth-preview-config-'));
  try{
    const config=isolated(temp.path);
    await assert.rejects(startPreview({...config,port:11111,readerPort:11111}),/distinct/);
    await assert.rejects(startPreview({...config,dashboardPort:65536}),/Invalid port/);
    await assert.rejects(startPreview({...config,expectedGenesis:'a'.repeat(64)}),/OTH_GENESIS/);
    assert.equal(existsSync(config.dir),false);
  }finally{temp.remove()}
});
