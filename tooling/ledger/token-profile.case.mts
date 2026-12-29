import type {Action, LedgerState} from '../backend/records.mjs';
import assert from 'node:assert/strict';
import test from 'node:test';
import {
  applyBlock, applyBlockAsync, checkSupply, createGenesis, generateWallet, quote,
  quoteDetails, signTx, signingBytes, UNIT, verifyTx,
} from './index.mjs';
import {tokenProfile} from './token-profile.mjs';

const [creator, buyer, friend] = Array.from({length: 3}, generateWallet);
const fresh = () => createGenesis(creator.address);
const tx = (s: LedgerState, who:{address:string,publicKey:string,privateKey:string}, action: Action) => signTx(who, (s.accounts[who.address]?.nonce ?? 0) + 1, action);
const send = (s: LedgerState, who:{address:string,publicKey:string,privateKey:string}, a: Action) => applyBlock(s, [tx(s, who, a)], s.height + 1, s.timestamp + 1);
const balance = (s: LedgerState, who:{address:string,publicKey:string,privateKey:string}) => s.accounts[who.address].balance;
const issue = {type:'createToken', symbol:'LUMA', name:'Luma', supply:1_000_000 * UNIT};
const market = {type:'createPool', symbol:'LUMA', oth:5_000 * UNIT, token:500_000 * UNIT};
const open = (creatorFeeBps = 125) => {
  const s = send(fresh(),creator,{...issue, creatorFeeBps});
  const pooled = send(s, creator, market);
  return send(pooled,creator,{type:'transfer',to:buyer.address,amount:10_000 * UNIT});
};
const trade = (side: string, amount: number, minOut = 1) => ({
  type:'swap', symbol:'LUMA', side, amount, minOut, expiresAt:10_000,
});
const prefix = 'data:image/webp;base64,';
// 16px canvas with a purple square and transparent surround, exported by Chrome.
const webp = prefix + 'UklGRl4CAABXRUJQVlA4WAoAAAAwAAAADwAADwAASUNDUMgBAAAAAAHIAAAAAAQwAABtbnRyUkdCIFhZWiAH4AABAAEAAAAAAABhY3NwAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAQAA9tYAAQAAAADTLQAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAlkZXNjAAAA8AAAACRyWFlaAAABFAAAABRnWFlaAAABKAAAABRiWFlaAAABPAAAABR3dHB0AAABUAAAABRyVFJDAAABZAAAAChnVFJDAAABZAAAAChiVFJDAAABZAAAAChjcHJ0AAABjAAAADxtbHVjAAAAAAAAAAEAAAAMZW5VUwAAAAgAAAAcAHMAUgBHAEJYWVogAAAAAAAAb6IAADj1AAADkFhZWiAAAAAAAABimQAAt4UAABjaWFlaIAAAAAAAACSgAAAPhAAAts9YWVogAAAAAAAA9tYAAQAAAADTLXBhcmEAAAAAAAQAAAACZmYAAPKnAAANWQAAE9AAAApbAAAAAAAAAABtbHVjAAAAAAAAAAEAAAAMZW5VUwAAACAAAAAcAEcAbwBvAGcAbABlACAASQBuAGMALgAgADIAMAAxADZBTFBIFgAAAAEPMP8REYJM2ibz73lvLUT0fwL4ighWUDggUgAAAPABAJ0BKhAAEAAAwBIlsAJ0ugB+CgSDAAD+/XRj/+WhTv/wd38Tv0N84v6h/wRW/4LrkgnmvPYnj1/9pY682F9f/g3Fb29/RyYlqSBRWvzgAAA=';
const profile = {
  description:'Live test\nOne token, six decimals.', logo:webp, banner:webp,
  website:'https://example.org/about?q=one&part=2', x:'https://x.com/luma',
  telegram:'https://t.me/+12345', discord:'https://discord.gg/demo',
};

test('profile, fee and first pool are signed together and replay without mutable input references', async () => {
  const txs = [
    signTx(creator,1,{...issue,creatorFeeBps:125,profile}),
    signTx(creator,2,market),
  ];
  const s = applyBlock(fresh(),txs,1,1);
  const token = s.tokens.LUMA;
  assert.deepEqual(token.profile,profile);
  assert.equal(token.creatorFeeBps,125);
  assert.equal(s.pools.LUMA.creatorFeeBps,125);
  assert.equal(token.creatorFees,0);
  assert.deepEqual(await applyBlockAsync(fresh(),structuredClone(txs),1,1),s);
  const old = txs[0];
  for (const edit of [{creatorFeeBps:0}, {profile:{...profile,x:'https://x.com/replaced'}},
    {profile:{...profile,banner:''}}, {profile:{...profile,logo:''}}]) {
    assert.equal(verifyTx({...old,action:{...old.action,...edit}}),false);
  }
  assert(old.action.profile && typeof old.action.profile==='object' && 'website' in old.action.profile);
  old.action.profile.website = 'https://example.net';
  assert.equal(token.profile.website,profile.website);
  assert.throws(() => send(s,creator,{...market,creatorFeeBps:0}),/fields/);
  assert.throws(() => send(s,buyer,{type:'changeProfile',profile:{}}),/Unknown/);
  const defaults = send(fresh(),creator,issue).tokens.LUMA;
  assert.deepEqual(defaults.profile,{});
  assert.equal(defaults.creatorFeeBps,0);
  assert.deepEqual(tokenProfile({website:'',logo:'',description:''}),{});
});

test('consensus validates signed profile, UTF-16 length, HTTPS domain and social path restrictions', () => {
  const s = fresh();
  for (const creatorFeeBps of [-1,501,1.5,'100',null,true]) {
    assert.throws(() => send(s,creator,{...issue, creatorFeeBps}));
  }
  for (const bad of [null, [], 'url', {unknown:''}, {description:'<b>title</b>'},
    {description:'x'.repeat(281)}, {description:'test\u202E'}, {description:123},
    {website:'https://host.test/' + 'p'.repeat(223)}, {website:'http://example.com'},
    {website:'file:///a'}, {website:'https://127.0.0.1/a'}, {website:'https://localhost/'},
    {website:'https://example.net/a"b'}, {website:'https://example.net:443/'},
    {x:'https://x.com.evil.example/a'}, {x:'https://x.com@evil.example/a'},
    {x:'https://www.x.com/'}, {x:'https://x.com/foo/..'}, {x:'https://x.com\\path/ok'},
    {telegram:'https://www.x.com/test'}, {discord:'https://discord.gg/?demo'},
  ]) assert.throws(() => send(s,creator,{...issue,profile:bad}));
  assert.throws(() => send(s,creator,{...issue,name:'<title>'}));
  const more = {
    x:'https://www.twitter.com/demo', discord:'https://discord.com/invite/abc',
    telegram:'https://telegram.me/demo', description:'a'.repeat(280),
  };
  assert.deepEqual(tokenProfile(more),more);
});

test('only bounded static WebP containers may be signed as profile images', () => {
  const damaged = (fn:(bytes:Buffer)=>void) => {
    const bytes = Buffer.from(webp.slice(prefix.length),'base64');
    fn(bytes);
    return prefix + bytes.toString('base64');
  };
  const wide = damaged(b => {
    b.writeUIntLE(512,24,3);
    b.writeUInt16LE(513,b.indexOf('VP8 ') + 14);
  });
  const wideProfile=tokenProfile({banner:wide});
  assert('banner' in wideProfile);
  assert.equal(wideProfile.banner,wide);
  for (const logo of [
    'https://example.org/logo.webp','data:image/svg+xml;base64,PHN2Zy8+',prefix+'YWJj',
    webp.slice(0,-1), webp+'\n', webp+'AA==', prefix+'A'.repeat(32772), wide,
    damaged((b: Buffer)=>{ b[20]|=2; }), damaged(b=>b.write('ANIM',12)), damaged((b: Buffer)=>b[24]++),
    damaged((b: Buffer)=>b[4]++), damaged((b: Buffer)=>{ b[0]=0; }), damaged(b=>b.write('EXIF',30)),
    damaged((b: Buffer)=>{ b[b.indexOf('VP8 ') + 11]=0; }),
  ]) assert.throws(() => tokenProfile({logo}),/WebP/);
  const bytes = (action:object) => signingBytes(creator.address,1,action,creator.publicKey);
  const max = {logo:prefix+'A'.repeat(32768), banner:prefix+'A'.repeat(98304)};
  assert(bytes({...issue,profile:max}).length > 131072);
  assert.throws(() => bytes({...issue,profile:{logo:max.logo+'A'}}));
  assert.throws(() => bytes({...issue,profile:{banner:max.banner+'A'}}));
  assert.throws(() => bytes({...issue,profile:{description:max.logo}}));
  assert.throws(() => bytes({type:'transfer',profile:max}));
  const tooLarge = Array(26).fill(tx(fresh(),creator,{...issue,profile:max}));
  assert.throws(() => applyBlock(fresh(),tooLarge,1,1),/3 MiB/);
});

test('buy and sell pay exact OTH cuts, honor net slippage and conserve both reserves', () => {
  const s = open(125);
  const input = 10 * UNIT + 79;
  const buy = quoteDetails(s.pools.LUMA,'buy',input);
  assert.equal(buy.creatorFee,125000);
  assert.equal(buy.poolIn,input-125000);
  assert.equal(buy.out,buy.poolOut);
  const net = BigInt(buy.poolIn) * 9970n;
  assert.equal(BigInt(buy.out), BigInt(market.token) * net / (BigInt(market.oth)*10000n + net));
  assert.equal(quote(s.pools.LUMA,'buy',input),buy.out);
  assert.throws(() => send(s,buyer,trade('buy',input,buy.out+1)),/minimum/);
  const bought = send(s,buyer,trade('buy',input,buy.out));
  assert.equal(balance(bought,buyer),balance(s,buyer)-input);
  assert.equal(balance(bought,creator),balance(s,creator)+buy.creatorFee);
  assert.equal(bought.pools.LUMA.oth,market.oth+buy.poolIn);
  assert.equal(bought.tokens.LUMA.creatorFees,buy.creatorFee);
  const sell = quoteDetails(bought.pools.LUMA,'sell',buy.out);
  assert.equal(sell.poolIn,buy.out);
  assert.equal(sell.creatorFee,Number(BigInt(sell.poolOut)*125n/10000n));
  assert.equal(sell.out,sell.poolOut-sell.creatorFee);
  assert.throws(() => send(bought,buyer,trade('sell',buy.out,sell.poolOut)),/minimum/);
  const sold = send(bought,buyer,trade('sell',buy.out,sell.out));
  assert.equal(balance(sold,buyer),balance(bought,buyer)+sell.out);
  assert.equal(balance(sold,creator),balance(bought,creator)+sell.creatorFee);
  assert.equal(sold.pools.LUMA.oth,bought.pools.LUMA.oth-sell.poolOut);
  assert.equal(sold.tokens.LUMA.creatorFees,buy.creatorFee+sell.creatorFee);
  const k = (v:LedgerState) => BigInt(v.pools.LUMA.oth) * BigInt(v.pools.LUMA.token);
  assert(k(sold) >= k(bought) && k(bought) >= k(s));
  assert(checkSupply(sold));
  for (const patch of [{owner:buyer.address},{creatorFeeBps:0}]) {
    const wrong = structuredClone(sold);
    Object.assign(wrong.pools.LUMA,patch);
    assert.throws(()=>checkSupply(wrong),/fee invariant/);
  }
});

test('zero and maximum rate, direct sends, rounding, self-swaps and daily limits', () => {
  const waived = send(open(0),buyer,trade('buy',UNIT));
  assert.equal(waived.tokens.LUMA.creatorFees,0);
  const s = open(500);
  assert.equal(quoteDetails(s.pools.LUMA,'buy',19).creatorFee,0);
  assert.equal(quoteDetails(s.pools.LUMA,'buy',20).creatorFee,1);
  const large = Number.MAX_SAFE_INTEGER;
  assert.equal(quoteDetails(s.pools.LUMA,'buy',large).creatorFee,Number(BigInt(large)*500n/10000n));
  const direct = send(s,creator,{type:'sendToken',symbol:'LUMA',to:friend.address,amount:UNIT});
  assert.equal(direct.tokens.LUMA.creatorFees,0);
  assert.equal(direct.tokens.LUMA.balances[friend.address],UNIT);
  assert.equal(balance(direct,creator),balance(s,creator));
  const self = send(s,creator,trade('buy',UNIT));
  assert.equal(balance(self,creator),balance(s,creator)-950000);
  assert.equal(self.tokens.LUMA.creatorFees,50000);
  const limited = send(s,buyer,{type:'limit',amount:950000});
  assert.throws(()=>send(limited,buyer,trade('buy',UNIT)),/Daily/);
  const invalid = structuredClone(s);
  invalid.tokens.LUMA.creatorFees = Number.MAX_SAFE_INTEGER;
  assert.throws(()=>send(invalid,buyer,trade('buy',UNIT)),/Cumulative/);
  assert.equal(s.tokens.LUMA.creatorFees,0);
});
