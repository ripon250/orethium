import { Orethium } from '../sdk/index.mjs';
import { verifySnapshot } from '../services/snapshot.mjs';
import { readFileSync, writeFileSync, statSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
const [mode, file, pin, option]:string[] = process.argv.slice(2);
if (!['export', 'verify', 'restore'].includes(mode) || !file || !pin)
  throw Error(
    'Use export FILE GENESIS_HASH [URL], verify FILE GENESIS_HASH or restore FILE GENESIS_HASH NEW_DB',
  );
if (mode !== 'export' && statSync(file).size > 256 * 1024 * 1024)
  throw Error('Snapshot exceeds the local import limit');
const data =
  mode === 'export'
    ? await new Orethium(option).request('snapshot')
    : JSON.parse(readFileSync(file, 'utf8'));
const proof = verifySnapshot(data, pin);
if (mode === 'export') writeFileSync(file, JSON.stringify(data), { flag: 'wx', mode: 0o600 });
if (mode === 'restore') {
  if (!option) throw Error('A new read-only replica path is required');
  writeFileSync(option, '', { flag: 'wx', mode: 0o600 });
  const db = new DatabaseSync(option);
  try {
    db.exec(
      'BEGIN IMMEDIATE; CREATE TABLE blocks(height INTEGER PRIMARY KEY,hash TEXT UNIQUE NOT NULL,body TEXT NOT NULL); CREATE TABLE metadata(id TEXT PRIMARY KEY,value TEXT NOT NULL);',
    );
    const record = db.prepare('INSERT INTO blocks VALUES(?,?,?)');
    for (const b of data.blocks) record.run(b.height, b.hash, JSON.stringify(b));
    const meta = db.prepare('INSERT INTO metadata VALUES(?,?)');
    for (const name of ['keys', 'genesis', 'state', 'tip']) meta.run(name, JSON.stringify(data[name]));
    db.exec('COMMIT');
  } finally {
    db.close();
  }
}
console.log(JSON.stringify(proof, null, 2));
