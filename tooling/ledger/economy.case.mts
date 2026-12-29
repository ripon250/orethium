import {fixtureValue} from '../tools/fixture.mjs';
import type {Action, LedgerState} from '../backend/records.mjs';
type FixtureWallet = {address:string,publicKey:string,privateKey:string,algorithm?:number};
import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash, sign} from 'node:crypto';
import {createDevGenesis, generateWallet, signTx, applyBlock, checkSupply, UNIT, SUPPLY, DAY} from './index.mjs';
import {EPOCH_REWARD, REWARD_RESERVE, RELAY_FEE, BOOTSTRAP_BOND, leaderOrder} from './economy.mjs';
import {openTransferExecutor} from './parallel.mjs';
import {genesisBlock, buildBlock, voteBytes} from '../network/protocol.mjs';

const [treasury, alice, bob, carol, outsider] = Array.from({length:5}, generateWallet);
const validators = Array.from({length:4}, generateWallet);
const keys = validators.map(w => w.publicKey);
const fresh = () => createDevGenesis(treasury.address, keys);
const get = (s: LedgerState,w: FixtureWallet) => s.accounts[w.address];
const tx = (s: LedgerState,w: FixtureWallet,a: Action) => signTx(w, (get(s,w)?.nonce ?? 0) + 1, {...a,network:s.network});
const apply = (s: LedgerState,batch:import('../backend/records.mjs').Transaction[],ms = s.timestamp + 1) => applyBlock(s,batch,s.height + 1,ms);
const send = (s: LedgerState,w: FixtureWallet,a: Action,ms?:number) => apply(s,[tx(s,w,a)],ms);
const payment = (w: FixtureWallet,amount: number) => ({type:'transfer',to:w.address,amount});
const fund = (s: LedgerState,w: FixtureWallet,amount=100*UNIT) => send(s,treasury,payment(w,amount));
function until(s: LedgerState,h: number) {
  while (s.height < h) s = apply(s,[]);
  return s;
}

test('installation digest separates devnets, genesis allocation is fixed and no unsigned binding is accepted', () => {
  const s = fresh();
  assert.equal(s.network, createHash('sha3-256').update(JSON.stringify(['OTH/EMISSION/3',treasury.address,...keys])).digest('hex'));
  const previousNetwork = createHash('sha3-256').update(JSON.stringify([treasury.address,...keys])).digest('hex');
  assert.notEqual(previousNetwork, s.network);
  assert.throws(() => apply(s,[signTx(treasury,1,{...payment(alice,7),network:previousNetwork})]), /network binding/);
  assert.equal(get(s,treasury).balance, 149_960_000 * UNIT);
  assert.equal(get(s,treasury).balance + REWARD_RESERVE + 4*BOOTSTRAP_BOND, s.issued);
  assert.equal(s.issued, SUPPLY / 5);
  assert.ok(checkSupply(s));
  assert.throws(() => createDevGenesis(treasury.address, [...keys.slice(1),keys[1]]), /distinct/);
  const signed = tx(s,treasury,payment(alice,7));
  const other = createDevGenesis(treasury.address,[...keys].reverse());
  assert.throws(() => apply(other,[signed]), /network binding/);
  assert.throws(() => apply(s,[signTx(treasury,1,payment(alice,7))]), /network binding/);
  const result = apply(s,[signed]);
  assert.throws(() => apply(result,[signed]), /nonce/);
  assert.equal(get(result,alice).balance,7);
  const broken = structuredClone(result);
  broken.economy.reserve++;
  assert.throws(() => checkSupply(broken), /reserve/);
});

test('delegation matures at a boundary, earns after a full epoch and changes proposer frequency', () => {
  let s = fund(fresh(),alice,40_000*UNIT);
  s = send(s,alice,{type:'stake',validator:3,amount:30_000*UNIT});
  const base = s.economy.validators[2];
  assert.equal(base.active,0);
  assert.equal(base.delegated,30_000*UNIT);
  assert.throws(() => send(s,alice,{type:'unstake',amount:1}), /delegation/);
  assert.throws(() => send(s,alice,{type:'stake',amount:1,validator:5}), /validator/);
  s = until(s,10);
  assert.equal(s.economy.validators[2].active,30_000*UNIT);
  assert.equal(s.economy.distributed,EPOCH_REWARD);
  assert.throws(() => send(s,alice,{type:'claimRewards'}), /No earned/);
  const times = [0,0,0,0];
  for (let i = 0; i < 70; i++) {
    const order = leaderOrder(s);
    assert.equal(new Set(order).size,4);
    times[order[0] - 1]++;
    s = apply(s,[]);
  }
  assert.deepEqual(times,[10,10,40,10]);
  const due = get(s,alice).rewards;
  assert.equal(due,7*Math.floor(EPOCH_REWARD*3/7));
  const before = get(s,alice).balance;
  s = send(s,alice,{type:'claimRewards'});
  assert.equal(get(s,alice).balance,before+due);
  assert.equal(s.economy.claimed,due);
  assert.throws(() => send(s,alice,{type:'claimRewards'}), /No earned/);
  const validatorDue = s.economy.validators[0].rewards;
  s = send(s,validators[0],{type:'claimRewards'});
  assert.equal(get(s,validators[0]).balance,validatorDue);
  assert.equal(s.economy.validators[0].rewards,0);
  assert.ok(checkSupply(s));
});

test('withdraw and re-enter cannot earn the interrupted epoch, and exhausted reserve stops payouts', () => {
  let s = send(fund(fresh(),alice),alice,{type:'stake',amount:UNIT});
  s = until(s,11);
  s = send(s,alice,{type:'unstake',amount:UNIT});
  s = send(s,alice,{type:'stake',amount:UNIT});
  s = until(s,20);
  assert.equal(get(s,alice).rewards ?? 0,0);
  assert.equal(fixtureValue(get(s,alice).delegations)[1].active,UNIT);
  // A reconciled fixture with only four atomic units left in the reserve.
  const last = fresh();
  last.economy.reserve = 4;
  last.economy.distributed = REWARD_RESERVE-4;
  last.economy.validators[0].rewards = REWARD_RESERVE-4;
  assert.ok(checkSupply(last));
  const terminal = until(last,20);
  assert.equal(fixtureValue(terminal.economy).reserve,0);
  assert.equal(fixtureValue(terminal.economy).distributed,REWARD_RESERVE);
  assert.ok(checkSupply(terminal));
});

test('signed double-vote evidence is height-bound, key-bound, single use and penalizes only the own bond', () => {
  const initial = fresh();
  const parent = genesisBlock(initial,keys);
  function proof(timestamp: number, signer=validators[0]) {
    const {block} = buildBlock(parent,initial,[],timestamp,applyBlock);
    const signature = sign(null,voteBytes(1,block.hash),
      {key:Buffer.from(signer.privateKey,'base64'),type:'pkcs8',format:'der'}).toString('base64');
    return JSON.stringify({...block,votes:[{id:1,signature}]});
  }
  const first = proof(11);
  const second = proof(12);
  const evidence = {type:'reportDoubleVote',validator:1,first,second};
  assert.throws(() => send(initial,alice,evidence), /past height/);
  const before = apply(initial,[],11);
  assert.throws(() => send(before,alice,{...evidence,second:first}),/distinct/);
  assert.throws(() => send(before,alice,{...evidence,second:proof(12,validators[1])}), /signature/);
  const edit = JSON.stringify({...JSON.parse(second),height:2});
  assert.throws(() => send(before,alice,{...evidence,second:edit}), /hash/);
  const after = send(before,alice,evidence);
  assert.equal(after.economy.evidence['1:1'].penalty,BOOTSTRAP_BOND / 10);
  assert.equal(after.economy.validators[0].selfStake,BOOTSTRAP_BOND*9/10);
  assert.equal(get(after,treasury).balance,get(before,treasury).balance + BOOTSTRAP_BOND / 10);
  assert.throws(() => send(after,bob,{...evidence,first:second,second:first}), /already penalized/);
  assert.ok(checkSupply(after));
});

test('multisig vault needs two distinct member signatures for an immutable payment and cannot double spend', () => {
  let s = fund(fund(fresh(),alice),bob);
  const members = [alice.address,bob.address,carol.address];
  const open = {type:'createMultisig',members,threshold:2,amount:20*UNIT};
  assert.throws(() => send(s,alice,{...open,members:[alice.address,alice.address]}), /unique/);
  const create = tx(s,alice,open);
  s = apply(s,[create]);
  const vault = create.id;
  s = send(s,bob,{type:'fundMultisig',id:vault,amount:UNIT});
  const request = {type:'proposePayment',vault,to:outsider.address,amount:19*UNIT};
  assert.throws(() => send(s,outsider,request), /member/);
  const first = tx(s,alice,request);
  s = apply(s,[first]);
  const second = tx(s,carol,request);
  s = apply(s,[second]);
  const approve = {type:'approvePayment',id:first.id};
  assert.throws(() => send(s,alice,approve), /different member/);
  assert.throws(() => send(s,outsider,approve), /different member/);
  assert.throws(() => send(s,bob,{...approve,to:bob.address}), /fields/);
  assert.throws(() => send(s,bob,approve,s.payments[first.id].expiresAt), /expired/);
  assert.equal(get(s,outsider),undefined);
  s = send(s,bob,approve);
  assert.equal(s.payments[first.id].status,'executed');
  assert.equal(get(s,outsider).balance,19*UNIT);
  assert.equal(s.multisigs[vault].balance,2*UNIT);
  assert.throws(() => send(s,carol,approve), /closed/);
  assert.throws(() => send(s,bob,{...approve,id:second.id}), /vault balance/);
  assert.equal(s.payments[second.id].approvals.length,1);
  s = send(s,carol,{type:'cancelPayment',id:second.id});
  assert.equal(s.payments[second.id].status,'cancelled');
  assert.ok(checkSupply(s));
});

test('normal rotation requires the replacement key, expires, supports cancellation and preserves ownership', () => {
  let s = fund(fresh(),alice);
  const request = {type:'rotate',newKey:bob.address};
  const accept = {type:'acceptRotation',owner:alice.address};
  s = send(s,alice,request);
  assert.throws(() => send(s,outsider,accept), /replacement/);
  assert.throws(() => send(s,bob,accept,s.timestamp + DAY), /replacement/);
  const cancelled = send(s,alice,{type:'cancelRotation'});
  assert.throws(() => send(cancelled,bob,accept), /replacement/);
  s = send(s,bob,accept);
  assert.equal(get(s,alice).controller,bob.address);
  assert.equal(get(s,alice).balance,100*UNIT);
  assert.throws(() => send(s,alice,payment(carol,UNIT)), /control/);
  s = send(s,{...bob,address:alice.address},payment(carol,UNIT));
  assert.equal(get(s,carol).balance,UNIT);
});

test('one controller cannot approve as two vault members after a key rotation', () => {
  let s = fund(fresh(),alice);
  const vault = tx(s,alice,{type:'createMultisig',members:[alice.address,bob.address],threshold:2,amount:UNIT});
  s = apply(s,[vault]);
  const proposal = tx(s,alice,{type:'proposePayment',vault:vault.id,to:carol.address,amount:UNIT});
  s = apply(s,[proposal]);
  s = send(s,bob,{type:'rotate',newKey:alice.address});
  s = send(s,alice,{type:'acceptRotation',owner:bob.address});
  assert.throws(() => send(s,{...alice,address:bob.address},{type:'approvePayment',id:proposal.id}), /signing key/);
});

test('a controller handoff retires pending vault authorizations by the departing signer only', () => {
  let s=fund(fresh(),alice);
  const members=[alice,bob,carol].map(w=>w.address);
  const open=tx(s,alice,{type:'createMultisig',members,threshold:3,amount:10*UNIT});
  s=apply(s,[open]);
  const request={type:'proposePayment',vault:open.id,to:outsider.address,amount:UNIT};
  const submit=(w: FixtureWallet)=>{const p=tx(s,w,request);s=apply(s,[p]);return p.id};
  const approve=(w: FixtureWallet,id:string)=>{s=send(s,w,{type:'approvePayment',id})};
  const executed=submit(alice);
  approve(bob,executed);
  approve(carol,executed);
  const proposed=submit(alice),endorsed=submit(bob),unrelated=submit(carol);
  approve(alice,endorsed);
  s=send(s,alice,{type:'rotate',newKey:outsider.address});
  assert.equal(s.payments[proposed].status,'pending');
  s=send(s,outsider,{type:'acceptRotation',owner:alice.address});
  for(const id of [proposed,endorsed]){
    assert.equal(s.payments[id].status,'cancelled');
    assert.throws(()=>approve(carol,id),/closed/);
  }
  assert.equal(s.payments[executed].status,'executed');
  assert.equal(s.payments[unrelated].status,'pending');
  assert.equal(s.multisigs[open.id].balance,9*UNIT);
  approve(bob,unrelated);
  approve({...outsider,address:alice.address},unrelated);
  assert.equal(s.payments[unrelated].status,'executed');
  assert.equal(s.multisigs[open.id].balance,8*UNIT);
  assert.ok(checkSupply(s));
});

test('fee payer authorizes, pays and revokes relay separately from the sender, with atomic failed fees', () => {
  let s = fund(fund(fresh(),alice),bob);
  const offer = tx(s,alice,{type:'sponsor',beneficiary:bob.address,amount:RELAY_FEE,expiresAt:DAY});
  s = apply(s,[offer]);
  const relay = {type:'relay',id:offer.id,to:carol.address,amount:UNIT};
  assert.throws(() => send(s,outsider,relay), /Unauthorized/);
  assert.throws(() => send(s,bob,relay,DAY), /expired/);
  assert.throws(() => send(s,bob,{...relay,amount:101*UNIT}), /balance/);
  assert.equal(get(s,alice).balance,100*UNIT);
  const before = get(s,treasury).balance;
  const result = send(s,bob,relay);
  assert.equal(get(result,treasury).balance,before + RELAY_FEE);
  assert.equal(get(result,alice).balance,100*UNIT - RELAY_FEE);
  assert.equal(get(result,bob).balance,99*UNIT);
  assert.equal(get(result,carol).balance,UNIT);
  assert.equal(result.economy.fees,RELAY_FEE);
  assert.throws(() => send(result,bob,relay), /budget/);
  const revoked = send(s,alice,{type:'revokeSponsor',id:offer.id});
  assert.throws(() => send(revoked,bob,relay), /revoked/);
  const rotated = send(send(s,alice,{type:'rotate',newKey:outsider.address}),outsider,
    {type:'acceptRotation',owner:alice.address});
  assert.equal(rotated.sponsorships[offer.id].revoked,true);
  assert.ok(checkSupply(result));
});

test('parallel transfer workers match serial across reward accrual and activation boundaries', async t => {
  const pool = openTransferExecutor({workers:2});
  t.after(()=>pool.close());
  const senders = Array.from({length:8},generateWallet);
  const destinations = Array.from({length:8},generateWallet);
  let s = fresh();
  for (const payer of senders) s = fund(s,payer);
  s = send(s,senders[0],{type:'stake',amount:UNIT,validator:2});
  for (const h of [10,20]) {
    s = until(s,h-1);
    const payments = senders.map((payer,i)=>tx(s,payer,payment(destinations[i],UNIT)));
    const result = await pool.run(s,payments,h,h);
    assert.equal(result.mode,'parallel');
    s = apply(s,payments,h);
    assert.deepEqual(result.state,s);
    assert.ok(checkSupply(s));
  }
  assert.ok(fixtureValue(get(s,senders[0]).rewards) > 0);
});
