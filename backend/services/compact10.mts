import type { ReadNetwork, Send } from './http.mjs';
// Historical OCB1 block API. The validator candidate codec has its own tag.
import {packBlock} from '../network/candidate11.mjs';
export {packBlock,unpackBlock,maxFrame} from '../network/candidate11.mjs';
export const blockType='application/vnd.orethium.block-v1';

export function sendCompactBlock(path:string,net:Pick<ReadNetwork,"block">,res:import('node:http').ServerResponse,send:Send){
  const match=/^\/api\/compact\/(0|[1-9][0-9]{0,14})$/.exec(path);
  if(!match)return send(400,{error:'Invalid compact block height'});
  const block=net.block(Number(match[1]));
  if(!block)return send(404,{error:'Unknown block'});
  const data=packBlock(block);
  res.writeHead(200,{'Content-Type':blockType,'Content-Length':data.length,'Cache-Control':'no-store'});
  return res.end(data);
}
