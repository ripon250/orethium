// Key protection for the supervised development node. API handlers never receive a wrapping key.
import {createCipheriv,createDecipheriv,randomBytes,hkdfSync,scryptSync} from 'node:crypto';
import {existsSync,readFileSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {spawnSync} from 'node:child_process';
const prefix='Orethium/v4/keyfile/'
 function requireVault(ok:unknown,message='Invalid sealed key file'):asserts ok{if(!ok)throw Error(message)}
 function windowsProtector(input:Buffer,mode:'wrap'|'unwrap'){
   requireVault(process.platform==='win32','Windows CurrentUser protection required to open this data')
   const cmd=`
$ErrorActionPreference='Stop'
Add-Type -AssemblyName System.Security
$raw=[Convert]::FromBase64String([Console]::ReadLine())
$bytes=[Security.Cryptography.ProtectedData]::${mode==='wrap'?'Protect':'Unprotect'}($raw,[Text.Encoding]::UTF8.GetBytes('Orethium key vault v4'),[Security.Cryptography.DataProtectionScope]::CurrentUser)
[Console]::Out.Write([Convert]::ToBase64String($bytes))
`
   const proc=spawnSync(join(process.env.SystemRoot!,'System32','WindowsPowerShell','v1.0','powershell.exe'),['-NonInteractive','-NoProfile','-Command',cmd],{input:input.toString('base64')+'\n',encoding:'utf8',windowsHide:true,timeout:45000})
   requireVault(!proc.error || !('code' in proc.error) || proc.error.code!=='ETIMEDOUT','Windows key protection timed out. Retry without replacing the original vault.')
   requireVault(proc.status===0 && proc.stdout.trim().length>0,'Windows could not protect or open the node vault. Use the original Windows profile.')
   return Buffer.from(proc.stdout.trim(),'base64')
 }
 function protect(key:Buffer,role:string,bytes:Buffer){
    const iv=randomBytes(12), enc=createCipheriv('aes-256-gcm',key,iv)
    enc.setAAD(Buffer.from(prefix+role))
    const ciphertext=Buffer.concat([enc.update(bytes),enc.final()])
    return JSON.stringify({version:1,iv:iv.toString('base64'),tag:enc.getAuthTag().toString('base64'),sealed:ciphertext.toString('base64')})
 }
 function unprotect(key:Buffer,role:string,encoded:string){
   try{
    const {version,iv,tag,sealed}=JSON.parse(encoded)
    const nonce=Buffer.from(iv,'base64'),proof=Buffer.from(tag,'base64')
    requireVault(version===1 && nonce.length===12 && proof.length===16)
    const dec=createDecipheriv('aes-256-gcm',key,nonce,{authTagLength:16})
    dec.setAAD(Buffer.from(prefix+role));dec.setAuthTag(proof)
    return Buffer.concat([dec.update(Buffer.from(sealed,'base64')),dec.final()])
   } catch { throw Error('Unable to authenticate sealed node key. Check the original password, profile and files.'); }
 }
 function openVault(dir:string,password?:string) {
   const file=join(dir,'vault.oth')
   const existing=existsSync(file)
   requireVault(existing||!['faucet.wallet.json','faucet.oth','network','merchant.sqlite'].some(p=>existsSync(join(dir,p))),'Missing v4 vault or previous-version data. Refusing to replace treasury or validator keys.')
   const record=existing?JSON.parse(readFileSync(file,'utf8')):{version:1,method:password!==undefined?'scrypt':'windows-user'}
   requireVault(record.version===1)
   let root
   if (record.method==='windows-user'){
     requireVault(process.platform==='win32','Set OTH_KEY_PASSWORD to a private passphrase of 16 or more characters before creating a local node outside Windows.')
     if(existing) root=windowsProtector(Buffer.from(record.box,'base64'),'unwrap')
     else {root=randomBytes(32);record.box=windowsProtector(root,'wrap').toString('base64')}
   } else{
     requireVault(record.method==='scrypt'&&typeof password==='string' && password.length>=16,'This vault requires OTH_KEY_PASSWORD with at least 16 characters.')
     if(!existing)record.salt=randomBytes(32).toString('base64')
     const salt=Buffer.from(record.salt,'base64');requireVault(salt.length===32)
     const key=scryptSync(password,salt,32,{N:65536,r:8,p:1,maxmem:128*1024*1024})
     try{
       if(existing) root=unprotect(key,'master',record.box)
       else {root=randomBytes(32);record.box=protect(key,'master',root)}
     } finally {key.fill(0)}
   }
   requireVault(root.length===32)
   if(!existing) writeFileSync(file,JSON.stringify(record),{flag:'wx',mode:0o600})
   return {existing,method:record.method,derive(role:string){return Buffer.from(hkdfSync('sha384',root,Buffer.alloc(0),prefix+role,32))},close(){root.fill(0)}}
 }
export { openVault,protect,unprotect };
