import type { KeyObject } from 'node:crypto';
export interface Enrollment {
  id:number; profile?:'testnet'; peerHost?:string; peerPort:number; apiPort:number;
  validatorSuite:number; publicKey:string; kem:string; proof:string;
}
type LocalizedEnrollment = Enrollment & {peerHost:string};
export interface Checkpoint {
  root:string; initialKeys:string[]; plan:string; height:number;
  hash:string; sequence:number; mandate?:string;
}
export interface OperatorPlan {
  protocol:string; apiHost?:string; scope?:string; host?:string; validatorSuite:number;
  quorum:number; treasury:string; members:Enrollment[]; network:string;
  genesisHash:string; previous?:Checkpoint;
}
export interface Approval {id:number; pin:string; capsules:Record<number,string>; signature:string}
interface LocalApproval {proposal:OperatorPlan; approval:Approval; box:ReturnType<typeof seal>}

// Each command touches only one private directory. Other participants provide
// signed enrollment cards and approvals containing public KEM ciphertexts.
import {
  createCipheriv,createDecipheriv,createHash,createPrivateKey,createPublicKey,
  decapsulate,encapsulate,generateKeyPairSync,randomBytes,scryptSync
} from 'node:crypto';
import {mkdirSync,readFileSync,writeFileSync,existsSync} from 'node:fs';
import {join} from 'node:path';
import {addressFromPublicKey,applyBlock,createDevGenesis,validAddress} from '../ledger/index.mjs';
import {FAST,HybridVerifier,envelopeSigner,generateBundle} from '../ledger/envelope.mjs';
import {canonical,check,committee,committeeIds,genesisBlock,identity,quorumFor,validatorSignature,verifyValidator} from './protocol.mjs';
import {Journal} from './journal.mjs';
import {PRIVATE_PROTOCOL,endpointScope,privateRoutes} from './private-endpoints.mjs';

// A new, explicitly typed enrollment. Do not reinterpret old ML-only cards
// or a partially signed approval as a member of a dual-signature committee.
const protocol='orethium-loopback-servers/2';
const bytes=(tag:string,data:unknown,domain:string=protocol)=>Buffer.from(domain+'/'+tag+'\0'+canonical(data));
const cardProtocol=(card:object)=>Object.hasOwn(card,'peerHost')?PRIVATE_PROTOCOL:protocol;
export const fingerprint=(plan:OperatorPlan)=>createHash('sha3-256').update(bytes('configuration',plan,plan.protocol)).digest('hex');
const b64=(value:Buffer)=>value.toString('base64');
function decode(text:unknown,size?:number) {
  check(typeof text==='string','Expected base64 field');
  const data=Buffer.from(text,'base64');
  check(b64(data)===text && (!size || data.length===size),'Malformed encoded field');
  return data;
}
function load(file:string) {
  const data=readFileSync(file);
  check(data.length<=512*1024,'Ceremony file too large');
  return JSON.parse(data.toString('utf8'));
}
function save(file:string,data:unknown) {
  writeFileSync(file,JSON.stringify(data,null,2)+'\n',{mode:0o600,flag:'wx'});
}
function exact(value:object,names:string[]) {
  check(value && Object.getPrototypeOf(value)===Object.prototype &&
    canonical(Object.keys(value).sort())===canonical(names.sort()),'Unexpected ceremony fields');
}
const spki=(key:KeyObject)=>b64(key.export({format:'der',type:'spki'}));
const pkcs8=(key:KeyObject)=>b64(key.export({format:'der',type:'pkcs8'}));
function pub(text:string,type:string) {
  const key=createPublicKey({format:'der',type:'spki',key:decode(text)});
  check(key.asymmetricKeyType===type && spki(key)===text,'Invalid enrollment public key');
  return key;
}
function derive(password:Buffer,salt:Buffer) {
  check(password.length>=14 && password.length<=1024,'Use a passphrase of 14 to 1024 UTF-8 bytes');
  return scryptSync(password,salt,32,{N:65536,r:8,p:2,maxmem:96*1024*1024});
}
function seal(key:Buffer,context:Buffer,data:unknown) {
  const nonce=randomBytes(12);
  const cipher=createCipheriv('aes-256-gcm',key,nonce);
  cipher.setAAD(context);
  const body=Buffer.concat([cipher.update(JSON.stringify(data),'utf8'),cipher.final()]);
  return {nonce:b64(nonce),body:b64(body),tag:b64(cipher.getAuthTag())};
}
function unseal(key:Buffer,context:Buffer,box:ReturnType<typeof seal>) {
  try {
    const decipher=createDecipheriv('aes-256-gcm',key,decode(box.nonce,12));
    decipher.setAAD(context);
    decipher.setAuthTag(decode(box.tag,16));
    const clear=Buffer.concat([decipher.update(decode(box.body)),decipher.final()]);
    try { return JSON.parse(clear.toString('utf8')); }
    finally { clear.fill(0); }
  } catch { throw Error('Incorrect passphrase or damaged encrypted material'); }
}
function openIdentity(dir:string,password:Buffer) {
  const card:Enrollment=load(join(dir,'enrollment.json'));
  inspectCard(card);
  const vault=load(join(dir,'keys.enc.json'));
  const key=derive(password,decode(vault.salt,32));
  try {
    const privateKeys=unseal(key,bytes('keys',card,cardProtocol(card)),vault.box);
    function unlock(name:"kem",expected:string) {
      const data=decode(privateKeys[name]);
      try {
        const signer=createPrivateKey({key:data,format:'der',type:'pkcs8'});
        check(spki(createPublicKey(signer))===expected,'Private identity mismatch');
        return signer;
      } finally { data.fill(0); }
    }
    exact(privateKeys,['validatorSuite','signer','kem']);
    check(privateKeys.validatorSuite===FAST,'Expected suite 04 encrypted signing keys');
    const signer=envelopeSigner(FAST,card.publicKey,privateKeys.signer);
    return {card,key,signer,kem:unlock('kem',card.kem)};
  } catch (error) { key.fill(0); throw error; }
}
function validatePorts(peerPort:number,apiPort:number) {
  for (const n of [peerPort,apiPort]) check(Number.isInteger(n) && n>=1024 && n<=65535,'Use ports 1024 to 65535');
  check(peerPort!==apiPort,'Peer and API ports must differ');
}
function signerProof(publicKey:string,message:Buffer,signature:string) {
  try {
    const key=new HybridVerifier(decode(publicKey));
    return key.tag===FAST && verifyValidator(key,message,signature);
  } catch { return false; }
}
function inspectCard(card:Enrollment) {
  check(card && typeof card==='object','Expected an enrollment card');
  const extra=cardProtocol(card)===PRIVATE_PROTOCOL?['peerHost']:[];
  if (Object.hasOwn(card,'profile')) {
    check(card.profile==='testnet','Unexpected enrollment profile');
    extra.push('profile');
  }
  exact(card,['id','peerPort','apiPort','validatorSuite','publicKey','kem','proof',...extra]);
  if (cardProtocol(card)===PRIVATE_PROTOCOL) endpointScope(card.peerHost);
  const {proof,...body}=card;
  const ids=committeeIds(card.profile==='testnet'?7:4);
  check(ids.includes(card.id),'Choose a validator number from 1 to '+ids.length);
  check(card.validatorSuite===FAST,'Expected suite 04 enrollment');
  validatePorts(card.peerPort,card.apiPort);
  pub(card.kem,'ml-kem-768');
  check(signerProof(card.publicKey,bytes('enroll',body,cardProtocol(card)),proof),'Invalid enrollment proof');
}
export function initialize(dir:string,id:number,peerPort:number,apiPort:number,password:Buffer,count=4) {
  return enroll(dir,id,peerPort,apiPort,password,{},count);
}
export function initializePrivate(dir:string,id:number,peerHost:string,peerPort:number,apiPort:number,password:Buffer,count=4) {
  endpointScope(peerHost);
  return enroll(dir,id,peerPort,apiPort,password,{peerHost},count);
}
function enroll(dir:string,id:number,peerPort:number,apiPort:number,password:Buffer,endpoint:{peerHost?:string},count:number) {
  const ids=committeeIds(count);
  check(ids.includes(id),'Choose a validator number from 1 to '+ids.length);
  const profile:Pick<Enrollment,"profile">=count===7?{profile:'testnet'}:{};
  validatePorts(peerPort,apiPort);
  const salt=randomBytes(32);
  const key=derive(password,salt);
  try {
    const bundle=generateBundle(FAST);
    const signer=envelopeSigner(FAST,bundle.publicKey,bundle.privateKey);
    const kem=generateKeyPairSync('ml-kem-768');
    const card:Omit<Enrollment,"proof">&{proof?:string}={id,...profile,...endpoint,peerPort,apiPort,validatorSuite:FAST,publicKey:bundle.publicKey,kem:spki(kem.publicKey)};
    const domain=cardProtocol(card);
    card.proof=validatorSignature(signer,bytes('enroll',card,domain));
    const box=seal(key,bytes('keys',card,domain),{validatorSuite:FAST,signer:bundle.privateKey,kem:pkcs8(kem.privateKey)});
    mkdirSync(dir,{mode:0o700});
    save(join(dir,'keys.enc.json'),{salt:b64(salt),box});
    save(join(dir,'enrollment.json'),card);
    return {id,...profile,...endpoint,peerPort,apiPort,validatorSuite:FAST,identity:identity(card.publicKey),publicFile:'enrollment.json'};
  } finally { key.fill(0); }
}
export function configuration(treasury:string,cards:Enrollment[],previous?:Checkpoint):OperatorPlan {
  check(validAddress(treasury) && Array.isArray(cards),
    'Use a checksummed treasury address and public enrollment cards');
  const quorum=quorumFor(cards.length);
  const members=[...cards].sort((a,b)=>a.id-b.id);
  members.forEach((member,i)=>{
    inspectCard(member);
    check(member.id===i+1,'Missing or duplicate enrollment');
    check((member.profile==='testnet')===(members.length===7),'Card does not match committee profile');
  });
  check(new Set(members.flatMap(m=>[m.peerPort,m.apiPort])).size===2*members.length,'Use distinct peer and API ports');
  check(new Set(members.map(m=>m.kem)).size===members.length,'Duplicate KEM identity');
  const domain=cardProtocol(members[0]);
  check(members.every(m=>cardProtocol(m)===domain),'Cannot mix validator protocols');
  const binding=domain===PRIVATE_PROTOCOL
    ? {apiHost:'127.0.0.1',scope:privateRoutes(members as LocalizedEnrollment[]).scope}
    : {host:'127.0.0.1'};
  const publicKeys=members.map(m=>m.publicKey);
  committee(publicKeys);
  if (previous!==undefined) {
    check(!publicKeys.some(key=>addressFromPublicKey(key)===treasury),'Treasury cannot serve as successor');
    const mandate=Object.hasOwn(previous,'mandate');
    exact(previous,['root','plan','height','hash','sequence','initialKeys',...(mandate?['mandate']:[])]);
    if(mandate) check(typeof previous.mandate==='string'&&/^[0-9A-F]{64}$/.test(previous.mandate),
      'Use the exact uppercase proposal transaction ID');
    const {root,plan,height,hash,sequence,initialKeys}=previous;
    check(Array.isArray(initialKeys) && initialKeys.length===members.length,'Handoff cannot change committee size');
    check([root,plan,hash].every(s=>typeof s==='string' && /^[a-f0-9]{64}$/.test(s)) &&
      Number.isSafeInteger(height) && height>0 && Number.isSafeInteger(sequence) && sequence>0 &&
      committee(initialKeys).every(k=>k.tag===FAST),'Malformed predecessor checkpoint');
  }
  const keys=previous?.initialKeys??publicKeys;
  const genesis=createDevGenesis(treasury,keys);
  return {protocol:domain,...binding,validatorSuite:FAST,quorum,treasury,members,network:genesis.network,
    genesisHash:genesisBlock(genesis,keys).hash,...(previous?{previous}:{})};
}
export function plan(treasury:string,out:string,files:string[]) {
  const proposal=configuration(treasury,files.map(load));
  save(out,proposal);
  return {pin:fingerprint(proposal),validatorSuite:FAST,treasury,network:proposal.network,genesis:proposal.genesisHash,
    scope:proposal.scope??'loopback',quorum:proposal.quorum,
    members:proposal.members.map(m=>({id:m.id,peerHost:m.peerHost??'127.0.0.1',peerPort:m.peerPort,apiPort:m.apiPort,identity:identity(m.publicKey)}))};
}
export function inspectPlan(proposal:OperatorPlan,pin:string) {
  check(canonical(proposal)===canonical(configuration(proposal.treasury,proposal.members,proposal.previous)),
    'Unexpected configuration, version or genesis');
  check(fingerprint(proposal)===pin,'Configuration pin mismatch');
}
export function approve(dir:string,file:string,pin:string,password:Buffer) {
  const proposal:OperatorPlan=load(file);
  inspectPlan(proposal,pin);
  const path=join(dir,'approval.enc.json');
  check(!existsSync(path),'Already approved a configuration for this key');
  const {card,key,signer}=openIdentity(dir,password);
  try {
    const {id}=card;
    check(canonical(proposal.members[id-1])===canonical(card),'This enrollment is absent from the plan');
    const outbound:Record<number,string>={},capsules:Record<number,string>={};
    for (const member of proposal.members) if (member.id>id) {
      const {ciphertext,sharedKey}=encapsulate(pub(member.kem,'ml-kem-768'));
      outbound[member.id]=b64(sharedKey);
      sharedKey.fill(0);
      capsules[member.id]=b64(ciphertext);
    }
    const approval:{id:number,pin:string,capsules:Record<number,string>,signature?:string}={id,pin,capsules};
    approval.signature=validatorSignature(signer,bytes('approve',approval,proposal.protocol));
    save(path,{proposal,approval,box:seal(key,bytes('outbound',approval,proposal.protocol),outbound)});
    save(join(dir,'approval.json'),approval);
    return {id,pin,publicFile:'approval.json'};
  } finally { key.fill(0); }
}
export function inspectApprovals(local:{proposal:OperatorPlan;approval:Approval},approvals:Approval[]) {
  const {proposal,approval}=local;
  inspectPlan(proposal,approval.pin);
  const ids=committeeIds(proposal.members.length);
  check(Array.isArray(approvals) && approvals.length===ids.length,
    ids.length===4?'Four approval files required':'Seven approval files required');
  for(const [i,record] of approvals.entries()){
    exact(record,['id','pin','capsules','signature']);
    const {signature,...body}=record;
    check(record.id===i+1 && record.pin===approval.pin,'Missing or mismatched approval');
    exact(record.capsules,ids.filter(n=>n>record.id).map(String));
    for (const ciphertext of Object.values(record.capsules)) decode(ciphertext,1088);
    check(signerProof(proposal.members[i].publicKey,bytes('approve',body,proposal.protocol),signature),
      'Invalid configuration approval');
  }
  check(canonical(approvals[approval.id-1])===canonical(approval),'Local approval mismatch');
}
export function install(dir:string,files:string[]) {
  const local:LocalApproval=load(join(dir,'approval.enc.json'));
  const approvals=files.map(load).sort((a,b)=>a.id-b.id);
  inspectApprovals(local,approvals);
  const {proposal,approval:{id,pin}}=local;
  check(!proposal.previous,'A successor committee requires certified adoption');
  const path=join(dir,'validator-'+id+'.sqlite');
  check(!existsSync(path) && !existsSync(join(dir,'committee.json')),'Server already installed');
  const keys=proposal.members.map(m=>m.publicKey);
  const db=new Journal(path);
  try { db.replay(createDevGenesis(proposal.treasury,keys),keys,applyBlock); }
  finally { db.close(); }
  save(join(dir,'committee.json'),approvals);
  return {id,pin,approvals:approvals.length};
}
export function unlockServer(dir:string,password:Buffer) {
  const local:LocalApproval=load(join(dir,'approval.enc.json'));
  const approvals:Approval[]=load(join(dir,'committee.json'));
  inspectApprovals(local,approvals);
  const {proposal,approval,box}=local;
  const {card,key,signer,kem}=openIdentity(dir,password);
  try {
    const {id,peerPort,apiPort}=card;
    check(approval.id===id && canonical(card)===canonical(proposal.members[id-1]),'Incorrect local card');
    check(existsSync(join(dir,'validator-'+id+'.sqlite')),'Missing enrolled journal');
    const secrets:Record<number,string>=unseal(key,bytes('outbound',approval,proposal.protocol),box);
    for (const peer of committeeIds(proposal.members.length)) {
      if (peer<id) {
        const master=decapsulate(kem,decode(approvals[peer-1].capsules[id],1088));
        secrets[peer]=b64(master);
        master.fill(0);
      } else if (peer>id) decode(secrets[peer],32);
    }
    const publicKeys=proposal.members.map(m=>m.publicKey);
    const genesis=createDevGenesis(proposal.treasury,proposal.previous?.initialKeys??publicKeys);
    return {id,apiPort,port:peerPort,validatorSuite:FAST,publicKey:card.publicKey,publicKeys,genesis,privateKey:signer,dir,secrets,
      pin:approval.pin,members:proposal.members,proposal,
      ...(proposal.protocol===PRIVATE_PROTOCOL?{privatePlan:{members:proposal.members as LocalizedEnrollment[],pin:approval.pin},scope:proposal.scope}:{})};
  } finally { key.fill(0); }
}
