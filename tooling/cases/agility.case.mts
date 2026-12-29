import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {check} from '../tools/agility.mjs';
import {readPublicJson,pinId,verifyRotation,rehearse} from '../web/agility-crypto.js';

const {pin,receipt,result}=readPublicJson(readFileSync(new URL('../evidence/agility.json',import.meta.url),'utf8'));
const trusted=result.previous;
const change=(hex: string)=>(hex[0]==='a'?'b':'a')+hex.slice(1);

test('dual-family checkpoint confirms the recorded pin and threshold',()=>{
  assert.equal(pinId(pin),trusted);
  const proof=verifyRotation(pin,receipt,trusted);
  assert.equal(proof.signaturesChecked,4);
  assert.equal(proof.current,result.current);
  assert.equal(proof.threshold,2);
  assert.notEqual(proof.previous,proof.current);
  assert.throws(()=>verifyRotation(pin,receipt,trusted,()=>false),/Independent verification/);
});
test('fresh rotating proofs are independently checked using Node raw public keys',()=>{
  const fresh=rehearse(pin.anchor);
  assert.notEqual(pinId(fresh.pin),trusted);
  assert.throws(()=>check(fresh.pin,fresh.receipt,trusted),/Trusted pin/);
  assert.throws(()=>check(pin,fresh.receipt,trusted),/source pin/);
  assert.equal(check(fresh.pin,fresh.receipt,fresh.result.previous).nativeSignaturesChecked,4);
  assert.doesNotMatch(JSON.stringify(fresh),/secretKey|privateKey|seed/i);
  const mix=structuredClone(receipt);
  mix.successor=fresh.receipt.successor;
  mix.attestation=fresh.receipt.attestation;
  assert.throws(()=>verifyRotation(pin,mix,trusted),/verification failed/);
});
test('rotation receipt requires both old approvals and both new attestations',()=>{
  for(const side of ['approvals','attestation']) {
    const missing=structuredClone(receipt);
    missing[side].pop();
    assert.throws(()=>verifyRotation(pin,missing,trusted),/Both signatures/);
    for(const index of [0,1]) {
      const changed=structuredClone(receipt);
      changed[side][index]=change(changed[side][index]);
      assert.throws(()=>verifyRotation(pin,changed,trusted),/verification failed/);
      const malformed=structuredClone(receipt);
      malformed[side][index]+='00';
      assert.throws(()=>verifyRotation(pin,malformed,trusted),/encoding/);
    }
  }
});
test('network, genesis, height, tip and external pin are mandatory',()=>{
  for(const field of ['network','genesis','height','tip']){
    const changed=structuredClone(receipt),anchor=changed.successor.anchor;
    anchor[field]=field==='height'?anchor[field]+1:change(anchor[field]);
    assert.throws(()=>verifyRotation(pin,changed,trusted),/Wrong network|Invalid checkpoint/);
  }
  assert.throws(()=>verifyRotation(pin,receipt),/Trusted pin/);
  assert.throws(()=>verifyRotation(pin,receipt,change(trusted)),/Trusted pin/);
  assert.throws(()=>verifyRotation(receipt.successor,receipt,result.current),/already applied/);
});
test('fixed policy rejects unknown fields, duplicate keys, unrotated keys and downgrades',()=>{
  for(const mutate of [
    (p: typeof receipt.successor)=>{ p.algorithm='unknown'; }, (p: typeof receipt.successor)=>{ p.generation=1; }, (p: typeof receipt.successor)=>{ p.threshold=1; },
    (p: typeof receipt.successor)=>{ p.signers[1]=p.signers[0]; }, (p: typeof receipt.successor)=>{ p.signers[0]=pin.signers[0]; },
    (p: typeof receipt.successor)=>{ p.signers[1].publicKey=change(p.signers[1].publicKey); },
    (p: typeof receipt.successor)=>{ p.signers[0].algorithm='fallback'; }, (p: typeof receipt.successor)=>p.signers.reverse(),
    (p: typeof receipt.successor)=>{ p.signers[0].id=change(p.signers[0].id); },
  ]) {
    const changed=structuredClone(receipt);
    mutate(changed.successor);
    assert.throws(()=>verifyRotation(pin,changed,trusted));
  }
  assert.throws(()=>readPublicJson(' '.repeat(65537)),/65,536/);
  assert.throws(()=>readPublicJson('bad json'));
  assert.throws(()=>readPublicJson('{"threshold":1,"threshold":2}'),/duplicate fields/);
  assert.throws(()=>verifyRotation(null,receipt,trusted));
});
