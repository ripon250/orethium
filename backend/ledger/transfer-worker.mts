import type * as Records from '../records.mjs';
// Experimental worker. Each job receives a private copy of the prior snapshot.
import {parentPort} from 'node:worker_threads';
import {applyBlock, applyBlockAsync} from './index.mjs';

parentPort!.on('message', async ({snapshot, txs, height, timestamp}:Records.TransferJob) => {
  try {
    // Ledger workers share the process's native crypto pool. Keep small
    // partitions synchronous to avoid disproportionate queueing overhead.
    const after = txs.length < 8 ? applyBlock(snapshot, txs, height, timestamp)
      : await applyBlockAsync(snapshot, txs, height, timestamp);
    const accounts:Records.Table<Records.Account> = {};
    for (const {from, action} of txs) {
      accounts[from] = after.accounts[from];
      accounts[action.to] = after.accounts[action.to];
    }
    parentPort!.postMessage({accounts});
  } catch (error) {
    parentPort!.postMessage({error: error instanceof Error ? error.message : 'Transfer verification failed'});
  }
});
