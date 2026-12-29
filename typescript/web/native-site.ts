// Rust's verified local application. Chain strings are only inserted as text.
import { icon } from './icons.js';
import { atmosphere, initMotion, motionButton } from './motion.js';

type Head = { genesis:string; network:string; tip:string; height:number; stateRoot:string; leaderOrder:number[] };
type Overview = {
  head:Head; suite:number; publicLaunch:boolean;
  stake:{quorum:number;epoch:number;seats:{id:number;operator:string;active:number;selfStake:number}[]};
  supply:{issued:number;cap:number}; emission:{reward:number;mined:number};
  blocks:{height:number;hash:string;votes:number;transactions:number}[]
};
type Tokens = { head:Head; tokens:{rows:{name:string;symbol:string;supply:number}[];next:string|null} };
const element = (id:string)=>document.getElementById(id)!;
const put = (id:string,value:string)=>{element(id).textContent=value};
const node = (tag:string,value:string)=>{const n=document.createElement(tag);n.textContent=value;return n};
const amount = (v:number)=>(v/1e6).toLocaleString('en-US',{maximumFractionDigits:6});
const route = location.pathname;
const pages = [
  ['/','Home','globe'],['/explorer','Explorer','scan'],['/network','Network','activity'],
  ['/tokens','Tokens','layers-3'],['/mining','Mining','cpu'],['/developers','Docs','terminal'],
];
const titles = new Map([['/faucet','Test coin faucet']]);
for(const [path,title] of pages) titles.set(path,title);
document.body.dataset.route=route.slice(1);
document.title=titles.get(route)+' · Orethium';
const navigation=pages.map(([path,title,name])=>'<a class="'+(path===route?'on':'')+'" href="'+path+'">'+icon(name,17)+'<span>'+title+'</span></a>').join('');
element('header').innerHTML='<div class="wrap top"><a class="brand" href="/"><span class="logo-art"><img src="/assets/oth.png" width="32" height="32" alt=""></span><span>Ore<span>thium</span></span></a><nav class="native-links">'+navigation+'</nav><div class="right">'+motionButton()+'<a class="btn primary compact" href="/wallet">Wallet</a></div></div>';
if(route==='/'){
  element('opening').innerHTML=`<section class="hero">${atmosphere(true)}<div class="heroText">
  <div class="overline"><span class="badge"><i></i><span id="pin">Checking</span></span><i></i> Local Devnet · Build 24</div>
  <h1>Orethium<br><span>Layer one.</span></h1>
  <p>Mine OTH, create tokens and send payments<br class="large"> with post-quantum signatures.</p>
  <div class="actions"><a class="btn primary" href="/wallet">${icon('wallet',17)}Open wallet</a><a class="btn" href="/explorer">${icon('scan',17)}Explorer</a><a class="btn" href="/faucet">${icon('droplet',17)}Faucet</a></div>
  </div><a href="/network" class="livepulse" title="Open validator console"><span class="pulseicon">${icon('activity',21)}</span><span><b id="seats">Validators</b><small id="quorum">Checking the roster</small></span>${icon('chevron-right',14)}</a></section>`;
}else element('opening').append(node('h1',titles.get(route)!));
initMotion();
element('lookup').hidden=!['/explorer','/tokens'].includes(route);
element('funding').hidden=route!=='/faucet';
element('guide').hidden=route!=='/developers';
for(const name of ['overview','head','blocks','supply','validators','stake','tokens','mining']){
  const a=document.createElement('a');a.href='/api/'+name;a.textContent=name+' ↗';a.className='btn compact';element('routes').append(a);
}
if(route==='/tokens'){
  const link=document.createElement('a');link.href='/wallet#create-token';link.className='btn primary';
  link.textContent='Create token ↗';element('lookup').append(link);
}
let pin='',height=-1,tip='',cursor='',next:string|null=null,generation=0;
async function read<T extends {head:Head}>(path:string,options?:RequestInit):Promise<T>{
  const res=await fetch(path,{...options,cache:'no-store',redirect:'error',credentials:'omit',signal:AbortSignal.timeout(12000)});
  if(!res.ok)throw Error('Verified source unavailable.');
  const data=await res.json();
  const result:T=options?data.result:data;
  const head=result?.head;
  if(!head?.genesis||!head.tip||head.height<height||(height===head.height&&head.tip!==tip)||(pin&&pin!==head.genesis))
    throw Error('Head mismatch. Check the genesis before reloading.');
  pin=head.genesis;
  return result;
}
function entry(name:string,detail:string,extra:string){
  const div=document.createElement('div');
  div.append(node('span',name),node('code',detail),node('span',extra));element('entries').append(div);
}
function render(data:Overview,tokens?:Tokens){
  const {head,stake,supply,emission}=data;
  if(data.suite!==4||data.publicLaunch!==false||stake.seats.length!==head.leaderOrder.length)throw Error('Unexpected network');
  height=head.height;tip=head.tip;
  put('connection','Verified local history · Block #'+height+' · Test assets only');
  delete element('connection').dataset.error;
  if(route==='/'){
    put('pin','Verified');put('seats',stake.seats.length+' validators');put('quorum',stake.quorum+' votes required');
  }
  element('metrics').replaceChildren();
  for(const [label,value] of [['Issued OTH',amount(supply.issued)],['Mined OTH',amount(emission.mined)],['Available reward',amount(emission.reward)+' OTH'],['Next lead','V'+String(head.leaderOrder[0]).padStart(2,'0')]]){
    const card=node('article','');card.className='panel';card.append(node('small',label),node('strong',value));element('metrics').append(card);
  }
  const identity=element('identity-fields');identity.replaceChildren();
  for(const [label,value] of [['Genesis',head.genesis],['Tip',head.tip],['State root',head.stateRoot],['Protection','ML-DSA-65 + SLH-DSA-SHA2-192f']]){
    identity.append(node('dt',label),node('dd',value));
  }
  element('items').hidden=!['/','/explorer','/tokens','/network'].includes(route);
  const list=element('entries');list.replaceChildren();
  if(route==='/network'){
    put('list-heading','Validator seats · Epoch '+stake.epoch+' · '+stake.quorum+' votes required');
    for(const s of stake.seats)entry('Validator '+s.id,s.operator,amount(s.active+s.selfStake)+' OTH active');
  }else if(tokens){
    put('list-heading','Token registry');
    for(const t of tokens.tokens.rows)entry(t.symbol,t.name,amount(t.supply)+' issued');
    if(!list.childElementCount)list.append(node('p','No issued tokens at this tip.'));
    next=tokens.tokens.next;
    element('next').hidden=!next&&!cursor;put('next',next?'Next page':'First page');
  }else{
    put('list-heading','Verified blocks');
    for(const b of data.blocks)entry('Block #'+b.height,b.hash,b.transactions+' TX · '+b.votes+' votes');
    if(!list.childElementCount)entry('Genesis',head.genesis,'Initial allocation');
  }
}
async function refresh(){
  const ticket=++generation;
  try{
    const data=await read<Overview>('/api/overview');
    const tokens=route==='/tokens'?await read<Tokens>('/rpc',{method:'POST',headers:{'X-OTH-Portal':'1','Content-Type':'application/json'},
      body:JSON.stringify({jsonrpc:'2.0',id:1,method:'oth_listTokens',params:[cursor,25]})}):undefined;
    if(ticket!==generation)return;
    if(tokens&&tokens.head.tip!==data.head.tip)throw Error('History advanced. Refreshing.');
    render(data,tokens);
  }catch{
    if(ticket!==generation)return;
    element('connection').dataset.error='true';
    put('connection','Verification unavailable · Last view may be stale. Check the local nodes and genesis.');
    if(route==='/')put('pin','Offline');
  }finally{if(ticket===generation)setTimeout(()=>{if(ticket===generation)void refresh()},5000)}
}
element('next').onclick=()=>{cursor=next||'';void refresh()};
document.querySelector('form')!.onsubmit=async event=>{
  event.preventDefault();
  const term=element('term');
  if(!(term instanceof HTMLInputElement))return;
  const q=term.value.trim();
  element('answer').hidden=false;
  const path=/^OTH[A-Za-z2-7]{58}$/.test(q)?'portfolio':/^[0-9A-F]{64}$/.test(q)?'receipt':/^[A-Z][A-Z0-9]{1,11}$/.test(q)?'token':'';
  if(!path)return put('answer','Enter a mixed-case OTH address, an uppercase transaction ID or a token symbol.');
  put('answer','Checking verified history…');
  try{
    const {head,...result}=await read<{head:Head;status?:string}>('/api/'+path+'/'+q);
    put('answer','Block #'+head.height+' · '+head.tip+'\n\n'+JSON.stringify(result,null,2));
  }catch{put('answer','No verified result. Check the address, token symbol or transaction ID.')}
};
void refresh();
