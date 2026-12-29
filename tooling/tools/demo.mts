// Opt in on a brand-new preview only. No key or individual media is read from disk.
import {chromium} from 'playwright-core';
import {Orethium,generateFastWallet,buildPublication,UNIT} from '../sdk/index.mjs';
import assert from 'node:assert/strict';
assert.equal(process.argv[2],'--seed-new','Opt in with --seed-new before the local URL.');
assert.equal(process.argv.length,4,'Supply the explicit loopback URL of a fresh test ledger.');
const node=new Orethium(process.argv[3]);
const status=await node.status();
assert(status.height===0&&status.validatorSuite===4&&status.version==='0.11.0','A fresh suite 04 v0.11.0 ledger is required');
/** @type {[string,string,number][]} */
const definitions:[string,string,number][]=[
 ['NOVA','Nova Harbor',169],['FLUX','Flux Field',280],['REEF','Coral Reef',8],['DUSK','Dusk Lane',235],
 ['GLOW','Afterglow',43],['TIDE','Tidal Loop',200],['MICA','Mica Ridge',347],['LEAF','Leaf City',130],
 ['AERO','Aero Wave',257],['SOLR','Solar Arc',27]
];
const browser=await chromium.launch({channel:'chrome',headless:true});
let media;
try{
  const page=await browser.newPage();
  media=await page.evaluate(async defs=>{
    const canvas=document.createElement('canvas'),context=canvas.getContext('2d'),turn=Math.PI*2;
    if (!context) throw Error('Canvas 2D unavailable');
    const c=context;
    canvas.width=canvas.height=144;
    const logos=defs.map(([, ,h],i)=>{
      const g=c.createLinearGradient(20,0,126,142);
      g.addColorStop(0,`hsl(${h},94%,78%)`);g.addColorStop(1,`hsl(${h+34},85%,36%)`);
      c.fillStyle=g;c.fillRect(0,0,144,144);
      c.save();c.translate(72,72);c.rotate(i*.24);
      c.strokeStyle='#101530';c.lineWidth=8;
      const n=3+i%5;
      for(let j=0;j<n;j++){
        c.rotate(turn/n);c.beginPath();c.ellipse(0,23,9+i%3*4,29,0,0,turn);c.stroke();
      }
      c.restore();return canvas.toDataURL('image/webp',.94);
    });
    canvas.width=720;canvas.height=380;
    function frame(t: number){
      const bg=c.createLinearGradient(0,0,700,380);
      bg.addColorStop(0,'#07132d');bg.addColorStop(.6,'#351d62');bg.addColorStop(1,'#116084');
      c.fillStyle=bg;c.fillRect(0,0,720,380);
      for(let i=0;i<250;i++){c.fillStyle='rgba(235,240,255,.6)';c.fillRect((i*229)%719,(i*i*673)%379,1.4,1.4)}
      c.save();c.translate(510,187);
      const sky=c.createLinearGradient(-90,-100,80,100);
      sky.addColorStop(0,'#fff3c2');sky.addColorStop(.45,'#ff9663');sky.addColorStop(.8,'#b23398');sky.addColorStop(1,'#5c2999');
      c.fillStyle=sky;c.beginPath();c.arc(0,0,100,0,turn);c.fill();
      for(let i=0;i<4;i++){
        c.rotate(.37);c.strokeStyle=['#61ffe6','#d297ff','#f9c793','#fafae9'][i];c.lineWidth=1.8;
        const angle=t*(i%2?-1:1)+i;
        c.beginPath();c.ellipse(0,0,65,179,0,0,turn);c.stroke();
        c.fillStyle=c.strokeStyle;c.beginPath();c.arc(65*Math.cos(angle),179*Math.sin(angle),7,0,turn);c.fill();
      }
      c.restore();c.fillStyle='#72f2eb';c.font='18px monospace';c.fillText('ORETHIUM   /   07',40,107);
      c.fillStyle='#ffebb7';c.font='bold 60px monospace';c.fillText('ORBIT',36,192);
      c.fillStyle='#fff';c.font='bold 29px monospace';c.fillText('FOUR VALIDATORS',40,238);
      c.font='16px monospace';c.fillText('A LOCAL DEVNET STUDY',40,288);
    }
    frame(0);
    const image=canvas.toDataURL('image/png').split(',')[1];
    const stream=canvas.captureStream(20),chunks:Blob[]=[];
    const recorder=new MediaRecorder(stream,{mimeType:'video/webm;codecs=vp8',videoBitsPerSecond:900000});
    const stopped=new Promise((ok,bad)=>{recorder.onstop=ok;recorder.onerror=bad});
    recorder.ondataavailable=e=>chunks.push(e.data);recorder.start();
    for(let i=0;i<72;i++){frame(turn*i/72);await new Promise(ok=>setTimeout(ok,50))}
    recorder.stop();await stopped;stream.getTracks().forEach(track=>track.stop());
    const video=await new Promise<string>((ok,fail)=>{
      const reader=new FileReader();
      reader.onerror=()=>fail(reader.error);
      reader.onabort=()=>fail(Error('Recording read cancelled'));
      reader.onload=()=>{
        if(typeof reader.result!=='string'||!reader.result.includes(','))return fail(Error('Invalid recording data'));
        ok(reader.result.split(',')[1]);
      };
      reader.readAsDataURL(new Blob(chunks));
    });
    return {logos,image,video};
  },definitions);
}finally{await browser.close()}
const now=await node.status();
assert(now.height===0&&status.network===now.network,'Ledger changed');
const [issuer,buyer,guest]=Array.from({length:3},()=>generateFastWallet());
const file=(key:'image'|'video',type: string)=>new Blob([Buffer.from(media[key],'base64')],{type});
const posts=await Promise.all([
  buildPublication({kind:'text',title:'Welcome to the local ledger',caption:'These markets are signed examples from three disposable test wallets. All assets and swaps are for demonstration only.'}),
  buildPublication({kind:'image',title:'Orbit • Still frame',caption:'An original illustration recorded as PNG on the local test chain.',file:file('image','image/png')}),
  buildPublication({kind:'video',title:'Orbit • Four validators',caption:'A silent WebM loop from the local demo. Open the receipt to inspect the content commitment.',file:file('video','video/webm')})
]);
for(const w of [issuer,buyer,guest])await node.faucet(w.address);
await node.send(issuer,...definitions.map(([symbol,name],i)=>({type:'createToken',symbol,name:name+' • Demo',
  supply:(i+1)*1_000_000*UNIT,tiered:true,profile:{logo:media.logos[i],description:'Local preview asset. All market activity comes from example wallets.'}})));
await node.send(issuer,...definitions.slice(0,6).map(([symbol],i)=>({type:'createPool',symbol,token:(i+1)*350000*UNIT,oth:(180-20*i)*UNIT})));
const buy=(symbol: string,amount: number)=>({type:'swap',symbol,side:'buy',amount:amount*UNIT,minOut:1,maxCreatorFeeMilliPct:950,expiresAt:Date.now()+600000});
await node.send(buyer,buy('NOVA',32),buy('FLUX',17),buy('REEF',9),buy('DUSK',7),buy('GLOW',4),buy('TIDE',3));
await node.send(guest,buy('NOVA',14),buy('FLUX',10),buy('REEF',5));
await node.send(issuer,{type:'lockToken',symbol:'NOVA',amount:10000*UNIT,unlockAt:Date.now()+86400000},
  {type:'burnToken',symbol:'NOVA',amount:1000*UNIT},{type:'sendToken',symbol:'FLUX',to:guest.address,amount:500*UNIT});
await node.send(buyer,{...buy('NOVA',1000),side:'sell'},{type:'sendToken',symbol:'NOVA',to:guest.address,amount:220*UNIT});
for(const post of posts)await node.send(issuer,post);
const state=await node.state();
console.log({network:state.network,blocks:state.height,transactions:state.blocks.flatMap(b=>b.txs).length,
  tokens:Object.keys(state.tokens).length,posts:(await node.publications()).total});
