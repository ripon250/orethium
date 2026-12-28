import {createHash,createPublicKey,generateKeyPairSync,sign,verify} from 'node:crypto';
import {once} from 'node:events';

export const HOST='127.0.0.1';
export const GROUP='X25519MLKEM768';
export const CIPHER='TLS_CHACHA20_POLY1305_SHA256';
export const PROTOCOL='oth-pq-probe/1';
export const TLS_OPTIONS={
  minVersion:/** @type {const} */ ('TLSv1.3'), maxVersion:/** @type {const} */ ('TLSv1.3'), ecdhCurve:GROUP,
  ciphers:CIPHER, ALPNProtocols:[PROTOCOL]
};

export function expect(value,message) {
  if (!value) throw new Error(message);
}
export function newPeer() {
  const {privateKey,publicKey}=generateKeyPairSync('ml-dsa-65');
  return {privateKey, publicKey:publicKey.export({type:'spki',format:'der'}).toString('base64')};
}
export function fingerprint(encoded) {
  return createHash('sha3-256').update(Buffer.from(encoded,'base64')).digest('hex');
}
function decodeKey(encoded) {
  const bytes=Buffer.from(encoded,'base64');
  const key=createPublicKey({key:bytes,type:'spki',format:'der'});
  expect(key.asymmetricKeyType==='ml-dsa-65' &&
    key.export({type:'spki',format:'der'}).toString('base64')===encoded,'Invalid peer public key');
  return key;
}

// One authentication exchange per TLS connection. The two identities are
// provisioned independently of the TLS messages, over the local launcher's IPC.
export function context(socket,sender,receiver,clientSide) {
  expect(socket.remoteAddress===HOST && socket.localAddress===HOST,'Loopback connection required');
  expect(socket.getProtocol()==='TLSv1.3' && socket.alpnProtocol===PROTOCOL &&
    socket.getCipher().standardName===CIPHER,'Unexpected TLS parameters');
  if (clientSide) {
    // OpenSSL exposes negotiated ephemeral key details on the client side.
    expect(socket.authorized && socket.getEphemeralKeyInfo()?.name===GROUP,'Hybrid TLS group required');
  }
  const binding=socket.exportKeyingMaterial(32,'EXPORTER-Channel-Binding',Buffer.alloc(0));
  return newContext(binding,sender,receiver);
}

export function newContext(binding,sender,receiver) {
  expect(binding.length===32 && sender!==receiver,'Invalid channel binding or peer identities');
  return {
    binding:binding.toString('base64'),
    sender:fingerprint(sender),receiver:fingerprint(receiver),
    sendKey:decodeKey(sender),receiveKey:decodeKey(receiver)
  };
}
function messageBytes(ctx,stage,data) {
  return Buffer.from(JSON.stringify([PROTOCOL,ctx.binding,ctx.sender,ctx.receiver,stage,data]));
}
export function seal(ctx,stage,data,key) {
  expect(typeof data==='string','Expected a text payload');
  return {stage,data,proof:sign(null,messageBytes(ctx,stage,data),key).toString('base64')};
}
export function open(ctx,expected,packet) {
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
export function frame(packet) {
  const body=Buffer.from(JSON.stringify(packet));
  expect(body.length>0 && body.length<=LIMIT,'Message exceeds local limit');
  const header=Buffer.alloc(4);
  header.writeUInt32BE(body.length);
  return Buffer.concat([header,body]);
}
async function read(socket,length,signal) {
  const bytes=Buffer.alloc(length);
  let received=0;
  while (received<length) {
    // Drain even partial chunks before waiting for the next readable event.
    // A pending partial header must not generate a busy loop.
    if (!socket.readableLength) {
      expect(!socket.destroyed && !socket.readableEnded,'Peer disconnected');
      await once(socket,'readable',{signal});
      continue;
    }
    const chunk=socket.read(Math.min(length-received,socket.readableLength));
    expect(chunk?.length,'Truncated message');
    received+=chunk.copy(bytes,received);
  }
  return bytes;
}
export async function receive(socket,timeout=5000) {
  const signal=AbortSignal.timeout(timeout);
  const length=(await read(socket,4,signal)).readUInt32BE();
  expect(length>0 && length<=LIMIT,'Invalid peer message length');
  return JSON.parse((await read(socket,length,signal)).toString('utf8'));
}
