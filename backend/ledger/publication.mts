import type * as Records from '../records.mjs';
import { createHash } from 'node:crypto';
import { publicationBytes } from '../web/publication.js';
import { validAddress } from './signatures.mjs';

export function checkPublication(action:{recipient?:string,digest:string,size:number}){
  if(Object.hasOwn(action,'recipient')&&!validAddress(action.recipient))throw Error('Invalid publication recipient');
  const bytes=publicationBytes(action);
  if(createHash('sha256').update(bytes).digest('hex')!==action.digest)throw Error('Publication digest mismatch');
}

export function recordPublication(account:{publishing?:{window:number,bytes:number,posts:number}},action:Records.Instruction<'publish'>,height:number){
  checkPublication(action);
  const window=Math.floor((height-1)/256);
  const prior=account.publishing?.window===window?account.publishing:{bytes:0,posts:0};
  const bytes=prior.bytes+action.size, posts=prior.posts+1;
  if(bytes>8*1024*1024||posts>64)throw Error('Publication quota exhausted for this 256-block window');
  account.publishing={window,bytes,posts};
}
