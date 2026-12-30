import type { DevState, Transaction } from '../records.mjs';
import type { Block, Candidate, Committee, EnvelopeKey, Parent, Proposal, SigningKey, Transition, Vote } from './protocol.mjs';
// Each process owns a ledger and signing key. Proposal bodies, votes and
// catch-up records travel directly between these processes over authenticated
// TLS. The supervisor exposes no vote, lock, import or commit IPC operation.
import { generateKeyPairSync, createPrivateKey, createPublicKey } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { nativeValidator } from './native.mjs';
import { protect, unprotect } from '../services/vault.mjs';
import { generateBundle, envelopeSigner, HYBRID, FAST, isHybrid } from '../ledger/envelope.mjs';
import { validatorSignature } from './protocol.mjs';
import { keyVersion, addressFromPublicKey, signingBytes, makeTx } from '../ledger/signatures.mjs';
import { Journal } from './journal.mjs';
import { historyOptions } from './history.mjs';
import { packCandidate } from './candidate11.mjs';
import {
  buildChecked,
  check,
  committee,
  execute,
  committeeIds,
  quorumFor,
  verifyBlockBody,
  verifyCertificate,
  voteBytes,
} from './protocol.mjs';
import { listenMesh } from '../transport/mesh.mjs';
import { applyBlock, applyBlockAsync } from '../ledger/index.mjs';
import { leaderOrder, participationAction, EPOCH_LENGTH } from '../ledger/economy.mjs';

type MeshOptions = Parameters<typeof listenMesh>[0];
type Mesh = Awaited<ReturnType<typeof listenMesh>>;
type Status = ReturnType<typeof status>;
type Head = ReturnType<typeof head>;
type Certificate = Pick<Block,'votes'|'hash'|'height'>;
type Stage = {next:DevState;body:Proposal;parent:string};
type Prepared = {state:DevState;block:Proposal};
type Initialize = Pick<MeshOptions,'secrets'|'port'|'qkd'> & {
  genesis:DevState;publicKeys:string[];history?:Parameters<typeof historyOptions>[0];prunable?:boolean
};
interface Enrollment {
  dir:string;index:number;enroll:boolean;box?:string;hybridValidators?:number|boolean;
  validatorCount?:number;prunable?:boolean;
}
interface PeerReplies {
  head:Head;read:Block;locked:Proposal|null;submit:Head;prepare:string;
  seal:Vote;vote:Vote;certificate:Head;commit:Head;
}
export interface SupervisorReplies {
  identify:string;init:Status;allow:Status;dial:Status;status:Status;sync:Status;
  checkpoint:Status;block:Block;proof:Pick<Certificate,'hash'|'votes'>;submit:Head;resume:Head;
}
type StandaloneConfig = Initialize & Pick<MeshOptions,'privatePlan'|'id'> & {
  journal?:Journal;dir:string;publicKey:string;privateKey:EnvelopeKey;validatorSuite:number
};
type PeerChannel = Omit<Mesh,'request'> & {
  request<K extends keyof PeerReplies>(peer:number,method:K,data?:unknown,packed?:Buffer|null):Promise<PeerReplies[K]>
};
let id:number, privateKey:SigningKey, publicKey:string, db:Journal, blocks:Block[], state:DevState, keys:Committee;
let transport:PeerChannel, executor:ReturnType<typeof import('../ledger/parallel.mjs').openTransferExecutor>|undefined, staged:Stage|null;
let supervisedDir:string|undefined;
let threshold:number, checkpointHeight=0, replayedBlocks=0, settings=historyOptions(), allowCheckpoint=false;
let shuttingDown = false,
  proposing = false,
  voting = false;
let draft:(Prepared & {peer:number})|null;
let native:Awaited<ReturnType<typeof nativeValidator>>|undefined, committing=false;
const traffic = {
  drafts: 0,
  compactDrafts: 0,
  compactBytes: 0,
  certificates: 0,
  forwarded: 0,
  proposals: 0,
  votes: 0,
  commits: 0,
  pulled: 0,
  parallel: 0,
  nativeChecks: 0,
  nativeReplayed: 0,
};
const tip = () => blocks.at(-1)!;
const SKEW_MS = 30_000;
function elect():number|null {
  const eligible = new Set([id, ...transport.links()]);
  if (eligible.size < threshold) return null;
  return leaderOrder(state).find((peer) => eligible.has(peer)) ?? null;
}
const head = () => ({
  height: tip().height, hash: tip().hash, pending: db.pendingInfo()?.hash ?? null,
  retainedFrom: checkpointHeight || 1
});
const status = () => ({
  ...head(),
  links: transport.links(),
  port: transport.port,
  nextLeader: elect(),
  lastLeader: tip().votes[0]?.id ?? null,
  storage: {cachedBlocks:blocks.length-1,checkpointHeight,retainedFrom:checkpointHeight||1,replayedBlocks},
  traffic,
});
function notify():void {
  if (transport && !shuttingDown && process.connected) process.send!({ event: status() }, onSend);
}
function identify({ dir, index, enroll, box, hybridValidators,validatorCount=4,prunable=false }:Enrollment) {
  check(!id && committeeIds(validatorCount).includes(index), 'Invalid validator index');
  id = index;
  supervisedDir = dir;
  const role = 'validator-' + id,
    path = join(dir, role + (box ? '.oth' : '.pk8'));
  const wrappingKey = box ? Buffer.from(box, 'base64') : null;
  try {
    if (hybridValidators) {
      const suite = hybridValidators===true ? HYBRID : hybridValidators;
      check(isHybrid(suite), 'Unknown validator suite');
      check(wrappingKey, 'Hybrid validators require encrypted key storage');
      if (enroll && !existsSync(path)) {
        const raw = Buffer.from(JSON.stringify(generateBundle(suite)));
        try {
          writeFileSync(path, protect(wrappingKey, role, raw), { flag: 'wx', mode: 0o600 });
        } finally {
          raw.fill(0);
        }
      }
      const raw = unprotect(wrappingKey, role, readFileSync(path, 'utf8'));
      try {
        const bundle = JSON.parse(raw.toString());
        check(bundle.algorithm === suite, 'Expected hybrid validator identity');
        publicKey = bundle.publicKey;
        privateKey = envelopeSigner(suite, publicKey, bundle.privateKey);
      } finally {
        raw.fill(0);
      }
    } else {
      if (enroll && !existsSync(path)) {
        const pair = generateKeyPairSync('ml-dsa-65');
        const raw = pair.privateKey.export({ type: 'pkcs8', format: 'der' });
        try {
          writeFileSync(path, box ? protect(wrappingKey!, role, raw) : raw, { flag: 'wx', mode: 0o600 });
        } finally {
          raw.fill(0);
        }
      }
      const raw = box ? unprotect(wrappingKey!, role, readFileSync(path, 'utf8')) : readFileSync(path);
      try {
        privateKey = createPrivateKey({ key: raw, type: 'pkcs8', format: 'der' });
      } finally {
        raw.fill(0);
      }
      check(privateKey.asymmetricKeyType === 'ml-dsa-65', 'Invalid validator key');
      publicKey = createPublicKey(privateKey).export({ type: 'spki', format: 'der' }).toString('base64');
    }
  } finally {
    wrappingKey?.fill(0);
  }
  const file = join(dir, 'validator-' + id + '.sqlite');
  check(enroll || existsSync(file), 'Enrolled validator journal is missing');
  db = new Journal(file,{compact:true,prunable});
  return publicKey;
}
async function init({ genesis, publicKeys, secrets, port = 0, qkd, history=undefined, prunable=false }:Initialize, privatePlan?:MeshOptions["privatePlan"]) {
  check(!transport && publicKeys[id - 1] === publicKey, 'Validator enrollment mismatch');
  threshold=quorumFor(publicKeys.length);
  settings=historyOptions(history);
  allowCheckpoint=prunable;
  const replay=db.replay(genesis,publicKeys,applyBlock,{hotBlocks:settings.hotBlocks,allowCheckpoint});
  ({blocks,state,keys}=replay);
  checkpointHeight=replay.checkpointHeight??0;
  replayedBlocks=replay.replayedBlocks??tip().height;
  check(blocks.length<=settings.hotBlocks+1,'Journal exceeded the hot block limit');
  let verifierLost = false;
  if (process.env.OTH_RUST_VALIDATOR !== undefined) {
    check(process.env.OTH_RUST_VALIDATOR==='1','Rust validators require OTH_RUST_VALIDATOR=1');
    // The native replica starts at genesis and checks every certificate
    // and transition. It never imports a checkpoint as trusted state.
    const archives:Journal[]=[];
    try {
      if (checkpointHeight>1) {
        const count=publicKeys.length-threshold+1;
        check(supervisedDir && allowCheckpoint && id>count,'Missing supervised archive enrollment');
        for(let seat=1;seat<=count;seat++) {
          archives.push(new Journal(join(supervisedDir,'validator-'+seat+'.sqlite'),{readOnly:true}));
        }
      }
      function fromGenesis(height:number):Block {
        if(height>=checkpointHeight)return readBlock(height);
        const pinned=db.prunedHash(height);
        let result:Block|undefined;
        for(const archive of archives) {
          const block=archive.block(height);
          check(block && block.hash===pinned,'Missing or divergent native replay archive');
          verifyBlockBody(block);
          verifyCertificate(keys,block);
          result??=block;
        }
        check(result,'Absent native replay archive');
        return result;
      }
      native=await nativeValidator(genesis,blocks[0],fromGenesis,tip(),()=>{
        verifierLost = true;
        if (transport && !shuttingDown) void shutdown();
      });
      traffic.nativeReplayed=tip().height;
    } finally {
      for (const reader of archives) reader.close();
    }
  }
  transport = await listenMesh({
    id,
    privateKey,
    keys,
    port,
    qkd,
    privatePlan,
    genesisHash: blocks[0].hash,
    secrets,
    onRequest: handlePeer,
    onChange: notify,
  }) as PeerChannel;
  // A worker can exit while the listener is still binding. Never announce
  // readiness or join peers with a dead mandatory verifier.
  if (verifierLost) {
    await shutdown();
    throw new Error('Rust verifier stopped during validator startup');
  }
  return status();
}

// A lone voter may have locked an uncommitted proposal, gone offline and
// missed a different certificate from the remaining identities. That
// voter can adopt the certified history but never signs a second proposal.
function persist(block:Block) {
  const previous = db.pendingInfo();
  if (!previous || previous.hash === block.hash) return db.commit(block);
  db.supersede(block,id,keys);
}
async function commit(block:Proposal, proof:Vote[]|undefined = undefined) {
  check(!committing, 'Another certificate is being checked');
  verifyCertificate(keys, proof ? { hash: block.hash, votes: proof } : block);
  if (proof) block.votes = proof;

  const next =
    staged && staged.body === block && staged.parent === tip().hash
      ? staged.next
      : execute(tip(), state, block, applyBlock);
  if (native) {
    committing=true;
    try {
      await native.commit(block as Block);
      persist(block as Block);
    } catch(error) {
      // The replica may have advanced before a local storage failure. Halt
      // signing until a restart can replay the journal from genesis.
      native.close();
      throw error;
    } finally { committing=false; }
  } else persist(block as Block);
  state = next;
  blocks.push(block as Block);
  if (blocks.length>settings.hotBlocks+1) blocks.splice(1,1);
  staged = null;
  draft = null;
  notify();
  return head();
}
async function heads() {
  const peers = transport.links();
  return Promise.all(
    peers.map(async (peer) => ({
      ...(await transport.request(peer, 'head')),
      peer,
    })),
  );
}
async function pull() {
  check(!voting && !proposing, 'Peer is busy');
  const remote = await heads();
  const highest = remote.sort((a, b) => b.height - a.height ||
    (a.retainedFrom??1)-(b.retainedFrom??1) || a.peer - b.peer)[0];
  if (highest && highest.height > tip().height) {
    while (tip().height < highest.height) {
      const height=tip().height+1;
      const source=remote.find(p=>p.height>=height && (p.retainedFrom??1)<=height);
      // A minority partition might have no archive. Wait for its return
      // rather than importing another validator's state or skipping blocks.
      if (!source) {
        check(remote.length+1<threshold,'Missing archive peer for catch-up');
        return status();
      }
      const block = await transport.request(source.peer, 'read', height);
      await commit(block);
      traffic.pulled++;
    }
  }
  for (const entry of remote) {
    const expected=entry.height>0 && entry.height<checkpointHeight
      ? db.prunedHash(entry.height) : readBlock(entry.height).hash;
    check(expected===entry.hash, 'Conflicting authenticated peer history');
  }
  return status();
}
// All peers compute the block independently before taking a durable vote
// lock. The proposer must confirm the same commitment to obtain a vote.
async function preparePeer(peer:number, request:Candidate) {
  check(peer === elect() && !proposing && !voting, 'Unexpected or concurrent proposal');
  const { txs, timestamp, prevHash } = request;
  check(
    Array.isArray(txs) &&
      (txs.length >= 8 || (keys[0].tag===FAST && txs.length>0)) &&
      prevHash === tip().hash &&
      Number.isSafeInteger(timestamp) &&
      Math.abs(timestamp - Date.now()) <= SKEW_MS &&
      !db.pendingInfo(),
    'Cannot prepare this candidate',
  );
  voting = true;
  draft = null;
  try {
    let transition:(...args:Parameters<Transition<DevState>>)=>Promise<DevState> = applyBlockAsync;
    if (txs.length>=8 && keys[0].tag!==FAST && txs.every((t) => t?.action?.type === 'transfer')) {
      if (!executor) {
        const { openTransferExecutor } = await import('../ledger/parallel.mjs');
        executor = openTransferExecutor({ workers: 2 });
      }
      transition = async (...args) => {
        const run = await executor!.run(...args);
        if (run.mode === 'parallel') traffic.parallel++;
        return run.state;
      };
    }
    const result = await buildChecked(tip(), state, txs, timestamp, transition);
    check(tip().hash === prevHash && peer === elect(), 'Peer tip changed during preparation');
    draft = { ...result, peer };
    traffic.drafts++;
    return result.block.hash;
  } finally {
    voting = false;
  }
}
async function prepareBatch(txs:Transaction[], timestamp:number) {
  const prevHash = tip().hash,
    peers = transport.links();
  const proposal = { txs, timestamp, prevHash };
  // Encode the large list once per proposal, ahead of the per-peer TLS
  // records. The transport retains JSON for peers without OCP1.
  const packed = keys[0].tag===FAST && txs.length>=2 ? packCandidate(proposal) : null;
  const results = await Promise.allSettled([
    buildChecked(tip(), state, txs, timestamp, applyBlockAsync),
    ...peers.map((peer) => transport.request(peer, 'prepare', proposal, packed)),
  ]);
  const local = results.shift() as PromiseSettledResult<Prepared>;
  if (local.status === 'rejected') throw local.reason;
  const prepared = new Set<number>();
  for (const [i, r] of results.entries()) {
    if (r.status === 'rejected') {
      if (r.reason?.code === 'DISCONNECTED') continue;
      throw r.reason;
    }
    check(r.value === local.value.block.hash, 'Validator candidate commitment mismatch');
    prepared.add(peers[i]);
  }
  check(prepared.size + 1 >= threshold && tip().hash === prevHash, 'Validator tip or quorum changed');
  return certify(local.value.block, local.value.state, prepared);
}
async function vote(proposer:number, body:Proposal, verified?:DevState) {
  check(proposer === elect(), 'Unexpected proposer for this validator set');
  const now = Date.now();
  check(
    !voting && !committing &&
      !('votes' in body) &&
      Number.isSafeInteger(body.timestamp) &&
      body.timestamp <= now + SKEW_MS,
    'Invalid or concurrent live proposal',
  );
  voting = true;
  let locks;
  try {
    // An old candidate may anchor an earlier issuance date. A lone proposal
    // cannot backdate the chain, even on a long-idle installation. Allow
    // recovery of an interrupted vote only with more locks than faulty seats.
    // Replaying an existing quorum certificate never consults the clock.
    if (body.timestamp < now - SKEW_MS) {
      const peers = await heads();
      const evidence = [head(), ...peers].filter(
        (entry) =>
          entry.hash === body.prevHash &&
          entry.height === body.height - 1 &&
          entry.pending === body.hash,
      );
      const needed=threshold-Math.floor(keys.length/3);
      check(evidence.length >= needed, 'Stale proposal requires '+needed+' matching validator locks');
      locks=evidence.map(entry=>'peer' in entry ? entry.peer as number : id);
    }
    let next = verified;
    if (
      !next &&
      Array.isArray(body.txs) &&
      body.txs.length >= 8 &&
      body.txs.every((tx) => tx?.action?.type === 'transfer')
    ) {
      if (!executor) {
        const { openTransferExecutor } = await import('../ledger/parallel.mjs');
        executor = openTransferExecutor({ workers: 2 });
      }
      const run = await executor.run(state, body.txs, tip().height + 1, body.timestamp);
      if (run.mode === 'parallel') traffic.parallel++;
      next = execute(tip(), state, body, () => run.state);
    }
    next ??= execute(tip(), state, body, applyBlock);
    if (native) {
      await native.prepare(proposer,[id,...transport.links()],body,locks);
      check(!committing && proposer===elect(),'Proposer changed during Rust replay');
      traffic.nativeChecks++;
    }
    check(
      body.prevHash === tip().hash && body.height === tip().height + 1,
      'Proposal expired before vote',
    );
    db.reserve(body);
    staged = { next, body, parent: tip().hash };
    traffic.votes++;
    // The durable lock above is synchronous. Dispatch both provider calls now so
    // the leader can request the remote votes while its own signature is running.
    const bytes=voteBytes(id,body.hash);
    const signature=privateKey.signAsync ? await privateKey.signAsync(bytes) : validatorSignature(privateKey,bytes);
    return {id,signature};
  } finally {
    voting = false;
  }
}
async function certify(body:Proposal, next:DevState, prepared?:Set<number>) {
  check(id === elect(), 'Validator no longer leads the active committee');
  const roster = transport.links();
  const localVote = vote(id, body, next);
  traffic.proposals++;
  const [local, ...remote] = await Promise.allSettled([
    localVote,
    ...roster.map(async (peer) => {
      const result = prepared?.has(peer)
        ? await transport.request(peer, 'seal', body.hash)
        : await transport.request(peer, 'vote', body);
      check(result?.id === peer, 'Vote sent by an unexpected peer');
      return result;
    }),
  ]);
  if (local.status === 'rejected') throw local.reason;
  const votes = [local.value];
  for (const result of remote) {
    if (result.status === 'fulfilled') votes.push(result.value);
    else if (result.reason?.code !== 'DISCONNECTED') throw result.reason;
  }
  check(votes.length >= threshold, 'Quorum lost. Pending proposal is locked.');
  // The body stays private to this process until the certificate is attached.
  const block = Object.assign(body, { votes });
  const checkpoint = await commit(block);
  const proof = { height: block.height, hash: block.hash, votes };
  await Promise.allSettled(
    transport
      .links()
      .map((peer) =>
        votes.some((v) => v.id === peer)
          ? transport.request(peer, 'certificate', proof)
          : transport.request(peer, 'commit', block),
      ),
  );
  return checkpoint;
}
async function lead(txs:Transaction[]|null) {
  check(!proposing && elect() === id, 'Peer is not the available proposer');
  proposing = true;
  try {
    const peers = await heads();
    check(peers.length + 1 >= threshold, 'No peer quorum');
    check(
      peers.every((p) => p.hash === tip().hash && p.height === tip().height),
      'Validator tips require synchronization',
    );
    const local = db.pending();
    const locked = peers.filter((p) => p.pending);
    if (local || locked.length) {
      const existing = local ?? (await transport.request(locked[0].peer, 'locked'));
      check(
        existing && locked.every((p) => p.pending === existing.hash),
        'Conflicting pending locks require operator review',
      );
      await certify(existing, execute(tip(), state, existing, applyBlock));
      if (txs !== null)
        throw Error('Recovered pending proposal. Check transaction history before retrying.');
      return head();
    }
    if (txs === null) return head();
    const timestamp = Math.max(Date.now(), tip().timestamp + 1);
    if (txs.length >= 8 || (keys[0].tag===FAST && txs.length>0)) {
      if (process.connected) process.send!({ preparing: { parent: tip().hash, timestamp } }, onSend);
      return await prepareBatch(txs, timestamp);
    }
    const proposal = await buildChecked(tip(), state, txs, timestamp, applyBlockAsync);
    return await certify(proposal.block, proposal.state);
  } finally {
    proposing = false;
  }
}
async function route(txs:Transaction[]|null) {
  const proposer = elect();
  check(proposer, 'No quorum. At least '+threshold+' linked validators must be online.');
  if (proposer === id) return lead(txs);
  traffic.forwarded++;
  return transport.request(proposer, 'submit', txs);
}
async function handlePeer(peer:number, op:string, data:unknown, compactBytes:number) {
  switch (op) {
    case 'head':
      return head();
    case 'read':
      return readBlock(data as number);
    case 'locked':
      return db.pending();
    case 'submit':
      return lead(data as Transaction[]);
    case 'prepare':
      if (compactBytes) {
        traffic.compactDrafts++;
        traffic.compactBytes+=compactBytes;
      }
      return preparePeer(peer, data as Candidate);
    case 'seal': {
      const cached = draft;
      check(
        cached &&
          cached.peer === peer &&
          cached.block.hash === data &&
          cached.block.prevHash === tip().hash,
        'Peer did not verify the requested commitment',
      );
      draft = null;
      return vote(peer, cached.block, cached.state);
    }
    case 'vote':
      return vote(peer, data as Proposal);
    case 'certificate': {
      const certificate = data as Certificate;
      check(certificate.votes?.[0]?.id === peer, 'Unexpected certificate sender');
      check(
        staged &&
          staged.parent === tip().hash &&
          staged.body.hash === certificate.hash &&
          staged.body.height === certificate.height,
        'Certificate has no matching locally verified proposal',
      );
      const result = await commit(staged.body, certificate.votes);
      traffic.certificates++;
      traffic.commits++;
      return result;
    }
    case 'commit': {
      const block = data as Block;
      check(block.votes?.[0]?.id === peer, 'Unexpected certificate sender');
      const result = await commit(block);
      traffic.commits++;
      return result;
    }
    default:
      throw Error('Unknown peer request');
  }
}
function readBlock(height:number):Block {
  check(Number.isSafeInteger(height) && height>=0 && height<=tip().height &&
    (height===0 || height>=checkpointHeight), 'Unknown committed block');
  if (!height) return blocks[0];
  const cached=blocks[blocks.length-1-(tip().height-height)];
  if (cached?.height===height) return cached;
  const block=db.block(height);
  check(block,'Missing committed block');
  verifyBlockBody(block);
  const previous=state.pastCommittees?.find(record=>record.lastHeight>=height);
  verifyCertificate(previous?committee(previous.keys):keys,block);
  return block;
}
async function handleSupervisor(op:string, data?:unknown) {
  if (op === 'identify') return identify(data as Enrollment);
  if (op === 'init') return init(data as Initialize);
  check(transport && !shuttingDown, 'Validator not started');
  switch (op) {
    case 'allow':
      transport.allow(data as number[]);
      return status();
    case 'dial': {
      const endpoints = data as {peer:number;port:number}[];
      await Promise.all(endpoints.map(({ peer, port }) => transport.dial(peer, port)));
      return status();
    }
    case 'status':
      return status();
    case 'sync':
      return pull();
    case 'checkpoint': {
      const checkpoint = data as Pick<Parent,'hash'|'height'>;
      check(allowCheckpoint && settings.pruneEvery>0 && !voting && !proposing &&
        checkpoint.height===tip().height && checkpoint.hash===tip().hash &&
        checkpoint.height-checkpointHeight>=settings.pruneEvery,'Invalid checkpoint target');
      db.prune(checkpoint,state,keys);
      checkpointHeight=checkpoint.height;
      blocks=[blocks[0],tip()];
      return status();
    }
    case 'block':
      return readBlock(data as number);
    case 'proof': {
      const { hash, votes } = readBlock(data as number);
      return { hash, votes };
    }
    case 'submit':
      check(Array.isArray(data), 'Expected transaction list');
      return route(data);
    case 'resume':
      return route(null);
    default:
      throw Error('Unknown supervisor operation');
  }
}
async function shutdown() {
  if (shuttingDown) return;
  shuttingDown = true;
  native?.close();
  await transport?.close();
  db?.close();
  await executor?.close();
  process.exit(0);
}
function onSend(error:Error|null) {
  if (error) shutdown();
}
export async function openStandalone({
  id: serverId,
  journal,
  privateKey: signer,
  publicKey: enrolledKey,
  validatorSuite,
  dir,
  genesis,
  publicKeys,
  secrets,
  port,
  qkd,
  privatePlan,
}:StandaloneConfig) {
  check(
    !id && committeeIds(publicKeys.length).includes(serverId) && validatorSuite===FAST && typeof signer?.sign==='function' &&
    keyVersion(enrolledKey)===FAST && publicKeys[serverId-1]===enrolledKey,
    'Invalid server or validator key',
  );
  id = serverId;
  privateKey = signer;
  publicKey = enrolledKey;
  db = journal ?? new Journal(join(dir, 'validator-' + id + '.sqlite'),{compact:true});
  const history=historyOptions({hotBlocks:Number(process.env.OTH_HOT_BLOCKS??8)});
  await init({ genesis, publicKeys, secrets, port, qkd, history }, privatePlan);
  // Only the local operator can opt in. Neither IPC nor a remote peer can
  // select an action, recipient or message for the signing handle.
  const from = addressFromPublicKey(publicKey);
  function participation() {
    const {epoch, participation:p} = state.economy;
    return {epoch, start:p?.start ?? null, members:p?.members.slice() ?? []};
  }
  async function participate() {
    if (shuttingDown || proposing || voting || db.pendingInfo() ||
        (state.height + 1) % EPOCH_LENGTH === 0 || state.economy.participation?.members.includes(id)) return;
    const account = state.accounts[from];
    check(!account?.pendingBatch && (account?.controller ?? from) === from &&
      !(account?.shield?.incident?.endsAt! > state.timestamp), 'Validator account unavailable');
    const action = participationAction(state, id);
    const nonce = (account?.nonce ?? 0) + 1;
    const bytes = signingBytes(from, nonce, action, publicKey);
    const signature = privateKey.signAsync ? await privateKey.signAsync(bytes) : signer.sign(bytes);
    if (!shuttingDown) await route([makeTx(from, nonce, action, publicKey, signature)]);
  }
  return { call: handleSupervisor as <K extends keyof SupervisorReplies>(op:K,data?:unknown)=>Promise<SupervisorReplies[K]>, close: shutdown, participate, participation };
}
if (process.send) {
  let control = Promise.resolve();
  process.on('message', message => {
    if (!message || typeof message !== 'object' || Array.isArray(message)) return;
    if (!('seq' in message) || !('op' in message)) return;
    const {seq,op} = message;
    const data = 'data' in message ? message.data : undefined;
    if (typeof seq !== 'number' || !Number.isSafeInteger(seq) || typeof op !== 'string') return;
    control = control.then(async () => {
      try {
        const result = await handleSupervisor(op, data);
        if (process.connected) process.send!({ seq, result }, onSend);
      } catch (e) {
        if (process.connected)
          process.send!({ seq, error: (e instanceof Error && e.message) || 'Validator operation failed' }, onSend);
      }
    });
  });
  process.on('disconnect', shutdown);
}
