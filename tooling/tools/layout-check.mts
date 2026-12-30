// Read-only responsive regression checks against an already running loopback node.
// node tools/layout-check.mjs [--save]  |  OTH_PORT, OTH_READER_PORT, OTH_QA_OUT (optional screenshots)
import type { Browser, Page } from 'playwright-core';
import { chromium } from 'playwright-core';
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { phases } from '../web/phases.js';
import { guides } from '../web/guides.js';
import { advancedGuides } from '../web/advanced-guides.js';
import { protocolGuides } from '../web/protocol-guides.js';
import { labGuides } from '../web/lab-guides.js';
import { upgradeGuides } from '../web/upgrade-guides.js';
import { fieldGuides } from '../web/field-guides.js';

function local(port: string|number) {
  assert.match(String(port), /^\d{1,5}$/);
  return new URL('http://127.0.0.1:' + port).origin;
}
const origin = local(process.env.OTH_PORT || 19748);
const reader = process.env.OTH_READER_PORT && local(process.env.OTH_READER_PORT);
const output = process.env.OTH_QA_OUT;
if (output) mkdirSync(output, { recursive: true });
const widths = [1440, 1024, 768, 390, 320];
const articles = [...guides, ...advancedGuides, ...protocolGuides, ...labGuides, ...upgradeGuides, ...fieldGuides];
const source = readFileSync(new URL('../web/app.js', import.meta.url), 'utf8');
const registry = source.split('const pages = {')[1].split('};')[0];
const pages = [...registry.matchAll(/(?:^|,)\s*['"]?([a-z0-9/-]+)['"]?\s*:/gm)].map(m => '/' + m[1]);
assert.ok(pages.includes('/wallet') && pages.includes('/network'), 'Missing route registry');
const response = await fetch(origin + '/api/state', { redirect: 'error', signal: AbortSignal.timeout(8000) });
assert.ok(response.ok, 'Cannot read local state');
const state = await response.json();
const txs = state.blocks.flatMap((block:{txs:import("../backend/records.mjs").Transaction[]}) => block.txs || []).reverse();
const pub = txs.find((tx:import("../backend/records.mjs").Transaction) => tx.action?.type === 'publish');
const market = Object.keys(state.pools || {})[0];
const unlisted = Object.keys(state.tokens || {}).find(symbol => !Object.hasOwn(state.pools || {}, symbol));
const asset = market || Object.keys(state.tokens || {})[0];
const encode = encodeURIComponent;
const accountPath = '/explorer/account/' + encode(txs[0]?.from || state.treasury);
const tokenPath = '/explorer/token/' + encode(asset);
const tabs = (base: string, names:string[]) => [base, ...names.map((t: string) => base + '?tab=' + t)];
const explorer = [...new Set([
  '/explorer', '/explorer/tokens', '/explorer/popular', '/explorer/blocks', '/explorer/transactions',
  '/explorer/accounts', '/explorer/watchlist', '/explorer/block/0', '/explorer/block/' + encode(state.height),
  ...(txs.length ? ['/explorer/tx/' + encode(txs[0].id)] : []),
  ...tabs(accountPath, ['activity', 'portfolio', 'nfts']),
  ...(asset ? tabs(tokenPath, ['activity', 'holders', 'transfers', 'swaps']) : []),
])];
const pilot=await fetch(origin+'/api/testnet/summary',{redirect:'error',signal:AbortSignal.timeout(12000)}).then(r=>r.json());
const pilotRoutes=pilot.available?['network','wallet','faucet','payments/batch','explorer'].map(p=>'/'+p+'?net=testnet'):[];
const routes = [...new Set([
  ...(state.nativeSite?['/apps','/nfts','/pools','/invoices','/orders','/streams','/milestones','/escrows','/changes']:[]),
  ...pilotRoutes,
  ...explorer, ...pages, '/tokens/collectibles', '/operations/speed', '/operations/release', '/lab/progress',
  ...(pub ? ['/media/' + encode(pub.id)] : []),
  ...(asset ? ['/tokens?asset=' + encode(asset), '/tokens/controls?asset=' + encode(asset)] : []),
  ...(market ? ['/swap?market=' + encode(market)] : []),
  ...(unlisted ? ['/swap?market=' + encode(unlisted)] : []),
  '/commerce?tab=milestone','/commerce?tab=swap','/tokens?asset=UNKNOWN-ASSET', '/swap?market=UNKNOWN-ASSET',
  ...phases.map((_, i) => '/roadmap/' + (i + 1)), ...articles.map(a => '/developers/' + a.slug), '/',
])];
const redact = (route: string) => route.replace(/\/[A-Za-z0-9]{55,}/g, '/:id');
const issues:{surface:string,width:number,path:string,message:string}[] = [], summaries:{surface:string,width:number}[] = [];

// Executed in a disposable browser tab, returning dimensions and selectors only.
function measure() {
  const visible = (el:HTMLElement) => el.offsetWidth && el.offsetHeight &&
    getComputedStyle(el).visibility !== 'hidden' && !el.closest('details:not([open])>:not(summary)');
  const all = (selector: string) => [...document.querySelectorAll<HTMLElement & {labels?:NodeList;placeholder?:string}>(selector)].filter(visible);
  const id = (el:Element|null):string => !el ? "root" : el.tagName.toLowerCase() + (el.id ? '#' + el.id : '') +
    (el.className ? '.' + String(el.className).trim().replace(/\s+/g, '.') : '');
  const describe = (el:Element) => id(el.parentElement) + '>' + id(el);
  const result = [];
  const controls = all('button,a,input,textarea,select,summary')
    .filter(e => !e.matches('input[type=hidden],input[type=file],input[type=radio],input[type=checkbox]'));
  const boxes = controls.map(e => e.getBoundingClientRect());
  if (document.documentElement.scrollWidth > innerWidth + 1) result.push('Document overflow');
  const heading = all('#main h1');
  if (heading.length !== 1 || !heading[0].innerText.trim()) result.push('Expected one heading');
  if (location.pathname === '/') {
    if (!all('.hero p').length || !heading[0]?.closest('.hero')) result.push('Missing full homepage hero');
  } else if (all('.pagehead p,.ex-header p').length) result.push('Inner header has a subtitle');
  for (const el of all('#main,#main *:not(svg,svg *),#header *,#footer *')) {
    if (!el.innerText?.trim() && !el.matches('input,select,textarea,button,a')) continue;
    const box = el.getBoundingClientRect();
    if (box.left < -2 || box.right > innerWidth + 2) result.push('Outside viewport ' + describe(el));
    if (!el.clientWidth || el.scrollWidth <= el.clientWidth + 2) continue;
    // Ignore fields, intentional monospace scrolling, mobile hidden headings and decoration.
    // Children of the decorative containers still receive their own measurements.
    if (el.matches('input,textarea,select,code,pre,.ag-seal>div,.wo-card,.rackart,.ex-table thead')) continue;
    if (getComputedStyle(el).textOverflow !== 'ellipsis') result.push('Overflow ' + describe(el));
  }
  for (const [i, a] of controls.entries()) {
    const b = boxes[i];
    if (b.width < 23 || b.height < 23) result.push('Small target ' + describe(a));
    if (!a.innerText && !a.title && !a.getAttribute('aria-label') && !a.labels?.length &&
        !a.placeholder && !a.querySelector('[alt]')) result.push('Unlabelled ' + describe(a));
    for (let j = i + 1; j < controls.length; j++) {
      const c = controls[j], d = boxes[j];
      if (Math.min(b.right, d.right) - Math.max(b.left, d.left) <= 2 ||
          Math.min(b.bottom, d.bottom) - Math.max(b.top, d.top) <= 2) continue;
      // Sticky navigation may float above content. Test controls within each layer.
      if (a.contains(c) || c.contains(a) ||
          a.closest('header,footer,.docmenu') !== c.closest('header,footer,.docmenu')) continue;
      result.push('Overlap ' + describe(a) + ' / ' + describe(c));
    }
  }
  return { height: document.documentElement.scrollHeight, controls: controls.length, problems: [...new Set(result)] };
}

async function variants(page:Page, path: string, test:(variant?:string)=>Promise<ReturnType<typeof measure>>) {
  const one = (selector: string) => page.locator(selector).first();
  if (path.startsWith('/swap?market=')) {
    const ticker = new URL(path, origin).searchParams.get('market');
    assert(ticker!==null);
    const pool = one('form[data-op=swap] select[name=symbol]');
    if (Object.hasOwn(state.pools, ticker)) assert.equal(await pool.inputValue(), ticker);
    else assert.equal(await pool.count(), 0, 'Unavailable pool must not select another market');
  }
  if (path.startsWith('/tokens?asset=')) {
    const ticker = new URL(path, origin).searchParams.get('asset');
    assert(ticker!==null);
    const token = one('form[data-op=sendToken] select[name=symbol]');
    if (Object.hasOwn(state.tokens, ticker)) assert.equal(await token.inputValue(), ticker);
    else assert.equal(await token.count(), 0, 'Unknown token must not select another asset');
  }
  async function tabs(selector: string) {
    const buttons = page.locator(selector);
    const count = await buttons.count();
    assert.ok(count > 0, 'No tabs found ' + selector);
    for (let i = 0; i < count; i++) {
      const button = buttons.nth(i);
      await button.click();
      assert.equal(await button.getAttribute('aria-pressed'), 'true');
      await test(selector + '/' + i);
    }
  }
  if (path === '/community') await tabs('#community-tabs [data-community-tab]');
  if (path === '/mining') {
    await one('.pool-brief summary').click();
    await one('.pool-brief details[open] .actions').waitFor();
    await test('payouts');
  }
  if (path === '/developers') {
    const toggle = one('.docToggle');
    const search = one('#findguide');
    if (await toggle.isVisible()) await toggle.click();
    await search.waitFor();
    assert.equal(await page.locator('#results a').count(), articles.length, 'Guide count mismatch');
    await search.hover();
    await search.fill('mining');
    await one('#results a[href="/developers/mining-pools"]').waitFor();
    const border = await search.evaluate(el => getComputedStyle(el).borderWidth);
    assert.equal(border, '0px', 'Unexpected second search input border');
    await test('focused search');
    await search.fill('');
    await test('guide index');
  }
  if (path === '/explorer') {
    const menu = one('#header button[data-do=menu]');
    if (await menu.isVisible()) {
      await menu.click();
      await one('#header .mobile.shown').waitFor();
      await test('mobile menu');
      await menu.click();
    }
    if (await one('#header .brand[href="/explorer"]').isVisible()) {
      assert.ok(await one('#header .right .badge').isVisible(), 'Reader status hidden');
      assert.ok(!await one('.oth-next-guide').isVisible(), 'Reader has a dangling related guide');
    }
  }
  if (path === '/media') {
    await tabs('[data-md-kind]');
    await tabs('[data-md-mode]');
  }
  if (asset && path === '/tokens/controls') await tabs('[data-asset-mode]');
  if (path === '/tokens' || path === '/launchpad') {
    await one('[data-bands] summary').click();
    await test('tiered');
    await one('select[name=schedule]').selectOption('custom');
    for (const mode of ['split', 'charity', 'holders', 'creator']) {
      await one('select[name=mode]').selectOption(mode);
      await test(mode);
    }
  }
  if (!['/swap', '/tokens', '/launchpad'].includes(path)) return;
  if (!(path === '/tokens' ? asset : market)) return;
  const filter = one('[data-market-search]'), pool = one('form[data-op=swap] select[name=symbol]');
  const before = path === '/swap' && await pool.inputValue();
  const rows = page.locator('.market-entry');
  const count = await rows.count();
  const row = rows.last(), ticker = await row.getAttribute('data-ticker');
  await filter.fill('~'.repeat(64));
  await one('[data-market-empty]').waitFor();
  await test('no match');
  assert(ticker);
  await filter.fill(ticker.toLowerCase());
  assert.ok(await row.isVisible());
  if (!await row.evaluate(e => e instanceof HTMLDetailsElement && e.open)) await row.locator('summary').click();
  await row.locator('.market-body').waitFor();
  await test('inspect');
  if (path === '/swap') {
    assert.equal(await pool.inputValue(), before, 'Browsing changed swap selection');
    if (count > 1) {
      await pool.selectOption({ index: 1 });
      const open = page.locator('.market-entry[open]');
      assert.equal(await open.count(), 1);
      assert.equal(await open.getAttribute('data-ticker'), await pool.inputValue());
      assert.equal(await filter.inputValue(), '');
      await test('select pool');
    }
  }
  await filter.fill('');
  assert.equal(await page.locator('.market-entry:not([hidden])').count(), count);
}

async function scan(browser:Browser, target: string, width: number, paths:string[], surface: string) {
  const viewport = { width, height: width === 390 ? 844 : width === 320 ? 740 : 980 };
  const context = await browser.newContext({
    viewport, isMobile: width <= 768, hasTouch: width <= 768, deviceScaleFactor: 1,
    reducedMotion: 'reduce', acceptDownloads: false, serviceWorkers: 'block',
  });
  const summary = { surface, width, renders: 0, additionalStates: 0, controls: 0 };
  const page = await context.newPage(), rows = [];
  let current = '/explorer';
  function issue(message: string) {
    issues.push({ surface, width, path: redact(current), message: redact(message) });
  }
  page.setDefaultTimeout(6000);
  await context.route('**/*', (route) => {
    const req = route.request();
    if (req.method() === 'GET' && new URL(req.url()).origin === target) return route.continue();
    issue('Blocked request ' + req.method());
    return route.abort();
  });
  page.on('pageerror', error => issue(error.message));
  page.on('response', r => { if (r.status() >= 400) issue(r.status() + ' ' + new URL(r.url()).pathname) });
  async function test(variant?:string) {
    const result = await page.evaluate(measure);
    summary.controls += result.controls;
    if (variant) summary.additionalStates++;
    else summary.renders++;
    for (const problem of result.problems) issue((variant || 'default') + ' · ' + problem);
    return result;
  }
  const capture = output && [1440, 390].includes(width);
  const stem = (surface === 'reader' ? 'reader-' : '') + width;
  try {
    await page.goto(target + current, { timeout: 15000 });
    await page.locator('#main h1').first().waitFor();
    for (const [i, path] of paths.entries()) {
      current = path;
      try {
        await page.evaluate((route: string) => {
          history.replaceState({}, '', route);
          dispatchEvent(new PopStateEvent('popstate'));
          scrollTo({ top: 0, left: 0, behavior: 'instant' });
        }, path);
        await page.locator('#main h1').first().waitFor();
        if(path==='/'&&pilot.available)await page.locator('#validator-mesh[data-committee="7"]').waitFor();
        if (pilotRoutes.includes(path) && state.nativeSite && state.validatorKeys.length===4) {
          // Independently enrolled pilots have a different origin and storage.
          // A Devnet link must carry neither session credentials nor wallet data.
          const next=path.split('?')[0];
          const link=page.locator('#pilot-open');
          await link.waitFor();
          assert.equal(await link.getAttribute('href'),'http://127.0.0.1:'+pilot.sitePort+(next==='/faucet'?'/network':next));
          assert.equal(await page.locator('#pilot-genesis').textContent(),pilot.status.genesis);
          assert.equal(await page.locator('[data-pilot-root] input').count(),0);
        } else if (pilotRoutes.includes(path) && state.nativeSite && state.validatorKeys.length===7) {
          assert.equal(state.blocks[0].hash,pilot.status.genesis);
          await page.locator('.ct-picker').filter({hasText:/7 validators/i}).first().waitFor();
        } else if (pilotRoutes.includes(path)) {
          await page.locator('#connection').filter({hasText:/gateway online/i}).waitFor();
          if(path.startsWith('/explorer')||path.startsWith('/network'))await page.locator('.ct-block').waitFor();
        }
        if (path === '/community') await page.locator('#community-form').waitFor();
        if (path.startsWith('/media/')) {
          await page.locator('#md-detail').filter({ hasNotText: 'Checking the signed record' }).waitFor();
        }
        await page.evaluate(async () => {
          await document.fonts.ready;
          await Promise.all([...document.querySelectorAll('img')].filter(img => !img.matches('[loading=lazy]')).map(img => img.decode()));
          await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
        });
        const url = new URL(page.url());
        const autoAsset = path === '/tokens/controls' && url.searchParams.has('asset');
        if (path !== url.pathname + (autoAsset ? '' : url.search)) issue('Unexpected destination');
        rows.push({ i, route: redact(path), ...await test() });
        if (capture) {
          await page.screenshot({
            path: join(output, stem + '-' + String(i).padStart(3, '0') + '.jpg'),
            fullPage: true, animations: 'disabled', quality: 90, timeout: 12000,
          });
        }
        await variants(page, path, test);
      } catch (error) {
        issue((error instanceof Error?error.message:String(error)).split('\n')[0]);
      }
    }
  } catch (error) {
    issue((error instanceof Error?error.message:String(error)).split('\n')[0]);
  } finally {
    await context.close();
    if (capture) writeFileSync(join(output, stem + '.json'), JSON.stringify({ rows }));
    summaries.push(summary);
    console.log(summary);
  }
}

const browser = await chromium.launch({ channel: 'chrome', headless: true });
try {
  await Promise.all(widths.map(width => scan(browser, origin, width, routes, 'app')));
  if (reader) await Promise.all(widths.map(width => scan(browser, reader, width, explorer, 'reader')));
} finally {
  await browser.close();
}
const report = {
  generated: new Date().toISOString(), version: state.version, browser: 'Chrome ' + browser.version(),
  scope: 'Local read-only SPA routes and representative public record tabs. Touch emulation at 768px and below. Wallet locked. No transactions.',
  checks: 'Viewport bounds, document and content overflow, control overlaps, labels, targets under 23px, compact headers, hero presence, browser and HTTP errors. Additional navigation, docs search, mining, media, community, asset control, fee and market states.',
  widths, guides: articles.length, phases: phases.length, routes: routes.map(redact),
  readerRoutes: reader ? explorer.map(redact) : [],
  summaries: summaries.sort((a, b) => a.surface.localeCompare(b.surface) || b.width - a.width),
  issues,
};
if (process.argv.includes('--save')) {
  writeFileSync(new URL('../evidence/layout11.json', import.meta.url), JSON.stringify(report, null, 2) + '\n');
}
console.log({ routes: routes.length, guides: articles.length, readerRoutes: report.readerRoutes.length,
  errors: issues.length, samples: issues.slice(0, 10) });
if (issues.length) process.exitCode = 1;
