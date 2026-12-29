import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash,randomBytes} from 'node:crypto';
import {mkdtempDisposableSync,readFileSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {applyBlock,checkSupply,generateFastWallet,signTx,UNIT,DAY} from '../../ledger/index.mjs';
import {reportDoubleVote,BOOTSTRAP_BOND} from '../../ledger/economy.mjs';
import {buildBlock,genesisBlock,ids,validatorSignature,voteBytes} from '../protocol.mjs';
import {initialize,plan,approve,install,unlockServer} from '../server-ceremony.mjs';
import {Journal} from '../journal.mjs';
import {adopt,auditArchive,exportArchive,mandate,replayArchive,retire,successor} from '../operator-handoff.mjs';

const read=(path: string)=>JSON.parse(readFileSync(path,'utf8'));
function alter(encoded: string,index: number) {
  const bytes=Buffer.from(encoded,'base64');
  bytes[index]^=1;
  return bytes.toString('base64');
}

test('committee change retains stake, checks historical votes and rejects rollback, reused keys or malformed handoffs',()=>{
  using temp=mkdtempDisposableSync(join(process.env.OTH_TEST_TMP||tmpdir(),'oth-roll-'));
  const file=(name: string)=>join(temp.path,name+'.json');
  const cohort=(label: string)=>{
    const homes=ids.map(id=>({dir:join(temp.path,label+id),pass:randomBytes(32),id}));
    for (const p of homes) initialize(p.dir,p.id,35000+p.id,36000+p.id,p.pass);
    const cards=homes.map(p=>join(p.dir,'enrollment.json'));
    const approvals=homes.map(p=>join(p.dir,'approval.json'));
    const accept=(plan:string,pin: string)=>homes.forEach(p=>approve(p.dir,plan,pin,p.pass));
    return {homes,cards,approvals,accept};
  };
  const old=cohort('old'),fresh=cohort('fresh');
  const bank=generateFastWallet(),treasury=bank.address;
  const original=plan(treasury,file('original'),old.cards);
  old.accept(file('original'),original.pin);
  const members=old.homes.map(({dir,pass})=>{
    install(dir,old.approvals);
    return unlockServer(dir,pass);
  });
  const origin=members[0].genesis;
  const first=genesisBlock(origin,members[0].publicKeys);
  const sign=(m:typeof members[number],block:{hash:string})=>({id:m.id,signature:validatorSignature(m.privateKey,voteBytes(m.id,block.hash))});
  let tip:import('../../backend/network/protocol.mjs').Block=first,state=origin;
  function advance(txs:object[]=[],timestamp=tip.timestamp+1) {
    const next=buildBlock(tip,state,txs,timestamp,applyBlock);
    tip={...next.block,votes:members.slice(0,3).map(m=>sign(m,next.block))};
    state=next.state;
    for (const m of members) {
      const journal=new Journal(join(m.dir,'validator-'+m.id+'.sqlite'));
      try {journal.commit(tip);} finally {journal.close();}
    }
  }
  const tx=(nonce: number,action:import('../../backend/records.mjs').Action)=>signTx(bank,nonce,{network:origin.network,...action});
  advance([tx(1,{type:'stake',amount:10*UNIT})],101);
  while(tip.height<10) advance();
  const election=file('election');
  exportArchive(members[0].dir,election);
  const candidate=read(election);
  candidate.blocks.pop();
  writeFileSync(file('early'),JSON.stringify(candidate));
  assert.throws(()=>successor(file('early'),original.pin,file('invalid'),fresh.cards),/fresh staking epoch/);
  assert.throws(()=>successor(election,original.pin,file('reuse'),old.cards),/cannot rejoin/);
  const specification=file('mandate');
  const {action}=mandate(election,original.pin,specification,fresh.cards.toReversed());
  assert.equal(action.digest,createHash('sha256').update(readFileSync(specification)).digest('hex'));
  const motion=tx(2,action),declined=tx(3,action),other=tx(4,{...action,digest:'0'.repeat(64)});
  advance([motion,declined,other]);
  advance([tx(5,{type:'voteChange',id:motion.id,yes:true}),tx(6,{type:'voteChange',id:declined.id,yes:false})]);
  while(tip.height<20) advance();
  exportArchive(members[0].dir,file('review'));
  assert.throws(()=>successor(file('review'),original.pin,file('invalid'),fresh.cards,motion.id),/review interval/);
  advance([],tip.timestamp+9*DAY);
  while(tip.height<30) advance();
  const archive=file('archive');
  exportArchive(members[0].dir,archive);
  assert.throws(()=>successor(archive,original.pin,file('invalid'),fresh.cards,declined.id),/two thirds/);
  assert.throws(()=>successor(archive,original.pin,file('invalid'),fresh.cards,other.id),/matching protocol/);
  const next=file('next');
  const {successor:newPin}=successor(archive,original.pin,next,fresh.cards,motion.id);
  fresh.accept(next,newPin);
  const votes=members.slice(0,3).map(({dir,id})=>{
    const output=file('vote'+id);
    retire(dir,next,newPin,output,fresh.approvals,old.homes[id-1].pass);
    const db=new Journal(join(dir,'validator-'+id+'.sqlite'));
    try {
      assert.throws(()=>db.reserve({...tip,height:31}),/Retired operator/);
      assert.equal(db.pending(),null);
    } finally {db.close();}
    return output;
  });
  const owner=fresh.homes[0];
  assert.throws(()=>adopt(owner.dir,archive,votes.slice(0,2),fresh.approvals),/three distinct/);
  assert.throws(()=>adopt(owner.dir,archive,[votes[0],votes[0],votes[1]],fresh.approvals),/Duplicate/);
  for (const i of [1,3310]) {
    const bad=read(votes[2]);
    bad.signature=alter(bad.signature,i);
    writeFileSync(file('wrong'+i),JSON.stringify(bad));
    assert.throws(()=>adopt(owner.dir,archive,[votes[0],votes[1],file('wrong'+i)],fresh.approvals),/retirement signature/);
  }
  const adopted=adopt(owner.dir,archive,votes,fresh.approvals);
  assert.equal(adopted.hash,tip.hash);
  assert.equal(adopted.pin,newPin);
  const history=file('final');
  const report=exportArchive(owner.dir,history);
  assert.equal(report.network,origin.network);
  assert.equal(report.mandate,motion.id);
  assert.throws(()=>auditArchive(history,original.pin),/pin mismatch/);
  const accepted=replayArchive(read(history),newPin);
  assert.deepEqual(accepted.state.economy,state.economy);
  assert.deepEqual(accepted.state.accounts,state.accounts);
  assert.deepEqual(accepted.state.pastCommittees,[{lastHeight:30,keys:state.validatorKeys}]);
  assert.notDeepEqual(accepted.state.validatorKeys,state.validatorKeys);
  const invalid=read(history);
  invalid.transitions[0].retirements[0].target='0'.repeat(64);
  assert.throws(()=>replayArchive(invalid,newPin),/misbound/);
  const tampered=read(history);
  tampered.blocks[3].timestamp+=1;
  assert.throws(()=>replayArchive(tampered,newPin),/commitment/);
  const evidence=(signer:typeof members[number],timestamp: number)=>{
    const {block}=buildBlock(first,origin,[],timestamp,applyBlock);
    return JSON.stringify({...block,votes:[sign(signer,block)]});
  };
  const signer=unlockServer(owner.dir,owner.pass);
  const prior=evidence(members[0],101),conflict=evidence(members[0],109);
  assert.throws(()=>reportDoubleVote(accepted.state,treasury,{validator:1,first:prior,second:evidence(signer,109)}),/signature/);
  reportDoubleVote(accepted.state,treasury,{validator:1,first:prior,second:conflict});
  assert.equal(accepted.state.economy.evidence['1:1'].penalty,BOOTSTRAP_BOND/10);
  assert.ok(checkSupply(accepted.state));
  const nextSigners=[signer,...fresh.homes.slice(1,3).map(p=>{
    adopt(p.dir,archive,votes,fresh.approvals);
    return unlockServer(p.dir,p.pass);
  })];
  const later=read(history);
  state=replayArchive(later,newPin).state;
  while(tip.height<40){
    const next=buildBlock(tip,state,[],tip.timestamp+1,applyBlock);
    state=next.state;
    tip={...next.block,votes:nextSigners.map(m=>sign(m,next.block))};
    later.blocks.push(tip);
  }
  writeFileSync(file('later'),JSON.stringify(later));
  assert.throws(()=>successor(file('later'),newPin,file('invalid'),old.cards),/Stake approval cannot be removed/);
  assert.throws(()=>successor(file('later'),newPin,file('invalid'),old.cards,motion.id),/matching protocol/);
});
