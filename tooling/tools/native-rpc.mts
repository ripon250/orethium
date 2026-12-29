import {startNativeRpc} from '../services/native-rpc.mjs';

const [pin,peers,listen]:string[]=process.argv.slice(2);
if(!pin||!peers||!/^\d+(,\d+){0,3}$/.test(peers)||process.argv.length>5)
  throw Error('Usage: node tools/native-rpc.mjs GENESIS_HASH SOURCE_PORTS [LISTEN_PORT]');
const rpc=await startNativeRpc({pin,sources:peers.split(',').map(Number),port:Number(listen??19779)});
console.log('Verified Rust reader',rpc.url,rpc.ws);
process.once('SIGINT',rpc.close);
process.once('SIGTERM',rpc.close);
if(!await rpc.closed)throw Error('Rust reader stopped unexpectedly');
