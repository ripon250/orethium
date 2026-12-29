import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {mkdtempDisposableSync,readFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {applyBlock,checkSupply,generateFastWallet,signTx,UNIT} from '../ledger/index.mjs';
import {adopt,exportArchive,OperatorJournal,retire,successor} from '../network/operator-handoff.mjs';
import {buildBlock,committeeIds,genesisBlock,validatorSignature,voteBytes} from '../network/protocol.mjs';
import {approve,configuration,initialize,install,plan,unlockServer} from '../network/server-ceremony.mjs';
import {mirrorStore} from '../services/mirror-store.mjs';
import {packBlock} from '../services/compact10.mjs';
import {verifyArchive,verifyHandoff} from '../sdk/light10.mjs';

test('seven-seat operator rotation needs five outgoing signatures and preserves the original seven-seat history',async()=>{
  using tmp=mkdtempDisposableSync(join(process.env.OTH_TEST_TMP||tmpdir(),'oth-seven-handoff-'));
  const path=(name: string)=>join(tmp.path,name+'.json');
  const bank=generateFastWallet();
  const enroll=(label: string)=>{
    const members=committeeIds(7).map(id=>{
      const dir=join(tmp.path,label+id),pass=randomBytes(32);
      initialize(dir,id,30100+id,30200+id,pass,7);
      return {dir,pass,id};
    });
    const cards=members.map(m=>join(m.dir,'enrollment.json'));
    const approvals=members.map(m=>join(m.dir,'approval.json'));
    const confirm=(pin: string)=>members.forEach(m=>approve(m.dir,path(label),pin,m.pass));
    return {members,cards,approvals,confirm};
  };
  const first=enroll('origin'),next=enroll('successor');
  const {pin}=plan(bank.address,path('origin'),first.cards);
  first.confirm(pin);
  // Exclude the designated founder. Five independent journals authorize
  // the same old history without relying on seats 1 or 2.
  const old=first.members.slice(2).map(m=>{
    install(m.dir,first.approvals);
    return unlockServer(m.dir,m.pass);
  });
  const {genesis,publicKeys}=old[0];
  let state=genesis,tip:import("../backend/network/protocol.mjs").Block=genesisBlock(genesis,publicKeys);
  const deposit=signTx(bank,1,{type:'stake',amount:10*UNIT,validator:7,network:genesis.network});
  const journals=old.map(config=>new OperatorJournal(config));
  try {
    for(let h=1;h<=10;h++){
      const result=buildBlock(tip,state,h===1?[deposit]:[],h,applyBlock);
      state=result.state;
      const votes=old.map(({id,privateKey})=>({id,signature:validatorSignature(privateKey,voteBytes(id,result.block.hash))}));
      tip={...result.block,votes};
      for(const journal of journals)journal.commit(tip);
    }
    const boot=journals[0].replay(genesis,publicKeys,applyBlock,{hotBlocks:2});
    assert.deepEqual(boot.blocks.map(b=>b.height),[0,9,10]);
    assert.equal(boot.replayedBlocks,10);
    assert.equal(journals[0].block(1).txs[0].id,deposit.id);
    assert.deepEqual(boot.state,state);
  } finally {for (const journal of journals) journal.close();}
  const archive=path('old');
  exportArchive(old[0].dir,archive);
  const {successor:newPin}=successor(archive,pin,path('successor'),next.cards);
  const planRecord=JSON.parse(readFileSync(path('successor'),'utf8'));
  assert.throws(()=>configuration(bank.address,planRecord.members,{
    ...planRecord.previous,initialKeys:publicKeys.slice(0,4)
  }),/committee size/);
  next.confirm(newPin);
  const votes=old.map(({dir,id})=>{
    const out=path('retirement'+id);
    retire(dir,path('successor'),newPin,out,next.approvals,first.members[id-1].pass);
    return out;
  });
  const newcomer=next.members[6];
  assert.throws(()=>adopt(newcomer.dir,archive,votes.slice(0,4),next.approvals),/five distinct/);
  assert.throws(()=>adopt(newcomer.dir,archive,[votes[0],...votes.slice(0,4)],next.approvals),/Duplicate/);
  const result=adopt(newcomer.dir,archive,votes,next.approvals);
  assert.equal(result.hash,tip.hash);
  const enrolled=unlockServer(newcomer.dir,newcomer.pass);
  const db=new OperatorJournal(enrolled);
  try {
    const restored=db.replay(genesis,enrolled.publicKeys,applyBlock,{hotBlocks:1});
    assert.deepEqual(restored.blocks.map(b=>b.height),[0,10]);
    assert.deepEqual(restored.state.economy,state.economy);
    assert.equal(restored.state.profile,'testnet');
    assert.deepEqual(restored.state.pastCommittees,[{lastHeight:10,keys:publicKeys}]);
    assert.deepEqual(restored.state.validatorKeys,enrolled.publicKeys);
    assert(checkSupply(restored.state));

    const {blocks,...lineage}=db.archive();
    const options={dir:join(tmp.path,'mirror'),pin:planRecord.genesisHash,mode:'full',retain:128};
    const signal=new AbortController().signal;
    const provider={genesis,keys:publicKeys,activeKeys:publicKeys,height:10,tip:tip.hash,
      generation:0,planPin:pin,block:async (h: number)=>blocks[h-1]};
    const handoff={generation:1,planPin:newPin,lineage,until:10};
    const rotated={...provider,generation:1,activeKeys:enrolled.publicKeys,planPin:newPin,handoff:async()=>handoff};
    const mirror=mirrorStore(options);
    try {
      await mirror.ingest(provider,signal);
      assert.equal(mirror.net.generation(),0);
      const invalid=structuredClone(handoff);
      invalid.lineage.transitions[0].retirements.pop();
      await assert.rejects(mirror.ingest({...rotated,handoff:async()=>invalid},signal),/five distinct/);
      assert.equal(mirror.net.generation(),0);
      assert.equal(mirror.net.tipHash(),tip.hash);
      await mirror.ingest(rotated,signal);
      assert.equal(mirror.net.generation(),1);
      assert.deepEqual(mirror.net.state(),restored.state);
      assert.throws(()=>mirror.snapshot(),/operator archive/);
      await assert.rejects(mirror.ingest(provider,signal),/retired generation/);
      await assert.rejects(mirror.ingest({...rotated,activeKeys:publicKeys},signal),/active committee/);
      const data=mirror.net.metadata();
      assert.deepEqual(Object.keys(data).sort(),['generation','genesis','keys','pin']);
      const witness={pin:options.pin,planPin:newPin,data,lineage,blocks};
      await assert.rejects(verifyHandoff({...witness,planPin:pin}),/handoff/);
      await assert.rejects(verifyHandoff({...witness,blocks:blocks.slice(1)}),/prefix/);
      const committeeData=await verifyHandoff(witness);
      const proof={height:10,pin:options.pin,committeeData,frame:packBlock(blocks[9])};
      assert.equal((await verifyArchive(proof)).block.hash,tip.hash);
      await assert.rejects(verifyArchive({...proof,committeeData:data}),/handoff/);
      committeeData.keys[0]=publicKeys[0];
      await assert.rejects(verifyArchive(proof),/changed committee/);
    } finally {mirror.close();}
    const restarted=mirrorStore(options);
    try {
      assert.equal(restarted.net.generation(),1);
      assert.deepEqual(restarted.net.publicKeys(),enrolled.publicKeys);
      assert.deepEqual(restarted.net.state(),restored.state);
      await assert.rejects(restarted.ingest(provider,signal),/retired generation/);
    } finally {restarted.close();}
  } finally {db.close();}
});
