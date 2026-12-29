import type { DevState } from '../records.mjs';
import type { Block, Proposal, Committee, Transition } from './protocol.mjs';
interface AnchorState {height:number; timestamp:number}
type StoredProposal = Omit<Proposal,'txs'> & {txs:Proposal['txs']|typeof LIST};

import {DatabaseSync} from 'node:sqlite';
import {check,committee,execute,genesisBlock,stateRoot,verifyBlockBody,verifyCertificate} from './protocol.mjs';
import {packBlock,packCandidate,unpackBlock,unpackCandidate} from './candidate11.mjs';

// A v1 transaction list is addressed by the verified block hash. Older
// journals embed the complete array and remain readable without a rewrite.
// Older software cannot execute the string marker as a transaction array.
const LIST='oth:journal/transactions/1';
// OCB1 contains the whole signed block. OCJ1 is strictly journal-local.
// It contains the certificate and an empty txs field, and references the
// immutable OCP1 list persisted with the vote lock. No signature is omitted.
function encodeCommit(block:Block,reserved:boolean,compact:boolean) {
  if (!compact) return JSON.stringify(reserved ? {...block,txs:LIST} : block);
  if (!reserved) return packBlock(block);
  const data=packBlock({...block,txs:[]});
  data.write('OCJ1',0);
  return data;
}

// SQLite also permits numbers and binary blobs in tables created by older
// releases. Reject those before JSON parsing can coerce them to text.
export function journalJSON(value:unknown) {
  if (typeof value !== 'string') throw Error('Expected a text journal entry');
  return JSON.parse(value);
}

// The coordinator and each validator have separate journals.
// A pending record is durable before any vote is signed. Only certification
// and commit can advance the height and remove that record.
export class Journal {
  declare compact: boolean;
  declare db: DatabaseSync;

  constructor(path:string,{compact=false,readOnly=false,prunable=false}={}) {
    this.compact=compact;
    this.db = new DatabaseSync(path,{readOnly});
    try {
      if (readOnly) {
        this.db.exec('PRAGMA busy_timeout=2500; PRAGMA query_only=ON;');
        return;
      }
      // Only brand-new opt-in journals change their page layout. Legacy
      // journals reuse freed pages without a disruptive full-file VACUUM.
      if (prunable && !this.db.prepare('SELECT 1 FROM sqlite_schema LIMIT 1').get()) {
        this.db.exec('PRAGMA auto_vacuum=INCREMENTAL');
      }
      this.db.exec(`
        PRAGMA busy_timeout = 2500;
        PRAGMA journal_mode = WAL;
        PRAGMA synchronous = FULL;
        PRAGMA wal_autocheckpoint = 4096;
        CREATE TABLE IF NOT EXISTS membership(id INTEGER PRIMARY KEY CHECK(id=1),hash TEXT NOT NULL,keys TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS commits(height INTEGER PRIMARY KEY,body TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS transaction_lists(hash TEXT PRIMARY KEY NOT NULL,txs TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS checkpoint(
          id INTEGER PRIMARY KEY CHECK(id=1),genesis TEXT NOT NULL,
          height INTEGER NOT NULL CHECK(height>0),hash TEXT NOT NULL,state TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS pruned_hashes(height INTEGER PRIMARY KEY,hash BLOB NOT NULL);
        CREATE TABLE IF NOT EXISTS pending(id INTEGER PRIMARY KEY CHECK(id=1),body TEXT NOT NULL);`);
    } catch(e) { this.close(); throw e; }
  }
  memberKeys() {
    const meta = this.db.prepare('SELECT keys FROM membership WHERE id=1').get();
    return meta ? journalJSON(meta.keys) : null;
  }
  pendingInfo() {
    return this.db.prepare('SELECT json_extract(body,\'$.hash\') AS hash, json_extract(body,\'$.height\') AS height FROM pending WHERE id=1').get() as Pick<Proposal,"height"|"hash">|undefined || null;
  }
  pending() {
    const row = this.db.prepare('SELECT body FROM pending WHERE id=1').get();
    return row ? this.#inflate(journalJSON(row.body)) : null;
  }
  #inflate(block:StoredProposal):Proposal {
    if (block.txs === LIST) {
      const list=this.db.prepare('SELECT txs FROM transaction_lists WHERE hash=?').get(block.hash);
      check(list,'Missing reserved transaction list');
      if (list.txs instanceof Uint8Array) {
        const candidate=unpackCandidate(Buffer.from(list.txs));
        check(candidate.prevHash===block.prevHash && candidate.timestamp===block.timestamp,
          'Mismatched reserved candidate');
        block.txs=candidate.txs;
      } else block.txs=journalJSON(list.txs);
      check(Array.isArray(block.txs),'Malformed reserved transaction list');
    }
    return block as Proposal;
  }
  #read(row:Record<string,import("node:sqlite").SQLOutputValue>):Block {
    let block:StoredProposal;
    if (row.body instanceof Uint8Array) {
      const data=Buffer.from(row.body);
      const reserved=data.toString('latin1',0,4)==='OCJ1';
      if (reserved) data.write('OCB1',0);
      block=unpackBlock(data);
      if (reserved) {
        check(block.txs.length===0,'Unexpected inline transaction list');
        block.txs=LIST;
      }
    } else block=journalJSON(row.body);
    check(row.height === block.height, 'Commit height mismatch');
    return this.#inflate(block) as Block;
  }
  block(height:number) {
    check(Number.isSafeInteger(height) && height>0,'Invalid commit height');
    const row=this.db.prepare('SELECT height,body FROM commits WHERE height=?').get(height);
    return row && this.#read(row);
  }
  prunedHash(height:number) {
    const hash=this.db.prepare('SELECT hash FROM pruned_hashes WHERE height=?').get(height)?.hash;
    if (!(hash instanceof Uint8Array) || hash.length!==32) throw Error('Missing pruned block hash');
    return Buffer.from(hash).toString('hex');
  }
  *commits() {
    for (const row of this.db.prepare('SELECT height,body FROM commits ORDER BY height').iterate()) {
      yield this.#read(row);
    }
  }
  replay(genesis:DevState, publicKeys:readonly string[], applyBlock:Transition<DevState>, {hotBlocks=Infinity,allowCheckpoint=false}={}) {
    check(hotBlocks===Infinity || (Number.isSafeInteger(hotBlocks) && hotBlocks>=1),'Invalid hot block limit');
    const keys = committee(publicKeys);
    const first = genesisBlock(genesis,publicKeys);
    const saved=this.db.prepare('SELECT * FROM checkpoint WHERE id=1').get();
    const lastPruned=this.db.prepare('SELECT max(height) AS height FROM pruned_hashes').get()!.height as number??0;
    check(!saved || allowCheckpoint,'A pruned journal requires verified archive recovery');
    check(lastPruned===(saved?Number(saved.height)-1:0),'Missing checkpoint or pruned block hash');
    const meta = this.db.prepare('SELECT hash FROM membership WHERE id=1').get();
    if (!meta) {
      check(!saved && !this.pending() && !this.db.prepare('SELECT 1 FROM commits LIMIT 1').get() &&
        !this.db.prepare('SELECT 1 FROM transaction_lists LIMIT 1').get(), 'Missing enrollment for existing journal');
      this.db.prepare('INSERT INTO membership VALUES(1,?,?)').run(first.hash, JSON.stringify(publicKeys));
    } else {
      check(meta.hash === first.hash && JSON.stringify(this.memberKeys()) === JSON.stringify(publicKeys), 'Genesis or validator membership mismatch');
    }
    let state = structuredClone(genesis);
    const blocks = [first];
    let restored=false,replayedBlocks=0;
    for (const block of this.commits()) {
      verifyCertificate(keys, block);
      if (saved && !restored) {
        check(saved.genesis===first.hash && saved.height===block.height && saved.hash===block.hash,
          'Journal checkpoint mismatch');
        check(block.prevHash===(lastPruned?this.prunedHash(lastPruned):first.hash),'Disconnected checkpoint');
        state=journalJSON(saved.state);
        verifyAnchor(block,state);
        restored=true;
      } else {
        state = execute(blocks.at(-1)!, state, block, applyBlock);
        replayedBlocks++;
      }
      blocks.push(block);
      if (blocks.length>hotBlocks+1) blocks.splice(1,1);
    }
    check(!saved || restored,'Missing checkpoint block');
    const pending = this.pending();
    if (pending) execute(blocks.at(-1)!,state,pending,applyBlock);
    return {blocks,state,keys,replayedBlocks,checkpointHeight:Number(saved?.height??0)};
  }
  reserve(proposal:Proposal) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const row = this.pendingInfo();
      if (row) {
        check(row.hash === proposal.hash && row.height === proposal.height, 'A different proposal is already locked at height ' + proposal.height);
      } else {
        check(Array.isArray(proposal.txs),'Expected a transaction array');
        const encoded=JSON.stringify(proposal.txs);
        let record:StoredProposal=proposal;
        if (encoded.length >= 128*1024) {
          // Persist the lock and the complete signed list together before
          // voting. Certification reuses this immutable list in-place.
          const list=this.compact ? packCandidate({
            txs:proposal.txs,prevHash:proposal.prevHash,timestamp:proposal.timestamp
          }) : encoded;
          this.db.prepare('INSERT INTO transaction_lists VALUES(?,?)').run(proposal.hash,list);
          record={...proposal,txs:LIST};
        }
        this.db.prepare('INSERT INTO pending VALUES(1,?)').run(JSON.stringify(record));
      }
      this.db.exec('COMMIT');
    } catch(e) {
      this.db.exec('ROLLBACK');
      throw e;
    }
  }
  commit(block:Block) {
    this.#commit(block,false);
  }
  supersede(block:Block,id:number,keys:Committee) {
    verifyCertificate(keys,block);
    check(keys[id-1] && !block.votes.some(v=>v.id===id),'Conflicting local signature in certificate');
    this.#commit(block,true);
  }
  #commit(block:Block,supersededByOthers:boolean) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const row = this.db.prepare('SELECT body FROM pending WHERE id=1').get();
      const lock = row && journalJSON(row.body);
      if (supersededByOthers) {
        check(lock && lock.hash!==block.hash && lock.height===block.height,'Pending proposal changed');
        this.db.exec('CREATE TABLE IF NOT EXISTS superseded(height INTEGER PRIMARY KEY,body TEXT NOT NULL)');
        this.db.prepare('INSERT INTO superseded VALUES(?,?)').run(lock.height,JSON.stringify(this.#inflate(lock)));
        this.db.prepare('DELETE FROM transaction_lists WHERE hash=?').run(lock.hash);
      } else {
        check(!lock || (lock.hash === block.hash && lock.height === block.height), 'Certificate conflicts with a locked proposal');
      }
      const reserved=!supersededByOthers && lock?.txs === LIST;
      if (reserved) {
        check(this.db.prepare('SELECT 1 FROM transaction_lists WHERE hash=?').get(block.hash),
          'Missing reserved transaction list');
      }
      this.db.prepare('INSERT INTO commits VALUES(?,?)').run(block.height,encodeCommit(block,reserved,this.compact));
      this.db.exec('DELETE FROM pending; COMMIT');
    } catch(e) {
      this.db.exec('ROLLBACK');
      throw e;
    }
  }
  // Invoked only after the supervisor has compared the independently
  // replayed archive tips. Keep the complete signed anchor in commits.
  // A crash leaves either the prior checkpoint plus tail or the new pair.
  prune({height,hash}:Pick<Block,"height"|"hash">,state:AnchorState,keys:Committee) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      check(!this.pendingInfo(),'Cannot prune with a pending vote');
      const block=this.block(height);
      check(block?.hash===hash && this.db.prepare('SELECT max(height) AS tip FROM commits').get()!.tip===height,
        'Prune target must be the committed tip');
      verifyCertificate(keys,block);
      verifyAnchor(block,state);
      const {hash:genesis}=this.db.prepare('SELECT hash FROM membership WHERE id=1').get()!;
      // Retain only the hashes needed to detect a divergent lagging peer.
      // Validate this contiguous suffix before discarding the signed bodies.
      const previous=this.db.prepare('SELECT max(height) AS h FROM pruned_hashes').get()!.h as number|null;
      let parent=previous?this.prunedHash(previous):genesis,expected=Number(previous??0)+1;
      const remember=this.db.prepare('INSERT INTO pruned_hashes VALUES(?,?)');
      for (const older of this.commits()) {
        check(older.height===expected && older.prevHash===parent,'Disconnected pruning range');
        if (older.height===height) break;
        verifyBlockBody(older);
        remember.run(older.height,Buffer.from(older.hash,'hex'));
        expected++;
        parent=older.hash;
      }
      this.db.prepare('INSERT OR REPLACE INTO checkpoint VALUES(1,?,?,?,?)').run(genesis,height,hash,JSON.stringify(state));
      this.db.prepare('DELETE FROM commits WHERE height<?').run(height);
      this.db.prepare('DELETE FROM transaction_lists WHERE hash<>?').run(hash);
      this.db.exec('PRAGMA incremental_vacuum; COMMIT');
    } catch(e) {
      this.db.exec('ROLLBACK');
      throw e;
    }
  }
  close() {this.db.close();}
}

function verifyAnchor(block:Block,state:AnchorState) {
  verifyBlockBody(block);
  check(Object.keys(block).length===7 && state.height===block.height && state.timestamp===block.timestamp &&
    stateRoot(state)===block.stateRoot,'Invalid checkpoint state commitment');
}
