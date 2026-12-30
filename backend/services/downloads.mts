interface Artifact {id:keyof typeof artifacts;name:string;size:number;sha256:string}
type Download = Omit<Artifact,'id'> & {id:Artifact['id']|'manifest'} & ReturnType<typeof record>;
// Only explicitly named builds, never a general-purpose file server.
import {join,dirname,resolve} from 'node:path';
import {lstat,readFile} from 'node:fs/promises';
import {createHash} from 'node:crypto';
import {HybridVerifier,FAST} from '../ledger/envelope.mjs';
import {verifyValidator} from '../network/protocol.mjs';
import {BUILD_PIN} from './build-pin.mjs';
const version='0.11.0';
// The extracted node includes this client even without a sibling build catalog.
// Updated by miners/build.mjs when the offline page is rebuilt.
export const MINER_SHA256='9d825412382ac4707f235606ad4f6a6e25539d6034aaf83c789d42affcf20773';
const record=(name:string,group:string,title:string,kind:string,description:string)=>({name,group,title,kind,description});
export const manifestName='Orethium-0.11.0-Builds.json';
export const artifacts=Object.freeze({
  rust:record('Orethium-Rust-0.11.0-Windows-x64.zip','Developers','Rust node tools','Windows x64 · ZIP','Run a local four or seven validator chain with encrypted identities and hybrid votes. Includes the native GPU tool, offline wallet library and setup guide.'),
  linux:record('Orethium-Rust-0.11.0-Linux-x64.tar.gz','Developers','Linux node tools','Linux x64 · TAR.GZ','Run the Rust validator, local website, gateway or read-only explorer on Linux x86-64. Includes operator service templates.'),
  windows:record('Orethium-Wallet-0.11.0-Windows-x64.zip','Windows','Desktop wallet','x64 · ZIP','Extract the whole folder before opening the wallet. Local node required.'),
  winminer:record('Orethium-Miner-0.11.0-Windows-x64.zip','Windows','Desktop miner','x64 · ZIP','Unlock your test wallet and start continuous CPU or WebGPU mining. Stop from the mining page.'),
  android:record('Orethium-Wallet-0.11.0-android-debug.apk','Android','Mobile wallet','Debug APK','Keep a separate test wallet on your Android device. Back up the encrypted wallet before changing installations.'),
  droidminer:record('Orethium-Phone-Miner-0.11.0-android-debug.apk','Android','Phone miner','Debug APK','Use an offline ticket or pair for continuous foreground mining via USB loopback. Stop if the phone gets warm.'),
  portfolio:record('Orethium-Portfolio-0.11.0-android-debug.apk','Android','Portfolio','Debug APK','Follow test balances and account activity with a read-only companion.'),
  extension:record('Orethium-Wallet-0.11.0-extension.zip','Browser','Wallet extension','Unpacked ZIP','Extract the archive and select the folder containing manifest.json in a Chromium development profile.'),
  offline:record('Orethium-Wallet-0.11.0-offline.zip','Browser','Offline wallet','Local ZIP','Extract the wallet files together and review signing requests offline.'),
  miner:record('Orethium-Miner-0.11.0-Offline.html','Browser','Device miner','Single HTML','Open locally for one offline job or pair with the wallet on this computer for continuous foreground mining.'),
  ios:record('Orethium-Wallet-0.11.0-ios-source.zip','iOS','iOS wallet','Xcode source','Build and sign the wallet project in Xcode on macOS. No installable IPA is included.'),
  iosminer:record('Orethium-Miner-0.11.0-ios-source.zip','iOS','iOS miner','Xcode source','Build on macOS for offline tickets or paired foreground mining with a local relay. Requires Xcode and device signing.'),
  source:record('Orethium-0.11.0-local.zip','Developers','Full node & explorer','Source ZIP','Run devnet, seven-validator pilot, gateway, snapshot tools, self-hosted explorer and pool. Includes tests and operating guides.'),
  sdk:record('Orethium-0.11.0-SDK.zip','Developers','Integration kit','SDK ZIP','JavaScript, TypeScript declarations, Rust validator and wallet source, Python and PHP readers, API schema and merchant tools.'),
  docs:record('Orethium-0.11.0-Guides.zip','Developers','Offline documentation','Docs ZIP','Protocol, mining, operator, exchange and integration guides in Markdown with the OpenAPI schema.'),
  hashes:{...record('Orethium-0.11.0-SHA256.txt','Verification','File checksums','SHA-256','Compare downloaded files with the approved local content hashes.'),checksums:true}
});
const ensure=(ok:unknown)=>{if(!ok)throw Error('Invalid local build manifest')};
const hash=(x:Uint8Array)=>createHash('sha256').update(x).digest('hex');
export const catalogBytes=(items:Artifact[])=>Buffer.from('ORETHIUM/LOCAL-ARTIFACTS/1\0'+version+'\0'+JSON.stringify(items));
export function validateCatalog({pub,signature,items}:{pub:string,signature:string,items:Artifact[]},pin=BUILD_PIN){
  ensure(typeof pub==='string'&&pub.length<3000&&Array.isArray(items)&&items.length===Object.keys(artifacts).length);
  const key=Buffer.from(pub,'base64');
  ensure(key.toString('base64')===pub&&key[0]===FAST&&hash(key)===pin);
  const ids=new Set();
  for(const row of items){
    ensure(row&&typeof row.id==='string'&&Object.hasOwn(artifacts,row.id)&&row.name===artifacts[row.id].name&&
      Number.isSafeInteger(row.size)&&row.size>0&&row.size<=256*1024**2&&typeof row.sha256==='string'&&/^[a-f0-9]{64}$/.test(row.sha256));
    ids.add(row.id);
  }
  ensure(ids.size===items.length&&verifyValidator(new HybridVerifier(key),catalogBytes(items),signature));
  return items;
}
async function regular(file:string,max:number){
  const info=await lstat(file);
  ensure(info.isFile()&&!info.isSymbolicLink()&&info.size>0&&info.size<=max);
  return info;
}
export async function readCatalog(directory:string,pin=BUILD_PIN){
  const path=join(directory,manifestName);
  await regular(path,150000);
  const bytes=await readFile(path);
  ensure(bytes.length<=150000);
  const rows=validateCatalog(JSON.parse(bytes.toString()),pin);
  const all:Download[]=rows.map(x=>({...artifacts[x.id],...x}));
  all.push({...record(manifestName,'Verification','Signed build list','Hybrid · JSON','Detached local build signature. Verify with the pinned key in a trusted copy of the source.'),id:'manifest',sha256:hash(bytes),size:bytes.length});
  return all;
}
export async function verifiedFile(directory:string,item:Download){
  ensure(item.id==='manifest'?item.name===manifestName:Object.hasOwn(artifacts,item.id)&&artifacts[item.id].name===item.name);
  const path=join(directory,item.name);
  ensure((await regular(path,item.size)).size===item.size);
  const bytes=await readFile(path);
  ensure(bytes.length===item.size&&hash(bytes)===item.sha256);
  return bytes;
}
// A matching length does not establish a usable download. Check bytes in
// sequence to avoid buffering the whole distribution in memory at once.
export async function availableBuilds(directory:string,items:Download[]){
  const available=[];
  for(const item of items){
    try { await verifiedFile(directory,item);available.push(item) }
    catch { /* A missing or damaged package stays off the shelf. */ }
  }
  return available;
}
export function downloadHandler(root:string){
  const directory=process.env.OTH_DOWNLOADS?resolve(process.env.OTH_DOWNLOADS):dirname(root);
  let listing:Promise<Download[]>|undefined;
  async function list(){
    const items=await readCatalog(directory);
    return availableBuilds(directory,items);
  }
  return async function download(path:string,res:import("node:http").ServerResponse,send:import("./http.mjs").Send,head=false){
    try{
      if(path==='/api/downloads'){
        // Share concurrent reads only. A later visit must observe disk changes.
        listing??=list().finally(()=>{listing=undefined});
        return send(200,{version,pin:BUILD_PIN,items:await listing});
      }
      let item,bytes;
      if(path==='/api/miner-download'){
        item=artifacts.miner;
        const file=join(root,'miners','phone.html');
        await regular(file,16*1024*1024);
        bytes=await readFile(file);
        ensure(hash(bytes)===MINER_SHA256);
      }else{
        const items=await readCatalog(directory);
        item=items.find(row=>path==='/api/downloads/'+row.id);
        if(!item)return send(404,{error:'Unknown build'});
        bytes=await verifiedFile(directory,item);
      }
      res.writeHead(200,{'Content-Length':bytes.length,'Content-Type':'application/octet-stream',
        'Content-Disposition':'attachment; filename="'+item.name+'"','Cache-Control':'no-store',
        'Content-Security-Policy':"default-src 'none'; sandbox",'X-Content-Type-Options':'nosniff'});
      res.end(head?undefined:bytes);
    }catch(e){
      if(e instanceof Error && 'code' in e && e.code==='ENOENT')return path==='/api/downloads'?send(200,{version,pin:BUILD_PIN,items:[]}):send(404,{error:'Build is unavailable on this host'});
      return send(503,{error:'Build verification failed. Download blocked.'});
    }
  };
}
