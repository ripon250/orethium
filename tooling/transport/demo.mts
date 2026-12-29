import {fixtureValue} from '../tools/fixture.mjs';
import {fork} from 'node:child_process';
import {randomBytes} from 'node:crypto';
import {once} from 'node:events';
import {connect} from 'node:tls';
import {pathToFileURL} from 'node:url';
import {applyBlock,createGenesis,generateWallet,signTx,UNIT,validAddress} from '../ledger/index.mjs';
import {stateRoot} from '../network/protocol.mjs';
import {HOST,PROTOCOL,TLS_OPTIONS,context,expect,frame,newPeer,open,receive,seal} from './session.mjs';

export async function demonstrateTransport() {
  const sender=newPeer();
  const wallet=generateWallet();
  const psk=randomBytes(32);
  const worker=fork(new URL('./receiver.mjs',import.meta.url),[],{
    windowsHide:true,execArgv:['--no-warnings'],stdio:['ignore','ignore','inherit','ipc']
  });
  const exited=once(worker,'exit');
  let socket:import('node:tls').TLSSocket|undefined;
  try {
    const ready=once(worker,'message',{signal:AbortSignal.timeout(10000)});
    worker.send({sender:sender.publicKey,treasury:wallet.address,secret:psk.toString('base64')});
    const [{port,receiver}]=await Promise.race([
      ready,exited.then(()=>{throw new Error('Receiver exited before handshake');})
    ]);
    socket=connect({
      ...TLS_OPTIONS,host:HOST,port,rejectUnauthorized:true,
      pskCallback(){return {identity:PROTOCOL,psk};}
    });
    socket.on('error',()=>fixtureValue(socket).destroy());
    await once(socket,'secureConnect',{signal:AbortSignal.timeout(6000)});
    const session=context(socket,sender.publicKey,receiver,true);
    const keyInfo=socket.getEphemeralKeyInfo();
    if(!keyInfo||!('name' in keyInfo))throw Error('Missing negotiated group');
    const details={
      transport:socket.getProtocol(),
      group:keyInfo.name,
      cipher:socket.getCipher().standardName,
      applicationProtocol:socket.alpnProtocol,
      loopback:socket.remoteAddress
    };
    const to=open(session,'ready',await receive(socket));
    expect(validAddress(to),'Invalid receiver address');
    const tx=signTx(wallet,1,{type:'transfer',to,amount:UNIT});
    socket.write(frame(seal(session,'transfer',JSON.stringify(tx),sender.privateKey)));
    const receipt=JSON.parse(open(session,'receipt',await receive(socket)));
    const replay=applyBlock(createGenesis(wallet.address),[tx],1,receipt.timestamp);
    expect(receipt.id===tx.id && receipt.stateRoot===stateRoot(replay),'Receipt did not match local replay');
    socket.end();
    const [exitCode]=await exited;
    expect(exitCode===0,'Receiver exited with an error');
    return {
      ...details,peerSignature:'ML-DSA-65',channelBinding:'tls-exporter',
      senderIdentity:session.sender,receiverIdentity:session.receiver,
      separateProcesses:worker.pid!==process.pid,mutualProofVerified:true,
      transactionSignatureVerified:true,receiptVerified:true,
      transactionId:tx.id,ephemeralPaymentOTH:replay.accounts[to].balance/UNIT,
      stateRoot:receipt.stateRoot,previewLedgerTouched:false,
      scope:'Single-use local test. The active validator mesh is untouched.'
    };
  } finally {
    psk.fill(0);
    socket?.destroy();
    if (worker.exitCode===null && worker.signalCode===null) {
      if (worker.connected) worker.disconnect();
      const timer=setTimeout(()=>worker.kill(),1500);
      try {await exited;} finally {clearTimeout(timer);}
    }
  }
}
if (process.argv[1] && pathToFileURL(process.argv[1]).href===import.meta.url) {
  console.log(JSON.stringify(await demonstrateTransport(),null,2));
}
