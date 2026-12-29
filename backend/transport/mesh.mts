// One mutually authenticated TLS socket per validator pair. Legacy bootstrap
// supplies PSKs. Fixed-port servers derive per-connection keys from ML-KEM
// secrets established by their ceremony. The peers prove possession of the
// keys committed at genesis before the application RPC reader is installed.
import {connect,createServer} from 'node:tls';
import {validatorSignature,verifyValidator} from '../network/protocol.mjs';
import {unpackCandidate} from '../network/candidate11.mjs';
import {privateRoutes} from '../network/private-endpoints.mjs';
import {FAST} from '../ledger/envelope.mjs';
import {hkdfSync,randomBytes} from 'node:crypto';
import {once} from 'node:events';
import {CIPHER,GROUP,HOST,TLS_OPTIONS,expect,frame,receive,socketEvent} from './session.mjs';

type TlsSocket = import('node:tls').TLSSocket;
type ChannelSocket = {getEphemeralKeyInfo():{name?:string}|null} & TlsSocket;
type Socket = import('node:net').Socket;
type NodeKey = import('node:crypto').KeyObject;
type QkdClient = ReturnType<typeof import('./qkd.mjs').openQKD>;
type QkdRecord = Awaited<ReturnType<QkdClient['encKeys']>>;
type MeshHandler = (method:string,data:unknown,compactBytes:number)=>unknown;
interface MeshOptions {
  id:number;
  privateKey:NodeKey|{sign(bytes:Buffer):string};
  keys:ReadonlyArray<(NodeKey & {tag?:never})|import('../ledger/envelope.mjs').HybridVerifier>;
  genesisHash:string;
  secrets:Record<string,string>;
  onRequest:(peer:number,...args:Parameters<MeshHandler>)=>ReturnType<MeshHandler>;
  onChange:()=>void;
  port?:number;
  qkd?:QkdClient;
  privatePlan?:{pin:string; members:Parameters<typeof privateRoutes>[0]};
}
interface MeshMessage {
  n:number; reply?:boolean; method?:string; data?:unknown; value?:unknown; error?:string;
}
interface Proof {
  id:number; signature:string; compact?:string;
}
type Traffic = {peer:number;psk:Buffer;timer:NodeJS.Timeout};
type SessionMaterial = {identity:string;psk:Buffer};

const ALPN = 'oth-validator-mesh/1';
const options = {...TLS_OPTIONS,ALPNProtocols:[ALPN]};
const maxFrame = 8*1024*1024;
const disconnected = (msg:string) => Object.assign(new Error(msg),{code:'DISCONNECTED'});

function channel(socket:ChannelSocket,client:boolean,local:string,remote:string) {
  expect(socket.remoteAddress===remote && socket.localAddress===local,'Unexpected validator connection');
  expect(socket.getProtocol()==='TLSv1.3' && socket.alpnProtocol===ALPN &&
    socket.getCipher().standardName===CIPHER,'Wrong mesh TLS parameters');
  if (client) expect(socket.authorized && socket.getEphemeralKeyInfo()?.name===GROUP,'No hybrid TLS negotiation');
  return socket.exportKeyingMaterial(32,'EXPORTER-Channel-Binding',Buffer.alloc(0)).toString('base64');
}

// Both directions can issue requests concurrently. In particular a validator
// forwarding a payment can receive and sign a proposal on this same socket.
function rpcStream(socket:TlsSocket,handler:MeshHandler,onDrop:()=>void,compact:boolean) {
  const pending = new Map<number,{done(value:unknown):void;fail(error:Error):void}>();
  const header=Buffer.allocUnsafe(4);
  let frame=header,used=0,seq=0,active=0,ended=false;
  function close() {
    if (ended) return;
    ended=true;
    socket.destroy();
    for (const q of pending.values()) q.fail(disconnected('Mesh connection closed'));
    pending.clear();
    onDrop();
  }
  function send(message:MeshMessage,candidate?:Buffer|null) {
    if (ended || socket.destroyed) throw disconnected('Mesh link unavailable');
    if(compact && candidate && message.method==='prepare'){
      expect(candidate.length+7<=maxFrame,'Mesh frame too large');
      // The leading NUL distinguishes the binary request from JSON. A
      // different sequence number is assigned on each authenticated link.
      const head=Buffer.alloc(11);
      head.writeUInt32BE(candidate.length+7);
      head.writeUIntBE(message.n,5,6);
      socket.write(Buffer.concat([head,candidate]));
      return;
    }
    const data=Buffer.from(JSON.stringify(message));
    expect(data.length<=maxFrame,'Mesh frame too large');
    const head=Buffer.alloc(4);
    head.writeUInt32BE(data.length);
    socket.write(Buffer.concat([head,data]));
  }
  async function handle(message:MeshMessage,compactBytes:number) {
    const {n}=message;
    expect(Number.isSafeInteger(n) && n>0,'Invalid mesh sequence');
    if (message.reply===true) {
      const q=pending.get(n);
      if (q) {
        pending.delete(n);
        if (message.error) q.fail(Object.assign(new Error(message.error),{code:'REMOTE_REJECTED'}));
        else q.done(message.value);
      }
      return;
    }
    expect(typeof message.method==='string' && active<32,'Invalid mesh request');
    active++;
    try {
      const value=await handler(message.method,message.data,compactBytes);
      send({n,reply:true,value});
    } catch (failure) {
      const e=failure as {message?:unknown};
      send({n,reply:true,error:String(e.message||'Peer error').slice(0,250)});
    } finally {active--;}
  }
  socket.on('data',(chunk:Buffer)=>{
    try {
      let offset=0;
      while (offset<chunk.length) {
        const n=Math.min(frame.length-used,chunk.length-offset);
        chunk.copy(frame,used,offset,offset+n);
        used+=n;
        offset+=n;
        if (used!==frame.length) continue;
        used=0;
        if (frame===header) {
          const length=header.readUInt32BE();
          expect(length>0 && length<=maxFrame,'Invalid mesh frame length');
          frame=Buffer.allocUnsafe(length);
        } else {
          let obj:MeshMessage;
          if(frame[0]===0){
            expect(compact && frame.length>=17,'Unexpected binary proposal');
            obj={n:frame.readUIntBE(1,6),method:'prepare',data:unpackCandidate(frame.subarray(7))};
          }else obj=JSON.parse(frame.toString('utf8'));
          const compactBytes=frame[0]===0 ? frame.length-7 : 0;
          frame=header;
          handle(obj,compactBytes).catch(close);
        }
      }
    } catch { close(); }
  });
  socket.once('error',close);
  socket.once('close',close);
  socket.resume();
  return {
    close,
    request(method:string,data:unknown,candidate?:Buffer|null) {
      return new Promise((resolve,reject)=>{
        expect(pending.size<32,'Mesh request queue full');
        const n=++seq;
        const timer=setTimeout(close,30000);
        pending.set(n,{
          done:value=>{clearTimeout(timer);resolve(value);},
          fail:e=>{clearTimeout(timer);reject(e);}
        });
        try {send({n,method,data},candidate);}
        catch (e) {clearTimeout(timer);pending.delete(n);reject(e);}
      });
    }
  };
}

export async function listenMesh({id,privateKey,keys,genesisHash,secrets,onRequest,onChange,port=0,qkd=undefined,privatePlan=undefined}:MeshOptions) {
  expect(Number.isInteger(port) && (port===0 || (port>=1024 && port<=65535)),'Invalid mesh port');
  const fixed=port!==0;
  expect(!qkd || fixed,'QKD requires a fixed-port validator');
  // Only the standalone launcher can opt in, after verifying the whole signed
  // plan, local membership and operator pin. No endpoint is learned on the wire.
  const routes=privatePlan?privateRoutes(privatePlan.members).endpoints:null;
  if (routes) {
    expect(fixed && routes[id-1]?.port===port && typeof privatePlan!.pin==='string' &&
      /^[0-9a-f]{64}$/.test(privatePlan!.pin),'Invalid pinned validator plan');
    expect(keys.length===routes.length && keys.every(k=>k.tag===FAST),'Private hosts require suite 04 validators');
  }
  const local=routes?routes[id-1].host:HOST;
  const remote=(peer:number)=>routes?routes[peer-1]?.host:HOST;
  const incoming=new Set(routes?routes.filter(e=>e.id<id).map(e=>e.host):[HOST]);
  const context=routes?genesisHash+'/'+privatePlan!.pin:genesisHash;
  const secret=new Map(Object.entries<string>(secrets).map(([k,v])=>[Number(k),Buffer.from(v,'base64')]));
  const links=new Map<number,ReturnType<typeof rpcStream>>(),raw=new Set<import('node:net').Socket>();
  const pending=new Map<string,Traffic>(),roles=new WeakMap<TlsSocket,{peer:number;traffic:boolean}>(),backoff=new Map<number,number>();
  let allowed=new Set<number>(),closed=false;
  const pskName=(from:number,to:number)=>(qkd?'oth-qkd-start/1':fixed?'oth-servers/1':ALPN)+'/'+from+'/'+to;
  function derive(master:Buffer,name:string,salt:Buffer) {
    return Buffer.from(hkdfSync('sha256',master,salt,Buffer.from(name+'/'+context),32));
  }
  // Node's TLS PSK callbacks are synchronous. Obtain the matching KME
  // material over a separate mutually authenticated control channel first.
  // A control connection has no path to the ledger RPC stream.
  function trafficKey(peer:number,binding:string,ticket:string,{key,keyID}:QkdRecord) {
    const combined=Buffer.concat([secret.get(peer)!,key]);
    try {
      const info=Buffer.from(JSON.stringify(['oth-qkd-traffic/1',genesisHash,
        Math.min(id,peer),Math.max(id,peer),ticket,keyID]));
      return Buffer.from(hkdfSync('sha256',combined,Buffer.from(binding,'base64'),info,32));
    } finally {key.fill(0);combined.fill(0);}
  }
  function forget(ticket:string) {
    const record=pending.get(ticket);
    if(record){clearTimeout(record.timer);record.psk.fill(0);pending.delete(ticket);}
  }
  async function provision(socket:TlsSocket,binding:string,peer:number) {
    const {keyID}=await receive(socket,8000);
    expect(pending.size<12 && !closed,'QKD key slots busy');
    const record=await qkd!.decKeys(peer,keyID);
    const ticket='oth-qkd-data/1/'+randomBytes(24).toString('hex');
    const psk=trafficKey(peer,binding,ticket,record);
    if(closed || socket.destroyed || pending.size>=12){psk.fill(0);throw disconnected('QKD bootstrap ended');}
    const timer=setTimeout(()=>forget(ticket),5000).unref();
    pending.set(ticket,{peer,psk,timer});
    socket.end(frame({ticket}));
  }
  function message(binding:string,sender:number,receiver:number) {
    return Buffer.from(JSON.stringify([ALPN,genesisHash,binding,sender,receiver]));
  }
  function proof(binding:string,peer:number) {
    return {id,signature:validatorSignature(privateKey,message(binding,id,peer)),compact:'OCP1'};
  }
  function authenticate(binding:string,packet:Proof,peer:number) {
    expect(packet?.id===peer && allowed.has(peer) && !links.has(peer),'Unrecognized or duplicate mesh peer');
    expect(verifyValidator(keys[peer-1],message(binding,peer,id),packet.signature),'Invalid validator identity proof');
    return packet.compact==='OCP1';
  }
  function install(peer:number,socket:TlsSocket,compact:boolean) {
    expect(!closed && allowed.has(peer) && !links.has(peer) && !socket.destroyed,'Validator unavailable');
    socket.setNoDelay(true);
    const link=rpcStream(socket,(op,data,bytes)=>onRequest(peer,op,data,bytes),()=>{
      if (links.get(peer)===link) {
        links.delete(peer);
        if (!closed) onChange();
      }
    },compact);
    links.set(peer,link);
    onChange();
  }
  async function accept(socket:TlsSocket) {
    socket.on('error',()=>socket.destroy());
    expect(incoming.has(socket.remoteAddress!),'Source outside approved peer set');
    const binding=channel(socket,false,local,socket.remoteAddress!);
    const packet:Proof=await receive(socket);
    const peer=packet.id;
    expect(peer<id && remote(peer)===socket.remoteAddress,'Mesh links open from approved lower IDs');
    const role=roles.get(socket);
    if(qkd || routes) expect(role?.peer===peer,'Unexpected bootstrap or traffic identity');
    const compact=authenticate(binding,packet,peer);
    socket.write(frame(proof(binding,peer)));
    if(qkd && !role!.traffic) return provision(socket,binding,peer);
    install(peer,socket,compact);
  }
  function track(socket:Socket) {
    raw.add(socket);
    socket.on('error',()=>socket.destroy());
    socket.once('close',()=>raw.delete(socket));
  }
  const server=createServer({
    ...options,handshakeTimeout:5000,
    pskCallback(_socket,name){
      if(qkd && pending.has(name)){
        const {peer,psk}=pending.get(name)!;
        if (_socket.remoteAddress!==remote(peer)) return null;
        const key=Buffer.from(psk);
        forget(name);
        roles.set(_socket,{peer,traffic:true});
        setImmediate(()=>key.fill(0));
        return key;
      }
      for (const [peer,key] of secret) {
        if (peer>=id || !allowed.has(peer) || (routes && remote(peer)!==_socket.remoteAddress)) continue;
        const base=pskName(peer,id);
        if (!fixed && name===base) return key;
        if (fixed && name.startsWith(base+'/')) {
          const salt=name.slice(base.length+1);
          if (/^[0-9a-f]{48}$/.test(salt)) {
            if(qkd || routes) roles.set(_socket,{peer,traffic:false});
            return derive(key,base,Buffer.from(salt,'hex'));
          }
        }
      }
      return null;
    }
  },socket=>{accept(socket).catch(()=>socket.destroy());});
  server.on('connection',socket=>{
    if(!incoming.has(socket.remoteAddress!))return socket.destroy();
    track(socket);
  });
  server.maxConnections=12;
  server.listen(port,local);
  await once(server,'listening');
  async function handshake(peer:number,port:number,material?:SessionMaterial) {
    const dial={...options,host:remote(peer),port,localAddress:local,rejectUnauthorized:true};
    const socket=connect({
      ...dial,
      pskCallback(){
        if(material) return material;
        const name=pskName(id,peer),key=secret.get(peer)!;
        if (!fixed) return {identity:name,psk:key};
        const salt=randomBytes(24);
        return {identity:name+'/'+salt.toString('hex'),psk:derive(key,name,salt)};
      }
    });
    track(socket);
    try {
      await socketEvent(socket,'secureConnect',AbortSignal.timeout(5000));
      const binding=channel(socket,true,local,remote(peer));
      socket.write(frame(proof(binding,peer)));
      const compact=authenticate(binding,await receive(socket),peer);
      return {socket,binding,compact};
    } catch(e){socket.destroy();throw e;}
    finally {material?.psk.fill(0);}
  }
  async function rekey(peer:number,port:number,socket:TlsSocket,binding:string) {
    const record=await qkd!.encKeys(peer);
    try {
      expect(!closed && !socket.destroyed,'QKD bootstrap ended');
      socket.write(frame({keyID:record.keyID}));
      const {ticket}=await receive(socket);
      expect(typeof ticket==='string' && /^oth-qkd-data\/1\/[0-9a-f]{48}$/.test(ticket),
        'Invalid QKD traffic ticket');
      const psk=trafficKey(peer,binding,ticket,record);
      return await handshake(peer,port,{identity:ticket,psk});
    } finally {record.key.fill(0);socket.destroy();}
  }
  const bound=server.address();
  if(!bound || typeof bound==='string')throw Error('Expected validator TCP listener');
  return {
    port:bound.port,
    links:()=>Array.from(links.keys()).sort((a,b)=>a-b),
    allow(peers:Iterable<number>) {
      allowed=new Set(peers);
      for (const [peer,link] of links) if (!allowed.has(peer)) link.close();
    },
    async dial(peer:number,port:number) {
      expect(id<peer && allowed.has(peer) && secret.has(peer),'Invalid peer endpoint');
      if (routes) expect(routes[peer-1]?.port===port,'Port differs from signed endpoint');
      if (links.has(peer)) return;
      if (qkd) expect((backoff.get(peer)??0)<=Date.now(),'QKD reconnect delayed');
      let {socket,binding,compact}=await handshake(peer,port);
      try {
        if (qkd) ({socket,compact}=await rekey(peer,port,socket,binding));
        install(peer,socket,compact);
      } catch (e) {
        if(qkd) backoff.set(peer,Date.now()+5000);
        socket.destroy();
        throw e;
      }
    },
    async request(peer:number,op:string,data:unknown,candidate?:Buffer|null) {
      const link=links.get(peer);
      if (!link) throw disconnected('No authenticated link to validator '+peer);
      return link.request(op,data,candidate);
    },
    async close() {
      closed=true;
      for (const link of links.values()) link.close();
      for (const socket of raw) socket.destroy();
      for (const ticket of pending.keys()) forget(ticket);
      for (const key of secret.values()) key.fill(0);
      if (server.listening) await new Promise<Error|undefined>(ok=>server.close(ok));
    }
  };
}
