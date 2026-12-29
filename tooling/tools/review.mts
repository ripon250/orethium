import {fixtureValue} from './fixture.mjs';
// Inventory and mechanical checks. This script cannot certify cryptography or economic safety.
import {fileURLToPath} from 'node:url';
import {readFileSync,readdirSync,writeFileSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {spawnSync} from 'node:child_process';
import {join,extname} from 'node:path';
import assert from 'node:assert/strict';
import {specification} from '../services/openapi.mjs';
import {manifest,verifyManifest} from '../release-tools/checks.mjs';

const root=fileURLToPath(new URL('../',import.meta.url));
const versions=JSON.parse(readFileSync(join(root,'package.json'),'utf8'));
const roots=new Set('.github backend tooling typescript client companion desktop exchange pool ledger miners network release-tools runtime rust sdk services staking test tools transport wallets web'.split(' '));
const extensions=new Set('mjs cjs js mts ts rs java swift gradle wat html css json xml pbxproj plist cmd cs ps1 toml lock php py svg gitignore gitattributes yml'.split(' '));
const sources:{path:string,bytes:number,lines:number,sha256:string}[]=[],types:Record<string,number>={},areas:Record<string,number>={};
let js=0,json=0,lines=0;
const hash=(data:string|Buffer)=>createHash('sha256').update(data).digest('hex');
const skip=new Set(['.git','.oth-scratch','node_modules','build','target','.gradle','DerivedData']);
function visit(directory=''){
  for(const entry of readdirSync(join(root,directory),{withFileTypes:true})){
    const name=entry.name,path=directory?directory+'/'+name:name;
    if(entry.isDirectory()){
      if((directory||roots.has(name))&&!skip.has(name))visit(path);
      continue;
    }
    if(!directory&&!['Start-Orethium.cmd','Start-Preview.cmd','Start-Rust.ps1','server.mjs','package.json','package-lock.json','.gitignore','.gitattributes'].includes(path))continue;
    const ext=name==='.gitignore'||name==='.gitattributes'?name.slice(1):extname(name).slice(1);
    if(!extensions.has(ext))continue;
    assert(entry.isFile(),'Expected regular source '+path);
    const data=readFileSync(join(root,path)),code=data.toString('utf8');
    if(['mjs','js','cjs'].includes(ext)){
      const result=spawnSync(process.execPath,['--check',join(root,path)],{encoding:'utf8',windowsHide:true});
      assert.equal(result.status,0,path+' '+result.stderr);
      js++;
    }
    if(ext==='json'){JSON.parse(code);json++}
    assert(!/-----BEGIN (?:[A-Z0-9 ]+ )?PRIVATE KEY-----/.test(code),'Review PEM material in '+path);
    const area=directory?path.split('/')[0]:'root';
    areas[area]=(areas[area]||0)+1;
    types[ext]=(types[ext]||0)+1;
    const count=code.split(/\r\n?|\n/).length-Number(!code||/[\r\n]$/.test(code));
    lines+=count;
    sources.push({path,sha256:hash(data),bytes:data.length,lines:count});
  }
}
visit();
sources.sort((a,b)=>a.path<b.path?-1:a.path>b.path?1:0);
const lock=JSON.parse(readFileSync(join(root,'package-lock.json'),'utf8'));
assert.equal(lock.version,versions.version);
const installed=Object.entries<{integrity:string,resolved:string}>(lock.packages).filter(([k])=>k!=='');
for(const [k,v] of installed){
  assert(/^sha512-[a-z0-9+/]+=*$/i.test(v.integrity),'Missing lock integrity '+k);
  assert.equal(new URL(v.resolved).origin,'https://registry.npmjs.org');
}
for(const [name,version] of Object.entries({...versions.dependencies,...versions.devDependencies})){
  assert.equal(lock.packages['node_modules/'+name].version,version);
}
function checkRefs(schema:unknown){
  if(schema&&typeof schema==='object'){
    if('$ref' in schema){
      assert(typeof schema.$ref==='string');
      assert(Object.hasOwn(specification.components.schemas,fixtureValue(schema.$ref.split('/').at(-1))));
    }
    for(const v of Object.values(schema))checkRefs(v);
  }
}
checkRefs(specification);
// The paired miner must never receive the wallet's node session. OpenAPI
// cannot express body credentials in securitySchemes, so check both forms.
const workerPath='/api/mining/worker';
interface WorkerSchema {
  security:unknown;
  requestBody:{required:boolean;content:{'application/json':{schema:{oneOf:{
    required:string[];additionalProperties:boolean;properties:{token:unknown}
  }[]}}}}
}
const worker:WorkerSchema=Reflect.get(specification.paths,workerPath).post;
assert.deepEqual(worker.security,[]);
assert.equal(worker.requestBody.required,true);
const workForms=worker.requestBody.content['application/json'].schema.oneOf;
assert.deepEqual(workForms.map(form=>form.required),[['token'],['token','nonce','epoch','solution']]);
for(const form of workForms){
  assert.equal(form.additionalProperties,false);
  assert.deepEqual(form.properties.token,{type:'string',pattern:'^[a-f0-9]{64}$'});
}
for(const [path,verbs] of Object.entries<Record<string,{security?:unknown,parameters?:{in:string,name:string,required:boolean}[]}>>(specification.paths)){
  if(verbs.post&&path!==workerPath)assert.deepEqual(verbs.post.security,[{NodeSession:[]}],path);
  for(const item of Object.values(verbs)){
    for(const [,name] of path.matchAll(/\{([^}]+)\}/g))assert(fixtureValue(item.parameters).some(p=>p.in==='path'&&p.name===name&&p.required));
  }
}
let advisories=null;
if(process.argv.includes('--registry-check')){
  assert(process.env.npm_execpath,'Use npm run review -- --registry-check');
  const r=spawnSync(process.execPath,[process.env.npm_execpath,'audit','--json','--fetch-retries=1'],{
    cwd:root,encoding:'utf8',windowsHide:true});
  const response=JSON.parse(r.stdout);
  assert(response.metadata?.vulnerabilities,'npm audit did not return a result');
  advisories=response.metadata;
}
const result={version:versions.version,at:new Date().toISOString(),node:process.version,
  scope:'Local source inventory, syntax, JSON parsing, PEM marker, lock metadata, OpenAPI references and selected manifest. No independent audit.',
  sourceCount:sources.length,syntax:js,json,types,areas,lines,inventory:hash(JSON.stringify(sources)),
  lockEntries:installed.length,advisories,paths:Object.keys(specification.paths).length,
  release:verifyManifest(manifest()),sources};
if(process.argv.includes('--save'))writeFileSync(join(root,'evidence/review.json'),JSON.stringify(result,null,2)+'\n');
const {sources:omitted,...summary}=result;
console.log(JSON.stringify(summary,null,2));
if(advisories?.vulnerabilities.total)process.exitCode=1;
