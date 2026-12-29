import { lstatSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join, dirname } from 'node:path';
import { executable, verifyRuntime } from '../network/runtime.mts';
import { windowsPin } from '../network/release-pin.mjs';

if (process.platform !== 'win32' || process.arch !== 'x64' || process.argv.length !== 3)
  throw Error('For Windows x64, pass the path to the extracted Build 24 oth.exe');
const file = process.argv[2];
const info = lstatSync(file);
if (!info.isFile() || info.size > 128 * 1024 * 1024) throw Error('Expected a regular executable');
const body = readFileSync(file);
if (createHash('sha256').update(body).digest('hex') !== windowsPin) throw Error('Build 24 digest mismatch');
const root = dirname(dirname(dirname(executable)));
if (!lstatSync(root).isDirectory()) throw Error('Invalid Rust source directory');
for (const dir of [join(root,'target'),dirname(executable)]) {
  if (!lstatSync(dir,{throwIfNoEntry:false})) mkdirSync(dir);
  if (!lstatSync(dir).isDirectory()) throw Error('Expected a regular directory');
}
if (!lstatSync(executable,{throwIfNoEntry:false})) writeFileSync(executable,body,{flag:'wx',mode:0o700});
console.log('Verified Build 24 executable',verifyRuntime(windowsPin));
