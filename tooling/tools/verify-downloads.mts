// Run from a trusted checkout with the separately obtained public key pin.
import {resolve} from 'node:path';
import {readCatalog,verifiedFile} from '../services/downloads.mjs';
import {BUILD_PIN} from '../services/build-pin.mjs';
const dir=resolve(process.argv[2]??'..');
const files=await readCatalog(dir);
const only=process.argv[3];
if(only&&!files.some((x:{name:string})=>x.name===only))throw Error('Unknown artifact');
for(const item of files){
  if(only&&item.name!==only)continue;
  await verifiedFile(dir,item);
  console.log(item.sha256+'  '+item.name);
}
console.log('Local build integrity verified. Development signing key SHA-256 '+BUILD_PIN);
