import test from 'node:test';
import assert from 'node:assert/strict';
import {generateKeyPairSync,randomBytes} from 'node:crypto';
import {listenMesh} from '../../transport/mesh.mjs';

async function pair(t: import('node:test').TestContext,{mismatched=false}={}) {
  const alice=generateKeyPairSync('ml-dsa-65');
  const bob=generateKeyPairSync('ml-dsa-65');
  const fixture={
    keys:[alice.publicKey,bob.publicKey],
    genesisHash:randomBytes(32).toString('hex'),
    onChange(){},
    async onRequest(peer:number,op: string,data:unknown) {
      assert.equal(op,'read');
      return {peer,data};
    }
  };
  const psk=randomBytes(32).toString('base64');
  const left=await listenMesh({...fixture,id:1,privateKey:alice.privateKey,secrets:{2:psk}});
  t.after(()=>left.close());
  const right=await listenMesh({...fixture,id:2,
    privateKey:mismatched?generateKeyPairSync('ml-dsa-65').privateKey:bob.privateKey,
    secrets:{1:psk}});
  t.after(()=>right.close());
  left.allow([2]);right.allow([1]);
  return {left,right};
}

test('mesh TLS • both validator identities verify and simultaneous large records survive TLS fragmentation',async t=>{
  const {left,right}=await pair(t);
  await left.dial(2,right.port);
  assert.deepEqual(left.links(),[2]);
  assert.deepEqual(right.links(),[1]);
  const data=randomBytes(180000).toString('base64');
  const [a,b]=await Promise.all([left.request(2,'read',data),right.request(1,'read',data)]);
  assert.deepEqual(a,{peer:1,data});
  assert.deepEqual(b,{peer:2,data});
  left.allow([]);
  await assert.rejects(left.request(2,'read',1),/authenticated link/);
});

test('mesh TLS • a mismatched signing identity cannot authenticate with the correct pair PSK',async t=>{
  const {left,right}=await pair(t,{mismatched:true});
  await assert.rejects(left.dial(2,right.port),/identity proof/);
  assert.deepEqual(left.links(),[]);
  await assert.rejects(left.request(2,'read',1),/authenticated link/);
});
