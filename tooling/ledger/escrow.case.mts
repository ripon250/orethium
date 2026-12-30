import type {Action, LedgerState, Transaction} from '../backend/records.mjs';
type FixtureWallet = {address:string,publicKey:string,privateKey:string,algorithm?:number};
import assert from 'node:assert/strict';
import test from 'node:test';
import {mkdtempDisposableSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {
  applyBlock, applyBlockAsync, checkSupply, createDevGenesis, DAY,
  generateFastWallet, generateWallet, signTx, UNIT,
} from './index.mjs';
import {checkEscrows} from './escrow.mjs';
import {openVault} from '../services/vault.mjs';
import {randomBytes} from 'node:crypto';
import {openMesh} from '../network/mesh.mjs';

const [bank,sender,recipient,other] = Array.from({length:4},generateWallet);
const fresh = () => createDevGenesis(bank.address);
const signed = (s: LedgerState, wallet: FixtureWallet, a: Action) =>
  signTx(wallet,(s.accounts[wallet.address]?.nonce ?? 0) + 1,{network:s.network,...a});
const run = (s: LedgerState, txs: Array<Omit<Transaction,"signature"|"id">>, at = s.timestamp+1) => applyBlock(s, txs, s.height+1, at);
const send = (s: LedgerState,w: FixtureWallet,a: Action,at?:number) => run(s,[signed(s,w,a)],at);
const funded = () => send(fresh(),bank,{type:'transfer',to:sender.address,amount:10*UNIT});
const lock = {type:'createEscrow',to:recipient.address,amount:7*UNIT,unlockAt:1000,expiresAt:2000};
const claim = (id:string) => ({type:'claimEscrow',id});
const refund = (id: string) => ({type:'refundEscrow',id});
const open = () => {
  const s = funded(), tx = signed(s,sender,lock);
  return {s:run(s,[tx]),id:tx.id};
};

test('escrow lock debits sender and cannot be spent, redirected or canceled early', () => {
  const {s,id} = open();
  assert.equal(s.accounts[sender.address].balance,3*UNIT);
  assert.equal(s.accounts[sender.address].spentToday,7*UNIT);
  assert.equal(s.accounts[recipient.address],undefined);
  assert.equal(checkEscrows(s),7*UNIT);
  assert.equal(s.escrows[id].status,'locked');
  assert.throws(()=>send(s,sender,{type:'transfer',to:other.address,amount:4*UNIT}),/Insufficient/);
  assert.throws(()=>send(s,recipient,claim(id),999),/locked/);
  assert.throws(()=>send(s,other,claim(id),1000),/recipient/);
  assert.throws(()=>send(s,sender,claim(id),1000),/recipient/);
  assert.throws(()=>send(s,recipient,{...claim(id),to:other.address},1000),/fields/);
  assert.throws(()=>send(s,sender,refund(id),1999),/expiry/);
  assert.throws(()=>send(s,recipient,claim(id),2000),/expired/);
  assert.throws(()=>send(s,recipient,refund(id),2000),/sender/);
  assert.throws(()=>send(s,sender,refund('constructor'),2000),/Unknown escrow/);
  assert.equal(s.escrows[id].settledAt,null);
  assert(checkSupply(s));
});

test('escrow releases only in the signed window and refunds from the exact expiry boundary', () => {
  const {s,id} = open();
  for (const t of [1000,1999]) {
    const tx = signed(s,recipient,claim(id));
    const out = run(s,[tx],t);
    assert.equal(out.accounts[recipient.address].balance,7*UNIT);
    assert.equal(out.escrows[id].status,'claimed');
    assert.equal(out.escrows[id].settlement,tx.id);
    assert.equal(out.escrows[id].settledAt,t);
    assert.equal(checkEscrows(out),0);
    assert.throws(()=>send(out,sender,refund(id),2000),/settled/);
    assert.throws(()=>send(out,recipient,claim(id),t+1),/settled/);
    assert.throws(()=>run(out,[tx]),/nonce/);
    assert(checkSupply(out));
  }
  const expired = run(s,[],2000);
  assert.equal(checkEscrows(expired),7*UNIT);
  assert.equal(expired.escrows[id].status,'locked');
  const paid = send(expired,sender,refund(id),2000);
  assert.equal(paid.escrows[id].status,'refunded');
  assert.equal(paid.accounts[sender.address].balance,10*UNIT);
  assert.equal(paid.accounts[sender.address].spentToday,7*UNIT);
  assert.equal(checkEscrows(paid),0);
  assert.throws(()=>send(paid,sender,refund(id)),/settled/);
  assert(checkSupply(paid));
});

test('escrow checks signatures, network binding, spending policy, dates and atomic rollback', async () => {
  const s = funded();
  for (const edit of [
    {to:sender.address}, {to:recipient.address.toLowerCase()}, {amount:0}, {amount:-1}, {amount:11*UNIT},
    {unlockAt:2}, {unlockAt:2000}, {expiresAt:999}, {expiresAt:365*DAY+3}, {unlockAt:'123'},
    {expiresAt:1999.5}, {network:'wrong'}, {ttl:200},
  ]) assert.throws(()=>send(s,sender,{...lock,...edit}));
  assert.equal(send(s,sender,{...lock,expiresAt:365*DAY+2}).accounts[sender.address].balance,3*UNIT);
  const limited = send(s,sender,{type:'limit',amount:5*UNIT});
  assert.throws(()=>send(limited,sender,lock),/Daily/);
  const first = signed(s,sender,lock);
  const altered = structuredClone(first);
  assert(typeof altered.action.expiresAt==='number');
  altered.action.expiresAt++;
  assert.throws(()=>run(s,[altered]),/mismatch/);
  const fake = signTx({...other,address:sender.address},1,first.action);
  assert.throws(()=>run(s,[fake]),/control/);
  const early = signed(s,recipient,claim(first.id));
  await assert.rejects(applyBlockAsync(s,[first,early],2,2),/locked/);
  assert.equal(s.escrows,undefined);
  assert.equal(s.accounts[sender.address].balance,10*UNIT);
  const locked = run(s,[first]);
  const spend = signTx(recipient,2,{
    network:s.network,type:'transfer',to:other.address,amount:7*UNIT,
  });
  const actions = [early,spend];
  const final = await applyBlockAsync(locked,actions,3,1000);
  assert.deepEqual(run(locked,JSON.parse(JSON.stringify(actions)),1000),final);
  assert.equal(final.accounts[other.address].balance,7*UNIT);
  assert.equal(final.accounts[recipient.address].balance,0);
  const bad = structuredClone(final);
  bad.escrows[first.id].settledAt = lock.expiresAt;
  assert.throws(()=>checkSupply(bad),/settlement/);
  const missing = structuredClone(locked);
  delete missing.escrows[first.id];
  assert.throws(()=>checkSupply(missing),/supply/);
});

test('four validator journals replay a signed escrow after restart with unchanged funds and tip', async t => {
  const tmp = mkdtempDisposableSync(join(process.env.OTH_TEST_TMP || tmpdir(),'oth-escrow-'));
  const bank=generateFastWallet(), recipient=generateFastWallet();
  const vault=openVault(tmp.path,randomBytes(32).toString('hex'));
  const options = {vault,hybridValidators:4,dir:tmp.path,genesis:(keys:string[])=>createDevGenesis(bank.address,keys)};
  let mesh:Awaited<ReturnType<typeof openMesh>>|undefined;
  t.after(async()=>{await mesh?.close();vault.close();tmp.remove();});
  mesh = await openMesh(options);
  const now = Date.now();
  const fundedLock = signed(mesh.state(),bank,{...lock,to:recipient.address,unlockAt:now+DAY,expiresAt:now+2*DAY});
  const block = await mesh.propose([fundedLock]);
  assert.equal(block.votes.length,4);
  const prior = mesh.state();
  assert.equal(checkEscrows(prior),7*UNIT);
  await mesh.close();
  mesh = await openMesh(options);
  assert.equal(mesh.tip().hash,block.hash);
  assert.deepEqual(mesh.state(),prior);
  await assert.rejects(mesh.propose([signed(prior,recipient,claim(fundedLock.id))]),/locked/);
  assert.deepEqual(mesh.state(),prior);
});
