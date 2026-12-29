import type { Candidate, Block } from './protocol.mjs';
type WireData = Candidate & Partial<Block>;

// Distinct wire types for uncertified proposals (OCP1) and complete blocks
// (OCB1). Decoding restores all original transaction and signature fields.
// A decoded proposal still requires a full independent state transition.
import {check} from './protocol.mjs';

export const maxFrame=4*1024*1024;
const validHeight=(h:number)=>Number.isSafeInteger(h)&&h>=0&&!Object.is(h,-0);
const fields=(record:object,names:string[])=>record&&Object.getPrototypeOf(record)===Object.prototype&&
  Object.keys(record).length===names.length&&names.every(name=>Object.hasOwn(record,name));
function shape(block:WireData,tag:string){
  if (tag==='OCP1') {
    check(fields(block,['prevHash','timestamp','txs'])&&
      validHeight(block.timestamp)&&typeof block.prevHash==='string'&&/^[a-f0-9]{64}$/.test(block.prevHash)&&
      Array.isArray(block.txs)&&block.txs.length>0&&block.txs.length<=4096,'Invalid OCP1 proposal');
  } else {
    check(fields(block,['hash','height','prevHash','stateRoot','timestamp','txs','votes'])&&
      validHeight(block.height!)&&validHeight(block.timestamp)&&
      [block.hash,block.prevHash,block.stateRoot].every(x=>typeof x==='string'&&/^[a-f0-9]{64}$/.test(x))&&
      Array.isArray(block.txs)&&block.txs.length<=4096&&Array.isArray(block.votes)&&block.votes.length<=7,
      'Invalid compact structure');
  }
  for(const tx of block.txs)check(fields(tx,['action','chainId','from','id','nonce','publicKey','signature']),
    'Invalid compact transaction');
  for(const vote of block.votes??[])check(fields(vote,['id','signature']),'Invalid compact vote');
}

function pack(block:WireData,tag:string){
  shape(block,tag);
  let extra=0;
  const publicKeys=new Map<string,number>(),parts:Buffer[]=[];
  function bytes(value:string,max:number){
    check(typeof value==='string'&&value.length>0&&value.length<=2*max,'Malformed compact field');
    const raw=Buffer.from(value,'base64');
    check(raw.length>0&&raw.length<=max&&raw.toString('base64')===value,'Malformed compact base64');
    parts.push(raw);
    return raw.length;
  }
  const txs=block.txs.map(tx=>{
    let publicKey=publicKeys.get(tx.publicKey);
    if(publicKey===undefined){
      publicKey=bytes(tx.publicKey,2048);
      publicKeys.set(tx.publicKey,-(publicKeys.size+1));
    }
    const signature=bytes(tx.signature,65536);
    // Canonical base64 never needs JSON escaping. Add back both pairs
    // of quotes and subtract the decimal length fields or key references.
    extra+=tx.publicKey.length+tx.signature.length+4-String(publicKey).length-String(signature).length;
    check(extra<=maxFrame,'Decoded block exceeds limit');
    return {...tx,publicKey,signature};
  });
  const votes=block.votes?.map(v=>{
    const signature=bytes(v.signature,65536);
    extra+=v.signature.length+2-String(signature).length;
    return {...v,signature};
  });
  const info=Buffer.from(JSON.stringify({...block,txs,votes}));
  check(info.length+extra<=maxFrame,'Decoded block exceeds limit');
  const header=Buffer.alloc(8);
  header.write(tag); header.writeUInt32BE(info.length,4);
  const wire=Buffer.concat([header,info,...parts]);
  check(wire.length<=maxFrame,'Compact frame exceeds limit');
  return wire;
}

function unpack(wire:Buffer,tag:string){
  check(Buffer.isBuffer(wire)&&wire.length>=10&&wire.length<=maxFrame&&wire.toString('latin1',0,4)===tag,
    'Invalid compact frame');
  let cursor=8+wire.readUInt32BE(4);
  check(cursor<=wire.length,'Truncated compact metadata');
  const info=wire.subarray(8,cursor);
  const block=JSON.parse(new TextDecoder('utf8',{fatal:true}).decode(info));
  shape(block,tag);
  check(Buffer.from(JSON.stringify(block)).equals(info),'Noncanonical compact metadata');
  const keys:string[]=[],seen=new Set<string>();
  function bytes(size:number,max:number){
    check(Number.isInteger(size)&&size>0&&size<=max&&cursor+size<=wire.length,'Invalid compact segment');
    cursor+=size;
    return wire.toString('base64',cursor-size,cursor);
  }
  let expanded=cursor-8;
  for(const tx of block.txs){
    const n=tx.publicKey;
    if(Number.isInteger(n)&&n<0){
      check(-n<=keys.length,'Unknown compact key reference');
      tx.publicKey=keys[-n-1];
    }else{
      tx.publicKey=bytes(n,2048);
      check(!seen.has(tx.publicKey),'Noncanonical duplicate compact key');
      keys.push(tx.publicKey);seen.add(tx.publicKey);
    }
    const length=tx.signature;
    tx.signature=bytes(length,65536);
    expanded+=tx.publicKey.length+tx.signature.length+4-String(n).length-String(length).length;
    check(expanded<=maxFrame,'Decoded block exceeds limit');
  }
  for(const vote of block.votes??[]){
    const n=vote.signature;
    vote.signature=bytes(n,65536);
    expanded+=vote.signature.length+2-String(n).length;
    check(expanded<=maxFrame,'Decoded block exceeds limit');
  }
  check(cursor===wire.length,'Trailing compact segment');
  return block;
}

export const packBlock=(block:Block)=>pack(block,'OCB1');
export const unpackBlock=(wire:Buffer):Block=>unpack(wire,'OCB1');
export const packCandidate=(candidate:Candidate)=>pack(candidate,'OCP1');
export const unpackCandidate=(wire:Buffer):Candidate=>unpack(wire,'OCP1');
