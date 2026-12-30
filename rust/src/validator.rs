//! Suite 04 replica. Verify a certificate and re-execute its transitions before
//! publishing a new head. The host authenticates live peers and persists vote
//! locks. This process has no signing keys and never manufactures votes.

use super::{
    Block, Client, Committee, DAY, MAX_SAFE, Result, ValidatorKey, digest, quorum_for,
    valid_address, valid_hash, validator_keys, verify_votes,
};
use crate::execution::{apply_batch, leader_order, state_root, validate_state};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{
    borrow::Cow,
    collections::BTreeSet,
    io::{self, BufRead, Read, Write},
    time::{Duration, SystemTime, UNIX_EPOCH},
};

const SKEW_MS: u64 = 30_000;
const FRAME_LIMIT: usize = 4 * 1024 * 1024;

/// A progress report contains only public commitments, counters and seat IDs.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Progress {
    pub genesis: String,
    pub network: String,
    pub tip: String,
    pub state_root: String,
    pub height: u64,
    pub votes: u64,
    pub transactions: u64,
    pub leader_order: Vec<u8>,
}

/// Live proposals carry a peer identity through the authenticated transport.
/// Historical certificates bind each voter and block hash, but do not sign
/// the vote order. Never infer the authenticated proposer from votes[0].
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Proposal {
    height: u64,
    hash: String,
    prev_hash: String,
    timestamp: u64,
    state_root: String,
    txs: Vec<Value>,
    #[serde(default, deserialize_with = "super::parse_handoff")]
    handoff: Option<crate::execution::Handoff>,
}

impl From<Proposal> for Block {
    fn from(p: Proposal) -> Self {
        Self {
            height: p.height,
            hash: p.hash,
            prev_hash: p.prev_hash,
            timestamp: p.timestamp,
            state_root: p.state_root,
            txs: p.txs,
            votes: vec![],
            handoff: p.handoff,
        }
    }
}

/// Distinct members of the enrolled committee, never a quorum computed from
/// the number of peers that happen to be reachable.
fn members(ids: &[u8], count: usize) -> Result<BTreeSet<u8>> {
    let set = ids.iter().copied().collect::<BTreeSet<_>>();
    if set.len() != ids.len() || set.iter().any(|&id| id == 0 || usize::from(id) > count) {
        return Err("Duplicate or unknown validator seat".into());
    }
    Ok(set)
}

fn check_election(
    order: &[u8],
    proposer: u8,
    eligible: &[u8],
    locks: &[u8],
    timestamp: u64,
    now: u64,
) -> Result<()> {
    let count = order.len();
    let quorum = usize::from(quorum_for(count)?);
    let live = members(eligible, count)?;
    if live.len() < quorum || order.iter().find(|id| live.contains(id)) != Some(&proposer) {
        return Err("Missing quorum or incorrect proposer for live committee".into());
    }
    let held = members(locks, count)?;
    if !held.is_subset(&live) || timestamp > now.saturating_add(SKEW_MS) {
        return Err("Unknown lock holder or future proposal".into());
    }
    if timestamp.saturating_add(SKEW_MS) < now && held.len() < quorum - count / 3 {
        return Err("Stale proposal requires matching authenticated vote locks".into());
    }
    Ok(())
}

// A single-use, fully verified body snapshot. Keeping the exact typed fields
// avoids two extra multi-megabyte JSON encodings on the hot path. Neither the
// supplied hash nor a transaction ID is sufficient to reuse execution. Votes
// are always verified separately against the current committee.
struct Prepared {
    proposal: Block,
    next: Value,
}

impl Prepared {
    // The entire certified body is borrowed from the local reservation. On
    // any mismatch, the ordinary strict parser and full checks run instead.
    // Never trust a transaction ID or hash as a substitute for these bytes.
    #[cfg(feature = "node")]
    fn matches_wire(&self, value: &Value, certified: bool) -> bool {
        let Block {
            height,
            hash,
            prev_hash,
            timestamp,
            state_root,
            txs,
            handoff,
            votes,
        } = &self.proposal;
        handoff.is_none()
            && votes.is_empty()
            && value
                .as_object()
                .is_some_and(|fields| fields.len() == 6 + usize::from(certified))
            && value.get("votes").is_some() == certified
            && value["height"].as_u64() == Some(*height)
            && value["timestamp"].as_u64() == Some(*timestamp)
            && value["hash"].as_str() == Some(hash)
            && value["prevHash"].as_str() == Some(prev_hash)
            && value["stateRoot"].as_str() == Some(state_root)
            && value["txs"].as_array() == Some(txs)
    }

    fn ordinary(block: Block, next: Value) -> Option<Self> {
        (block.handoff.is_none() && block.votes.is_empty()).then_some(Self {
            proposal: block,
            next,
        })
    }

    fn matches(&self, block: &Block) -> bool {
        // Exhaustive destructuring makes any future consensus field require
        // an explicit decision here. The comparison includes both signatures.
        let Block {
            height,
            hash,
            prev_hash,
            timestamp,
            state_root,
            txs,
            handoff,
            votes: _,
        } = block;
        let original = &self.proposal;
        handoff.is_none()
            && *height == original.height
            && *timestamp == original.timestamp
            && *hash == original.hash
            && *prev_hash == original.prev_hash
            && *state_root == original.state_root
            && *txs == original.txs
    }
}

enum CheckedBody {
    Fresh,
    ExactPrepared,
}

// The ordinary block is already a sorted sequence of five fields. Avoid
// building an extra Value with megabytes of cloned signatures. Keep the
// general canonicalizer for operator changes and preserve_order builds.
fn write_body(block: &Block, rows: &[Value], mut out: impl Write) -> Result<()> {
    let general = || {
        let mut body = block.body();
        body["txs"] = Value::Array(rows.to_vec());
        super::canonical(&body)
    };
    if block.handoff.is_some() || block.height > MAX_SAFE || block.timestamp > MAX_SAFE {
        out.write_all(&general()?)?;
        return Ok(());
    }
    for tx in rows {
        if !super::canonical_order(tx)? {
            out.write_all(&general()?)?;
            return Ok(());
        }
    }
    // Keep the canonical order explicit. All dynamic fields still pass
    // through the normal encoder, including the two string commitments.
    out.write_all(br#"{"height":"#)?;
    serde_json::to_writer(&mut out, &block.height)?;
    out.write_all(br#","prevHash":"#)?;
    serde_json::to_writer(&mut out, &block.prev_hash)?;
    out.write_all(br#","stateRoot":"#)?;
    serde_json::to_writer(&mut out, &block.state_root)?;
    out.write_all(br#","timestamp":"#)?;
    serde_json::to_writer(&mut out, &block.timestamp)?;
    out.write_all(br#","txs":"#)?;
    super::write_array(&mut out, rows)?;
    out.write_all(b"}")?;
    Ok(())
}

fn body_hash(block: &Block) -> Result<String> {
    rows_hash(block, &block.txs)
}

fn rows_hash(block: &Block, rows: &[Value]) -> Result<String> {
    use sha3::Digest;
    // digest 0.11 exposes an incremental update API. Keep the original
    // streaming JSON encoder and the exact block-domain prefix.
    struct BlockSink(sha3::Sha3_256);
    impl Write for BlockSink {
        fn write(&mut self, bytes: &[u8]) -> io::Result<usize> {
            self.0.update(bytes);
            Ok(bytes.len())
        }
        fn flush(&mut self) -> io::Result<()> {
            Ok(())
        }
    }
    // Feed the exact canonical bytes directly into RustCrypto. The public
    // commitment and all size limits stay identical, without a block-sized
    // scratch copy on each validator or historical replay.
    let mut sink = BlockSink(super::domain_hasher("BLOCK"));
    write_body(block, rows, &mut sink)?;
    Ok(data_encoding::HEXLOWER.encode(&sink.0.finalize()))
}

/// In-memory state can only be initialized at pinned genesis. Reopen by
/// replaying the certified archive, never by trusting an unverified snapshot.
pub struct Replica {
    keys: Vec<ValidatorKey>,
    state: Value,
    head: Progress,
    pub(crate) recent: Option<crate::rpc::Recent>,
    #[cfg(feature = "node")]
    pub(crate) website: Option<Box<crate::rpc::web_state::History>>,
    prepared: Option<Prepared>,
    timestamp: u64,
}

impl Replica {
    pub fn from_genesis(pin: &str, state: Value) -> Result<Self> {
        if !valid_hash(pin) || state["height"] != 0 || state["timestamp"] != 0 {
            return Err("Expected pinned genesis at height zero".into());
        }
        validate_state(&state)?;
        let encoded: Vec<String> = serde_json::from_value(state["validatorKeys"].clone())
            .map_err(|_| "Missing validator enrollment")?;
        let keys = validator_keys(&encoded)?;
        if keys.iter().any(|key| key.suite() != 4) {
            return Err("Native replica requires Suite 04 validators".into());
        }
        let root = state_root(&state)?;
        let genesis = digest(
            "GENESIS",
            &json!({
                "keys":encoded, "block":{
                    "height":0, "timestamp":0, "prevHash":"0".repeat(64), "txs":[], "stateRoot":root
                }
            }),
        )?;
        if genesis != pin {
            return Err("Trusted genesis pin mismatch".into());
        }
        let head = Progress {
            genesis: genesis.clone(),
            network: state["network"]
                .as_str()
                .ok_or("Missing genesis network")?
                .to_owned(),
            tip: genesis,
            state_root: root,
            height: 0,
            votes: 0,
            transactions: 0,
            leader_order: leader_order(&state)?,
        };
        Ok(Self {
            keys,
            state,
            head,
            recent: None,
            #[cfg(feature = "node")]
            website: None,
            prepared: None,
            timestamp: 0,
        })
    }

    /// Connect using an independently supplied pin. Even if an endpoint
    /// changes between reads, the genesis body must reproduce this pin.
    pub fn connect(client: &Client, pin: &str) -> Result<Self> {
        if !valid_hash(pin) {
            return Err("Expected a lowercase hexadecimal genesis pin".into());
        }
        let committee: Committee = client.get("committee")?;
        if committee.genesis["validatorKeys"] != json!(committee.keys) {
            return Err("Committee and genesis keys differ".into());
        }
        Self::from_genesis(pin, committee.genesis)
    }

    pub fn state(&self) -> &Value {
        &self.state
    }

    pub fn progress(&self) -> Result<Progress> {
        Ok(self.head.clone())
    }

    /// Return only the public balance and nonce projection, never the
    /// controller, policy or authority records of this account.
    pub fn account(&self, address: &str) -> Result<Value> {
        if !valid_address(address) {
            return Err("Invalid OTH address or checksum".into());
        }
        let row = &self.state["accounts"][address];
        let mut out = json!({"address":address});
        for name in ["balance", "staked", "nonce", "rewards", "mined"] {
            out[name] = json!(row[name].as_u64().unwrap_or(0));
        }
        Ok(out)
    }

    fn check_position(&self, block: &Block) -> Result<()> {
        if self.head.height.checked_add(1) != Some(block.height)
            || block.prev_hash != self.head.tip
            || block.timestamp <= self.timestamp
            || block.timestamp >= MAX_SAFE - 365 * DAY
            || block.txs.len() > 4096
            || !valid_hash(&block.state_root)
            || !valid_hash(&block.hash)
        {
            return Err("Invalid block link, height, timestamp or commitment".into());
        }
        Ok(())
    }

    // Classification alone never authorizes a fresh body. The caller must
    // verify its commitment, alone or alongside the certificate.
    fn classify_header(&self, block: &Block) -> Result<CheckedBody> {
        self.check_position(block)?;
        if block.handoff.is_none() && self.prepared.as_ref().is_some_and(|p| p.matches(block)) {
            return Ok(CheckedBody::ExactPrepared);
        }
        // A prepared body has already passed the same size rules. The exact
        // comparison includes all transaction bytes and the current parent.
        block.check_limits(4)?;
        Ok(CheckedBody::Fresh)
    }

    fn check_commitment(block: &Block) -> Result<()> {
        if block.hash != body_hash(block)? {
            return Err("Invalid block link, height, timestamp or commitment".into());
        }
        Ok(())
    }

    fn execute(&self, mut block: Block) -> Result<(Value, Block)> {
        let rows = Cow::Owned(std::mem::take(&mut block.txs));
        let (next, transactions) = apply_batch(
            &self.state,
            rows,
            block.height,
            block.timestamp,
            block.handoff.as_ref(),
        )?;
        block.txs = transactions.into_owned();
        Self::checked_successor(next, block)
    }

    // Only a bounded batch of ordinary transfers can overlap hashing with
    // verification. Both see the same immutable transactions. Application
    // waits for the commitment check, then uses each signature in order.
    fn execute_live(&self, mut block: Block) -> Result<(Value, Block)> {
        if block.handoff.is_some()
            || !(8..=64).contains(&block.txs.len())
            || block
                .txs
                .iter()
                .any(|tx| tx["action"]["type"] != "transfer")
        {
            Self::check_commitment(&block)?;
            return self.execute(block);
        }
        let rows = Cow::Owned(std::mem::take(&mut block.txs));
        let (next, transactions) = crate::execution::apply_transactions(
            &self.state,
            rows,
            block.height,
            block.timestamp,
            |txs| {
                if rows_hash(&block, txs)? != block.hash {
                    return Err("Invalid block link, height, timestamp or commitment".into());
                }
                Ok(())
            },
        )?;
        block.txs = transactions.into_owned();
        Self::checked_successor(next, block)
    }

    fn checked_successor(next: Value, block: Block) -> Result<(Value, Block)> {
        if state_root(&next)? != block.state_root {
            return Err("Native execution disagrees with proposed state root".into());
        }
        Ok((next, block))
    }

    /// Check a live proposal before its host acquires the persistent vote lock.
    /// The trusted caller must supply authenticated peer identities and only
    /// locks matching this candidate's exact parent, height and hash.
    pub fn check_proposal(
        &self,
        proposer: u8,
        eligible: &[u8],
        locks: &[u8],
        body: Value,
        now: u64,
    ) -> Result<(String, String)> {
        let (block, _) = self.inspect(proposer, eligible, locks, body, now)?;
        let (_, block) = self.execute(block)?;
        Ok((block.hash, block.state_root))
    }

    fn elected(
        &self,
        proposer: u8,
        eligible: &[u8],
        locks: &[u8],
        body: Value,
        now: u64,
    ) -> Result<Block> {
        let proposal: Proposal =
            serde_json::from_value(body).map_err(|_| "Invalid unsigned proposal fields")?;
        let block = Block::from(proposal);
        check_election(
            &self.head.leader_order,
            proposer,
            eligible,
            locks,
            block.timestamp,
            now,
        )?;
        Ok(block)
    }

    fn inspect(
        &self,
        proposer: u8,
        eligible: &[u8],
        locks: &[u8],
        body: Value,
        now: u64,
    ) -> Result<(Block, CheckedBody)> {
        let block = self.elected(proposer, eligible, locks, body, now)?;
        let checked = self.classify_header(&block)?;
        if matches!(checked, CheckedBody::Fresh) {
            Self::check_commitment(&block)?;
        }
        Ok((block, checked))
    }

    #[cfg(feature = "node")]
    pub(crate) fn prepare_ref(
        &mut self,
        proposer: u8,
        eligible: &[u8],
        locks: &[u8],
        body: &Value,
        now: u64,
    ) -> Result<(String, String)> {
        if let Some(prepared) = self.prepared.as_ref()
            && prepared.matches_wire(body, false)
        {
            let b = &prepared.proposal;
            check_election(
                &self.head.leader_order,
                proposer,
                eligible,
                locks,
                b.timestamp,
                now,
            )?;
            self.check_position(b)?;
            return Ok((b.hash.clone(), b.state_root.clone()));
        }
        self.prepare_proposal(proposer, eligible, locks, body.clone(), now)
    }

    // Validate election and time on every attempt, even for a repeated
    // proposal. Only identical fields reuse the digest and execution result.
    // Reservation, signer authorization and certificate checks still run.
    pub(crate) fn prepare_proposal(
        &mut self,
        proposer: u8,
        eligible: &[u8],
        locks: &[u8],
        body: Value,
        now: u64,
    ) -> Result<(String, String)> {
        let block = self.elected(proposer, eligible, locks, body, now)?;
        let result = (block.hash.clone(), block.state_root.clone());
        self.check_position(&block)?;
        if block.handoff.is_none() && self.prepared.as_ref().is_some_and(|p| p.matches(&block)) {
            return Ok(result);
        }
        block.check_limits(4)?;
        let (next, block) = self.execute_live(block)?;
        self.prepared = Prepared::ordinary(block, next);
        Ok(result)
    }

    /// Produce a local proposal under the journal lock. The same private
    /// successor can be reused at reservation and finality. Only ordinary
    /// transaction blocks are staged. Roster changes always execute afresh.
    #[cfg(feature = "node")]
    pub(crate) fn propose(
        &mut self,
        head: &Progress,
        txs: &[Value],
        handoff: Option<&Value>,
        now: u64,
    ) -> Result<Value> {
        if self.head.tip != head.tip || self.head.height != head.height {
            return Err("Proposal parent changed".into());
        }
        let height = head.height.checked_add(1).ok_or("Height overflow")?;
        let timestamp = now.max(self.timestamp.saturating_add(1));
        let transition = handoff.cloned().map(serde_json::from_value).transpose()?;
        let (next, transactions) = apply_batch(
            &self.state,
            Cow::Borrowed(txs),
            height,
            timestamp,
            transition.as_ref(),
        )?;
        let mut block = Block {
            height,
            timestamp,
            txs: transactions.into_owned(),
            prev_hash: head.tip.clone(),
            hash: String::new(),
            state_root: state_root(&next)?,
            votes: vec![],
            handoff: transition,
        };
        let mut body = block.body();
        // A handoff must retain the precise representation approved by the
        // operator. Deserialization may otherwise omit a default-valued field.
        if let Some(change) = handoff {
            body["handoff"] = change.clone();
        }
        block.hash = if handoff.is_none() {
            body_hash(&block)?
        } else {
            let canonical = super::canonical(&body)?;
            if canonical != super::canonical(&block.body())? {
                return Err("Invalid operator handoff commitment".into());
            }
            super::digest_canonical("BLOCK", &canonical)
        };
        body["hash"] = json!(block.hash);
        self.check_position(&block)?;
        block.check_limits(4)?;
        self.prepared = Prepared::ordinary(block, next);
        Ok(body)
    }

    /// Commit a certified successor. No local clock or live peer availability
    /// enters replay. A rejected block leaves all published state unchanged.
    pub fn commit(&mut self, block: Value) -> Result<Progress> {
        let block: Block =
            serde_json::from_value(block).map_err(|_| "Malformed certified block")?;
        self.commit_block(block)
    }

    fn commit_block(&mut self, block: Block) -> Result<Progress> {
        self.commit_inner(block, || Ok(()))
    }

    /// The journal writer runs after certificate and state verification, before
    /// the new head becomes visible. Any write failure leaves this replica unchanged.
    #[cfg(feature = "node")]
    pub(crate) fn commit_durable(
        &mut self,
        value: &Value,
        persist: impl FnOnce() -> Result<()>,
    ) -> Result<Progress> {
        // Keep multi-megabyte transaction strings in their existing allocation.
        // The stored body was fully executed before the vote. The certified
        // wire image must match every field, except for the new vote list.
        if let Some(p) = self.prepared.as_ref()
            && p.matches_wire(value, true)
        {
            self.check_position(&p.proposal)?;
            let votes = Vec::<super::Vote>::deserialize(&value["votes"])?;
            // Recheck the exact prepared state on the calling thread while
            // workers verify the certificate. Keep both results private and
            // preserve ballot errors ahead of successor errors. Only the
            // journal callback below can make this block durable.
            let mut order = None;
            super::verify_ballots_during(&p.proposal.hash, &votes, &self.keys, || {
                order = Some(Self::prepared_order(&p.next, &p.proposal));
                Ok(())
            })?;
            let Prepared { mut proposal, next } =
                self.prepared.take().ok_or("Missing prepared state")?;
            proposal.votes = votes;
            let order = order.ok_or("Missing prepared order")??;
            return self.finish_commit(proposal, next, order, persist);
        }
        self.commit_inner(serde_json::from_value(value.clone())?, persist)
    }

    fn commit_inner(
        &mut self,
        block: Block,
        persist: impl FnOnce() -> Result<()>,
    ) -> Result<Progress> {
        let checked = self.classify_header(&block)?;
        match checked {
            CheckedBody::ExactPrepared => verify_votes(&block, &self.keys)?,
            CheckedBody::Fresh => {
                super::verify_ballots_during(&block.hash, &block.votes, &self.keys, || {
                    Self::check_commitment(&block)
                })?
            }
        }
        let prepared = self.prepared.take();
        let (next, block) = match checked {
            CheckedBody::ExactPrepared => (prepared.ok_or("Missing prepared state")?.next, block),
            CheckedBody::Fresh => self.execute(block)?,
        };
        let order = match checked {
            CheckedBody::ExactPrepared => Self::prepared_order(&next, &block)?,
            CheckedBody::Fresh => leader_order(&next)?,
        };
        self.finish_commit(block, next, order, persist)
    }

    fn prepared_order(next: &Value, block: &Block) -> Result<Vec<u8>> {
        if state_root(next)? != block.state_root {
            return Err("Prepared state commitment mismatch".into());
        }
        leader_order(next)
    }

    fn finish_commit(
        &mut self,
        block: Block,
        next: Value,
        order: Vec<u8>,
        persist: impl FnOnce() -> Result<()>,
    ) -> Result<Progress> {
        let head = Progress {
            height: block.height,
            tip: block.hash,
            state_root: block.state_root,
            votes: self
                .head
                .votes
                .checked_add(block.votes.len() as u64)
                .ok_or("Vote count overflow")?,
            transactions: self
                .head
                .transactions
                .checked_add(block.txs.len() as u64)
                .ok_or("Transaction count overflow")?,
            leader_order: order,
            ..self.head.clone()
        };
        let successor = block
            .handoff
            .as_ref()
            .map(|h| validator_keys(&h.keys))
            .transpose()?;
        persist()?;
        if let Some(keys) = successor {
            self.keys = keys;
        }
        // Reader indexing is opt-in and only observes a certified, executed,
        // durably accepted block. No lookup data participates in consensus.
        if let Some(recent) = &mut self.recent {
            recent.record(&head, block.timestamp, block.votes.len(), &block.txs);
        }
        #[cfg(feature = "node")]
        if let Some(history) = &mut self.website {
            history.record(
                &head,
                &block.prev_hash,
                block.timestamp,
                &block.txs,
                block
                    .votes
                    .iter()
                    .map(|vote| (vote.id, vote.signature.as_str())),
                block.handoff.as_ref(),
            );
        }
        self.timestamp = block.timestamp;
        self.state = next;
        self.head = head;
        self.progress()
    }

    /// Incrementally fetch a fixed target height. A server cannot rewind the
    /// current head, substitute a different branch or skip a pruned gap.
    pub fn sync(&mut self, client: &Client) -> Result<Progress> {
        let target = client.status_pinned(&self.head.genesis)?;
        if target.network != self.head.network
            || target.validator_suite != Some(4)
            || target.seats() != self.keys.len()
            || target.height < self.head.height
            || (target.height == self.head.height && target.tip != self.head.tip)
        {
            return Err("Replica source changed network, suite or certified history".into());
        }
        while self.head.height < target.height {
            let height = self.head.height + 1;
            let block: Block = client.get(&format!("block/{height}"))?;
            if height == target.height && block.hash != target.tip {
                return Err("Final block does not match advertised tip".into());
            }
            self.commit_block(block)
                .map_err(|e| format!("Native validation stopped at block {height}: {e}"))?;
        }
        if self.state["issued"] != target.issued {
            return Err("Reported issuance differs from certified state".into());
        }
        self.progress()
    }
}

/// Check the current tip once or continue following certified successors.
pub fn run(client: &Client, pin: &str, watch: bool) -> Result<()> {
    let mut replica = Replica::connect(client, pin)?;
    let mut reported = None;
    let mut output = io::stdout().lock();
    loop {
        let progress = replica.sync(client)?;
        if reported != Some(progress.height) {
            emit(&mut output, &success(&progress)?)?;
            reported = Some(progress.height);
        }
        if !watch {
            return Ok(());
        }
        std::thread::sleep(Duration::from_secs(2));
    }
}

#[derive(Deserialize)]
#[serde(tag = "op", rename_all = "camelCase", deny_unknown_fields)]
enum Command {
    Init {
        state: Value,
    },
    Commit {
        block: Value,
    },
    Prepare {
        proposer: u8,
        eligible: Vec<u8>,
        #[serde(default)]
        locks: Vec<u8>,
        block: Value,
    },
    Status {},
    Account {
        address: String,
    },
}

fn success(progress: &Progress) -> Result<Value> {
    let mut reply = serde_json::to_value(progress)?;
    reply["ok"] = Value::Bool(true);
    Ok(reply)
}

fn request(replica: &mut Option<Replica>, pin: &str, raw: &[u8]) -> Result<Value> {
    let command: Command = serde_json::from_slice(raw).map_err(|_| "Malformed replica command")?;
    if let Command::Init { state } = command {
        if replica.is_some() {
            return Err("Replica already initialized".into());
        }
        let initialized = Replica::from_genesis(pin, state)?;
        let reply = success(&initialized.head)?;
        *replica = Some(initialized);
        return Ok(reply);
    }
    let replica = replica
        .as_mut()
        .ok_or("Initialize replica with pinned genesis first")?;
    match command {
        Command::Init { .. } => Err("Unexpected init command".into()),
        Command::Status {} => success(&replica.head),
        Command::Account { address } => {
            let mut reply = success(&replica.head)?;
            reply["account"] = replica.account(&address)?;
            Ok(reply)
        }
        Command::Commit { block } => success(&replica.commit(block)?),
        Command::Prepare {
            proposer,
            eligible,
            locks,
            block,
        } => {
            let now = SystemTime::now()
                .duration_since(UNIX_EPOCH)?
                .as_millis()
                .try_into()?;
            let (hash, root) = replica.prepare_proposal(proposer, &eligible, &locks, block, now)?;
            let mut reply = success(&replica.head)?;
            reply["candidate"] = Value::String(hash);
            reply["candidateRoot"] = Value::String(root);
            Ok(reply)
        }
    }
}

fn emit(output: &mut impl Write, reply: &Value) -> Result<()> {
    serde_json::to_writer(&mut *output, reply)?;
    output.write_all(b"\n")?;
    output.flush()?;
    Ok(())
}

fn frames(input: &mut impl BufRead, output: &mut impl Write, pin: &str) -> Result<()> {
    let mut replica = None;
    let mut raw = Vec::new();
    loop {
        raw.clear();
        let len = input
            .by_ref()
            .take((FRAME_LIMIT + 1) as u64)
            .read_until(b'\n', &mut raw)?;
        if len == 0 {
            return Ok(());
        }
        if len > FRAME_LIMIT || raw.last() != Some(&b'\n') {
            return Err("Oversized or unterminated replica frame".into());
        }
        let reply = request(&mut replica, pin, &raw)
            .unwrap_or_else(|err| json!({"ok":false, "error":err.to_string()}));
        emit(output, &reply)?;
    }
}

/// Bounded, line-oriented local IPC for a parent that owns enrollment and
/// authenticated peer transport. No network listener or secret key input.
pub fn serve(pin: &str) -> Result<()> {
    if !valid_hash(pin) {
        return Err("Invalid genesis pin".into());
    }
    frames(&mut io::stdin().lock(), &mut io::stdout().lock(), pin)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn borrowed_body_matches_the_full_canonical_encoder() -> Result<()> {
        let mut block = Block {
            hash: "a".repeat(64),
            prev_hash: "b".repeat(64),
            state_root: "c".repeat(64),
            height: 12,
            timestamp: 34,
            handoff: None,
            votes: vec![],
            txs: vec![],
        };
        for tx in [
            json!({"z":"π\n\"","nested":{"y":1,"a":[-3,4]}}),
            json!({"signature":"A".repeat(51_968),"publicKey":"X".repeat(2668),"memo":"\r\n"}),
        ] {
            block.txs.push(tx);
            let mut bytes = Vec::new();
            write_body(&block, &block.txs, &mut bytes)?;
            let original = json!({
                "height": block.height, "prevHash": block.prev_hash,
                "timestamp": block.timestamp, "stateRoot": block.state_root, "txs": block.txs
            });
            assert_eq!(original, block.body());
            assert_eq!(bytes, super::super::canonical(&block.body())?);
            assert_eq!(body_hash(&block)?, digest("BLOCK", &block.body())?);
        }
        for invalid in [json!({"a":[0.25]}), json!({"ü":1}), json!(MAX_SAFE + 1)] {
            block.txs[1] = invalid;
            assert!(body_hash(&block).is_err());
        }
        Ok(())
    }

    #[cfg(feature = "node")]
    #[test]
    fn durable_reuse_rechecks_the_exact_body_ballots_and_persistence() -> Result<()> {
        use crate::{HybridSigningKey, execution};
        use data_encoding::BASE64;
        let payer = HybridSigningKey::generate()?;
        let voters = (0..4)
            .map(|_| HybridSigningKey::generate())
            .collect::<Result<Vec<_>>>()?;
        let keys = voters
            .iter()
            .map(|k| BASE64.encode(&k.public_key()))
            .collect::<Vec<_>>();
        let state = execution::genesis(&payer.address()?, &keys)?;
        let pin = digest(
            "GENESIS",
            &json!({"keys": keys, "block": {
                "height":0,"timestamp":0,"prevHash":"0".repeat(64),"txs":[],
                "stateRoot":state_root(&state)?
            }}),
        )?;
        let mut r = Replica::from_genesis(&pin, state.clone())?;
        let parent = r.progress()?;
        let tx = payer.sign_transfer(&parent.network, 1, &voters[0].address()?, 42, "valid")?;
        let proposal = r.propose(&parent, &[tx], None, 1)?;
        let eligible = [1, 2, 3, 4];
        assert!(r.prepare_ref(2, &eligible, &[], &proposal, 1).is_err());
        assert!(r.prepare_ref(1, &eligible, &[], &proposal, 50_000).is_err());
        let (hash, _) = r.prepare_ref(1, &eligible, &[], &proposal, 1)?;
        let mut block = proposal.clone();
        let mut votes = Vec::new();
        for id in 1..=3u8 {
            let signature = voters[usize::from(id) - 1]
                .sign_envelope(&super::super::vote_message(id, &hash))?;
            votes.push(json!({"id":id,"signature":BASE64.encode(&signature)}));
        }
        block["votes"] = Value::Array(votes);
        assert!(r.prepared.as_ref().unwrap().matches_wire(&block, true));
        let reject = |r: &mut Replica, forged: &Value| {
            assert!(
                r.commit_durable(forged, || panic!("Invalid data reached durable storage"))
                    .is_err()
            );
            assert_eq!(r.progress().unwrap().height, 0);
            assert_eq!(r.state(), &state);
        };
        for extra in ["handoff", "extension"] {
            let mut changed = block.clone();
            changed[extra] = json!(null);
            reject(&mut r, &changed);
        }
        for (pointer, replacement) in [
            ("/height", json!(1.0)),
            ("/timestamp", json!(1.0)),
            ("/txs/0/action/amount", json!(42.0)),
            ("/txs/0/id", json!("0".repeat(64))),
            ("/votes/0/id", json!(2)),
            ("/votes", json!(null)),
        ] {
            let mut changed = block.clone();
            *changed.pointer_mut(pointer).unwrap() = replacement;
            reject(&mut r, &changed);
        }
        for pointer in ["/txs/0/signature", "/votes/2/signature"] {
            for offset in [1, 3310] {
                let mut changed = block.clone();
                let field = changed.pointer_mut(pointer).unwrap();
                let mut bytes = BASE64.decode(field.as_str().unwrap().as_bytes())?;
                bytes[offset] ^= 1;
                *field = json!(BASE64.encode(&bytes));
                reject(&mut r, &changed);
            }
        }
        assert!(r.prepared.as_ref().unwrap().matches_wire(&block, true));
        // Even after preparing and voting, a changed successor must stop
        // publication. The certificate error still wins when both fail.
        r.prepared.as_mut().unwrap().next["issued"] = json!(0);
        let mut duplicate = block.clone();
        duplicate["votes"][1]["id"] = json!(1);
        let invalid = r
            .commit_durable(&duplicate, || panic!("invalid certificate persisted"))
            .unwrap_err();
        assert_eq!(
            invalid.to_string(),
            "Unexpected validator ID or duplicate vote"
        );
        assert!(r.prepared.is_some());
        let mismatch = r
            .commit_durable(&block, || panic!("tampered state persisted"))
            .unwrap_err();
        assert_eq!(mismatch.to_string(), "Prepared state commitment mismatch");
        assert!(r.prepared.is_none());
        assert_eq!(r.progress()?.height, 0);
        assert_eq!(r.state(), &state);
        r.prepare_ref(1, &eligible, &[], &proposal, 1)?;
        assert!(
            r.commit_durable(&block, || Err("Simulated failed fsync".into()))
                .is_err()
        );
        assert_eq!(r.progress()?.height, 0);
        assert_eq!(r.state(), &state);
        r.prepare_ref(1, &eligible, &[], &proposal, 1)?;
        let mut writes = 0;
        let head = r.commit_durable(&block, || {
            writes += 1;
            Ok(())
        })?;
        assert_eq!(writes, 1);
        assert_eq!(head.tip, hash);
        let mut reference = Replica::from_genesis(&pin, state)?;
        let expected = reference.commit(block.clone())?;
        assert_eq!(serde_json::to_value(head)?, serde_json::to_value(expected)?);
        assert_eq!(r.state(), reference.state());
        assert!(
            r.commit_durable(&block, || panic!("Duplicate commit"))
                .is_err()
        );
        Ok(())
    }

    #[cfg(feature = "node")]
    #[test]
    fn prepared_digest_requires_the_entire_body_and_does_not_survive_replay() -> Result<()> {
        use crate::{HybridSigningKey, execution};
        use data_encoding::BASE64;
        let payer = HybridSigningKey::generate()?;
        let voters = (0..4)
            .map(|_| HybridSigningKey::generate())
            .collect::<Result<Vec<_>>>()?;
        let keys = voters
            .iter()
            .map(|k| BASE64.encode(&k.public_key()))
            .collect::<Vec<_>>();
        let state = execution::genesis(&payer.address()?, &keys)?;
        let pin = digest(
            "GENESIS",
            &json!({"keys":keys,"block":{
                "height":0,"timestamp":0,"prevHash":"0".repeat(64),"txs":[],
                "stateRoot":state_root(&state)?
            }}),
        )?;
        let mut replica = Replica::from_genesis(&pin, state.clone())?;
        let parent = replica.progress()?;
        let tx = payer.sign_transfer(&parent.network, 1, &voters[0].address()?, 42, "payment")?;
        let body = replica.propose(&parent, &[tx], None, 1)?;
        let inspect = |r: &Replica, v: Value| {
            r.inspect(1, &[1, 2, 3, 4], &[], v, 1)
                .map(|(_, checked)| checked)
        };
        assert!(matches!(
            inspect(&replica, body.clone())?,
            CheckedBody::ExactPrepared
        ));
        assert!(matches!(
            inspect(&Replica::from_genesis(&pin, state)?, body.clone())?,
            CheckedBody::Fresh
        ));
        for (pointer, value) in [
            ("/hash", json!("f".repeat(64))),
            ("/prevHash", json!("f".repeat(64))),
            ("/stateRoot", json!("f".repeat(64))),
            ("/height", json!(2)),
            ("/timestamp", json!(2)),
            ("/txs/0/nonce", json!(2)),
            ("/txs/0/action/amount", json!(42.0)),
            ("/txs/0/id", json!("A".repeat(64))),
            ("/txs/0/action/amount", json!(41)),
            ("/txs/0/signature", json!("A".repeat(51_968))),
            ("/txs/0/publicKey", json!(keys[0])),
        ] {
            let mut changed = body.clone();
            *changed.pointer_mut(pointer).unwrap() = value;
            assert!(inspect(&replica, changed).is_err(), "{pointer}");
        }
        assert!(
            replica
                .inspect(2, &[1, 2, 3, 4], &[], body.clone(), 1)
                .is_err()
        );
        assert!(
            replica
                .inspect(1, &[1, 2, 3, 4], &[], body.clone(), 50_000)
                .is_err()
        );
        #[cfg(feature = "node")]
        {
            // Exercise the parallel path with an intact body, a changed
            // digest, and a new digest over a body with a bad signature.
            let batch = (1..=8)
                .map(|n| {
                    payer.sign_transfer(&parent.network, n, &voters[0].address()?, 42, "payment")
                })
                .collect::<Result<Vec<_>>>()?;
            let mut leader = Replica::from_genesis(&pin, replica.state.clone())?;
            let candidate = leader.propose(&parent, &batch, None, 1)?;
            let mut follower = Replica::from_genesis(&pin, replica.state.clone())?;
            let prepare =
                |r: &mut Replica, v: Value| r.prepare_proposal(1, &[1, 2, 3, 4], &[], v, 1);
            let mut changed = candidate.clone();
            changed["hash"] = json!("f".repeat(64));
            assert!(prepare(&mut follower, changed).is_err());
            assert!(follower.prepared.is_none());
            let mut wrong_root = candidate.clone();
            wrong_root["stateRoot"] = json!("a".repeat(64));
            wrong_root.as_object_mut().unwrap().remove("hash");
            wrong_root["hash"] = json!(digest("BLOCK", &wrong_root)?);
            assert!(prepare(&mut follower, wrong_root).is_err());
            assert!(follower.prepared.is_none());
            assert_eq!(follower.state(), replica.state());
            for offset in [1, 3310] {
                let mut changed = candidate.clone();
                let mut bytes =
                    BASE64.decode(changed["txs"][7]["signature"].as_str().unwrap().as_bytes())?;
                bytes[offset] ^= 1;
                changed["txs"][7]["signature"] = json!(BASE64.encode(&bytes));
                changed.as_object_mut().unwrap().remove("hash");
                let hash = digest("BLOCK", &changed)?;
                changed["hash"] = json!(hash);
                assert!(prepare(&mut follower, changed).is_err());
                assert!(follower.prepared.is_none());
            }
            prepare(&mut follower, candidate.clone())?;
            assert!(follower.prepared.is_some());
            assert_eq!(follower.progress()?.height, 0);

            // Full replay has no private prepared body. An authentic
            // certificate cannot approve altered transaction bytes and a
            // correct commitment cannot compensate for either bad signature.
            let mut replay = Replica::from_genesis(&pin, replica.state.clone())?;
            let mut sealed = candidate;
            let commitment = sealed["hash"].as_str().unwrap();
            let mut ballots = Vec::new();
            for id in 1..=3u8 {
                let sig = voters[usize::from(id) - 1]
                    .sign_envelope(&super::super::vote_message(id, commitment))?;
                ballots.push(json!({"id":id,"signature":BASE64.encode(&sig)}));
            }
            sealed["votes"] = Value::Array(ballots);
            let mut wrong_body = sealed.clone();
            wrong_body["txs"][7]["nonce"] = json!(9);
            assert!(replay.commit(wrong_body).is_err());
            for offset in [1, 3310] {
                let mut altered = sealed.clone();
                let mut bytes = BASE64.decode(
                    altered["votes"][0]["signature"]
                        .as_str()
                        .unwrap()
                        .as_bytes(),
                )?;
                bytes[offset] ^= 1;
                altered["votes"][0]["signature"] = json!(BASE64.encode(&bytes));
                assert!(replay.commit(altered).is_err());
                assert_eq!(replay.progress()?.height, 0);
                assert_eq!(replay.state(), replica.state());
            }
            let live = follower.commit(sealed.clone())?;
            let recovered = replay.commit(sealed)?;
            assert_eq!(live.tip, recovered.tip);
            assert_eq!(recovered.transactions, 8);
            assert_eq!(follower.state(), replay.state());
        }
        let mut certified = body.clone();
        let hash = body["hash"].as_str().unwrap();
        let mut votes = vec![];
        for id in 1..=3u8 {
            let message = super::super::vote_message(id, hash);
            let signature = voters[usize::from(id) - 1].sign_envelope(&message)?;
            votes.push(json!({"id":id,"signature":BASE64.encode(&signature)}));
        }
        certified["votes"] = Value::Array(votes);
        let mut invalid = certified.clone();
        invalid["votes"][2]["signature"] = json!("A".repeat(51_968));
        assert!(replica.commit(invalid).is_err());
        assert_eq!(replica.progress()?.height, 0);
        assert_eq!(replica.commit(certified.clone())?.height, 1);
        assert!(replica.prepared.is_none());
        assert!(replica.commit(certified).is_err());
        assert!(inspect(&replica, body).is_err());
        Ok(())
    }

    #[test]
    fn ranked_fallback_requires_full_seat_quorum() {
        let order = [3, 1, 2, 4];
        let check = |leader, peers: &[u8]| check_election(&order, leader, peers, &[], 100, 100);
        assert!(check(3, &[1, 2, 3, 4]).is_ok());
        assert!(check(1, &[4, 2, 1]).is_ok());
        assert!(check(1, &[4, 2, 1, 3]).is_err());
        assert!(check(1, &[1, 2]).is_err());
        assert!(check(1, &[1, 2, 2]).is_err());
        assert!(check(1, &[1, 2, 5]).is_err());
        assert!(check(1, &[0, 1, 2]).is_err());
    }

    #[test]
    fn vote_recovery_requires_distinct_matching_locks() {
        for n in [4u8, 7] {
            let order: Vec<_> = (1..=n).collect();
            let check = |locks: &[u8], timestamp| {
                check_election(&order, 1, &order, locks, timestamp, 50_000)
            };
            let needed = usize::from(quorum_for(order.len()).unwrap()) - order.len() / 3;
            assert!(check(&[], 20_000).is_ok());
            assert!(check(&[], 80_000).is_ok());
            assert!(check(&order, 80_001).is_err());
            assert!(check(&order[..needed], 19_999).is_ok());
            assert!(check(&order[..needed - 1], 19_999).is_err());
            assert!(check(&vec![1; needed], 19_999).is_err());
            assert!(
                check_election(&order, 1, &order[..order.len() - 1], &[n], 20_000, 50_000).is_err()
            );
        }
    }

    #[test]
    fn untrusted_frames_are_bounded_and_do_not_echo_invalid_data() {
        let mut output = Vec::new();
        let mut commands = &br#"{"op":"status","extra":"do-not-echo"}
{"op":"status"}
"#[..];
        frames(&mut commands, &mut output, "").unwrap();
        let text = String::from_utf8(output).unwrap();
        assert!(!text.contains("do-not-echo"));
        assert_eq!(text.matches("\"ok\":false").count(), 2);
        assert!(frames(&mut &b"{}"[..], &mut Vec::new(), "").is_err());
        assert!(frames(&mut &vec![b' '; FRAME_LIMIT + 1][..], &mut Vec::new(), "").is_err());
    }
}
