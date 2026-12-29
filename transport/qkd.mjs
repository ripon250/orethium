// ETSI GS QKD 014 V1.1.1, sections 5 and 6. A single key per validator
// connection. The caller owns and must erase each returned 32-byte Buffer.
import {request} from 'node:https';
import {checkServerIdentity,createSecureContext} from 'node:tls';
import {createHash,X509Certificate} from 'node:crypto';
import {existsSync,readFileSync} from 'node:fs';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';

const timeout=3000;
const uuid = (value) => typeof value==='string' &&
  /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(value);
const sae = (value) => typeof value==='string' && value.length>0 && value.length<=200 &&
  value.trim()===value && value!=='.' && value!=='..' && value.isWellFormed() &&
  !/[\p{Cc}\p{Cf}]/u.test(value);
const digest = (value) => createHash('sha256').update(value).digest('hex');
const check = (ok,msg) => { if(!ok) throw Error(msg); };

function read(dir,name) {
  const bytes=readFileSync(join(dir,name));
  check(bytes.length>0 && bytes.length<=128*1024,'Invalid QKD credential size');
  return bytes;
}

// No proxies, session cache, redirects, automatic retry or ambient CA roots.
// Never include response text, certificate details or credentials in errors.
async function call(endpoint,security,peer,method,body) {
  const payload=body ? Buffer.from(JSON.stringify(body)) : undefined;
  const path='/api/v1/keys/'+encodeURIComponent(peer)+'/'+method;
  return new Promise((resolve,reject)=>{
    const fail=()=>reject(Error('QKD authenticated key service unavailable'));
    const req=request(endpoint,{
      ...security,path,method:body?'POST':'GET',agent:false,signal:AbortSignal.timeout(timeout),
      headers:{accept:'application/json','cache-control':'no-store',...(body ?
        {'content-type':'application/json','content-length':payload.length} : {})},
    },res=>{
      const chunks=[];
      let size=0;
      res.on('error',fail);
      if(res.statusCode!==200 || res.headers['content-type']?.split(';')[0].trim().toLowerCase()!=='application/json'){
        res.destroy();
        fail();
        return;
      }
      res.on('data',(part)=>{
        size+=part.length;
        if(size>16384){res.destroy();fail();return;}
        chunks.push(part);
      });
      res.on('end',()=>{
        const bytes=Buffer.concat(chunks);
        try {resolve(JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(bytes)));}
        catch {fail();}
        finally {bytes.fill(0);for (const part of chunks) part.fill(0);}
      });
    });
    req.on('error',fail);
    req.end(payload);
  });
}

export function qkdRequired(dir) {
  return existsSync(join(dir,'qkd.json')) || existsSync(join(dir,'qkd-consumed.sqlite'));
}

export function openQKD({dir,id,endpoint,validatorCount=4}) {
  const validPeer=(n)=>Number.isInteger(n) && n>=1 && n<=validatorCount;
  let url,saes,security;
  try {
    url=new URL(endpoint);
    check(url.protocol==='https:' && !url.username && !url.password && !url.search && !url.hash &&
      url.pathname==='/' && url.hostname,'QKD needs an HTTPS origin');
    const profile=JSON.parse(read(dir,'qkd.json').toString('utf8'));
    saes=profile.saes;
    check([4,7].includes(validatorCount) && Array.isArray(saes) && saes.length===validatorCount &&
      saes.every(sae) && new Set(saes).size===validatorCount && validPeer(id),'Invalid QKD SAE roster');
    const pin=profile.kmeSHA256;
    check(typeof pin==='string' && /^[0-9a-f]{64}$/i.test(pin),'Missing local KME certificate pin');
    const key=read(dir,'qkd-key.pem');
    try {
      const cert=read(dir,'qkd-cert.pem');
      const client=new X509Certificate(cert);
      check(client.validFromDate<=new Date() && client.validToDate>new Date(),'Expired QKD certificate');
      const secureContext=createSecureContext({
        ca:read(dir,'qkd-ca.pem'),cert,key,minVersion:'TLSv1.3',
      });
      security={secureContext,rejectUnauthorized:true,minVersion:'TLSv1.3',
        checkServerIdentity(host,presented){
          return checkServerIdentity(host,presented) ??
            (digest(presented.raw)===pin.toLowerCase()? undefined:Error('Untrusted KME identity'));
        }};
    } finally {key.fill(0);}
  } catch {throw Error('QKD requires an HTTPS origin, valid local certificates, KME pin and a complete SAE roster');}

  // Persist only digests. A duplicate UUID or the same bytes re-labelled
  // under another UUID fails across reconnects and process restarts.
  const db=new DatabaseSync(join(dir,'qkd-consumed.sqlite'));
  db.exec('PRAGMA synchronous=FULL; CREATE TABLE IF NOT EXISTS consumed (uuid TEXT PRIMARY KEY, material TEXT UNIQUE NOT NULL)');
  const consume=db.prepare('INSERT INTO consumed(uuid,material) VALUES(?,?)');
  const stats={required:true,delivered:0,received:0,failures:0};
  function other(peer) {
    check(validPeer(peer) && peer!==id,'Invalid QKD peer');
    return saes[peer-1];
  }
  async function status(peer) {
    const target=other(peer);
    const response=await call(url,security,target,'status');
    check(response?.master_SAE_ID===saes[id-1] && response.slave_SAE_ID===target &&
      sae(response.source_KME_ID) && sae(response.target_KME_ID) &&
      ['stored_key_count','max_key_count','min_key_size','max_key_size','max_key_per_request']
        .every(name=>Number.isSafeInteger(response[name]) && response[name]>=0) &&
      response.stored_key_count<=response.max_key_count && response.max_key_per_request>=1 &&
      response.min_key_size<=256 && response.max_key_size>=256,'Invalid KME status');
    return response;
  }
  async function take(peer,keyID) {
    let key;
    try {
      const issuing=keyID===undefined;
      if (issuing) check((await status(peer)).stored_key_count>0,'KME key pool exhausted');
      else check(uuid(keyID),'Invalid key identifier');
      const data=await call(url,security,other(peer),issuing?'enc_keys':'dec_keys',
        issuing?{number:1,size:256}:{key_IDs:[{key_ID:keyID}]});
      check(Array.isArray(data?.keys) && data.keys.length===1,'Expected one QKD key');
      const entry=data.keys[0];
      check(uuid(entry?.key_ID) && (issuing || entry.key_ID===keyID) &&
        typeof entry.key==='string' && entry.key.length===44,'Wrong QKD key record');
      key=Buffer.from(entry.key,'base64');
      check(key.length===32 && key.toString('base64')===entry.key,'Invalid QKD key');
      consume.run(digest(entry.key_ID.toLowerCase()),digest(key));
      if (issuing) stats.delivered++; else stats.received++;
      return {keyID:entry.key_ID,key};
    } catch {
      key?.fill(0);
      stats.failures++;
      throw Error('QKD key request rejected or unavailable');
    }
  }
  return {
    status, encKeys:(peer)=>take(peer),
    decKeys:(peer,keyID)=>take(peer,keyID??null),
    stats:()=>({...stats}),
    close(){db.close();},
  };
}
