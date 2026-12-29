// Local review only. No repository access, publication, key generation or signing.
import {createHash} from 'node:crypto';
import {readFileSync,lstatSync} from 'node:fs';
import {pathToFileURL} from 'node:url';
import {canonical,check,verifyValidator} from '../network/protocol.mjs';
import {FAST,HybridVerifier,parseEnvelope} from '../ledger/envelope.mjs';
import {manifest} from '../release-tools/checks.mjs';
import {BUILD_PIN} from '../services/build-pin.mjs';

const hash=(bytes:import('node:crypto').BinaryLike)=>createHash('sha256').update(bytes).digest('hex');
const digest=(value: string)=>typeof value==='string'&&/^[0-9a-f]{64}$/.test(value);
export function reviewBytes(subject: string,report: string){
  check(digest(subject)&&digest(report),'Expected two SHA-256 digests');
  return Buffer.from('OTH/OFFLINE-REVIEW/1\0'+canonical({subject,report}));
}
export function verifyReviews(subject: string,pins:string[],records:{publicKey:string,report:string,signature:string}[]){
  check(Array.isArray(pins)&&pins.length===2&&pins.every(digest)&&new Set(pins).size===2&&
    !pins.includes(BUILD_PIN)&&Array.isArray(records)&&records.length===2,'Require two separate reviewer pins');
  const seen=[new Set(),new Set()];
  const reports=new Set();
  for(const [i,record] of records.entries()){
    const {publicKey,report,signature}=record;
    check(typeof publicKey==='string'&&publicKey.length<=2700&&
      Object.keys(record).sort().join(',')==='publicKey,report,signature','Invalid review record');
    const bytes=Buffer.from(publicKey,'base64');
    check(bytes.toString('base64')===publicKey&&hash(bytes)===pins[i],'Wrong reviewer');
    const {parts}=parseEnvelope(bytes,'publicKey',FAST);
    parts.forEach((part,index)=>seen[index].add(hash(part)));
    check(verifyValidator(new HybridVerifier(bytes),reviewBytes(subject,report),signature),'Invalid review signature');
    reports.add(report);
  }
  check(reports.size===2&&seen.every(set=>set.size===2),'Duplicate reviewer component or report');
  return {subject,verifiedStatements:2,publicLaunch:false};
}
if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href){
  const current=manifest();
  const [file,one,two,...extra]=process.argv.slice(2);
  if(!file){
    console.log(JSON.stringify({algorithm:current.algorithm,source:current.sha256,files:current.records.length,
      verifiedStatements:0,publicLaunch:false,scope:'Request external review of the release source manifest'}));
  }else{
    check(!extra.length&&lstatSync(file).isFile()&&lstatSync(file).size<=262144,'Expected a bounded JSON file and two pins');
    console.log(JSON.stringify(verifyReviews(current.sha256,[one,two],JSON.parse(readFileSync(file,'utf8')))));
  }
}
