import { readFileSync, writeFileSync } from 'node:fs';
const names =
  'activity arrow-up-right arrow-down-left arrow-down arrow-right arrow-left arrow-left-right badge-check blocks box boxes chevron-down chevron-right chevron-left check check-check circle-check droplet copy clock-3 code-xml coins file-code-2 file-text gauge key-round lock-keyhole link link-2 list-filter menu minus plus network pause play rocket search send scan scan-line server shield shield-check sliders-horizontal square-arrow-out-up-right terminal vote wallet x zap circle-dollar-sign fingerprint globe layers-3 receipt-text user-round bot chart-no-axes-combined cpu download upload qr-code settings-2 refresh-cw users landmark lock external-link history database badge-percent chart-candlestick book-open scale triangle-alert repeat compass layout-grid image shopping-bag mail badge-info scan-search arrow-down-up hard-drive cable circle-dashed radar cable unplug image-up sparkles palette radio gallery-horizontal-end circle-plus circle-help orbit badge-dollar-sign messages-square mouse-pointer-click trash-2'.split(
    ' ',
  );
const icons:Record<string,string> = {};
for (const n of names) {
  try {
    const svg = readFileSync('node_modules/lucide-static/icons/' + n + '.svg', 'utf8');
    icons[n] = svg
      .split(/<svg[^>]*>/)[1]
      .split('</svg>')[0]
      .trim();
  } catch {
    console.warn('Missing', n);
  }
}
writeFileSync(
  'web/icons.js',
  `// Lucide icons, ISC license. See THIRD-PARTY.txt.\nconst icons=${JSON.stringify(icons)};\nexport const icon=(name,size=18)=>'<svg viewBox="0 0 24 24" width="'+size+'" height="'+size+'" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round">'+(icons[name]||icons.box)+'</svg>';\n`,
);
let notices = '';
for (let module of [
  'lucide-static',
  '@noble/hashes',
  '@noble/post-quantum',
  'qrcode',
  'dijkstrajs',
  'pngjs',
  'ws',
]) {
  const base = 'node_modules/' + module + '/';
  const filename = {dijkstrajs:'LICENSE.md', qrcode:'license'}[module] ?? 'LICENSE';
  notices += module + '\n' + readFileSync(base + filename, 'utf8') + '\n\n';
}
const bip39 = 'node_modules/@scure/bip39/';
const {version} = JSON.parse(readFileSync(bip39 + 'package.json', 'utf8'));
notices += '\n@scure/bip39 ' + version + '\n' + readFileSync(bip39 + 'LICENSE','utf8') + '\r\n';
writeFileSync('THIRD-PARTY.txt', notices);
