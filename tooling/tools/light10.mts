import {certifiedBlock} from '../sdk/light10.mjs';
const [pin,n,...origins]=process.argv.slice(2);
try{
  if(!/^(0|[1-9][0-9]{0,14})$/.test(n))throw Error('Use node tools/light10.mjs <genesis-pin> <height> [origin] [fallback-origin]');
  const {block,network,origin,retries,jsonBytes,wireBytes}=await certifiedBlock({
    pin,height:Number(n),origins:origins.length?origins:['http://127.0.0.1:19749','http://127.0.0.1:19748']
  });
  console.log(JSON.stringify({
    scope:'Pinned genesis and certified historical block. No balance, freshness or state replay assertion.',
    network,origin,retries,height:block.height,hash:block.hash,previous:block.prevHash,
    votes:block.votes.map((v:{id:number})=>v.id),transactions:block.txs.map((tx:{id:string})=>tx.id),
    jsonBytes,wireBytes,savedPercent:Number((100*(1-wireBytes/jsonBytes)).toFixed(2))
  },null,2));
}catch(error){console.error(error instanceof Error?error.message:String(error));process.exitCode=1}
