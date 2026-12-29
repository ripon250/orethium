// Test fixture. A single selected validator computes a different commitment.
import type {FixtureState, FixturePayment} from './transition.mjs';
import {applyBlock as apply} from './transition.mjs';

export function applyBlock(state:FixtureState, txs:FixturePayment[], height:number, timestamp:number) {
  const next = apply(state, txs, height, timestamp);
  if (txs.some(tx => tx.disagreePid === process.pid)) next.balance++;
  return next;
}
