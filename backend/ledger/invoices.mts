import type * as Records from '../records.mjs';
// Gateway IDs and wallet invoice IDs are case-sensitive on the wire. A plain
// memo is reusable. Older wallet links end in the first eight hex digits of a
// UUID and carry up to 80 UTF-16 code units of user text.
const gateway = /^OTH-[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const wallet = /(?:^|-)INV-[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const legacyWallet = /^.{0,80}-[a-f0-9]{8}$/;

export function invoiceMemo(value:unknown) {
  return typeof value === 'string' &&
    (gateway.test(value) || wallet.test(value) || legacyWallet.test(value));
}

// Call only for validated, credited legs, before the candidate state is
// committed. A rejection discards this entire block, including all leg credits
// and sponsored fees. Transfers to the same account always share a worker.
// Keep claims on the recipient, scoped to this ledger, independent of sender,
// nonce and payment rail. A mismatched amount cannot occupy the invoice.
export function claimInvoice(state:Records.LedgerState, action:Records.Instruction, txId:string) {
  const request = action.type === 'requestPay';
  if (!request && action.type !== 'transfer' && action.type !== 'relay' &&
      action.type !== 'multiTransfer') return;
  const reference = request ? action.reference : action.memo;
  if (!request && !invoiceMemo(reference)) return;
  for (const {to, amount} of action.type === 'multiTransfer' ? action.payments : [action]) {
    const claims = state.accounts[to].settledInvoices ??= {};
    const key = amount + '/' + reference;
    if (Object.hasOwn(claims, key)) throw Error('Already paid this invoice or payment request');
    claims[key] = txId;
  }
}
