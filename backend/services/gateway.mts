import type {Block} from '../network/protocol.mjs';
import { DatabaseSync } from 'node:sqlite';
import { randomUUID } from 'node:crypto';
import { validAddress, SUPPLY } from '../ledger/index.mjs';
import { effectiveTransactions } from './settlements.mjs';
function openGateway(file:string, network:string) {
  const db = new DatabaseSync(file);
  db.exec(
    'CREATE TABLE IF NOT EXISTS invoices(id TEXT PRIMARY KEY,network TEXT NOT NULL,recipient TEXT NOT NULL,units INTEGER NOT NULL,reference TEXT NOT NULL,created INTEGER NOT NULL,afterHeight INTEGER NOT NULL,UNIQUE(network,recipient,reference)) STRICT',
  );
  function list(blocks:Block[], recipient:string|null, id?:string|null) {
    const entries = id
      ? [db.prepare('SELECT * FROM invoices WHERE network=? AND id=?').get(network, id)]
          .filter((x):x is NonNullable<typeof x>=>x!==undefined&&(!recipient||recipient===x.recipient))
      : db
          .prepare('SELECT * FROM invoices WHERE network=? AND recipient=? ORDER BY created DESC')
          .all(network, recipient);
    const byMemo = new Map<string|undefined,{afterHeight:number,units:number,recipient:string,memo:string,payments:{id:string,height:number,from:string,at:number}[]}>(
      entries.map((x) => {
        if (typeof x.id !== 'string' || typeof x.afterHeight !== 'number' ||
            typeof x.units !== 'number' || typeof x.recipient !== 'string')
          throw Error('Invalid stored invoice');
        const memo = 'OTH-' + x.id;
        return [memo, { ...x, afterHeight:x.afterHeight, units:x.units, recipient:x.recipient, memo, payments: [] as {id:string,height:number,from:string,at:number}[] }];
      }),
    );
    for (const b of blocks) {
      for (const tx of effectiveTransactions(b, height => blocks[height])) {
        const a = tx.action,
          inv = byMemo.get(a.type==='requestPay'?a.reference:a.memo);
        if (
          inv &&
          b.height > inv.afterHeight &&
          (a.type==='multiTransfer' ? a.payments!.some(p=>p.amount===inv.units && p.to===inv.recipient)
            : ['transfer', 'relay','requestPay'].includes(a.type) && a.amount===inv.units && a.to===inv.recipient)
        ) {
          inv.payments.push({ id: tx.id, height: b.height, from: tx.from, at: b.timestamp });
        }
      }
    }
    return [...byMemo.values()].map((x) => ({
      ...x,
      status: x.payments.length > 1 ? 'duplicate' : x.payments.length === 1 ? 'paid' : 'open',
    }));
  }
  return {
    close() {
      db.close();
    },
    list,
    create(input:{recipient:string,units:number,reference:string}, height:number) {
      const { recipient, units } = input,
        reference = typeof input.reference === 'string' ? input.reference.trim() : '';
      if (
        !validAddress(recipient) ||
        !Number.isSafeInteger(units) ||
        units < 1 ||
        units > SUPPLY ||
        !/^[a-zA-Z0-9 _./-]{1,48}$/.test(reference)
      )
        throw Error('Use an OTH recipient, a positive amount and a reference of 1–48 plain characters.');
      const id = randomUUID(),
        created = Date.now();
      const exists = db
        .prepare('SELECT * FROM invoices WHERE network=? AND recipient=? AND reference=?')
        .get(network, recipient, reference);
      if (exists) {
        if (exists.units !== units) throw Error('Reference already used for a different amount');
        return exists.id as string;
      }
      db.prepare('INSERT INTO invoices VALUES(?,?,?,?,?,?,?)').run(
        id,
        network,
        recipient,
        units,
        reference,
        created,
        height,
      );
      return id;
    },
  };
}
export { openGateway };
