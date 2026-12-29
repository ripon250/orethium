import {performance} from 'node:perf_hooks';
import {availableParallelism, cpus} from 'node:os';
import {strict as assert} from 'node:assert';
import {generateWallet, signTx, createGenesis, applyBlock} from './index.mjs';
import {openTransferExecutor} from './parallel.mjs';

const count = Number(process.argv[2] ?? 512);
if (!Number.isSafeInteger(count) || count < 16 || count > 4096) throw new Error('Use 16–4096 transfers per block');
const workers = Math.min(4, availableParallelism());
const pairs = Math.min(32, Math.floor(count / 2));
const treasury = generateWallet();
const wallets = Array.from({length: pairs}, () => [generateWallet(), generateWallet()]);
const send = (src:{address:string,publicKey:string,privateKey:string}, n: number, dest:{address:string}, amount = 1) => signTx(src, n, {type: 'transfer', to: dest.address, amount});
const prior = applyBlock(createGenesis(treasury.address), wallets.map(([a],i) => send(treasury,i+1,a,count)),1,1);
const txs = Array.from({length: count}, (_,i) => {
  const [src, dest] = wallets[i % pairs];
  return send(src, Math.floor(i/pairs) + 1, dest);
});
const pool = openTransferExecutor({workers});
const serial = () => applyBlock(prior, txs, 2, 2);
const parallel = () => pool.run(prior, txs, 2, 2);
const rounds = 5;
const timings:Record<string,number[]> = {serial: [], experiment: []};
try {
  const expected = serial();
  const warm = await parallel();
  assert.deepEqual(warm.state, expected);
  for (let i = 0; i < rounds; ++i) {
    /** @type {['serial'|'experiment',typeof serial|typeof parallel][]} */
    const jobs:['serial'|'experiment',typeof serial|typeof parallel][] = [['serial', serial], ['experiment', parallel]];
    if (i % 2) jobs.reverse();
    for (const [name, fn] of jobs) {
      const start = performance.now();
      const res = await fn();
      timings[name].push(performance.now() - start);
      assert.deepEqual(res.state ?? res, expected);
    }
  }
  const summary = (values:number[]) => {
    const median = values.toSorted((a: number,b: number) => a - b)[Math.floor(rounds/2)];
    return {medianMilliseconds: +median.toFixed(2), transfersPerSecond: Math.round(count * 1000 / median)};
  };
  console.log(JSON.stringify({
    scope: 'Standalone ledger verifying pre-signed transfers. Excludes signing, worker startup, consensus, persistence and networking.',
    cpu: cpus()[0].model, node: process.version, workers, independentPairs: pairs, transfersPerBlock: count,
    rounds, identical: true, mode: warm.mode,
    serial: summary(timings.serial), experiment: summary(timings.experiment),
  }, null, 2));
} finally {
  await pool.close();
}
