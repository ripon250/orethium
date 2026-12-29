import type { ReadNetwork } from './http.mjs';
import type { Block } from '../network/protocol.mjs';
import {
  committee,
  genesisBlock,
  execute,
  verifyCertificate,
  stateRoot,
  canonical,
} from '../network/protocol.mjs';
import { applyBlock, checkSupply, createDevGenesis } from '../ledger/index.mjs';
import assert from 'node:assert/strict';
function checkpoint(net:Pick<ReadNetwork,"genesis"|"publicKeys"|"state"> & {blocks():Block[]}) {
  const blocks = net.blocks();
  return {
    format: 'OTH-SNAPSHOT-3',
    genesis: net.genesis(),
    keys: net.publicKeys(),
    blocks,
    state: net.state(),
    tip: blocks.at(-1)!.hash,
  };
}
function verifySnapshot(input:ReturnType<typeof checkpoint>, pin:string) {
  assert.match(pin, /^[a-f0-9]{64}$/, 'Independent genesis hash required');
  const { format, keys, genesis, blocks, tip } = input;
  assert.equal(format, 'OTH-SNAPSHOT-3');
  const trusted = committee(keys);
  assert.deepEqual(
    genesis,
    createDevGenesis(genesis.treasury, keys),
    'Incorrect allocation or committee',
  );
  assert.deepEqual(blocks[0], genesisBlock(genesis, keys));
  assert.equal(blocks[0].hash, pin, 'Genesis pin mismatch');
  let state = genesis,
    votes = 0,
    transactions = 0;
  for (let i = 1; i < blocks.length; i++) {
    const b = blocks[i];
    verifyCertificate(trusted, b);
    state = execute(blocks[i - 1], state, b, applyBlock);
    votes += b.votes.length;
    transactions += b.txs.length;
  }
  assert.equal(stateRoot(state), blocks.at(-1)!.stateRoot);
  assert.ok(canonical(state) === canonical(input.state), 'Snapshot state mismatch');
  assert.equal(blocks.at(-1)!.hash, tip);
  checkSupply(state);
  return {
    verified: true,
    network: state.network,
    genesis: pin,
    height: state.height,
    transactions,
    votes,
    tip,
    supplyOTH: state.supply / 1e6,
  };
}
export { checkpoint, verifySnapshot };
