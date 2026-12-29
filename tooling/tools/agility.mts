import {createPublicKey, verify} from 'node:crypto';
import {mkdirSync, mkdtempDisposableSync, readFileSync, writeFileSync, statSync} from 'node:fs';
import {join,resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {tmpdir} from 'node:os';
import {readPublicJson, rehearse, verifyRotation} from '../web/agility-crypto.js';
import {verifySnapshot} from '../services/snapshot.mjs';

const files = ['trusted-pin.json','rotation.json'];
const json = (value:unknown) => JSON.stringify(value,null,2)+'\n';
const evidence = new URL('../evidence/agility.json',import.meta.url);
/** @type {Map<string,'ml-dsa-65'|'slh-dsa-sha2-128s'>} */
const PublicKeyType:Map<string,'ml-dsa-65'|'slh-dsa-sha2-128s'> = new Map([
  ['ML-DSA-65','ml-dsa-65'],['SLH-DSA-SHA2-128S','slh-dsa-sha2-128s'],
]);
export function verifyNative(name: string,key:Buffer,bytes:Uint8Array,signature: Uint8Array) {
  const asymmetricKeyType = PublicKeyType.get(name);
  if (!asymmetricKeyType) throw Error('Unsupported algorithm');
  const trusted = createPublicKey({key,format:'raw-public',asymmetricKeyType});
  return trusted.asymmetricKeyType === asymmetricKeyType && verify(null,bytes,trusted,signature);
}
function publicFile(path: string) {
  const stat=statSync(path);
  if (!stat.isFile() || stat.size > 65536) throw Error('Expected a public JSON file up to 64 KiB');
  return readPublicJson(readFileSync(path,'utf8'));
}
export function check(pin: object, receipt: object, expected: string) {
  const verified=verifyRotation(pin,receipt,expected,verifyNative);
  return {...verified,nativeSignaturesChecked:4, runtime:process.version, openssl:process.versions.openssl};
}
export function fromSnapshot(snapshot:unknown, trustedGenesis: string) {
  // Rebuild the source chain before any operator signatures are generated.
  const replay = verifySnapshot(snapshot,trustedGenesis);
  const {network,genesis,height,tip} = replay;
  const {pin,receipt,result} = rehearse({network,genesis,height,tip});
  return {pin,receipt,replay,result:check(pin,receipt,result.previous)};
}
function rejectChecks({pin,receipt,result}:ReturnType<typeof fromSnapshot>) {
  const change = (hex: string) => (hex[0] === 'a'?'b':'a') + hex.slice(1);
  /** @type {Array<[string, (copy: typeof receipt) => void]>} */
  const edits:Array<[string, (copy: typeof receipt & {unrecognized?:boolean}) => void]> = [
    ['different network',r=>{ r.successor.anchor.network=change(r.successor.anchor.network); }],
    ['different genesis',r=>{ r.successor.anchor.genesis=change(r.successor.anchor.genesis); }],
    ['changed height',r=>r.successor.anchor.height++],
    ['changed tip',r=>{ r.successor.anchor.tip=change(r.successor.anchor.tip); }],
    ['threshold downgrade',r=>{ r.successor.threshold=1; }],
    ['missing retiring approval',r=>r.approvals.pop()],
    ['missing successor signature',r=>r.attestation.pop()],
    ['changed ML-DSA approval',r=>{ r.approvals[0]=change(r.approvals[0]); }],
    ['changed SLH-DSA approval',r=>{ r.approvals[1]=change(r.approvals[1]); }],
    ['changed ML-DSA attestation',r=>{ r.attestation[0]=change(r.attestation[0]); }],
    ['changed SLH-DSA attestation',r=>{ r.attestation[1]=change(r.attestation[1]); }],
    ['duplicate key',r=>{ r.successor.signers[1]=r.successor.signers[0]; }],
    ['algorithm replacement',r=>{ r.successor.signers[1].algorithm='other'; }],
    ['stale generation',r=>{ r.successor.generation=1; }],
    ['unchanged signer',r=>{ r.successor.signers[0]=pin.signers[0]; }],
    ['unexpected field',r=>{ r.unrecognized=true; }],
  ];
  for (const [label,edit] of edits) {
    const candidate=structuredClone(receipt);
    edit(candidate);
    try {check(pin,candidate,result.previous)} catch {continue}
    throw Error('Unexpected acceptance of '+label);
  }
  return edits.map(([label])=>label);
}
export async function demo() {
  const {start}=await import('../server.mjs');
  const {Orethium}=await import('../sdk/index.mjs');
  const dir=mkdtempDisposableSync(join(tmpdir(),'oth-agility-'));
  let node;
  try {
    node=await start({dir:dir.path,port:0});
    const local=new Orethium(node.url);
    const genesis=(await local.block(0)).hash;
    await local.request('checkpoint',{});
    const report=fromSnapshot(await local.request('snapshot'),genesis);
    return {scope:'Temporary local network and four fresh operator keys. No public deployment or consensus changes.',
      capturedAt:new Date().toISOString(),rejected:rejectChecks(report),...report};
  } finally {
    await node?.close();
    dir.remove();
  }
}

/** @param {string[]} argv */
async function cli([action,...args]:string[]) {
  if (action==='demo' && (!args.length || (args.length===1 && args[0]==='--save'))) {
    const {pin,receipt,...summary}=await demo();
    if(args.length) writeFileSync(evidence,json({...summary,pin,receipt}));
    return summary;
  }
  if (action==='example' && !args.length) {
    const {pin,receipt,result}=readPublicJson(readFileSync(evidence,'utf8'));
    return {scope:'Bundled example only. Local trust requires a separate operator pin.',...check(pin,receipt,result.previous)};
  }
  if (action==='issue' && args.length===3) {
    const [path,genesis,out]=args;
    const stat=statSync(path);
    if(!stat.isFile() || stat.size>64*1024*1024) throw Error('Use a local snapshot up to 64 MiB');
    const {pin,receipt,result,replay}=fromSnapshot(JSON.parse(readFileSync(path,'utf8')),genesis);
    mkdirSync(out,{mode:0o700});
    for (const [i,item] of [pin,receipt].entries()) writeFileSync(join(out,files[i]),json(item),{flag:'wx'});
    return {files:files.map(name=>join(out,name)),replay,...result};
  }
  if (action==='verify' && args.length===3) {
    const [trusted,receipt,expected]=args;
    return check(publicFile(trusted),publicFile(receipt),expected);
  }
  throw Error('Use demo [--save], example, issue SNAPSHOT TRUSTED_GENESIS NEW_DIR or verify PIN_FILE RECEIPT_FILE TRUSTED_PIN_ID');
}
if (process.argv[1] && import.meta.url===pathToFileURL(resolve(process.argv[1])).href) {
  cli(process.argv.slice(2)).then(report=>process.stdout.write(json(report))).catch(error=>{
    console.error('Checkpoint rejected. '+error.message);
    process.exitCode=1;
  });
}
