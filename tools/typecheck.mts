// Run the project's JavaScript type check without emitting or rewriting files.
// Dependency bundles are rebuilt and verified separately from their source.
import {readdirSync} from 'node:fs';
import {join,relative,resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
// Keep the compiler API used for exact JS output checks separate from the native CLI.
import ts from 'typescript-api';
import {checkTypeScript} from './typescript.mjs';
import {checkBackend} from './backend.mts';
import {checkTooling} from './tooling.mts';
const migration={...checkTypeScript(),backend:checkBackend(),tooling:checkTooling()};

const root=fileURLToPath(new URL('../',import.meta.url));
const generated=new Set([
  'web/crypto.js','web/agility-crypto.js','web/safe-crypto.js','web/icons.js',
  'web/pow-worker.js','wallets/extension/ui/wallet.js','services/websocket.cjs',
]);
const ignored=new Set(['.git','typescript','backend','tooling','node_modules','.gradle','DerivedData','target','build']);
const paths:string[]=[];
function visit(base=''){
  for(const entry of readdirSync(join(root,base),{withFileTypes:true})){
    const path=base+entry.name;
    if(entry.isDirectory()){
      if(!ignored.has(entry.name))visit(path+'/');
    }else if(entry.isFile() && /\.[cm]?[jt]s$/.test(path) && !generated.has(path)){
      paths.push(path);
    }
  }
}
visit();
const input=paths.sort().map(path=>resolve(root,path));
const options:ts.CompilerOptions={
  allowJs:true,checkJs:true,noEmit:true,allowImportingTsExtensions:true,skipLibCheck:false,target:ts.ScriptTarget.ESNext,
  module:ts.ModuleKind.NodeNext,moduleResolution:ts.ModuleResolutionKind.NodeNext,types:['node','@webgpu/types'],
};
const program=ts.createProgram(input,options);
interface DiagnosticRecord {path:string; line:number; column:number; code:string; message:string}
const diagnostics:DiagnosticRecord[]=[],counts:Record<string,number>={};
function collect(list:readonly ts.Diagnostic[]){
  for(const d of list){
    const loc=d.file && d.start!==undefined ? d.file.getLineAndCharacterOfPosition(d.start) : undefined;
    const code='TS'+d.code;
    counts[code]=(counts[code]??0)+1;
    diagnostics.push({
      path:d.file ? relative(root,d.file.fileName).replaceAll('\\','/') : '<project>',
      line:loc?loc.line+1:0,column:loc?loc.character+1:0,code,
      message:ts.flattenDiagnosticMessageText(d.messageText,' ').replaceAll(root,'<app>/'),
    });
  }
}
collect(program.getOptionsDiagnostics());
collect(program.getGlobalDiagnostics());
const sourcePaths=new Set(input);
for(const file of program.getSourceFiles()){
  if(file.isDeclarationFile&&!sourcePaths.has(file.fileName)){
    collect(program.getSyntacticDiagnostics(file));
    collect(program.getSemanticDiagnostics(file));
  }
}
for(const name of input){
  const source=program.getSourceFile(name);
  if(!source)throw Error('Missing input '+relative(root,name));
  collect(program.getSyntacticDiagnostics(source));
  collect(program.getSemanticDiagnostics(source));
}
const summary={compiler:ts.version,migration,files:paths.length,diagnosticCount:diagnostics.length,counts};
if(process.argv.includes('--json')){
  console.log(JSON.stringify({...summary,paths,diagnostics},null,2));
}else{
  for(const {path,line,column,code,message} of diagnostics)
    console.error(path+'('+line+','+column+') '+code+' '+message);
  console.log('TypeScript '+ts.version+' · '+paths.length+' compatibility files · '+(migration.outputs+migration.backend.outputs)+' application TypeScript modules · '+migration.tooling.outputs+' tooling modules ('+migration.tooling.strict+' strict) · '+diagnostics.length+' diagnostics');
}
if(diagnostics.length)process.exitCode=1;
