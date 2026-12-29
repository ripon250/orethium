// The checked-in runtime stays executable without a compiler or dependencies.
// Use a closed list of application directories. Never overwrite tests, keys
// or release pins, even if a source with a matching name is added.
import {lstatSync,readFileSync,readdirSync,writeFileSync,existsSync} from 'node:fs';
import {join} from 'node:path';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {project,generate} from './typescript.mjs';

const root=fileURLToPath(new URL('../',import.meta.url));
const source=join(root,'backend');
const directories=['','exchange','ledger','network','pool','runtime','services','staking','transport'];
const external=new Set([
  'ledger/parallel-benchmark.mjs','network/mesh-check.mjs','network/operator-check.mjs',
  'network/release-pin.mjs','network/server-check.mjs','network/server-drill.mjs',
  'services/build-pin.mjs','pool/dashboard-ui.mjs','staking/scenario.mjs','transport/demo.mjs',
]);
export function checkBackend(write=false) {
  if(!lstatSync(source).isDirectory())throw Error('Expected the backend source directory');
  const checked=project(source);
  const config=JSON.parse(readFileSync(join(source,'tsconfig.json'),'utf8'));
  if(config.compilerOptions.strict!==true)throw Error('Strict checking is required across the backend');
  const strict=checked;
  const changes=new Map<string,string>();
  const outputs=new Set<string>();
  for(const dir of directories) {
    const from=join(source,dir),to=join(root,dir);
    if(![from,to].every(folder=>lstatSync(folder).isDirectory()))throw Error('Unexpected directory '+dir);
    const prefix=dir?dir+'/':'';
    for(const entry of readdirSync(from).sort()) {
      if(!entry.endsWith('.mts')||!dir&&entry==='records.mts')continue;
      const name=prefix+entry;
      const target=name.replace(/\.mts$/,'.mjs');
      const path=join(from,entry);
      if(!/^[a-z0-9-]+\.mts$/.test(entry)||!lstatSync(path).isFile()||external.has(target)||
        !dir&&target!=='server.mjs')throw Error('Invalid application source '+name);
      const value=generate(readFileSync(path,'utf8'),name);
      const output=join(root,target);
      outputs.add(target);
      if(existsSync(output)&&!lstatSync(output).isFile())throw Error('Invalid runtime output '+target);
      if(!existsSync(output)||readFileSync(output,'utf8')!==value)changes.set(target,value);
    }
    for(const file of readdirSync(to)) {
      const name=prefix+file;
      if((dir||name==='server.mjs')&&file.endsWith('.mjs')&&!file.endsWith('.test.mjs')&&
          !external.has(name)&&!outputs.has(name))throw Error('Missing TypeScript source for '+name);
    }
  }
  if(checked!==outputs.size+1)throw Error('Unexpected backend project inputs');
  if(changes.size&&!write)throw Error('Run npm run build:backend for '+[...changes.keys()].join(', '));
  for(const [target,js] of changes)writeFileSync(join(root,target),js,'utf8');
  return {checked,strict,outputs:outputs.size,updated:changes.size};
}
if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href) {
  if(process.argv.length>3||process.argv[2]!==undefined&&process.argv[2]!=='--write')
    throw Error('Usage: node tools/backend.mts [--write]');
  console.log('Application TypeScript',checkBackend(process.argv[2]==='--write'));
}
