import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {PassThrough} from 'node:stream';
import test from 'node:test';
import {demonstrateTransport} from './demo.mjs';
import {frame,newContext,newPeer,open,receive,seal} from './session.mjs';

test('two processes negotiate a hybrid TLS connection and confirm one ephemeral payment',async()=>{
  const first:Awaited<ReturnType<typeof demonstrateTransport>>=await demonstrateTransport();
  const next=await demonstrateTransport();
  for (const result of [first,next]) {
    assert.equal(result.loopback,'127.0.0.1');
    assert.equal(result.transport,'TLSv1.3');
    assert.equal(result.group,'X25519MLKEM768');
    assert.equal(result.cipher,'TLS_CHACHA20_POLY1305_SHA256');
    assert.equal(result.ephemeralPaymentOTH,1);
    assert.equal(result.separateProcesses,true);
    assert.equal(result.mutualProofVerified,true);
    assert.equal(result.receiptVerified,true);
    assert.equal(result.transactionSignatureVerified,true);
    assert.equal(result.previewLedgerTouched,false);
    assert.notEqual(result.senderIdentity,result.receiverIdentity);
  }
  assert.notEqual(first.senderIdentity,next.senderIdentity);
  assert.notEqual(first.receiverIdentity,next.receiverIdentity);
  assert.notEqual(first.transactionId,next.transactionId);
});

test('proofs are specific to a channel, peer pair, role, stage and payload',()=>{
  const alice=newPeer(), bob=newPeer(), other=newPeer(), channel=randomBytes(32);
  const session=newContext(channel,alice.publicKey,bob.publicKey);
  const packet=seal(session,'transfer','payload',alice.privateKey);
  assert.equal(open(session,'transfer',packet),'payload');
  assert.throws(()=>open(session,'ready',packet),/Unexpected/);
  assert.throws(()=>open(session,'transfer',{...packet,data:'other'}),/proof/);
  assert.throws(()=>open(session,'transfer',seal(session,'transfer','payload',bob.privateKey)),/proof/);
  const wrongPeer=newContext(channel,alice.publicKey,other.publicKey);
  assert.throws(()=>open(wrongPeer,'transfer',packet),/proof/);
  const otherSession=newContext(randomBytes(32),alice.publicKey,bob.publicKey);
  assert.throws(()=>open(otherSession,'transfer',packet),/proof/);
  assert.throws(()=>newContext(channel,alice.publicKey,alice.publicKey),/identities/);
});

test('length framing handles split reads and rejects oversized envelopes',async()=>{
  const stream=new PassThrough();
  const body=frame({stage:'ready',data:'fragmented'});
  const received=receive(stream);
  stream.write(body.subarray(0,2));
  await new Promise(ok=>setImmediate(ok));
  stream.write(body.subarray(2,9));
  await new Promise(ok=>setImmediate(ok));
  stream.write(body.subarray(9));
  assert.deepEqual(await received,{stage:'ready',data:'fragmented'});
  stream.end(Buffer.from([255,255,255,255]));
  await assert.rejects(receive(stream),/length/);
  assert.throws(()=>frame({data:'x'.repeat(65536)}),/limit/);
});
