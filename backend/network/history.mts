import type { Block as ArchivedBlock } from './protocol.mjs';
type ArchiveReader = {close:()=>void,block:(height:number)=>ArchivedBlock|undefined};
// A full block remains in memory only while it belongs to the configured
// suffix. The supervisor's hash index is temporary and rebuilt from replay.
// Read-only handles point at validator journals, avoiding another body copy.
import {createHash} from 'node:crypto';
import {join} from 'node:path';
import {Journal} from './journal.mjs';
import {check,canonical,verifyBlockBody} from './protocol.mjs';

export function historyOptions({hotBlocks=8,pruneEvery=0}={}) {
  check(Number.isSafeInteger(hotBlocks) && hotBlocks>=1 && hotBlocks<=1024,'Invalid hot block limit');
  check(Number.isSafeInteger(pruneEvery) && pruneEvery>=0,'Invalid pruning interval');
  return {hotBlocks,pruneEvery};
}

// Votes are outside the block hash. Pin their full representation too, so
// replacing a certificate after replay cannot change a historical response.
const voteDigest=(block:ArchivedBlock)=>createHash('sha3-256').update(canonical(block.votes)).digest('hex');

export class Projection {
  declare insert: import('node:sqlite').StatementSync;
  declare atHeight: import('node:sqlite').StatementSync;
  declare atHash: import('node:sqlite').StatementSync;
  declare limit: number;
  declare first: ArchivedBlock;
  declare tip: ArchivedBlock;
  declare hot: Map<number,ArchivedBlock>;
  declare readers: ArchiveReader[];

  constructor(guard:import("node:sqlite").DatabaseSync,first:ArchivedBlock,limit:number) {
    guard.exec(`
      CREATE TEMP TABLE verified(
        height INTEGER PRIMARY KEY,
        hash TEXT NOT NULL UNIQUE,
        votes TEXT NOT NULL
      ) STRICT;
    `);
    this.insert=guard.prepare('INSERT INTO verified VALUES(?,?,?)');
    this.atHeight=guard.prepare('SELECT hash,votes FROM verified WHERE height=?');
    this.atHash=guard.prepare('SELECT height FROM verified WHERE hash=?');
    this.limit=limit;
    this.first=first;
    this.hot=new Map();
    this.readers=[];
    this.tip=first;
    this.insert.run(0,first.hash,voteDigest(first));
  }
  open(dir:string,ids:readonly number[]) {
    for (const id of ids) {
      this.readers.push(new Journal(join(dir,'validator-'+id+'.sqlite'),{readOnly:true}));
    }
  }
  close() {
    for (const db of this.readers) db.close();
  }
  push(block:ArchivedBlock) {
    check(block.height===this.tip.height+1 && block.prevHash===this.tip.hash,'Divergent projection');
    this.insert.run(block.height,block.hash,voteDigest(block));
    this.hot.set(block.height,block);
    this.hot.delete(block.height-this.limit);
    this.tip=block;
  }
  hash(height:number) {
    return this.atHeight.get(height)?.hash as string|undefined;
  }
  #verified(block:ArchivedBlock) {
    const expected=this.atHeight.get(block.height);
    verifyBlockBody(block);
    check(block.hash===expected?.hash && Object.keys(block).length===7 && voteDigest(block)===expected.votes,
      'Archived block or votes changed after replay');
    return block;
  }
  confirmArchives(archives:readonly number[],from:number,through:number) {
    for (const id of archives) {
      for (let height=from;height<=through;height++) {
        const block=this.readers[id-1].block(height);
        check(block,'Incomplete archive at height '+height);
        this.#verified(block);
      }
    }
  }
  get(index:number|string) {
    const height=typeof index==='string' ? this.atHash.get(index)?.height as number : index;
    if (!Number.isSafeInteger(height) || height<0 || height>this.tip.height) return;
    if (height===0) return this.first;
    if (this.hot.has(height)) return this.hot.get(height);
    for (const db of this.readers) {
      const block=db.block(height);
      if (!block) continue;
      return this.#verified(block);
    }
    throw Error('Missing archived block at height '+height);
  }
  *iterate(from=0,through=this.tip.height) {
    check(Number.isSafeInteger(from) && Number.isSafeInteger(through) && from>=0 &&
      through<=this.tip.height && from<=through+1,'Invalid block range');
    for (let i=from;i<=through;i++) yield structuredClone(this.get(i)!);
  }
}
