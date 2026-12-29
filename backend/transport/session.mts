import {createHash,createPublicKey,generateKeyPairSync,sign,verify} from 'node:crypto';

export const HOST='127.0.0.1';
export const GROUP='X25519MLKEM768';
export const CIPHER='TLS_CHACHA20_POLY1305_SHA256';
export const PROTOCOL='oth-pq-probe/1';
export const TLS_OPTIONS={
  minVersion:/** @type {const} */ ('TLSv1.3') as const, maxVersion:/** @type {const} */ ('TLSv1.3') as const, ecdhCurve:GROUP,
  ciphers:CIPHER, ALPNProtocols:[PROTOCOL]
};

export function expect(value:unknown,message:string):asserts value {
  if (!value) throw new Error(message);
}
export function newPeer() {
  const {privateKey,publicKey}=generateKeyPairSync('ml-dsa-65');
  return {privateKey, publicKey:publicKey.export({type:'spki',format:'der'}).toString('base64')};
}
export function fingerprint(encoded:string) {
  return createHash('sha3-256').update(Buffer.from(encoded,'base64')).digest('hex');
}
function decodeKey(encoded:string) {
  const bytes=Buffer.from(encoded,'base64');
  const key=createPublicKey({key:bytes,type:'spki',format:'der'});
  expect(key.asymmetricKeyType==='ml-dsa-65' &&
    key.export({type:'spki',format:'der'}).toString('base64')===encoded,'Invalid peer public key');
  return key;
}

// One authentication exchange per TLS connection. The two identities are
// provisioned independently of the TLS messages, over the local launcher's IPC.
export function context(socket:import('node:tls').TLSSocket,sender:string,receiver:string,clientSide:boolean) {
  expect(socket.remoteAddress===HOST && socket.localAddress===HOST,'Loopback connection required');
  expect(socket.getProtocol()==='TLSv1.3' && socket.alpnProtocol===PROTOCOL &&
    socket.getCipher().standardName===CIPHER,'Unexpected TLS parameters');
  if (clientSide) {
    // OpenSSL exposes negotiated ephemeral key details on the client side.
    const info=socket.getEphemeralKeyInfo();
    expect(socket.authorized && info && 'name' in info && info.name===GROUP,'Hybrid TLS group required');
  }
  const binding=socket.exportKeyingMaterial(32,'EXPORTER-Channel-Binding',Buffer.alloc(0));
  return newContext(binding,sender,receiver);
}

export function newContext(binding:Buffer,sender:string,receiver:string) {
  expect(binding.length===32 && sender!==receiver,'Invalid channel binding or peer identities');
  return {
    binding:binding.toString('base64'),
    sender:fingerprint(sender),receiver:fingerprint(receiver),
    sendKey:decodeKey(sender),receiveKey:decodeKey(receiver)
  };
}
function messageBytes(ctx:ReturnType<typeof newContext>,stage:string,data:string) {
  return Buffer.from(JSON.stringify([PROTOCOL,ctx.binding,ctx.sender,ctx.receiver,stage,data]));
}
export function seal(ctx:ReturnType<typeof newContext>,stage:string,data:string,key:import('node:crypto').KeyObject) {
  expect(typeof data==='string','Expected a text payload');
  return {stage,data,proof:sign(null,messageBytes(ctx,stage,data),key).toString('base64')};
}
export function open(ctx:ReturnType<typeof newContext>,expected:string,packet:{stage:string,proof:string,data:string}) {
  expect(packet && Object.getPrototypeOf(packet)===Object.prototype &&
    Object.keys(packet).length===3 && packet.stage===expected &&
    ['ready','transfer','receipt'].includes(expected) &&
    typeof packet.data==='string' && typeof packet.proof==='string','Unexpected peer message');
  const proof=Buffer.from(packet.proof,'base64');
  const key=expected==='transfer' ? ctx.sendKey : ctx.receiveKey;
  expect(proof.length===3309 && proof.toString('base64')===packet.proof &&
    verify(null,messageBytes(ctx,expected,packet.data),key,proof),'Invalid peer proof');
  return packet.data;
}

// 0x04 peer identity frames carry a 51,968-character signature.
const LIMIT=64*1024;
// Frames are length-prefixed so TLS record fragmentation never changes the
// application message boundary. Only one envelope per step is accepted.
export function frame(packet:unknown) {
  const body=Buffer.from(JSON.stringify(packet));
  expect(body.length>0 && body.length<=LIMIT,'Message exceeds local limit');
  const header=Buffer.alloc(4);
  header.writeUInt32BE(body.length);
  return Buffer.concat([header,body]);
}
// A failed TLS handshake can end with a clean EOF. Waiting for 'error'
// alone leaves the dialer stuck until the full handshake deadline.
export function socketEvent(socket:import('node:net').Socket,event:'readable'|'secureConnect',signal:AbortSignal) {
  return new Promise((resolve,reject)=>{
    function cleanup() {
      socket.off(event,ready);
      socket.off('end',closed);
      socket.off('close',closed);
      socket.off('error',fail);
      signal.removeEventListener('abort',abort);
    }
    function fail(error:unknown) { cleanup(); reject(error); }
    function closed() { fail(new Error('Peer disconnected')); }
    function abort() { fail(signal.reason); }
    function ready() { cleanup(); resolve(undefined); }
    if(signal.aborted) return abort();
    if(socket.destroyed || socket.readableEnded) return closed();
    socket.once('end',closed);
    socket.once('close',closed);
    socket.once('error',fail);
    signal.addEventListener('abort',abort,{once:true});
    socket.once(event,ready);
  });
}
async function read(socket:import('node:net').Socket,length:number,signal:AbortSignal) {
  const bytes=Buffer.alloc(length);
  let received=0;
  while (received<length) {
    // Drain even partial chunks before waiting for the next readable event.
    // A pending partial header must not generate a busy loop.
    if (!socket.readableLength) {
      expect(!socket.destroyed && !socket.readableEnded,'Peer disconnected');
      await socketEvent(socket,'readable',signal);
      continue;
    }
    const chunk=socket.read(Math.min(length-received,socket.readableLength));
    expect(chunk?.length,'Truncated message');
    received+=chunk.copy(bytes,received);
  }
  return bytes;
}
export async function receive(socket:import('node:net').Socket,timeout=5000) {
  const signal=AbortSignal.timeout(timeout);
  const length=(await read(socket,4,signal)).readUInt32BE();
  expect(length>0 && length<=LIMIT,'Invalid peer message length');
  return JSON.parse((await read(socket,length,signal)).toString('utf8'));
}
