import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash,randomBytes} from 'node:crypto';
import {generateFastWallet,createDevGenesis,checkSupply,applyBlock,signTx,UNIT,DAY} from '../ledger/index.mjs';
import {FAST,envelopeSigner} from '../ledger/envelope.mjs';
import {reviewBytes,verifyReviews} from '../tools/source-bundle.mjs';
import {gatewayProfile} from '../services/dispatch.mjs';
const hash=(bytes:Buffer)=>createHash('sha256').update(bytes).digest('hex');
const digest=()=>randomBytes(32).toString('hex');

test('profile rejects a mainnet override, unpinned or ambiguous endpoints',()=>{
  const base={profile:'testnet',pin:digest(),planPin:digest(),origins:['http://127.0.0.1:33770','http://127.0.0.1:33771']};
  assert.equal(gatewayProfile(base).pin,base.pin);
  for(const change of [{profile:'mainnet'},{planPin:null},{pin:undefined},{origins:[...base.origins,base.origins[0]]},
    {origins:[base.origins[0],'https://example.invalid']},{origins:[base.origins[0],base.origins[1]+'/admin']}])
    assert.throws(()=>gatewayProfile({...base,...change}));
});

test('two pinned suite 04 reviewer statements bind distinct reports to the exact source',()=>{
  const reviewers=[generateFastWallet(),generateFastWallet()];
  const subject=digest(),pins=reviewers.map(w=>hash(Buffer.from(w.publicKey,'base64')));
  const records=reviewers.map(w=>{
    const report=digest(),signer=envelopeSigner(FAST,w.publicKey,w.privateKey);
    return {report,publicKey:w.publicKey,signature:signer.sign(reviewBytes(subject,report))};
  });
  assert.equal(verifyReviews(subject,pins,records).verifiedStatements,2);
  assert.throws(()=>verifyReviews(digest(),pins,records));
  assert.throws(()=>verifyReviews(subject,[pins[0],pins[0]],records));
  assert.throws(()=>verifyReviews(subject,pins,[records[1],records[0]]));
  for(const pos of [1,3310]){
    const bad=structuredClone(records);
    const bytes=Buffer.from(bad[1].signature,'base64');bytes[pos]^=1;
    bad[1].signature=bytes.toString('base64');
    assert.throws(()=>verifyReviews(subject,pins,bad));
  }
});
for(const yes of [true,false])test('service grant '+(yes?'pays after review':'refunds the sponsor')+' with fixed supply',()=>{
  const sponsor=generateFastWallet(),provider=generateFastWallet();
  let s=createDevGenesis(sponsor.address,Array.from({length:4},()=>generateFastWallet().publicKey));
  function send(a:import('../backend/records.mjs').Action,at=s.timestamp+1){
    const tx=signTx(sponsor,s.accounts[sponsor.address].nonce+1,{network:s.network,...a});
    s=applyBlock(s,[tx],s.height+1,at);
    assert(checkSupply(s));return tx.id;
  }
  send({type:'stake',amount:UNIT,validator:1});
  while(s.height<10)s=applyBlock(s,[],s.height+1,s.timestamp+1);
  const grant={type:'fundService',title:'Archive',summary:'Archive service for test blocks',role:'archive',
    amount:UNIT,to:provider.address,evidence:digest()};
  const before=s.accounts[sponsor.address].balance;
  assert.throws(()=>send({...grant,evidence:'missing'}),/evidence/);
  assert.throws(()=>send({...grant,role:'other'}),/evidence/);
  const id=send(grant);
  assert.equal(s.accounts[sponsor.address].balance,before-UNIT);
  assert.equal(s.changes[id].terms.evidence,grant.evidence);
  send({type:'voteChange',id,yes});
  const execute={type:'executeChange',id};
  assert.throws(()=>send(execute),/review/);
  send(execute,s.timestamp+9*DAY);
  assert.equal(s.accounts[provider.address]?.balance??0,yes?UNIT:0);
  assert.equal(s.accounts[sponsor.address].balance,before-(yes?UNIT:0));
  assert.throws(()=>send(execute),/executed/);
});
