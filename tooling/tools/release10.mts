interface Card {format:string;key:string;proof:string}
interface Panel {format:string;threshold:number;keys:string[]}
interface Approval {position:number;signature:string}
interface Proposal {
  format:string; version:string; panel:string; sequence:number; sourceSHA256:string;
  created:number; notBefore:number; expires:number; artifacts:{name:string,bytes:number,sha256:string}[];
}
type Bundle = {panel:Panel,proposal:Proposal,approvals:Approval[]};
type ReviewContext = {panel:Panel,pin:string,time?:number};
// Local, detached software attestations. No network, installation or activation.
// Four dedicated signers. Never use validator, treasury, wallet or pool keys.
import {createHash,randomBytes} from 'node:crypto';
import {lstatSync,mkdirSync,mkdtempDisposableSync,readFileSync,writeFileSync,
  readdirSync,realpathSync,fsyncSync,openSync,closeSync} from 'node:fs';
import {open} from 'node:fs/promises';
import {basename,dirname,join,relative,resolve,isAbsolute,sep} from 'node:path';
import {tmpdir} from 'node:os';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {canonical,check,committee,ids,verifyValidator,threshold} from '../network/protocol.mjs';
import {FAST,HybridVerifier,generateBundle,envelopeSigner} from '../ledger/envelope.mjs';
import {openVault,protect,unprotect} from '../services/vault.mjs';
import {manifest,version} from '../release-tools/checks.mjs';

const root=realpathSync(fileURLToPath(new URL('../',import.meta.url)));
const role='software-attestation-v1';
const h=3600;
const format='OTH-LOCAL-RELEASE-1';
const now=()=>Math.floor(Date.now()/1000);
const hex=(s: string)=>typeof s==='string'&&/^[0-9a-f]{64}$/.test(s);
const positive=(n: number)=>Number.isSafeInteger(n)&&n>0;
const bytes=(tag: string,item:unknown)=>Buffer.from('ORETHIUM/SOFTWARE/1/'+tag+'\0'+canonical(item));
const digest=(tag: string,item:unknown)=>createHash('sha3-256').update(bytes(tag,item)).digest('hex');
const exact=(value:object,fields: string)=>check(value&&Object.getPrototypeOf(value)===Object.prototype&&
  Object.keys(value).sort().join(' ')===fields,'Unexpected attestation fields');
const cmp=(a:{name:string},b:{name:string})=>a.name===b.name?0:a.name<b.name?-1:1;
const filename=(name: string)=>typeof name==='string'&&/^Orethium-[a-zA-Z0-9._-]{1,128}\.(?:apk|zip|html|txt|pdf|json|exe)$/.test(name);
const proposalId=(p:Proposal)=>digest('PROPOSAL',p);
const memberBytes=(position: number,p:Proposal)=>bytes('APPROVAL',[position,p]);

function read(file:string){
  const info=lstatSync(file);
  check(info.isFile()&&info.size<=512*1024,'Require a regular JSON record up to 512 KiB');
  const raw=readFileSync(file);
  check(raw.length===info.size,'Changed file while reading');
  return JSON.parse(new TextDecoder('utf8',{fatal:true}).decode(raw));
}
function save(file:string,data:unknown){
  check(typeof file==='string'&&file.endsWith('.json'),'Supply a new .json output file');
  const fd=openSync(file,'wx',0o600);
  try{writeFileSync(fd,JSON.stringify(data,null,2)+'\n');fsyncSync(fd)}
  finally{closeSync(fd)}
}
function privateDirectory(directory: string,fresh:boolean){
  const dir=resolve(directory);
  const parent=realpathSync(dirname(dir));
  const rel=relative(root,join(parent,basename(dir)));
  check(rel==='..'||rel.startsWith('..'+sep)||isAbsolute(rel),'Keep release keys outside the source tree');
  if(fresh)mkdirSync(dir,{mode:0o700});
  const info=lstatSync(dir);
  check(info.isDirectory()&&(process.platform==='win32'||(info.mode&0o077)===0),'Expected a private signer directory');
  for(const file of fresh?[]:['vault.oth','signer.json']){
    check(lstatSync(join(dir,file)).isFile(),'Missing release signer files');
  }
  return dir;
}
function secret<T>(directory: string,password:string|undefined,fresh: boolean,operation:(dir:string,key:Buffer)=>T){
  const dir=privateDirectory(directory,fresh);
  const vault=openVault(dir,password);
  try{
    check(fresh!==vault.existing,'Unexpected vault state');
    const key=vault.derive(role);
    try{return operation(dir,key)}
    finally{key.fill(0)}
  }finally{vault.close()}
}
function checkCard(card:Card){
  exact(card,'format key proof');
  check(card.format==='OTH-RELEASE-MEMBER-1','Unsupported release card');
  // An individual card must have a canonical suite-04 public key and both signatures.
  const {key,proof}=card;
  check(typeof key==='string'&&key.length<=2700,'Invalid release card');
  const raw=Buffer.from(key,'base64');
  check(raw.toString('base64')===key&&raw[0]===FAST,'Wrong release key suite');
  const verifier=new HybridVerifier(raw);
  check(verifyValidator(verifier,bytes('ENROLL',key),proof),'Invalid release enrollment');
  return key;
}

export function enroll(directory: string,password: string|undefined){
  return secret(directory,password,true,(dir: string,key)=>{
    const pair=generateBundle(FAST);
    const clear=Buffer.from(pair.privateKey);
    try{
      const signer=envelopeSigner(FAST,pair.publicKey,pair.privateKey);
      const card={format:'OTH-RELEASE-MEMBER-1',key:pair.publicKey,proof:signer.sign(bytes('ENROLL',pair.publicKey))};
      checkCard(card);
      save(join(dir,'signer.json'),{key:pair.publicKey,sealed:protect(key,role,clear)});
      save(join(dir,'public.json'),card);
      return card;
    }finally{clear.fill(0)}
  });
}
function inspectPanel(panel:Panel,pin: string){
  exact(panel,'format keys threshold');
  check(panel.format==='OTH-RELEASE-PANEL-1'&&panel.threshold===threshold,'Invalid panel policy');
  const members=committee(panel.keys);
  check(members.every((member:{tag:number})=>member.tag===FAST),'Require exclusively suite 04 identities');
  check(hex(pin)&&digest('PANEL',panel)===pin,'Untrusted release panel');
  return members;
}
export function createPanel(cards:Card[]){
  check(Array.isArray(cards)&&cards.length===4,'Require four independent enrollment cards');
  const panel={format:'OTH-RELEASE-PANEL-1',threshold,keys:cards.map(checkCard)};
  const pin=digest('PANEL',panel);
  inspectPanel(panel,pin);
  return {panel,pin};
}

// Files are hashed without unpacking them or evaluating their contents.
async function scan(directory: string,names:string[]){
  check(lstatSync(directory).isDirectory(),'Use a regular release folder');
  check(names.length>=1&&names.length<=64&&names.every(filename)&&
    new Set(names.map((n: string)=>n.toLowerCase())).size===names.length,'Invalid or duplicate artifact names');
  const result=[];
  for(const name of names){
    const path=join(directory,name);
    const before=lstatSync(path);
    check(before.isFile()&&before.size>0&&before.size<=2**32,'Expected a non-empty regular artifact up to 4 GiB');
    const fd=await open(path,'r');
    try{
      const start=await fd.stat();
      check(start.isFile()&&start.dev===before.dev&&start.ino===before.ino&&start.size===before.size,
        'Artifact changed before reading');
      const hash=createHash('sha256');
      let count=0;
      for await(const chunk of fd.createReadStream({autoClose:false,end:start.size-1})){
        hash.update(chunk);count+=chunk.length;
      }
      const end=await fd.stat();
      check(count===start.size&&end.size===start.size&&end.mtimeMs===start.mtimeMs,'Artifact changed during review');
      result.push({name,bytes:count,sha256:hash.digest('hex')});
    }finally{await fd.close()}
  }
  return result.sort(cmp);
}
function inspectProposal(p:Proposal,pin: string,time: number){
  exact(p,'artifacts created expires format notBefore panel sequence sourceSHA256 version');
  check(p.format===format&&p.version===version&&p.panel===pin&&positive(p.sequence)&&hex(p.sourceSHA256),
    'Wrong version, panel or sequence');
  check(positive(time)&&positive(p.created)&&positive(p.notBefore)&&positive(p.expires)&&
    p.created<=time&&p.notBefore-p.created>=h&&p.notBefore<p.expires&&p.expires-p.created<=30*24*h&&
    time<p.expires,'Invalid or expired release window');
  check(Array.isArray(p.artifacts)&&p.artifacts.length>0&&p.artifacts.length<=64,'Invalid artifact count');
  const seen=new Set();
  for(const [i,row] of p.artifacts.entries()){
    exact(row,'bytes name sha256');
    check(filename(row.name)&&!seen.has(row.name.toLowerCase())&&(!i||cmp(p.artifacts[i-1],row)<0)&&
      positive(row.bytes)&&row.bytes<=2**32&&hex(row.sha256),'Invalid artifact list');
    seen.add(row.name.toLowerCase());
  }
}
export async function draft({panel,pin,sequence,directory,names,time=now()}:ReviewContext&{sequence:number,directory:string,names:string[]}){
  inspectPanel(panel,pin);
  const artifacts=await scan(directory,names);
  const proposal={format,version,panel:pin,sequence,sourceSHA256:manifest().sha256,artifacts,
    created:time,notBefore:time+h,expires:time+7*24*h};
  inspectProposal(proposal,pin,time);
  return {proposal,id:proposalId(proposal)};
}

async function matchFiles(p:Proposal,directory: string){
  check(p.sourceSHA256===manifest().sha256,'Source manifest changed');
  const files=await scan(directory,p.artifacts.map(a=>a.name));
  check(canonical(p.artifacts)===canonical(files),'Release file digest mismatch');
}
function reserve(dir: string,p:Proposal,id:string){
  const prefix='intent-'+p.panel+'-';
  const previous=readdirSync(dir).filter(name=>name.startsWith(prefix));
  for(const file of previous){
    const n=file.slice(prefix.length,-5);
    check(/^[1-9][0-9]*$/.test(n)&&file.endsWith('.json')&&positive(Number(n)),'Malformed local approval history');
    check(Number(n)<=p.sequence,'Release sequence moved backwards');
  }
  const name=prefix+p.sequence+'.json';
  const path=join(dir,name);
  if(previous.includes(name)){
    check(read(path).id===id,'Already approved another package at this sequence');
  }else save(path,{id});
}
export async function approve({signerDir,password,panel,pin,proposal,id,directory,time=now()}:ReviewContext&{signerDir:string,password:string|undefined,proposal:Proposal,id:string,directory:string}){
  // Snapshot all authorization inputs before the first asynchronous file read.
  const p=structuredClone(proposal),roster=structuredClone(panel);
  const members=inspectPanel(roster,pin);
  inspectProposal(p,pin,time);
  check(hex(id)&&proposalId(p)===id,'Approval requires the exact reviewed proposal ID');
  await matchFiles(p,directory);
  return secret(signerDir,password,false,(dir: string,key)=>{
    const record=read(join(dir,'signer.json'));
    exact(record,'key sealed');
    const position=roster.keys.indexOf(record.key)+1;
    check(ids.includes(position),'Signer is not on this panel');
    const clear=unprotect(key,role,record.sealed);
    try{
      const signer=envelopeSigner(FAST,record.key,clear.toString('utf8'));
      reserve(dir,p,id);
      const signature=signer.sign(memberBytes(position,p));
      check(verifyValidator(members[position-1],memberBytes(position,p),signature),'Signing failed');
      return {position,signature};
    }finally{clear.fill(0)}
  });
}
export function assemble({panel,pin,proposal,approvals,time=now()}:ReviewContext&{proposal:Proposal,approvals:Approval[]}){
  const members=inspectPanel(panel,pin);
  inspectProposal(proposal,pin,time);
  check(Array.isArray(approvals)&&approvals.length>=threshold&&approvals.length<=ids.length,
    'Three or four separate release approvals required');
  const seen=new Set();
  for(const record of approvals){
    exact(record,'position signature');
    const {position,signature}=record;
    check(ids.includes(position)&&!seen.has(position),'Invalid or duplicate release identity');
    check(verifyValidator(members[position-1],memberBytes(position,proposal),signature),'Invalid release approval');
    seen.add(position);
  }
  return {panel,proposal,approvals};
}
export async function verify({bundle,pin,minimumSequence,directory,time=now()}:{bundle:Bundle,pin:string,minimumSequence:number,directory:string,time?:number}){
  const copy=structuredClone(bundle);
  exact(copy,'approvals panel proposal');
  const {proposal:p,approvals}=assemble({...copy,pin,time});
  check(positive(minimumSequence)&&p.sequence>=minimumSequence,'Release sequence below the trusted minimum');
  check(time>=p.notBefore,'Release observation period is active');
  await matchFiles(p,directory);
  return {scope:'Detached software review only',id:proposalId(p),pin,sequence:p.sequence,
    version:p.version,approvals:approvals.length,artifacts:p.artifacts,sourceSHA256:p.sourceSHA256,
    expires:p.expires,automaticallyInstalled:false,publicLaunch:false};
}

async function demo(){
  const temp=mkdtempDisposableSync(join(tmpdir(),'orethium-release-'));
  try{
    const dirs=ids.map(i=>join(temp.path,'member-'+i));
    const passwords=ids.map(()=>randomBytes(32).toString('hex'));
    const {panel,pin}=createPanel(dirs.map((dir,i)=>enroll(dir,passwords[i])));
    const names=['Orethium-Fixture.txt'];
    writeFileSync(join(temp.path,names[0]),'Disposable software attestation test. No deployed software.');
    const inputs={panel,pin,sequence:1,time:now(),directory:temp.path,names};
    const prepared=await draft(inputs);
    const approvals=[];
    for(const [i,signerDir] of dirs.slice(0,3).entries())
      approvals.push(await approve({...inputs,...prepared,password:passwords[i],signerDir}));
    const bundle=assemble({...inputs,...prepared,approvals});
    const receipt=await verify({bundle,pin,minimumSequence:1,directory:temp.path,time:inputs.time+h});
    return {...receipt,scope:'Disposable local keys and fixture. Simulated observation clock. No actual release signed.'};
  }finally{temp.remove()}
}
/** @param {string[]} argv */
async function cli([action,...args]:string[]){
  const pass=process.env.OTH_RELEASE_PASSWORD;
  if(action==='demo'&&args.length===0)return demo();
  if(action==='init'&&args.length===1){
    const card=enroll(args[0],pass);
    return {public:join(args[0],'public.json'),fingerprint:digest('CARD',card)};
  }
  if(action==='panel'&&args.length===5){
    const {pin,panel}=createPanel(args.slice(1).map(read));
    save(args[0],panel);return {pin};
  }
  if(action==='draft'&&args.length>=6){
    const [panelFile,pin,n,directory,out,...names]=args;
    check(/^[1-9][0-9]*$/.test(n),'Use a positive integer sequence');
    const {proposal,id}=await draft({panel:read(panelFile),pin,sequence:Number(n),directory,names});
    save(out,proposal);return {id,proposal};
  }
  if(action==='approve'&&args.length===7){
    const [signerDir,panelFile,pin,draftFile,id,directory,out]=args;
    const approval=await approve({signerDir,panel:read(panelFile),pin,proposal:read(draftFile),id,directory,password:pass});
    save(out,approval);return {position:approval.position,id};
  }
  if(action==='assemble'&&[7,8].includes(args.length)){
    const [panelFile,pin,draftFile,out,...voters]=args;
    const bundle=assemble({panel:read(panelFile),pin,proposal:read(draftFile),approvals:voters.map(read)});
    save(out,bundle);return {id:proposalId(bundle.proposal),approvals:bundle.approvals.length};
  }
  if(action==='verify'&&args.length===4){
    const [bundleFile,pin,n,directory]=args;
    check(/^[1-9][0-9]*$/.test(n),'Use a trusted minimum sequence');
    return verify({bundle:read(bundleFile),pin,minimumSequence:Number(n),directory});
  }
  throw Error('Use demo, init, panel, draft, approve, assemble or verify. See tools/ATTESTATIONS.md.');
}
if(process.argv[1]&&pathToFileURL(process.argv[1]).href===import.meta.url)
  cli(process.argv.slice(2)).then(result=>console.log(JSON.stringify(result,null,2)))
    .catch(error=>{console.error(error.message);process.exitCode=1});
