import type * as Records from '../records.mjs';
// Validator live-vote path for disjoint batches. The coordinator and durable
// replay independently run the serial reference in index.mjs.
import {Worker} from 'node:worker_threads';
import {availableParallelism} from 'node:os';
import {applyBlock, applyBlockAsync, checkSupply, checkTransactionList} from './index.mjs';

// Connect transfers that share either endpoint, including indirect overlaps.
// All transactions in any connected component must stay in source order.
function partition(txs:Records.TransferJob['txs'], limit:number) {
  const parent = txs.map((_, i) => i);
  function root(i:number) {
    while (parent[i] !== i) {
      parent[i] = parent[parent[i]];
      i = parent[i];
    }
    return i;
  }
  const first = new Map<string,number>();
  for (const [i, t] of txs.entries()) {
    for (const address of [t.from, t.action.to]) {
      if (first.has(address)) parent[root(i)] = root(first.get(address)!);
      else first.set(address, i);
    }
  }
  const groups = new Map<number,typeof txs>();
  for (const [i, t] of txs.entries()) {
    const id = root(i);
    if (!groups.has(id)) groups.set(id, []);
    groups.get(id)!.push(t);
  }
  const lanes = Array.from({length: Math.min(limit, groups.size)}, ():typeof txs => []);
  for (const group of [...groups.values()].sort((a,b) => b.length - a.length)) {
    const lane = lanes.reduce((best, next) => next.length < best.length ? next : best);
    lane.push(...group);
  }
  return {lanes, components: groups.size, addresses: first.keys()};
}

function launch() {
  const worker = new Worker(new URL('./transfer-worker.mjs', import.meta.url), {execArgv: []});
  let pending:{reject:(err:unknown)=>void;resolve:(accounts:Records.Table<Records.Account>)=>void}|undefined, failure:unknown;
  const stop = (err:unknown) => {
    failure = err;
    pending?.reject(err);
    pending = undefined;
  };
  worker.on('error', stop);
  worker.on('exit', () => stop(new Error('Transfer worker stopped')));
  worker.on('message', (result:{error?:string;accounts:Records.Table<Records.Account>}) => {
    if (result.error) pending!.reject(new Error(result.error));
    else pending!.resolve(result.accounts);
    pending = undefined;
  });
  return {
    run(job:Records.TransferJob) {
      return new Promise<Records.Table<Records.Account>>((resolve, reject) => {
        if (failure) return reject(failure);
        pending = {resolve, reject};
        try {
          worker.postMessage(job);
        } catch (err) {
          stop(err);
        }
      });
    },
    close: () => worker.terminate(),
  };
}

export function openTransferExecutor({workers = Math.min(4, availableParallelism())} = {}) {
  if (!Number.isInteger(workers) || workers < 1 || workers > 8) throw new Error('Use 1–8 transfer workers');
  let pool:ReturnType<typeof launch>[]|undefined, busy = false, closed = false;
  return {
    async run<State extends Records.LedgerState>(snapshot:State, txs:Records.Transaction[], height:number, timestamp:number) {
      if (closed) throw new Error('Transfer executor is closed');
      if (busy) throw new Error('A block is already in progress');
      const serial = () => ({mode: 'serial', lanes: 1, state: applyBlock(snapshot, txs, height, timestamp)});
      if (workers === 1 || !Array.isArray(txs) || txs.length < 2 || txs.length > 4096 ||
          !txs.every(tx => tx?.action?.type === 'transfer' && typeof tx.from === 'string' &&
            typeof tx.action.to === 'string')) return serial();
      const {lanes, components, addresses} = partition(txs as Records.TransferJob['txs'], workers);
      if (lanes.length < 2) {
        if (txs.length < 8) return serial();
        // A ring or single merchant has one state dependency group. Check all
        // signatures concurrently, then execute that single group in order.
        busy = true;
        try {
          return {mode:'serial', lanes:1, state:await applyBlockAsync(snapshot,txs,height,timestamp)};
        } finally { busy = false; }
      }
      busy = true;
      try {
        checkTransactionList(snapshot, txs);
        // Apply all time-driven transitions once, including unused grant resets.
        const state = applyBlock(snapshot, [], height, timestamp);
        // Shared-endpoint and mixed blocks must not spawn unused threads.
        pool ??= Array.from({length: workers}, launch);
        // Wait even for failed batches, so no stale worker response can be
        // mistaken for an answer to the next batch.
        const results = await Promise.allSettled(lanes.map((lane, i) =>
          pool![i].run({snapshot, txs: lane, height, timestamp})));
        const updates = new Map<string,Records.Account>();
        for (const result of results) {
          if (result.status === 'rejected') throw result.reason;
          for (const [key, account] of Object.entries(result.value)) {
            if (updates.has(key)) throw new Error('Transfer partitions overlap');
            updates.set(key, account);
          }
        }
        // Preserve first-touch order for new accounts as in the serial path.
        for (const addr of addresses) {
          if (!updates.has(addr)) throw new Error('Missing transfer result');
          state.accounts[addr] = updates.get(addr)!;
        }
        checkSupply(state);
        return {state, mode: 'parallel', lanes: lanes.length, components};
      } finally {
        busy = false;
      }
    },
    async close() {
      if (closed) return;
      closed = true;
      if (pool) await Promise.all(pool.map(w => w.close()));
    },
  };
}
