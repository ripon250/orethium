// Test fixture. A single selected validator computes a different commitment.
import {applyBlock as apply} from './transition.mjs';

export function applyBlock(state, txs, height, timestamp) {
  const next = apply(state, txs, height, timestamp);
  if (txs.some(tx => tx.disagreePid === process.pid)) next.balance++;
  return next;
}
