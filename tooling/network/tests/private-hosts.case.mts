import {fixtureValue} from '../../tools/fixture.mjs';
// The four RFC1918 addresses below are data for the signing ceremony only.
// This test never listens on them. server-check.mjs --private-rehearsal
// exercises the same protocol and recovery over 127.0.0.1.
import test from 'node:test';
import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {mkdtempDisposableSync,readFileSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {generateEnvelopeWallet} from '../../ledger/index.mjs';
import {FAST} from '../../ledger/envelope.mjs';
import {listenMesh} from '../../transport/mesh.mjs';
import {ids,committee} from '../protocol.mjs';
import {initialize,initializePrivate,plan,approve,install,unlockServer} from '../server-ceremony.mjs';
import {PRIVATE_PROTOCOL,endpointScope,privateRoutes} from '../private-endpoints.mjs';

const hosts=['10.20.30.11','172.16.0.12','172.31.42.13','192.168.1.14'];
const members=()=>ids.map((id,i)=>({id,peerHost:hosts[i],peerPort:28100+id}));
const read=(path: string)=>JSON.parse(readFileSync(path,'utf8'));

test('private validators require four ordered private IPv4 addresses or an entirely loopback rehearsal',()=>{
  for(const ip of [...hosts,'10.0.0.1','192.168.0.254']) assert.equal(endpointScope(ip),'private');
  for(const ip of ['0.0.0.0','::','::1','::ffff:127.0.0.1','192.0.2.1','127.0.0.2',
    'localhost','172.15.1.1','172.32.0.1','192.168.0.255','10.0.0.0','10.01.1.1',
    '10.1.1.1:8080','10.1.1.1 ','10.1.1.1/24','169.254.1.1','224.0.0.1',null,1,[],{}])
    assert.throws(()=>endpointScope(ip),/IPv4/);
  const list=members();
  const checked=privateRoutes(list);
  assert.equal(checked.scope,'private');
  assert(Object.isFrozen(checked.endpoints));
  assert(Object.isFrozen(checked.endpoints[0]));
  assert.throws(()=>privateRoutes(list.toReversed()),/endpoint/);
  assert.throws(()=>privateRoutes(list.slice(0,3)),/four/);
  list[0].peerHost=hosts[3];
  assert.equal(checked.endpoints[0].host,hosts[0]);
  assert.throws(()=>privateRoutes(list),/distinct/);
  list[0].peerHost='127.0.0.1';
  assert.throws(()=>privateRoutes(list),/mix/);
  for(const m of list)m.peerHost='127.0.0.1';
  assert.equal(privateRoutes(list).scope,'rehearsal');
  list[0].peerPort=list[1].peerPort;
  assert.throws(()=>privateRoutes(list),/Duplicate/);
  for(const port of [1023,65536,'28101',null,28101.1]){
    const invalid=[{...list[0],peerPort:port},...list.slice(1)];
    assert.throws(()=>privateRoutes(invalid),/endpoint/);
  }
});

test('private enrollment binds every endpoint to both signatures, four approvals and the local identity',async()=>{
  using temp=mkdtempDisposableSync(join(process.env.OTH_TEST_TMP||tmpdir(),'oth-private-'));
  const treasury=generateEnvelopeWallet(FAST).address;
  const secrets=ids.map(()=>randomBytes(32));
  try {
    const homes=ids.map(id=>join(temp.path,'validator-'+id));
    const cards=homes.map((dir,i)=>{
      const enrollment=initializePrivate(dir,i+1,hosts[i],28101+i,28201+i,secrets[i]);
      assert.equal(enrollment.peerHost,hosts[i]);
      return join(dir,'enrollment.json');
    });
    const output=join(temp.path,'plan.json'),other=join(temp.path,'other.json');
    const change=(card:{peerHost:string,apiHost:string})=>{
      writeFileSync(other,JSON.stringify(card));
      return [other,...cards.slice(1)];
    };
    const card=read(cards[0]);
    assert.throws(()=>plan(treasury,output,change({...card,peerHost:'10.20.30.21'})),/proof/);
    const {peerHost,...stripped}=card;
    assert.throws(()=>plan(treasury,output,change(stripped)),/proof/);
    const legacy=join(temp.path,'original');
    initialize(legacy,1,28101,28201,secrets[0]);
    assert.throws(()=>plan(treasury,output,[join(legacy,'enrollment.json'),...cards.slice(1)]),/mix/);
    const result=plan(treasury,output,cards.toReversed());
    assert.equal(result.scope,'private');
    assert.deepEqual(result.members.map(m=>m.peerHost),hosts);
    const proposal=read(output);
    assert.equal(proposal.protocol,PRIVATE_PROTOCOL);
    assert.equal(proposal.apiHost,'127.0.0.1');
    assert.equal(proposal.quorum,3);
    writeFileSync(other,JSON.stringify({...proposal,apiHost:hosts[0]}));
    assert.throws(()=>approve(homes[0],other,result.pin,secrets[0]),/configuration/);
    const approvals=homes.map((dir,i)=>{
      approve(dir,output,result.pin,secrets[i]);
      return join(dir,'approval.json');
    });
    assert.throws(()=>install(homes[1],approvals.slice(0,3)),/Four approval/);
    for(const [i,dir] of homes.entries()){
      install(dir,approvals);
      const server=unlockServer(dir,secrets[i]);
      assert.equal(fixtureValue(server.privatePlan).pin,result.pin);
      assert.equal(server.scope,'private');
      assert.equal(server.validatorSuite,FAST);
      assert.equal(server.genesis.network,result.network);
      assert.equal(fixtureValue(server.privatePlan).members[i].peerHost,hosts[i]);
    }
  } finally {
    for(const key of secrets)key.fill(0);
  }
});

test('a loopback private profile checks the port and refuses non-hybrid keys before startup',async()=>{
  const profile={members:members().map(m=>({...m,peerHost:'127.0.0.1'})),pin:randomBytes(32).toString('hex')};
  // These cases deliberately omit a valid private key to check rejection
  // before any connection can be made.
  const startup=(options:object)=>Reflect.apply(listenMesh,undefined,[options]);
  const config={id:1,privatePlan:profile,port:28101,keys:[],privateKey:null,genesisHash:null,
    secrets:{},onRequest:()=>assert.fail('No requests expected'),onChange:()=>assert.fail('No connections expected')};
  await assert.rejects(startup({...config,port:0}),/pinned/);
  await assert.rejects(startup({...config,port:28103}),/pinned/);
  await assert.rejects(startup(config),/suite 04/);
  const keys=committee(ids.map(()=>generateEnvelopeWallet(FAST).publicKey));
  await assert.rejects(startup({...config,keys,privatePlan:{...profile,pin:'missing'}}),/pinned/);
});
