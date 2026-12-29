// Opt-in development step after npm ci. The node, browser clients and builds
// never call this. No lifecycle hooks. Check both sides of every transformation.
import {createHash, randomUUID} from 'node:crypto';
import {lstatSync, readFileSync, realpathSync, renameSync, unlinkSync, writeFileSync} from 'node:fs';
import {dirname, join} from 'node:path';
import {fileURLToPath} from 'node:url';

const root = realpathSync(fileURLToPath(new URL('../node_modules', import.meta.url)));
const hash = (bytes:import('node:crypto').BinaryLike) => createHash('sha256').update(bytes).digest('hex');

// Playwright Core 1.66.1. Only untagged string/template literals in this
// revision contain these bytes. Escapes preserve the YAML and terminal tokens.
function escapeLiterals(source: string) {
  let result = '';
  let start = 0;
  for (let i = 0; i < source.length; i++) {
    const code = source.charCodeAt(i);
    if (code >= 32 || [9, 10, 12, 13].includes(code)) continue;
    result += source.slice(start, i) + '\\x' + code.toString(16).padStart(2, '0');
    start = i + 1;
  }
  return result + source.slice(start);
}

const bundles = [
  ['utilsBundle.js',
    '2038e1ac4b79c0586367024c17adc7cbe1a06acc74c98578eaee9ef8e54b94c6',
    '15f8587ef890ccbdf306624c6245625047b368f079bac01f823f736451e354e4'],
  ['vite/recorder/assets/index-BAj9KkzD.js',
    '413d1ed6a70b21f7904c6071f6d50832723affb329fb38740b481a0a7f0773c1',
    '8213f896a500555249612f050e4de053eae22cebb97f5daa22a4477b8585f9fd'],
  ['vite/traceViewer/assets/workbench-B9SN2Xrl.js',
    'a2d1eced444a715405e45df4c4c9465ff8a1c2e762fe531e3fc7a87e9043e67f',
    'f6b230a86f9eca8765b3210f0f2c1c2a41b0e70ae159ae61237e8408fd61829c'],
  ['vite/traceViewer/assets/xtermModule-De31YXYn.js',
    '347c78ea4752dd10f3e425cb0b73b3e4844140f6fa33d94beb158e30803cbf4f',
    '467a000b8e93778986e8bf2a449a53f4d0ac87331f8265e0070e1649c9d45552'],
  ['vite/traceViewer/uiMode.dvQd-psC.js',
    'b201507b19461d32d0a026c5917ed1931adbc688df4d147e11258b4c924ba44d',
    '84e62031e655e44851b3a034f2af47f5f8185e1cab3f51f5ee94d4cb2d2288da'],
];
const themes = [
  'dashboard/assets/codeMirrorModule--QdMvsKi.css',
  'recorder/assets/codeMirrorModule--QdMvsKi.css',
  'traceViewer/codeMirrorModule.-QdMvsKi.css',
];
const assets = [
  ...bundles.map(([name, before, after]) => ({
    path: 'playwright-core/lib/' + name, before, after, change: escapeLiterals,
  })),
  ...themes.map(name => ({
    path: 'playwright-core/lib/vite/' + name,
    before: '20be824a82832b62cc04642d31da3c609fd280b23f1cdcb1e622c4f40aac5ab8',
    after: '040f57eec5d21a7c75bc4234f496bf27c1d5fab95fdf6c62ac9cfe6227f39705',
    // Omitted endpoints use the cursor's underlying color, as empty ones do.
    change: (css: string) => css.replace('@keyframes blink{0%{}50%{background-color:#0000}to{}}',
      '@keyframes blink{50%{background-color:#0000}}'),
  })),
  {
    // pngjs 5.0.0 (under qrcode 1.5.4). No PNG encoder or decoder changes.
    path: 'qrcode/node_modules/pngjs/coverage/lcov-report/base.css',
    before: '5ba8f9c44e5eb2dc31a9f280c9dfa27e03f65a96459aa5e1a18b937bacb0e9da',
    after: '28166d39b0aa49fabd21ceaad0b9058a6f56a7cbd00874fe930c4df1daab0312',
    change: (css: string) => css.replace('.coverage-summary th.pct {\n}\n', '')
      .replace('.coverage-summary tfoot td {\n}\n', ''),
  },
];

function localFile(path: string) {
  const file = join(root, path);
  const info = lstatSync(file);
  if (!info.isFile() || info.nlink !== 1 || realpathSync(file) !== file)
    throw Error('Expected an unlinked local file at ' + path);
  return file;
}

if (lstatSync(fileURLToPath(new URL('../node_modules', import.meta.url))).isSymbolicLink())
  throw Error('Use a local npm ci installation');
const action = process.argv.slice(2);
if (action.length !== 1 || !['--check', '--apply'].includes(action[0]))
  throw Error('Specify --check or --apply');

// Validate the entire plan first. A package upgrade must be reviewed afresh.
const pending = [];
for (const {path, before, after, change} of assets) {
  const file = localFile(path);
  const bytes = readFileSync(file);
  const current = hash(bytes);
  if (current === after) continue;
  if (current !== before) throw Error('Unrecognized dependency bytes at ' + path);
  const next = change(bytes.toString('utf8'));
  if (hash(next) !== after) throw Error('Unexpected output for ' + path);
  pending.push({path, file, before, next});
}
if (action[0] === '--check' && pending.length)
  throw Error('Unprepared lint assets. Run npm run lint:prepare');
for (const {path, file, before, next} of pending) {
  const temporary = join(dirname(file), '.orethium-' + randomUUID() + '.tmp');
  writeFileSync(temporary, next, {flag: 'wx'});
  try {
    if (hash(readFileSync(localFile(path))) !== before) throw Error('Dependency changed during preparation');
    renameSync(temporary, file);
  } catch (error) {
    unlinkSync(temporary);
    throw error;
  }
  console.log('Normalized ' + path);
}
for (const {path, after} of assets)
  if (hash(readFileSync(localFile(path))) !== after) throw Error('Verification failed for ' + path);
console.log('Verified ' + assets.length + ' lint assets. Updated ' + pending.length + '.');
