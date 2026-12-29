// Temporary operator preview. No existing installation, vault or faucet is read.
import {join} from 'node:path';
import {standaloneDrill} from '../network/server-drill.mjs';
import {generateFastWallet,signTx,UNIT} from '../ledger/index.mjs';
import {startGateway} from './gateway.mjs';
import {startMirror} from '../services/mirror.mjs';

if(process.env.OTH_PROFILE&&process.env.OTH_PROFILE!=='testnet')throw Error('Only the disposable testnet is supported');
const net=standaloneDrill({count:7,privateMode:true});
const stop=new Promise<void>(resolve=>{
  process.once('SIGINT',resolve);
  process.once('SIGTERM',resolve);
});
let app,explorer;
try{
  const treasury=generateFastWallet(),demoWallet=generateFastWallet();
  const {network,pin:planPin,genesis:pin}=await net.enroll(treasury.address);
  await Promise.all(net.peers.map(net.start));
  await net.converge(0);
  await net.query(net.peers[6],'/submit',[signTx(treasury,1,{network,type:'transfer',to:demoWallet.address,amount:10000*UNIT})]);
  await net.converge(1);
  await net.stop(net.peers[0]);
  await net.converge(1);
  const origins=net.peers.map(p=>{
    if(!p.url)throw Error('Missing testnet origin');
    return p.url;
  });
  app=await startGateway({profile:'testnet',pin,planPin,origins,dir:join(net.base,'gateway'),demoWallet,
    sitePort:Number(process.env.OTH_PORT??19748),port:Number(process.env.OTH_GATEWAY_PORT??19760)});
  explorer=await startMirror({dir:join(net.base,'explorer'),pin,mode:'archive',
    sources:origins.slice(1).reverse().map(origin=>({origin,planPin})),port:Number(process.env.OTH_MIRROR_PORT??19759)});
  console.log(JSON.stringify({disposable:true,profile:'testnet',network,pin,planPin,
    wallet:'http://127.0.0.1:'+Number(process.env.OTH_PORT??19748)+'/wallet?net=testnet',gateway:app.url,explorer:explorer.url+'/explorer',founderOffline:true,otherValidators:6,quorum:5}));
  await stop;
}finally{
  try{await explorer?.close();await app?.close()}finally{await net.close()}
}
