import {test} from 'node:test';
import assert from 'node:assert/strict';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {mkdtempDisposableSync,writeFileSync,readFileSync} from 'node:fs';
import {randomBytes} from 'node:crypto';
import {enroll,createPanel,draft,approve,assemble,verify} from './release10.mjs';

const secret=()=>randomBytes(32).toString('hex');
function altered(raw: string,n: number){
  const b=Buffer.from(raw,'base64');
  b[n]^=1;
  return b.toString('base64');
}
test('software approval needs the pinned panel, three distinct hybrid signers, the original artifacts, sequence and validity window',async()=>{
  const tmp=mkdtempDisposableSync(join(tmpdir(),'oth-release-test-'));
  try{
    const dir=tmp.path;
    const signers=Array.from({length:4},(_,i)=>({signerDir:join(dir,String(i)),password:secret()}));
    const cards=signers.map(s=>enroll(s.signerDir,s.password));
    const {panel,pin}=createPanel(cards);
    for(const [i,s] of signers.entries()){
      assert.deepEqual(JSON.parse(readFileSync(join(s.signerDir,'public.json'),'utf8')),cards[i]);
      const stored=readFileSync(join(s.signerDir,'signer.json'),'utf8');
      assert(!stored.includes(s.password));
      assert(!stored.includes('privateKey'));
    }
    assert.throws(()=>createPanel([...cards.slice(0,3),cards[0]]),/distinct/);
    const damaged=structuredClone(cards);
    damaged[1].proof=altered(damaged[1].proof,6000);
    assert.throws(()=>createPanel(damaged),/enrollment/);
    const names=['Orethium-Z.txt','Orethium-A.txt'];
    for(const name of names)writeFileSync(join(dir,name),'fixture '+name);
    const options={panel,pin,time:2000000000,sequence:4,directory:dir,names};
    const prepared=await draft(options);
    assert.deepEqual(prepared,await draft({...options,names:[...names].reverse()}));
    for(const invalid of [['../Orethium-Z.txt'],[names[0],names[0]],[],['Orethium-x.dll']])
      await assert.rejects(draft({...options,names:invalid}));
    await assert.rejects(draft({...options,pin:secret()}),/panel/);
    const context={...options,...prepared};
    await assert.rejects(approve({...context,...signers[0],id:secret()}),/exact/);
    await assert.rejects(approve({...context,...signers[0],password:secret()}),/authenticate/);
    const approvals:Awaited<ReturnType<typeof approve>>[]=[];
    for(const s of signers)approvals.push(await approve({...context,...s}));
    assert.throws(()=>assemble({...context,approvals:approvals.slice(0,2)}),/Three/);
    assert.throws(()=>assemble({...context,approvals:[approvals[0],approvals[1],approvals[1]]}),/duplicate/);
    const bundle=assemble({...context,approvals:approvals.slice(0,3)});
    const review={bundle,pin,directory:dir,time:prepared.proposal.notBefore,minimumSequence:4};
    const valid=await verify(review);
    assert.equal(valid.approvals,3);
    assert.equal(valid.id,prepared.id);
    assert.equal(valid.publicLaunch,false);
    assert.equal(valid.automaticallyInstalled,false);
    await assert.rejects(verify({...review,pin:secret()}),/panel/);
    await assert.rejects(verify({...review,minimumSequence:5}),/minimum/);
    await assert.rejects(verify({...review,time:review.time-1}),/observation/);
    await assert.rejects(verify({...review,time:prepared.proposal.expires}),/expired/);
    for(const offset of [25,5100]){
      const changed=structuredClone(bundle);
      changed.approvals[1].signature=altered(changed.approvals[1].signature,offset);
      await assert.rejects(verify({...review,bundle:changed}),/approval/);
    }
    const changed=structuredClone(bundle);
    changed.proposal.sequence=5;
    await assert.rejects(verify({...review,bundle:changed}),/approval/);
    await assert.rejects(approve({...options,...await draft({...options,sequence:3}),...signers[0]}),/backwards/);
    writeFileSync(join(dir,names[0]),'changed');
    await assert.rejects(verify(review),/digest/);
    await assert.rejects(approve({...options,...await draft(options),...signers[0]}),/another package/);
  }finally{tmp.remove()}
});
