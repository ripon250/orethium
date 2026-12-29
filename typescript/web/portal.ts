// The portal has its own origin and genesis. No key material is persisted
// here. Only a signed envelope can cross the wallet-to-ledger boundary.
import {createWallet,unlock,sign,validAddress} from './crypto.js';

type Vault = Awaited<ReturnType<typeof createWallet>>['vault'];
type Wallet = Awaited<ReturnType<typeof unlock>>;
type Head = {genesis:string;network:string;tip:string;height:number;leaderOrder:number[]};
type Holding = {account:{nonce:number;balance:number;staked:number;mined:number;rewards:number};
  tokens:{rows:{symbol:string;balance:number}[];next:string|null};head:Head};
type Work = {network:string;epoch:number;nonce:number;from:string;networkBits?:number};
type Projection = {job:Work|null;challenge:string|null;solution:number|null;head:Head;emission:{reward:number;closed:boolean}};
type Review = {action:Record<string,unknown>;nonce:number;tip:string;key:Wallet};
type Pair = {owner:string;file:{network:string;from:string;port:number;token:string}};
const el=(id:string)=>document.getElementById(id)!;
const button=(id:string)=>{const element=el(id);if(!(element instanceof HTMLButtonElement))throw Error('Missing button '+id);return element};
const input=(id:string)=>{const element=el(id);if(!(element instanceof HTMLInputElement))throw Error('Missing input '+id);return element};
const select=(id:string)=>{const element=el(id);if(!(element instanceof HTMLSelectElement))throw Error('Missing select '+id);return element};
const modal=(id:string)=>{const element=el(id);if(!(element instanceof HTMLDialogElement))throw Error('Missing modal '+id);return element};
const say=(id:string,s:string)=>{el(id).textContent=s};
const note=(s:string)=>say('note',s);
const amount=(n:number)=>(n/1e6).toLocaleString('en-US',{maximumFractionDigits:6});
const dialog=modal('approve');
let key:Wallet|undefined,vault:Vault|undefined,review:Review|undefined;
let account:Holding|undefined,genesis='',network='',cursor='',sequence=0,refresher=0;
let worker:Worker|undefined,owner='',round=0,running=false,busy=false;
let idle=Date.now(),seats=0;
const lockMessage='Locked. Open your encrypted backup to continue.';
function save(name:string,content:unknown){
  const url=URL.createObjectURL(new Blob([JSON.stringify(content)],{type:'application/json'}));
  const a=document.createElement('a');
  a.download=name;a.href=url;a.click();
  setTimeout(()=>URL.revokeObjectURL(url),30000);
}
async function rpc<T>(method:string,params:unknown[]=[]):Promise<T>{
  const id=++sequence;
  const res=await fetch('/rpc',{method:'POST',credentials:'omit',redirect:'error',cache:'no-store',
    headers:{'Content-Type':'application/json','X-OTH-Portal':'1'},signal:AbortSignal.timeout(55000),
    body:JSON.stringify({jsonrpc:'2.0',id,method,params})});
  if(!res.ok)throw Error('Request rejected. Check the validator and pairing status.');
  const data=await res.json();
  if(data.id===id&&data.error?.code===-32003)throw Error('The parent block changed. Check the receipt before retrying.');
  if(data.id===id&&data.error?.code===-32005)throw Error('The ledger rejected this simulation. Check balances, limits and references.');
  if(data.id!==id||data.error||!data.result)throw Error('No verified result. Check the network before retrying.');
  return data.result;
}
function check(head:Head){
  if(!head||!hexLower(head.genesis)||!hexLower(head.network)||!hexLower(head.tip)||!Number.isSafeInteger(head.height)||
    head.height<0||!Array.isArray(head.leaderOrder)||![4,7].includes(head.leaderOrder.length)||(genesis&&(head.genesis!==genesis||head.network!==network)))
    throw Error('Network changed. Lock the wallet and reload.');
  if(!genesis){
    genesis=head.genesis;network=head.network;
    say('genesis',genesis);
    seats=head.leaderOrder.length;
    if(select('operation').value==='stake')operation();
  }
}
function controls(){
  for(const id of ['pair','start','review'])button(id).disabled=!key||busy||running||!account;
  selector.disabled=busy||running;fields.inert=busy||running;
  button('stop').disabled=!running;
  button('lock').disabled=!key;
  button('open').disabled=button('create').disabled=busy||!!key;
  el('payments').hidden=!key;el('access').hidden=!!key;
}
function clearBalances(){
  account=undefined;
  say('balance','—');say('holdings','Test assets only');
  say('tokens',key?'Waiting for a verified balance.':'Open a wallet to view token balances.');
  el('more').hidden=true;
}
async function refresh(){
  const run=++refresher;
  const current=key;
  const history=await rpc<{head:Head;blocks:{height:number;transactions:number;votes:number}[]}>('oth_recentBlocks',[4]);
  const rewards=await rpc<{head:Head;bits:number;emission:{reward:number}}>('oth_getMining');
  const holding=current?await rpc<Holding>('oth_portfolio',[current.address,cursor,6]):undefined;
  if(run!==refresher||current!==key)return;
  check(history.head);check(rewards.head);
  say('connection','✓ Verified · Block '+history.head.height);
  say('reward',amount(rewards.emission.reward)+' OTH');say('bits',rewards.bits+' bits');
  const rows=history.blocks.map(b=>{
    const line=document.createElement('div'),left=document.createElement('span'),right=document.createElement('span');
    line.className='entry';left.textContent='#'+b.height;right.textContent=b.transactions+' TX · '+b.votes+' VOTES';line.append(left,right);return line;
  });
  el('blocks').replaceChildren(...rows);
  if(!rows.length)say('blocks','Genesis · waiting for the first payment');
  if(current&&holding){
    check(holding.head);
    account=holding;
    const a=holding.account;
    say('balance',amount(a.balance));
    say('holdings',amount(a.staked)+' staked · '+amount(a.mined)+' mined · '+amount(a.rewards)+' rewards');
    say('tokens',holding.tokens.rows.map(t=>t.symbol+'  '+amount(t.balance)).join('\n')||'No token holdings at this tip.');
    el('more').hidden=!holding.tokens.next&&!cursor;
    say('more',holding.tokens.next?'Next token page':'First token page');
  }
  controls();
}
async function schedule(){
  try{await refresh()}catch{
    say('connection','Verification unavailable');clearBalances();controls();
  }finally{setTimeout(schedule,4000)}
}
function stop(){
  round++;running=false;
  worker?.terminate();worker=undefined;
  const old=owner;owner='';
  if(old)void rpc('oth_closeWorker',[old]).catch(()=>{});
  say('mining','Mining stopped. A submitted claim may still finalize.');say('command','Awaiting pairing');controls();
}
function lock(){
  stop();cancelApproval();key?.secretKey.fill(0);
  key=undefined;vault=undefined;cursor='';refresher++;clearBalances();
  input('password').value='';input('backup').value='';
  selector.value='transfer';operation();
  say('address','Open an encrypted wallet to continue.');say('summary','');controls();note(lockMessage);
}
function on(id:string,fn:()=>void|Promise<void>){
  el(id).onclick=async()=>{try{await fn()}catch(e){note(e instanceof Error?e.message:'Request failed.')}finally{controls()}};
}
function backup(){if(vault)save('OTH-'+vault.address.slice(-8)+'.json',vault)}
async function access(create:boolean){
  if(busy||key)return;
  busy=true;controls();
  const password=input('password').value;input('password').value='';
  const ticket=round;
  try{
    if(create&&password.length<16)throw Error('Choose a password of 16 or more characters.');
    if(!genesis)await refresh();
    let sealed:Vault,opened:Wallet;
    if(create){
      const generated=await createWallet(password,4);
      sealed=generated.vault;opened=generated.wallet;
    }else{
      const file=input('backup').files?.[0];
      if(!file||file.size>16384)throw Error('Select an encrypted backup under 16 KB.');
      const {format,address,data,salt,iv}=JSON.parse(await file.text());
      sealed={format,address,data,salt,iv};
      opened=await unlock(sealed,password);
    }
    if(!opened||typeof opened!=='object')throw Error('Wallet backup did not unlock.');
    if(opened.algorithm!==4||ticket!==round){opened.secretKey.fill(0);throw Error('Use a Suite 04 wallet.')}
    vault=sealed;key=opened;idle=Date.now();
    say('address',opened.address);
    if(create)backup();
    note('Suite 04 unlocked. Confirm the network before signing. Automatic lock after five minutes of inactivity outside mining.');
    await refresh();
  }finally{busy=false}
}
type OpSpec={group:string;label:string;fields:string[];hint:string};
const catalog=new Map<string,OpSpec>();
function group(name:string,entries:[string,string,string,string][]){
  for(const [id,label,fields,hint] of entries)catalog.set(id,{group:name,label,fields:fields?fields.split(' '):[],hint});
}
group('Payments',[
  ['transfer','Send OTH','to amount memo','Check the full recipient address. The optional memo is public.'],
  ['multiTransfer','Pay multiple recipients','payments memo','One signed transfer. Paste one address and decimal OTH amount per line, separated by a space.'],
  ['requestPay','Pay an invoice','to amount reference expiresAt','This sends funds now. Check the merchant, amount and reference. The request must expire within 24 hours.'],
  ['sendName','Pay a registered name','name revision to amount','Verify the current registered owner address and revision before paying.']
]);
group('Staking and mining',[
  ['stake','Stake OTH','validator amount','Delegate test OTH to a validator. Bonded funds leave your available balance.'],
  ['unstake','Unstake OTH','validator amount','Release a delegation from the selected validator.'],
  ['claimRewards','Claim staking rewards','','Credit available staking rewards to this wallet.'],
  ['mine','Submit a mining proof','epoch solution','Use the proof for this exact wallet, epoch and next nonce. For automatic claims use Start CPU or Pair miner.']
]);
group('Tokens and collectibles',[
  ['createToken','Create fixed supply token','symbol name supply creatorFeeBps policy','Only the new token pays creator fees. One basis point equals 0.01%. The whole issue goes to this wallet.'],
  ['sendToken','Send tokens','symbol to amount','Check the token ticker and amount. All token amounts use six decimal places.'],
  ['approveToken','Approve token spending','symbol spender amount expected expiresAt','This address may spend your tokens until expiry. Enter the current approval revision, initially zero.'],
  ['transferFromToken','Use a token approval','symbol owner to amount expected','Spend on behalf of an owner using their active allowance.'],
  ['revokeToken','Revoke token approval','symbol spender expected','Cancel spending rights at the specified approval revision.'],
  ['burnToken','Burn tokens','symbol amount','Burning permanently removes tokens from your balance and reduces the issued supply.'],
  ['lockToken','Lock tokens','symbol amount unlockAt','These tokens cannot be released before the selected time.'],
  ['unlockToken','Unlock tokens','symbol id','Enter the original lock transaction ID.'],
  ['issueNft','Issue NFT','name uri','Metadata is public. Use an HTTPS or IPFS URI.'],
  ['transferNft','Send NFT','id to','Enter the original NFT issuance transaction ID. Ownership moves to the recipient.']
]);
group('Trading and liquidity',[
  ['createPool','Create a liquidity pool','symbol oth token','Initial liquidity is locked. Both assets leave your available balance.'],
  ['swap','Swap with OTH','symbol side amount minOut swapMode maxCreatorFeeMilliPct expiresAt','Buy spends OTH. Sell spends tokens. Match the pool fee model. Fixed pools apply the published rate. Tiered pools require a fee cap.'],
  ['swapRoute','Swap between tokens','symbol outputSymbol amount minBridge minOut sellFeeCap buyFeeCap expiresAt','Route via OTH. Both legs must meet the specified limits.'],
  ['addLiquidity','Add liquidity','symbol shares oth token expiresAt','Enter the share count and maximum deposits for both assets.'],
  ['removeLiquidity','Remove liquidity','symbol shares oth token expiresAt','Enter the share count and minimum withdrawals for both assets.'],
  ['placeOrder','Place a limit order','symbol side token oth maxCreatorFeeMilliPct expiresAt','A buy reserves OTH. A sell reserves tokens. Confirm both totals.'],
  ['fillOrder','Fill a limit order','symbol id side token oth maxCreatorFeeMilliPct expiresAt','Match the complete order, including its original side and expiry. You take the opposite side.'],
  ['cancelOrder','Cancel a limit order','id','Cancel your open order using its original transaction ID.']
]);
group('Escrow and scheduled payments',[
  ['createEscrow','Fund escrow','to amount unlockAt expiresAt','Lock OTH for the recipient between the unlock and expiry times.'],
  ['claimEscrow','Claim escrow','id','Claim an unlocked escrow before expiry.'],
  ['refundEscrow','Refund escrow','id','Return an expired, unclaimed escrow to the original sender.'],
  ['fundStream','Fund a payment stream','to symbol amount reference startsAt cliffAt endsAt','Prepay a stream in OTH or tokens. The cliff is the earliest claim time.'],
  ['claimStream','Claim a stream','id','Collect the vested amount from an existing stream.'],
  ['fundMilestone','Fund milestones','to amount reference stages expiresAt','Reserve OTH to release in stages before the deadline.'],
  ['releaseMilestone','Release a milestone','id stage','Authorize the next stage payment. Numbering starts at one.'],
  ['refundMilestone','Refund milestones','id','Recover the remaining balance after the agreement expires.']
]);
group('Names',[
  ['registerName','Register a name','name','Register a unique .oth name for one year. Use 3–24 lowercase letters or digits before .oth.'],
  ['renewName','Renew a name','name revision','Renew in the last 30 days of registration. Renewal cancels outstanding transfer offers.'],
  ['offerName','Offer a name transfer','name revision to','The recipient may take ownership by accepting the offer.'],
  ['cancelName','Cancel a name offer','name revision','Withdraw an unaccepted transfer offer.'],
  ['acceptName','Accept a name','name revision','Accept a pending transfer addressed to your wallet.']
]);
group('Publishing and proofs',[
  ['publish','Publish text, image or video','title caption media recipient','Public and permanent, even with a recipient. Leave the attachment blank for text. Images up to 384 KiB and videos up to 1.5 MiB.'],
  ['certifyFile','Certify a file','title kind certificate previous','Only the SHA-256 digest and metadata enter the ledger. Choose a local file up to 32 MiB.'],
  ['revokeFile','Revoke a certificate','id','Revoke a live certificate that you issued. Its previous history remains visible.'],
  ['sealedNote','Send encrypted note','to message','The wallet encrypts your note on this device. Sender and destination remain public. Save the one-time key during review.']
]);
group('Governance and programs',[
  ['proposeChange','Propose a change','title summary category digest','Provide the SHA-256 digest of the public specification. Review the category and summary.'],
  ['voteChange','Vote on a proposal','id yes','Check the proposal ID. Your ballot is public and can only be cast once.'],
  ['deploy','Deploy WebAssembly','name code','Select a supported WebAssembly module up to 512 bytes. Its contents will be public.'],
  ['call','Call a contract','id input','Confirm the contract ID and signed 32-bit integer input.']
]);
const fields=el('operation-fields'), selector=select('operation');
const fieldIds:Record<string,string>={to:'to',amount:'amount',symbol:'symbol',validator:'validator',uri:'uri',supply:'amount',creatorFeeBps:'fee'};
function domId(name:string){
  const op=selector.value;
  if(name==='name')return ['issueNft','createToken'].includes(op)?'asset-name':'operation-name';
  if(name==='id')return op==='transferNft'?'nft-id':'transaction-id';
  return fieldIds[name]??'op-'+name;
}
const labels:Record<string,string>={
  to:'Recipient address',amount:'Amount in OTH',supply:'Fixed supply in tokens',creatorFeeBps:'Creator fee in basis points (0–500)',
  memo:'Memo · public and optional',payments:'Recipients and amounts in OTH',reference:'Payment reference',
  validator:'Validator',epoch:'Epoch',solution:'Proof number',name:'Asset name',symbol:'Token symbol',
  uri:'Metadata URI · optional',spender:'Spender address',owner:'Owner address',expected:'Current approval revision',
  id:'Original transaction ID',revision:'Latest name revision ID',outputSymbol:'Output token symbol',
  oth:'OTH amount',token:'Token amount',shares:'Pool shares · whole units',minBridge:'Minimum intermediate OTH',
  minOut:'Minimum output',maxCreatorFeeMilliPct:'Fee cap · 1,000 units = 1%',sellFeeCap:'Sell fee cap · 1,000 units = 1%',
  buyFeeCap:'Buy fee cap · 1,000 units = 1%',side:'Order side',expiresAt:'Expires',startsAt:'Start',cliffAt:'First claim',endsAt:'End',
  unlockAt:'Unlock',stages:'Number of stages · 1–24',stage:'Stage number',title:'Title',caption:'Public message or caption',
  recipient:'Public recipient · optional',kind:'File type',previous:'Previous certificate ID · optional',
  message:'Private message · 2,048 UTF-8 bytes max',summary:'Proposal summary',category:'Category',digest:'Specification SHA-256',
  yes:'Your vote',input:'Integer input',code:'WebAssembly file',media:'Media file · optional',certificate:'File to certify',
  swapMode:'Pool creator fee model',policy:'Creator fee destination',charity:'Charity address',beneficiary:'Charity name · optional',split:'Address and basis points per line',
  description:'Description',website:'Website',x:'X profile',telegram:'Telegram',discord:'Discord',logo:'Logo · WebP up to 24 KiB',
  banner:'Banner · WebP up to 72 KiB',tiered:'Fee calculation'
};
const textLimits:Record<string,number>={memo:120,reference:64,name:40,uri:256,title:72,summary:480,caption:1600,message:2048,
  symbol:12,outputSymbol:12,beneficiary:64,description:280,website:240,x:240,telegram:240,discord:240,payments:165888,split:650};
const bytes={logo:24*1024,banner:72*1024,media:1536*1024,certificate:32*1024*1024,code:512};
type FileField=keyof typeof bytes;
const choices:Record<string,string[]>={
  swapMode:['fixed','tiered'],side:['buy','sell'],yes:['yes','no'],kind:['image','video','document','software','audio','other'],
  category:['protocol','treasury','grants','security','community'],policy:['creator','holders','charity','split'],tiered:['fixed','tiered']
};
const timed=['expiresAt','cliffAt','startsAt','endsAt','unlockAt'];
const decimals=['amount','supply','oth','token','minOut','minBridge'];
const selectValue=(name:string)=>select(domId(name)).value;
function addField(name:string,parent:HTMLElement,type:string){
  const wrap=document.createElement('label'),caption=document.createElement('span');
  wrap.id='field-'+name;caption.textContent=labels[name];
  if(name==='amount'&&['burnToken','lockToken','sendToken','approveToken','transferFromToken','swapRoute'].includes(type))caption.textContent='Amount in tokens';
  if(name==='amount'&&type==='fundStream')caption.textContent='Amount in selected currency';
  if(name==='symbol'&&type==='fundStream')caption.textContent='Currency symbol · OTH or token';
  if(name==='name'&&type.endsWith('Name'))caption.textContent='Registered name';
  if(name==='name'&&type==='deploy')caption.textContent='Contract name';
  if(name==='id'&&type==='call')caption.textContent='Contract ID';
  if((name==='oth'||name==='token')&&type.endsWith('Liquidity'))caption.textContent=(type==='addLiquidity'?'Maximum ':'Minimum ')+caption.textContent;
  if(name==='maxCreatorFeeMilliPct'&&type==='swap')caption.textContent='Fee cap · 0–950 units of 0.001%';
  wrap.append(caption);
  let field:HTMLInputElement|HTMLSelectElement|HTMLTextAreaElement;
  if(name==='validator'||Object.hasOwn(choices,name)){
    field=document.createElement('select');
    if(name==='validator')for(let i=1;i<=seats;i++)field.add(new Option('Validator '+i,String(i)));
    else{
      if(['yes','side'].includes(name))field.add(new Option('Choose…',''));
      for(const v of choices[name])field.add(new Option(v[0].toUpperCase()+v.slice(1),v));
    }
  }else{
    field=document.createElement(['payments','split','summary','caption','description','message'].includes(name)?'textarea':'input');
    field.autocomplete='off';field.spellcheck=false;
    field.maxLength=name==='title'&&type==='publish'?80:textLimits[name]??96;
    if(field instanceof HTMLInputElement){
      if(timed.includes(name)){field.type='datetime-local';field.step='0.001';caption.textContent+=' · local time'}
      else if(Object.hasOwn(bytes,name)){
        field.type='file';
        if(name==='code')field.accept='.wasm';
        if(name==='media')field.accept='image/jpeg,image/webp,image/png,video/mp4,video/webm';
        if(name==='logo'||name==='banner')field.accept='image/webp';
      }else if(decimals.includes(name)){field.inputMode='decimal';field.placeholder='0.000000'}
      else if(['expected','creatorFeeBps','sellFeeCap','buyFeeCap','maxCreatorFeeMilliPct','epoch','solution','shares','stages','stage'].includes(name)){
        field.inputMode='numeric';
        if(['creatorFeeBps','sellFeeCap','buyFeeCap','maxCreatorFeeMilliPct'].includes(name))field.value='0';
      }else if(['to','recipient','spender','owner','charity'].includes(name))field.placeholder='OTH…';
      else if(name==='name'&&type.endsWith('Name'))field.placeholder='example.oth';
      else if(name==='id'&&type==='call')field.placeholder='CTR_…';
      else if(name==='symbol'&&type==='fundStream')field.value='OTH';
      else if(['website','x','telegram','discord'].includes(name))field.placeholder='https://';
    }else if(name==='payments')field.placeholder='OTH… 2.5\nOTH… 3.75';
    else if(name==='split')field.placeholder='OTH… 6000\nOTH… 4000';
  }
  field.id=domId(name);
  wrap.append(field);parent.append(wrap);
}
function operation(){
  const type=selector.value,spec=catalog.get(type);
  fields.replaceChildren();say('operation-tip',spec?.hint||'Unsupported operation.');
  if(!spec)return;
  for(const name of spec.fields)addField(name,fields,type);
  if(type==='swap'){
    const side=select(domId('side'));
    const update=()=>{
      el('field-maxCreatorFeeMilliPct').hidden=selectValue('swapMode')==='fixed';
      el('field-amount').firstElementChild!.textContent=side.value==='buy'?'Spend OTH':side.value==='sell'?'Spend tokens':'Input amount';
      el('field-minOut').firstElementChild!.textContent=side.value==='buy'?'Minimum tokens received':side.value==='sell'?'Minimum OTH received':'Minimum output';
    };
    side.onchange=update;select(domId('swapMode')).onchange=update;update();
  }
  if(type==='createToken'){
    for(const k of ['tiered','charity','beneficiary','split'])addField(k,fields,type);
    const update=()=>{
      for(const k of ['charity','beneficiary'])el('field-'+k).hidden=selectValue('policy')!=='charity';
      el('field-split').hidden=selectValue('policy')!=='split';
      el('field-creatorFeeBps').hidden=selectValue('tiered')==='tiered';
    };
    select(domId('policy')).onchange=update;select(domId('tiered')).onchange=update;update();
    const details=document.createElement('details'),title=document.createElement('summary');
    title.textContent='Optional artwork and social links';details.append(title);
    for(const k of ['description','website','x','telegram','discord','logo','banner'])addField(k,details,type);
    fields.append(details);
  }
}
const cap=1_000_000_000_000_000;
function units(raw:string){
  if(!/^(0|[1-9]\d{0,9})(?:\.\d{1,6})?$/.test(raw))throw Error('Enter a decimal amount with up to six decimal places.');
  const [whole,fraction='']=raw.split('.');
  const n=Number(whole)*1e6+Number(fraction.padEnd(6,'0'));
  if(!Number.isSafeInteger(n)||n<1||n>cap)throw Error('Amount must be between 0.000001 and 1 billion.');
  return n;
}
function integer(raw:string,min:number,max:number,label:string){
  const n=Number(raw);
  if(!/^(0|-?[1-9]\d{0,15})$/.test(raw)||!Number.isSafeInteger(n)||n<min||n>max)
    throw Error(label+' must be a whole number between '+min+' and '+max+'.');
  return n;
}
function raw(name:string){
  const field=el(domId(name));
  if(!(field instanceof HTMLInputElement||field instanceof HTMLTextAreaElement||field instanceof HTMLSelectElement))throw Error('Missing field.');
  const text=field.value.trim();
  if(!text.isWellFormed()||/[\p{Cf}\p{Zp}\p{Zl}\p{Cc}]/u.test(text.replaceAll('\n',''))||
    (field instanceof HTMLTextAreaElement&&text.length>field.maxLength))throw Error('Invalid characters in '+labels[name]+'.');
  return text;
}
function destinations(lines:string,source:string,fees=false){
  const rows=lines.split('\n'),seen=new Set<string>();
  if(rows.length>(fees?8:2048)||rows.length<(fees?2:1))throw Error(fees?'Choose 2 to 8 fee recipients.':'Enter 1 to 2,048 payments.');
  let total=0;
  const list=rows.map((line,i)=>{
    const parts=line.trim().split(/[ \t,]+/);
    const [address,value]=parts;
    if(parts.length!==2||!validAddress(address)||(!fees&&source===address)||seen.has(address))
      throw Error('Check address, amount or duplicate on line '+(i+1)+'.');
    seen.add(address);
    const amount=fees?integer(value,1,10000,'Basis points'):units(value);
    if(total>cap-amount)throw Error('The total exceeds the OTH cap.');
    total+=amount;
    return fees?{address,bps:amount}:{to:address,amount};
  });
  if(fees&&total!==10000)throw Error('Fee shares must total exactly 10,000 basis points.');
  return {list,total};
}
const hexLower=(s:unknown)=>typeof s==='string'&&/^[a-f0-9]{64}$/.test(s);
const utf8=new TextEncoder();
async function sha256(data:ArrayBuffer){
  const digest=new Uint8Array(await crypto.subtle.digest('SHA-256',data));
  return Array.from(digest,x=>x.toString(16).padStart(2,'0')).join('');
}
function encode(data:ArrayBuffer){
  const b=new Uint8Array(data);
  let s='';
  for(let i=0;i<b.length;i+=16384)s+=String.fromCharCode(...b.subarray(i,i+16384));
  return btoa(s);
}
function attachment(name:FileField,required=false){
  const f=input(domId(name)).files?.[0];
  if(!f){if(required)throw Error('Select a file first.');return}
  const limit=name==='media'&&f.type.startsWith('image/')?384*1024:bytes[name];
  if(!f.size||f.size>limit)throw Error('File must contain 1 to '+limit+' bytes.');
  if(name==='media'&&!['image/png','image/jpeg','image/webp','video/mp4','video/webm'].includes(f.type))
    throw Error('Choose PNG, JPG, WebP, MP4 or WebM media.');
  if((name==='logo'||name==='banner')&&f.type!=='image/webp')throw Error('Choose WebP artwork.');
  return f;
}
function profileLink(field:string,link:string){
  const hosts:Record<string,string[]>={x:['x.com','twitter.com'],telegram:['t.me','telegram.me'],discord:['discord.com','discord.gg']};
  let url:URL;
  try{url=new URL(link)}catch{throw Error('Enter an HTTPS link for '+labels[field]+'.')}
  if(!link.startsWith('https://')||link.length>240||!/^[\x21-\x7e]+$/.test(link)||/[<>"'\\\x60]/.test(link)||
    url.username||url.password||url.port||!url.hostname.includes('.')||
    (hosts[field]&&(!hosts[field].includes(url.hostname.replace(/^www\./,''))||url.pathname.length<2)))
    throw Error('Enter a valid public HTTPS profile for '+labels[field]+'.');
}
async function tokenDetails(action:Record<string,unknown>,source:string,notes:string[]){
  const mode=selectValue('policy');
  if(!choices.policy.includes(mode)||!choices.tiered.includes(selectValue('tiered')))throw Error('Invalid fee choice.');
  if(selectValue('tiered')==='tiered'){action.tiered=true;action.creatorFeeBps=0}
  notes.push('FEE DESTINATION\n'+mode.toUpperCase());
  if(mode==='charity'){
    const charity=raw('charity'),name=raw('beneficiary');
    if(!validAddress(charity)||charity===source||/[<>]/.test(name))throw Error('Check the charity details.');
    action.feePolicy={mode,charity,...(name?{name}:{})};
    notes.push('CHARITY\n'+(name?name+'\n':'')+charity);
  }else if(mode==='split'){
    const split=raw('split');
    action.feePolicy={mode,shares:destinations(split,source,true).list};
    notes.push('FEE SHARES IN BASIS POINTS\n'+split);
  }
  else if(mode==='holders')action.feePolicy={mode};
  const profile:Record<string,string>={};
  for(const name of ['description','website','x','telegram','discord']){
    const v=raw(name);
    if(!v)continue;
    if(name==='description'){if(/[<>]/.test(v))throw Error('Enter a plain description.')}
    else profileLink(name,v);
    profile[name]=v;
  }
  if(Object.keys(profile).length)notes.push('PUBLIC PROFILE\n'+JSON.stringify(profile,null,2));
  const logo=attachment('logo'),banner=attachment('banner');
  if(logo||banner)notes.push('PUBLIC ARTWORK\n'+[logo?'Logo · '+logo.size+' bytes':'',banner?'Banner · '+banner.size+' bytes':''].filter(Boolean).join('\n'));
  if(logo)profile.logo='data:image/webp;base64,'+encode(await logo.arrayBuffer());
  if(banner)profile.banner='data:image/webp;base64,'+encode(await banner.arrayBuffer());
  if(Object.keys(profile).length)action.profile=profile;
}
function specValue(type:string,k:string,from:string){
  const value=raw(k);
  if(!value&&['memo','caption','recipient','previous','uri'].includes(k))return ['previous','recipient'].includes(k)?undefined:'';
  if(!value)throw Error('Complete '+labels[k]+'.');
  if(timed.includes(k)){
    const ms=new Date(value).getTime();
    if(!Number.isSafeInteger(ms)||ms<=Date.now()||ms>Date.now()+365*86400000)
      throw Error('Choose a future time within 365 days for '+labels[k]+'.');
    return ms;
  }
  if(decimals.includes(k))return units(value);
  if(k==='validator')return integer(value,1,seats,labels[k]);
  if(k==='input')return integer(value,-2147483648,2147483647,labels[k]);
  if(k==='stage'||k==='stages')return integer(value,1,24,labels[k]);
  if(k==='epoch'||k==='expected'||k==='shares')return integer(value,k==='shares'?1:0,Number.MAX_SAFE_INTEGER,labels[k]);
  if(k==='solution')return integer(value,0,4294967295,labels[k]);
  if(k==='creatorFeeBps')return integer(value,0,500,labels[k]);
  if(['sellFeeCap','buyFeeCap','maxCreatorFeeMilliPct'].includes(k))return integer(value,0,type==='swap'?950:5000,labels[k]);
  if(choices[k]){
    if(!choices[k].includes(value))throw Error('Choose '+labels[k]+'.');
    return k==='yes'?value==='yes':value;
  }
  if(['to','recipient','spender','owner'].includes(k)){
    if(!validAddress(value)||(value===from&&k!=='recipient'&&!(k==='to'&&type==='transferFromToken')))
      throw Error('Enter a valid OTH address for '+labels[k]+'.');
  }else if(k==='symbol'||k==='outputSymbol'){
    if(!/^[A-Z][A-Z0-9]{1,11}$/.test(value)||(value==='OTH'&&type!=='fundStream'))throw Error('Check the uppercase token symbol.');
  }else if(k==='id'||k==='revision'||k==='previous'){
    const shape=type==='call'?/^CTR_[A-F0-9]{64}$/:/^[A-F0-9]{64}$/;
    if(!shape.test(value))throw Error('Enter the full uppercase '+labels[k]+'.');
  }else if(k==='name'&&type.endsWith('Name')){
    if(!/^[a-z][a-z0-9]{2,23}\.oth$/.test(value))throw Error('Use a lowercase name like example.oth.');
  }else if(k==='name'&&type==='deploy'){
    if(!/^[A-Za-z0-9 _-]{1,40}$/.test(value))throw Error('Choose a plain contract name.');
  }else if(k==='uri'){
    if(!/^(https|ipfs):\/\/[a-z0-9][a-z0-9.:/_?&=%#~+-]*$/i.test(value))throw Error('Provide an HTTPS or IPFS URI.');
  }else if(k==='digest'){
    if(!hexLower(value))throw Error('Enter the full lowercase SHA-256 digest.');
  }else if(k==='reference'&&type==='requestPay'){
    if(!/^[a-zA-Z0-9_-]{4,48}$/.test(value))throw Error('Use 4–48 letters, numbers, hyphens or underscores.');
  }else if((k!=='caption'&&value.includes('\n'))||(['name','reference','title'].includes(k)&&/[<>]/.test(value)))
    throw Error('Use plain single-line text for '+labels[k]+'.');
  return value;
}
async function buildAction(type:string,source:string){
  const spec=catalog.get(type);
  if(!spec)throw Error('Unknown operation.');
  const action:Record<string,unknown>={network,type},notes:string[]=[];
  let noteKey='';
  for(const k of spec.fields){
    if(['code','media','certificate','policy','message'].includes(k))continue;
    if(k==='creatorFeeBps'&&selectValue('tiered')==='tiered')continue;
    if(k==='swapMode'){
      const mode=selectValue(k);
      if(!choices.swapMode.includes(mode))throw Error('Choose the pool fee model.');
      notes.push(mode==='fixed'?'FIXED CREATOR FEE · PUBLISHED POOL RATE APPLIES':'TIERED CREATOR FEE · CAP REQUIRED');
      continue;
    }
    if(k==='maxCreatorFeeMilliPct'&&type==='swap'&&selectValue('swapMode')==='fixed')continue;
    if(k==='payments'){
      const {list,total}=destinations(raw(k),source);
      action.payments=list;
      notes.push(list.length+' RECIPIENTS · '+amount(total)+' OTH TOTAL');
      continue;
    }
    const v=specValue(type,k,source);
    if(v!==undefined)action[k]=v;
  }
  if(type==='createToken')await tokenDetails(action,source,notes);
  if(type==='publish'||type==='certifyFile'||type==='deploy'){
    const file=type==='publish'?attachment('media'):attachment(type==='deploy'?'code':'certificate',true);
    const data=file?await file.arrayBuffer():utf8.encode(String(action.caption)).buffer;
    if(!data.byteLength)throw Error('Enter a message or select a media file.');
    const digest=await sha256(data);
    if(type==='deploy'){
      const header=new Uint8Array(data,0,Math.min(4,data.byteLength));
      if(header.join(',')!=='0,97,115,109')throw Error('Select a WebAssembly binary.');
      action.code=encode(data);
    }else{
      action.digest=digest;action.size=data.byteLength;
      if(type==='publish'){
        action.mime=file?.type??'text/plain';action.kind=file?file.type.split('/')[0]:'text';
        action.data=file?encode(data):'';
        notes.push('PUBLICATION · '+action.mime+'\n'+JSON.stringify(action.caption));
      }
    }
    notes.push('SHA-256 · '+data.byteLength+' BYTES\n'+digest);
  }
  if(type==='sealedNote'){
    const message=raw('message'),plain=utf8.encode(message);
    if(!plain.length||plain.length>2048)throw Error('Enter 1–2,048 UTF-8 bytes.');
    const additionalData=utf8.encode(JSON.stringify(['OTH/SEALED/1',network,source,action.to]));
    const iv=crypto.getRandomValues(new Uint8Array(12));
    const k=await crypto.subtle.generateKey({name:'AES-GCM',length:256},true,['encrypt']);
    const encrypted=await crypto.subtle.encrypt({name:'AES-GCM',iv,additionalData,tagLength:128},k,plain);
    plain.fill(0);action.iv=encode(iv.buffer);action.ciphertext=encode(encrypted);
    noteKey=encode(await crypto.subtle.exportKey('raw',k));
    notes.push('LOCAL MESSAGE REVIEW\n'+JSON.stringify(message));
  }
  if(type==='transferFromToken'&&action.owner===action.to)throw Error('Choose a recipient other than the owner.');
  if(type==='swapRoute'&&action.symbol===action.outputSymbol)throw Error('Choose different trading symbols.');
  if(type==='createEscrow'&&Number(action.unlockAt)>=Number(action.expiresAt))throw Error('Unlock must precede expiry.');
  if(type==='fundStream'&&!(Number(action.startsAt)<=Number(action.cliffAt)&&Number(action.cliffAt)<=Number(action.endsAt)&&
    Number(action.startsAt)<Number(action.endsAt)))throw Error('Review the start, cliff and end times.');
  if(type==='requestPay'&&Number(action.expiresAt)>Date.now()+86400000)throw Error('Payment requests expire within 24 hours.');
  if(type==='createToken')notes.push('FIXED SUPPLY\n'+amount(Number(action.supply))+' '+action.symbol+
    '\nCREATOR FEE '+(action.tiered?'TIERED':action.creatorFeeBps+' BPS'));
  for(const k of spec.fields){
    const value=action[k];
    if(value===undefined||['payments','code','caption','supply','creatorFeeBps'].includes(k))continue;
    const ticker=k==='oth'||k==='minBridge'?'OTH':k==='token'?action.symbol:
      type==='swap'?((k==='amount')===(action.side==='buy')?'OTH':action.symbol):
      k==='minOut'?action.outputSymbol:action.symbol||'OTH';
    const display=decimals.includes(k)?amount(Number(value))+' '+ticker:timed.includes(k)?
      new Date(Number(value)).toISOString():String(value);
    notes.push((decimals.includes(k)?k:labels[k]).toUpperCase()+'\n'+display);
  }
  return {action,notes,noteKey};
}
// Render only whitelisted, locally assembled fields. Bind the same reviewed
// intent, key, account sequence and parent to simulation and submission.
function intent(r:Review){
  return JSON.stringify({action:r.action,chainId:'orethium-local-1',from:r.key.address,nonce:r.nonce,publicKey:r.key.publicKey},
    (_k,value:unknown)=>value&&typeof value==='object'&&!Array.isArray(value)?
      Object.fromEntries(Object.entries(value).sort(([a],[b])=>a<b?-1:a>b?1:0)):value,2);
}
function current(r:Review){
  if(!key||key!==r.key||key.algorithm!==4||r.action.network!==network||!account||
    account.head.tip!==r.tip||account.account.nonce+1!==r.nonce||!Number.isSafeInteger(r.nonce)||r.nonce<1)
    throw Error('Wallet state changed. Refresh and review again.');
}
function clearApproval(){
  review=undefined;say('summary','');say('intent','');say('secret','');
  el('sealed').hidden=true;
  const details=el('raw-intent');
  if(details instanceof HTMLDetailsElement)details.open=false;
}
function cancelApproval(){clearApproval();dialog.close()}
type Simulation={head:Head;ids:string[];projectedHeight:number;simulation:boolean;submitted:boolean;projectedStateRoot:string};
async function submit(r:Review,manual=false){
  if(key!==r.key||r.key.algorithm!==4||r.action.network!==network)throw Error('Wallet changed.');
  if(manual)current(r);
  const tx=sign(r.key,r.nonce,r.action);
  if(manual){
    note('Checking the signed transaction on the local ledger · '+tx.id);
    const result=await rpc<Simulation>('oth_simulateActions',[r.tip,[tx]]);
    check(result.head);
    if(result.simulation!==true||result.submitted!==false||result.head.tip!==r.tip||
      result.projectedHeight!==result.head.height+1||!hexLower(result.projectedStateRoot)||
      !Array.isArray(result.ids)||result.ids.length!==1||result.ids[0]!==tx.id)
      throw Error('Simulation mismatch. Submission stopped. Check this ID · '+tx.id);
    current(r);
  }
  note('Awaiting a verified receipt for '+tx.id);
  try{
    const receipt=await rpc<{head:Head;ids:string[];previousTip:string}>('oth_submitActions',[r.tip,[tx]]);
    check(receipt.head);
    if(!Array.isArray(receipt.ids)||receipt.ids.length!==1||receipt.ids[0]!==tx.id||receipt.previousTip!==r.tip||receipt.head.tip===r.tip)throw Error();
    if(key===r.key)note('Confirmed in block #'+receipt.head.height+' · '+tx.id);
  }catch{throw Error('Unconfirmed. Inspect the original ID before retrying · '+tx.id)}
  try{await refresh()}catch{clearBalances();say('connection','Receipt confirmed · refresh unavailable')}
}
on('create',()=>access(true));on('open',()=>access(false));on('save',backup);on('lock',lock);
on('more',async()=>{cursor=account?.tokens.next||'';await refresh()});
on('cancel',cancelApproval);
dialog.addEventListener('cancel',clearApproval);
selector.onchange=operation;
on('review',async()=>{
  if(!key||!account||running||busy||dialog.open)return;
  clearApproval();
  const type=selector.value,signer=key,tip=account.head.tip,nonce=account.account.nonce+1;
  busy=true;controls();
  try{
    const {action,notes,noteKey}=await buildAction(type,signer.address);
    const r={action,tip,nonce,key:signer};
    current(r);
    review=r;
    say('summary',[catalog.get(type)!.label.toUpperCase(),...notes,'FROM\n'+signer.address,
      'NETWORK\n'+network,'PARENT BLOCK\n'+tip,'NONCE '+nonce].join('\n\n'));
    say('intent',intent(r));
    el('sealed').hidden=!noteKey;say('secret',noteKey);
    dialog.showModal();dialog.scrollTop=0;
  }finally{busy=false}
});
on('send',async()=>{
  if(!review||!dialog.open||running||busy)return;
  const r=review;
  if(el('intent').textContent!==intent(r)){cancelApproval();throw Error('Review changed. Prepare the operation again.')}
  cancelApproval();busy=true;controls();
  if(r.action.type==='sealedNote')operation();
  try{await submit(r,true)}finally{busy=false}
});
const delay=(ms:number)=>new Promise<void>(ok=>setTimeout(ok,ms));
function mine(hex:string,bits:number,roundId:number){
  return new Promise<number|undefined>((resolve,reject)=>{
    const w=new Worker('/pow-worker.js');worker=w;
    const timer=setInterval(()=>{if(round!==roundId)finish()},250);
    function finish(value?:number){clearInterval(timer);w.terminate();if(worker===w)worker=undefined;resolve(value)}
    w.onerror=()=>{clearInterval(timer);w.terminate();reject(Error('Mining worker failed.'))};
    w.onmessage=({data})=>{
      if(round!==roundId)return finish();
      if(Number.isInteger(data.solution))return finish(data.solution);
      if(data.finished)return finish();
      say('mining','CPU active · '+Number(data.attempts).toLocaleString('en-US')+' attempts · Stop to end automatic claims.');
    };
    w.postMessage({hex,bits,start:crypto.getRandomValues(new Uint32Array(1))[0]});
  });
}
async function begin(paired:boolean){
  const current=key;
  if(!current||busy||running||!account)return;
  const ticket=++round;
  running=true;controls();
  try{
    if(paired){
      const pair=await rpc<Pair>('oth_openWorker',[current.address]);
      if(ticket!==round){await rpc('oth_closeWorker',[pair.owner]);return}
      owner=pair.owner;
      if(pair.file.network!==network||pair.file.from!==current.address||pair.file.port!==Number(location.port))throw Error('Pair mismatch.');
      save('oth-worker.json',pair.file);
      say('command','oth mine oth-worker.json '+genesis+' 1');
      el('command').closest('details')!.open=true;
    }
    while(ticket===round&&key===current){
      const next=await rpc<Projection>('oth_walletJob',[current.address,owner]);
      if(ticket!==round)break;
      check(next.head);
      const job=next.job;
      if(!job||!next.challenge){
        if(next.emission.closed)throw Error('Emission closed.');
        say('mining','Waiting for the next reward slot. Automatic claims are enabled.');
        await delay(5000);continue;
      }
      if(job.network!==network||job.from!==current.address)throw Error('Job mismatch.');
      let solution=next.solution;
      if(!paired){
        const value=await mine(next.challenge,job.networkBits??18,ticket);
        if(value===undefined||ticket!==round)continue;
        solution=value;
      }
      if(solution===null){say('mining','Paired · waiting for a proof from the local worker.');await delay(1500);continue}
      const fresh=await rpc<Projection>('oth_walletJob',[current.address,owner]);
      if(ticket!==round)break;
      check(fresh.head);
      if(fresh.challenge!==next.challenge||fresh.job?.networkBits!==job.networkBits)continue;
      say('mining','Signing the claim for this wallet.');
      await submit({key:current,tip:fresh.head.tip,nonce:job.nonce,action:{type:'mine',network,epoch:job.epoch,solution}});
    }
  }finally{if(ticket===round)stop()}
}
on('start',()=>begin(false));on('pair',()=>begin(true));on('stop',stop);
for(const event of ['pointerdown','keydown'])addEventListener(event,()=>{idle=Date.now()});
setInterval(()=>{if(key&&!running&&Date.now()-idle>=300000)lock()},5000);
addEventListener('pagehide',lock);
const groups=new Map<string,HTMLOptGroupElement>();
for(const [id,spec] of catalog){
  let opt=groups.get(spec.group);
  if(!opt){
    opt=document.createElement('optgroup');opt.label=spec.group;groups.set(spec.group,opt);selector.append(opt);
  }
  opt.append(new Option(spec.label,id));
}
el('site-links').hidden=location.pathname==='/';
if(location.pathname==='/staking')select('operation').value='stake';
if(location.hash==='#create-token')select('operation').value='createToken';
operation();
controls();void schedule();
