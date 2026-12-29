import {Orethium} from '../sdk/index.mjs';
import {committee,genesisBlock,execute,verifyCertificate} from '../network/protocol.mjs';
import {applyBlock,checkSupply,createDevGenesis} from '../ledger/index.mjs';
import assert from 'node:assert/strict';
const node:Orethium=new Orethium(process.argv[2]);
const {keys,genesis}=await node.request('committee');
assert.deepEqual(genesis,createDevGenesis(genesis.treasury,keys));
const committeeKeys=committee(keys);
let last=await node.block(0),state=genesis,transactions=0,votes=0;
assert.deepEqual(last,genesisBlock(genesis,keys));
if(process.argv[3])assert.equal(last.hash,process.argv[3],"Genesis pin mismatch");
const {height,tip,network}=await node.status();
assert(Number.isSafeInteger(height)&&height>=0&&!Object.is(height,-0),'Invalid reported height');
assert.equal(network,genesis.network,'Network mismatch');
for(let i=1;i<=height;i++){
 const cur=await node.block(i);
 verifyCertificate(committeeKeys,cur);
 state=execute(last,state,cur,applyBlock);
 votes+=cur.votes.length;
 transactions+=cur.txs.length;
 last=cur;
}
assert.equal(last.hash,tip);checkSupply(state);
console.log(JSON.stringify({verified:true,height,transactions,votes,tip,supplyOTH:state.supply/1e6},null,2));
