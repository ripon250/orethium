import test from 'node:test';
import assert from 'node:assert/strict';
import {standaloneDrill} from '../server-drill.mjs';
import {generateFastWallet, applyBlock, signTx} from '../../ledger/index.mjs';
import {committee, stateRoot, verifyCertificate} from '../protocol.mjs';

test('three opted-in servers finalize check-ins and replay with the fourth seat offline',async()=>{
  const drill=standaloneDrill({nativeReplica:process.env.OTH_RUST_VALIDATOR==='1',participating:[1,2,3]});
  const treasury=generateFastWallet();
  const recipient=generateFastWallet();
  const live:typeof drill.peers=drill.peers.slice(0,3);
  try {
    await drill.enroll(treasury.address);
    await Promise.all(live.map(drill.start));
    const views=await drill.converge(3);
    assert(views.every(v=>v.participation.automatic && v.participation.start===1));
    const peer=live[0];
    const {genesis,keys}=await drill.query(peer,'/committee');
    let state=genesis;
    const committeeKeys=committee(keys);
    let nonce=0;
    for(let h=1;h<=20;h++){
      const receipt=h<=3 || (h>=11 && h<=13);
      if(!receipt){
        const payment=signTx(treasury,++nonce,{type:'transfer',to:recipient.address,amount:1,network:state.network});
        await drill.query(peer,'/submit',[payment]);
      }
      if(h===11)await drill.converge(13);
      const block=await drill.query(peer,'/block/'+h);
      verifyCertificate(committeeKeys,block);
      assert.equal(block.txs[0].action.type,receipt?'participate':'transfer');
      state=applyBlock(state,block.txs,h,block.timestamp);
      assert.equal(stateRoot(state),block.stateRoot);
    }
    if(process.env.OTH_RUST_VALIDATOR==='1') {
      const statuses=await Promise.all(live.map(p=>drill.query(p,'/status')));
      assert(statuses.every(v=>v.traffic.nativeChecks===20));
    }
    assert.equal(state.economy.validators[3].rewards,6_250_000);
    assert.equal(state.economy.validators[0].rewards,12_500_000);
    await drill.start(drill.peers[3]);
    const synced=await drill.converge(23);
    assert.equal(synced[3].participation.automatic,false);
    assert.deepEqual(synced[3].participation.members.toSorted(),[1,2,3]);
  } finally { await drill.close(); }
});
