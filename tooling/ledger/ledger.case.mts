import {fixtureValue} from '../tools/fixture.mjs';
import type {Action, LedgerState, Transaction} from '../backend/records.mjs';
type FixtureWallet = {address:string,publicKey:string,privateKey:string,algorithm?:number};
import test from 'node:test';
import assert from 'node:assert/strict';
import {sign} from 'node:crypto';
import {
  generateWallet, validAddress, addressFromPublicKey, signTx, verifyTx, signingBytes, makeTx,
  createGenesis, applyBlock, checkSupply, DAY, PREMINE, UNIT, quote,
} from './index.mjs';
import {examples} from '../runtime/index.mjs';

const [bank, user, agent, shop, replacement] = Array.from({length: 5}, generateWallet);
const pay = (to: FixtureWallet, amount: number|string) => ({type: 'transfer', to: to.address, amount});
const fresh = () => createGenesis(bank.address);
const advance = (s: LedgerState, txs: Array<Omit<Transaction,"signature"|"id">>, t = s.timestamp + 1) => applyBlock(s, txs, s.height + 1, t);
const tx = (s: LedgerState, w: FixtureWallet, action: Action) => signTx(w, (s.accounts[w.address]?.nonce ?? 0) + 1, action);
const send = (s: LedgerState, w: FixtureWallet, action: Action, t?:number) => advance(s, [tx(s, w, action)], t);
const wallet = (s: LedgerState, w: FixtureWallet) => s.accounts[w.address];

test('checksummed OTH addresses and native signing over a canonical payload', () => {
  assert.match(bank.address, /^OTH[A-Za-z2-7]{58}$/);
  assert.match(bank.address.slice(3), /[A-Z]/);
  assert.match(bank.address.slice(3), /[a-z]/);
  assert.equal(addressFromPublicKey(bank.publicKey), bank.address);
  assert.ok(validAddress(bank.address));
  assert.ok(!validAddress(bank.address.toLowerCase()));
  assert.ok(!validAddress(bank.address.slice(0,-1) + (bank.address.endsWith('A') ? 'B' : 'A')));
  const a = {...pay(user, UNIT), memo: 'invoice 17'};
  const bytes = signingBytes(bank.address, 1, a, bank.publicKey);
  const signature = sign(null, bytes, {
    key: Buffer.from(bank.privateKey, 'base64'), type: 'pkcs8', format: 'der',
  });
  assert.equal(signature.length, 3309);
  const envelope = makeTx(bank.address, 1, a, bank.publicKey, signature.toString('base64'));
  assert.ok(verifyTx(envelope));
  const reorder = Object.fromEntries(Object.entries(a).reverse()) as typeof a;
  assert.equal(signTx(bank, 1, reorder).id, envelope.id);
  assert.ok(verifyTx({...envelope, action: reorder}));
  for (const change of [{action: {...a, amount: 99}}, {from: agent.address}, {nonce: 2}, {signature: ''},
    {chainId: 'external'}, {publicKey: user.publicKey}, {id: 'BAD_ID'}, {fee: 0}]) {
    assert.equal(verifyTx({...envelope, ...change}), false);
  }
  const wrong = signTx({...agent, address: bank.address}, 1, a);
  assert.ok(verifyTx(wrong));
  assert.throws(() => advance(fresh(), [wrong]), /control/);
});

test('one billion OTH cap, 20% premine, serial debits, atomic rollback and replay prevention', () => {
  const start = fresh();
  assert.equal(start.supply, 1_000_000_000 * UNIT);
  assert.equal(wallet(start, bank).balance, 200_000_000 * UNIT);
  const a = signTx(bank, 1, pay(user, 15));
  const b = signTx(user, 1, pay(shop, 10));
  const block = [a, b];
  const s = advance(start, block);
  assert.deepEqual(advance(fresh(), JSON.parse(JSON.stringify(block))), s);
  assert.equal(wallet(s, shop).balance, 10);
  assert.equal(wallet(s, user).balance, 5);
  assert.throws(() => advance(s, [a]), /nonce/);
  assert.throws(() => advance(start, [a, b, signTx(user, 2, pay(shop, 6))]), /Insufficient/);
  assert.deepEqual(start, fresh());
  assert.throws(() => applyBlock(s, [], 3, 2), /height/);
  assert.throws(() => applyBlock(s, [], 2, 0), /timestamp/);
  assert.throws(() => send(s, bank, {...pay(shop, 1), junk: true}), /fields/);
  for (const units of [-1, 0, 0.5, '01', Number.MAX_SAFE_INTEGER + 1]) {
    assert.throws(() => send(s, bank, pay(shop, units)));
  }
  const invalid = structuredClone(s);
  wallet(invalid, bank).balance++;
  assert.throws(() => checkSupply(invalid), /supply/);
});

test('stake locks liquid OTH until unstaked, with no supply changes', () => {
  let s = send(fresh(), bank, {type: 'stake', amount: PREMINE});
  assert.equal(wallet(s, bank).staked, PREMINE);
  assert.throws(() => send(s, bank, pay(shop, 1)), /Insufficient/);
  s = send(s, bank, {type: 'unstake', amount: PREMINE});
  assert.equal(wallet(s, bank).balance, PREMINE);
  assert.throws(() => send(s, bank, {type: 'unstake', amount: 1}), /Insufficient/);
});

test('daily debit caps count owner and authorized spending together with delayed relaxation', () => {
  let s = send(fresh(), bank, {type: 'limit', amount: 100});
  s = send(s, bank, pay(shop, 90));
  const grant = tx(s, bank, {type: 'grant', agent: agent.address, to: shop.address, amount: 30, expiresAt: 5 * DAY});
  s = advance(s, [grant]);
  const use = {type: 'spend', id: grant.id, amount: 11};
  assert.throws(() => send(s, agent, use), /Daily/);
  s = send(s, bank, {type: 'limit', amount: 0});
  assert.throws(() => send(s, bank, pay(shop, 11)), /Daily/);
  s = send(s, agent, use, DAY);
  assert.equal(wallet(s, bank).spentToday, 11);
  assert.equal(wallet(s, bank).dailyLimit, 100);
  s = send(s, bank, pay(shop, 200), DAY + 4);
  assert.equal(wallet(s, bank).dailyLimit, 0);
  assert.equal(wallet(s, shop).balance, 301);
});

test('signed recurring grant enforces destination, issuer, period boundaries, expiry and revocation', () => {
  const t0 = 32;
  const grant = signTx(bank, 1, {type: 'grant', agent: agent.address, to: shop.address,
    amount: 20, expiresAt: t0 + 90 * DAY, periodMs: 30 * DAY});
  let s = advance(fresh(), [grant], t0);
  const spend = {type: 'spend', id: grant.id, amount: 20};
  assert.throws(() => send(s, shop, spend), /Unauthorized/);
  assert.throws(() => send(s, agent, {...spend, to: user.address}), /fields/);
  s = send(s, agent, {...spend, amount: 18});
  assert.throws(() => send(s, agent, spend, t0 + 30 * DAY - 1), /budget/);
  s = send(s, agent, spend, t0 + 30 * DAY);
  assert.equal(s.grants[grant.id].period, 1);
  assert.equal(s.grants[grant.id].totalSpent, 38);
  assert.equal(s.grants[grant.id].spent, 20);
  assert.throws(() => send(s, agent, spend, t0 + 90 * DAY), /expired/);
  s = advance(s, [], t0 + 60 * DAY);
  assert.throws(() => advance(s, [signTx(agent, 3, spend), signTx(agent, 4, spend)]), /budget/);
  assert.equal(s.grants[grant.id].spent, 0);
  s = send(s, bank, {type: 'revoke', id: grant.id});
  assert.throws(() => send(s, agent, spend), /revoked/);
  assert.equal(wallet(s, shop).balance, 38);
});

test('fixed token supply and identifier restrictions, including grant and pool accounting', () => {
  const issue = {type: 'createToken', symbol: 'TST', name: 'Test units', supply: 1_000 * UNIT};
  const pool = {type: 'createPool', symbol: 'TST', oth: 500 * UNIT, token: 500 * UNIT};
  let s = send(fresh(), bank, issue);
  assert.throws(() => send(s, bank, issue), /issued/);
  assert.throws(() => send(s, bank, {...issue, symbol: 'OTH'}), /symbol/);
  assert.throws(() => send(s, user, pool), /issuer/);
  s = send(s, bank, {type: 'sendToken', symbol: 'TST', to: user.address, amount: 2 * UNIT});
  s = send(s, bank, pool);
  assert.throws(() => send(s, bank, pool), /exists/);
  s = send(s, bank, pay(user, 15 * UNIT));
  const getOut = quote(s.pools.TST, 'buy', 10 * UNIT);
  const buy = {type: 'swap', symbol: 'TST', side: 'buy', amount: 10 * UNIT, minOut: getOut, expiresAt: DAY};
  assert.throws(() => send(s, user, {...buy, minOut: getOut + 1}), /minimum/);
  assert.throws(() => send(s, user, buy, DAY), /expired/);
  const invariant = (state:LedgerState) => BigInt(state.pools.TST.oth) * BigInt(state.pools.TST.token);
  const bought = send(s, user, buy);
  assert.ok(invariant(bought) >= invariant(s));
  assert.equal(bought.tokens.TST.balances[user.address], 2 * UNIT + getOut);
  const sold = send(bought, user, {...buy, side: 'sell', amount: getOut, minOut: 1});
  assert.ok(invariant(sold) >= invariant(bought));
  assert.ok(wallet(sold, user).balance < 15 * UNIT);
  assert.equal(sold.tokens.TST.balances[user.address], 2 * UNIT);
  assert.ok(checkSupply(sold));
});

test('collectibles have unique IDs and transferable ownership without fetching their metadata', () => {
  const issue = {type: 'issueNft', name: 'Night sky', uri: 'ipfs://bafyexample/meta.json'};
  const {id} = signTx(bank, 1, issue);
  let s = send(fresh(), bank, issue);
  s = send(s, bank, issue);
  assert.equal(Object.keys(s.nfts).length, 2);
  assert.throws(() => send(s, bank, {...issue, uri: 'file://secrets'}), /URI/);
  const give = {type: 'transferNft', id, to: user.address};
  assert.throws(() => send(s, shop, give), /owner/);
  s = send(s, bank, give);
  assert.equal(s.nfts[id].owner, user.address);
  assert.equal(s.nfts[id].creator, bank.address);
  assert.throws(() => send(s, bank, give), /owner/);
});

test('funded account signaling polls reject duplicates, late votes and zero-balance votes', () => {
  const p = signTx(bank, 1, {type: 'propose', title: 'Update schedules?'});
  const vote = {type: 'vote', id: p.id, yes: true};
  let s = advance(fresh(), [p]);
  assert.throws(() => send(s, agent, vote), /funded/);
  s = send(s, bank, pay(user, 1));
  assert.throws(() => send(s, user, vote, 7 * DAY + 1), /ended/);
  s = send(s, bank, vote);
  assert.throws(() => send(s, bank, vote), /already/);
  s = send(s, user, {...vote, yes: false});
  assert.equal(s.proposals[p.id].yes, 1);
  assert.equal(s.proposals[p.id].no, 1);
});

test('two independent guardian approvals, cancellation and delayed key change preserve funds', () => {
  const configure = {type: 'guardians', guardians: [agent.address, shop.address], threshold: 2};
  const g = signTx(bank, 1, {type: 'grant', agent: agent.address, to: shop.address, amount: 10, expiresAt: DAY * 5});
  let s = send(advance(fresh(), [g]), bank, configure);
  const approve = {type: 'recover', owner: bank.address, newKey: replacement.address};
  const claim = {type: 'claim', owner: bank.address};
  assert.throws(() => send(s, user, approve), /guardian/);
  s = send(s, agent, approve);
  assert.throws(() => send(s, agent, approve), /duplicate/);
  assert.throws(() => send(s, replacement, claim, DAY + 10), /waiting/);
  s = send(s, shop, approve);
  assert.throws(() => send(s, replacement, claim, DAY + 3), /waiting/);
  const canceled = send(s, bank, {type: 'cancelRecovery'});
  assert.throws(() => send(canceled, replacement, claim, DAY + 6), /waiting/);
  s = send(s, replacement, claim, DAY + 4);
  assert.equal(wallet(s, bank).balance, PREMINE);
  assert.ok(s.grants[g.id].revoked);
  assert.throws(() => send(s, bank, pay(user, 1)), /control/);
  s = send(s, {...replacement, address: bank.address}, pay(user, 1));
  assert.equal(wallet(s, bank).balance, PREMINE - 1);
  assert.equal(wallet(s, user).balance, 1);
});

test('a signed contract deployment can be called by another wallet via the ledger', () => {
  const {name, code} = examples[0];
  let s = send(fresh(), bank, {type: 'deploy', name, code});
  const [id] = Object.keys(s.contracts);
  s = send(s, user, {type: 'call', id, input: 5});
  assert.equal(s.contracts[id].value, 5);
  assert.equal(s.contracts[id].lastCaller, user.address);
});

test('one dissenting guardian cannot prevent two others from starting recovery', () => {
  let s = send(fresh(), bank, {
    type: 'guardians', guardians: [agent.address, shop.address, user.address], threshold: 2,
  });
  const approval = {type: 'recover', owner: bank.address, newKey: replacement.address};
  s = send(s, agent, {...approval, newKey: generateWallet().address});
  s = send(s, shop, approval);
  s = send(s, user, approval);
  assert.equal(fixtureValue(wallet(s, bank).recovery).newKey, replacement.address);
  assert.deepEqual(fixtureValue(wallet(s, bank).recovery).approvals, [shop.address, user.address]);
  assert.equal(fixtureValue(wallet(s, bank).recovery).readyAt, 4 + DAY);
  assert.throws(() => send(s, agent, approval), /threshold/);
});
