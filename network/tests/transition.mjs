// Deliberately tiny and deterministic. The actual node loads ledger/index.mjs.
export function applyBlock(state, txs, height, timestamp) {
  if (state.height+1 !== height || timestamp <= state.timestamp) throw Error('Bad sequence');
  for (const tx of txs) {
    if (!Number.isSafeInteger(tx.value) || tx.value < 1 || tx.value > state.balance) throw Error('Invalid amount');
    state.balance -= tx.value;
  }
  return {...state,height,timestamp};
}
