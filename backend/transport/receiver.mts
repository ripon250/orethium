import {createServer} from 'node:tls';
import {once} from 'node:events';
import {applyBlock,checkSupply,createGenesis,generateWallet,UNIT} from '../ledger/index.mjs';
import {stateRoot} from '../network/protocol.mjs';
import {HOST,PROTOCOL,TLS_OPTIONS,context,expect,frame,newPeer,open,receive,seal} from './session.mjs';

// Disposable peer. Neither the preview database nor validator keys enter here.
async function serve({sender,treasury,secret}:{sender:string,treasury:string,secret:string}) {
  const receiver=newPeer();
  const recipient=generateWallet().address;
  const psk=Buffer.from(secret,'base64');
  expect(psk.length===32,'Missing launch secret');
  const server=createServer({
    ...TLS_OPTIONS,handshakeTimeout:5000,
    pskCallback(_socket,name){return name===PROTOCOL ? psk : null;}
  });
  let socket:import('node:tls').TLSSocket|undefined;
  try {
    server.listen(0,HOST);
    await once(server,'listening');
    const accepted=once(server,'secureConnection',{signal:AbortSignal.timeout(8000)});
    const bound=server.address();
    if(!bound || typeof bound==='string')throw Error('Expected loopback listener');
    process.send!({port:bound.port,receiver:receiver.publicKey});
    [socket]=await accepted as [import("node:tls").TLSSocket];
    server.close();
    socket.on('error',()=>socket?.destroy());
    const session=context(socket,sender,receiver.publicKey,false);
    socket.write(frame(seal(session,'ready',recipient,receiver.privateKey)));
    const signed=open(session,'transfer',await receive(socket));
    const tx=JSON.parse(signed);
    expect(tx.from===treasury && tx.action?.type==='transfer' && tx.action.to===recipient &&
      tx.action.amount===UNIT && tx.nonce===1,'Unexpected payment');
    // Verify the wallet signature and authorization using exactly the ledger
    // module used by the local chain. This isolated state lives only in RAM.
    const state=applyBlock(createGenesis(treasury),[tx],1,Date.now());
    checkSupply(state);
    expect(state.accounts[recipient].balance===UNIT,'Payment did not apply');
    const receipt=JSON.stringify({id:tx.id,timestamp:state.timestamp,stateRoot:stateRoot(state)});
    socket.end(frame(seal(session,'receipt',receipt,receiver.privateKey)));
    await once(socket,'finish',{signal:AbortSignal.timeout(5000)});
  } finally {
    psk.fill(0);
    if (server.listening) server.close();
    socket?.destroy();
  }
}
if (process.send) {
  const lostParent=()=>process.exit(0);
  process.on('disconnect',lostParent);
  try {
    const [args]=await once(process,'message',{signal:AbortSignal.timeout(8000)});
    await serve(args);
  } catch(e) {
    console.error('Receiver failed:',e instanceof Error?e.message:String(e));
    process.exitCode=1;
  } finally {
    process.off('disconnect',lostParent);
    if (process.connected) process.disconnect?.();
  }
}
