//! Single-writer append-only vote journal. A failed append permanently stops
//! voting until the operator recovers the journal. Never truncate an ambiguous
//! tail, sign first, or rebuild a missing journal from the network.
//! A finalizeReservedV1 entry follows its exact reservation immediately. Its
//! votes and the reserved proposal reconstruct the original full certificate.
//! Unreserved imports, superseding certificates and old records remain complete.
use crate::{
    HybridSigningKey, Result,
    validator::{Progress, Replica},
    vault::{self, Enrollment},
    verify::{verify_envelope, vote_message},
};
#[path = "cold.rs"]
mod cold;
pub use cold::storage;
#[path = "frames.rs"]
pub(crate) mod frames;
use data_encoding::BASE64;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha3::{Digest, Sha3_256};
use std::{
    fs::{File, OpenOptions},
    io::{Read, Seek, SeekFrom, Write},
    path::Path,
    sync::Arc,
};

const MAX_ENTRY: usize = 4 * 1024 * 1024;
pub(crate) fn require_suite04(candidate: &Value) -> Result<()> {
    require_transfers04(candidate["txs"].as_array().ok_or("Missing transactions")?)
}
pub(crate) fn require_transfers04(rows: &[Value]) -> Result<()> {
    // Check the exact canonical envelope before dual signature validation.
    for tx in rows {
        for (field, size) in [("publicKey", 2001usize), ("signature", 38974usize)] {
            let wire = tx[field].as_str().ok_or("Expected signed transaction")?;
            if wire.len() != size.div_ceil(3) * 4 {
                return Err("Invalid Suite 04 field length".into());
            }
            // Screen the entire field in place instead of expanding then
            // re-encoding every 38 KiB signature twice per voting round.
            // Only the last quartet may contain padding or unused bits.
            // Round-trip that quartet with the same canonical decoder as
            // signature verification, and decode the tag from the first.
            let codec = base64_simd::STANDARD;
            let raw = wire.as_bytes();
            if codec.decoded_length(raw).ok() != Some(size)
                || codec.check(raw).is_err()
                || crate::verify::decode64(wire.get(..4).ok_or("Invalid envelope tag")?)?.first()
                    != Some(&4)
            {
                return Err("Standalone operator requires Suite 04".into());
            }
            crate::verify::decode64(
                wire.get(wire.len() - 4..)
                    .ok_or("Invalid envelope suffix")?,
            )?;
        }
    }
    Ok(())
}
fn header(seat: u8, commitment: &str) -> Vec<u8> {
    format!("OTH/JOURNAL/1/{seat}/{commitment}\n").into_bytes()
}
pub(crate) fn initialize(dir: &Path, seat: u8, commitment: &str) -> Result<()> {
    vault::create(&dir.join("votes.oth"), &header(seat, commitment))
}
#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields, tag = "entry", rename_all = "camelCase")]
enum Record {
    Permit {
        target: Value,
        signature: String,
    },
    Reserve {
        proposal: Value,
        proposer: u8,
        eligible: Vec<u8>,
    },
    Finalize {
        block: Value,
    },
    FinalizeReservedV1 {
        reservation: [u8; 32],
        hash: String,
        votes: Vec<Value>,
    },
}

#[derive(Clone, Copy)]
struct Cursor {
    offset: u64,
    checksum: [u8; 32],
}
struct Reservation {
    start: Cursor,
    digest: [u8; 32],
    proposal: Value,
}
// V8 through V10 use one independent frame. V11 can additionally refer
// to its first dependent record, which can only use that same base.
// Source offsets and checksums come from locked replay, never the network.
// Rotation discards both sources and cannot create an unbounded chain.
const WINDOW: u8 = 16;
struct Location {
    primary: Option<Arc<Self>>,
    start: Cursor,
    digest: [u8; 32],
}
struct History {
    location: Arc<Location>,
    values: Arc<frames::Dictionary>,
    age: u8,
    second: bool,
}
enum Update {
    Keep,
    Replace(Option<frames::Dictionary>),
    Use(Option<frames::Dictionary>, bool),
}

// One or two adjacent records plus at most two source frames are needed
// for any height. Pin the end and the start so that even a rewritten frame
// with a fresh checksum cannot replace an already verified block.
struct BlockIndex {
    source: Option<Arc<Location>>,
    end: u64,
    start: Cursor,
    digest: [u8; 32],
}
impl Record {
    // Reserve and import records are dominated by public Base64 fields.
    // Reuse the compact wire writer, retaining the tag and field order
    // emitted by Serialize. Short seals and permits stay on serde.
    fn wire(&self) -> Result<Vec<u8>> {
        let Some(rows) = self.rows() else {
            return Ok(serde_json::to_vec(self)?);
        };
        let capacity = rows.iter().fold(512usize, |total, row| {
            total
                .saturating_add(row["signature"].as_str().map_or(0, str::len))
                .saturating_add(row["publicKey"].as_str().map_or(0, str::len))
                .saturating_add(256)
        });
        let mut out = Vec::with_capacity(capacity.min(MAX_ENTRY));
        match self {
            Self::Reserve {
                proposal,
                proposer,
                eligible,
            } => {
                out.extend_from_slice(br#"{"entry":"reserve","proposal":"#);
                crate::verify::write_wire(&mut out, proposal)?;
                out.extend_from_slice(br#","proposer":"#);
                serde_json::to_writer(&mut out, proposer)?;
                out.extend_from_slice(br#","eligible":"#);
                serde_json::to_writer(&mut out, eligible)?;
            }
            Self::Finalize { block } => {
                out.extend_from_slice(br#"{"entry":"finalize","block":"#);
                crate::verify::write_wire(&mut out, block)?;
            }
            _ => return Ok(serde_json::to_vec(self)?),
        }
        out.push(b'}');
        Ok(out)
    }

    fn rows(&self) -> Option<&[Value]> {
        let body = match self {
            Self::Reserve { proposal, .. } => proposal,
            Self::Finalize { block } => block,
            _ => return None,
        };
        body.get("txs")?.as_array().map(Vec::as_slice)
    }

    fn update(&self, bytes: &[u8], base: Option<&Arc<frames::Dictionary>>) -> Result<Update> {
        match (self.rows(), frames::needs_source(bytes)) {
            (Some(rows @ [_, ..]), true) => Ok(Update::Use(
                base.and_then(|dict| frames::Dictionary::extend(dict, rows)),
                frames::needs_second(bytes),
            )),
            (_, true) => Err("Invalid V8 record type".into()),
            (Some(rows), false) => Ok(Update::Replace(frames::Dictionary::from_rows(rows))),
            (None, false) => Ok(Update::Keep),
        }
    }

    fn finalization(
        block: &Value,
        pending: Option<&Reservation>,
        head: Cursor,
    ) -> Result<(Cursor, Self)> {
        let body = block.as_object().ok_or("Expected certified block")?;
        let votes = block["votes"].as_array().ok_or("Missing votes")?;
        if let Some(lock) = pending {
            if lock.digest != head.checksum {
                return Err("Changed reservation head".into());
            }
            let proposal = lock.proposal.as_object().ok_or("Missing proposal")?;
            // Compare every signed field, including transaction signatures and
            // the exact handoff representation. Hash equality alone is insufficient.
            if body.len() == proposal.len() + 1
                && !proposal.contains_key("votes")
                && proposal.iter().all(|(k, v)| body.get(k) == Some(v))
            {
                return Ok((
                    lock.start,
                    Self::FinalizeReservedV1 {
                        reservation: lock.digest,
                        hash: block["hash"]
                            .as_str()
                            .ok_or("Missing block hash")?
                            .to_owned(),
                        votes: votes.clone(),
                    },
                ));
            }
        }
        Ok((
            head,
            Self::Finalize {
                block: block.clone(),
            },
        ))
    }

    fn restore(self, pending: Option<Reservation>, head: Cursor) -> Result<(Cursor, Value)> {
        match self {
            Self::Finalize { block } => Ok((head, block)),
            Self::FinalizeReservedV1 {
                reservation,
                hash,
                votes,
            } => {
                let lock = pending.ok_or("Missing durable reservation")?;
                if reservation != lock.digest
                    || reservation != head.checksum
                    || lock.proposal["hash"] != hash
                    || lock.proposal.get("votes").is_some()
                {
                    return Err("Mismatched reservation reference".into());
                }
                let mut block = lock.proposal;
                block["votes"] = Value::Array(votes);
                Ok((lock.start, block))
            }
            _ => Err("Expected finalized certificate".into()),
        }
    }
}
// A worker may pack a prospective final record and compute its checksum.
// It has no journal handle and cannot append or advance the durable head.
struct EncodedRecord {
    update: Update,
    previous: [u8; 32],
    bytes: Vec<u8>,
    sum: [u8; 32],
}
impl EncodedRecord {
    fn new(record: &Record, previous: [u8; 32]) -> Result<Self> {
        Self::prepare(record, previous, None)
    }
    fn prepare(
        record: &Record,
        previous: [u8; 32],
        source: Option<&Arc<frames::Dictionary>>,
    ) -> Result<Self> {
        let bytes = record.wire()?;
        if bytes.len() > MAX_ENTRY {
            return Err("Journal limit exceeded".into());
        }
        let bytes = match (source, record.rows()) {
            (Some(dict), Some([_, ..])) => frames::delta(bytes, dict)?,
            _ => frames::journal(bytes)?,
        };
        let update = record.update(&bytes, source)?;
        let sum = Self::hash(previous, &bytes);
        Ok(Self {
            update,
            previous,
            bytes,
            sum,
        })
    }
    fn hash(previous: [u8; 32], bytes: &[u8]) -> [u8; 32] {
        Sha3_256::new()
            .chain_update(previous)
            .chain_update(bytes)
            .finalize()
            .into()
    }
}
type RawFrame = (Vec<u8>, [u8; 32]);

// The reader owns the file cursor and dictionary. The validation thread
// receives only immutable boundary metadata and one decoded record at a
// time. No speculative read grants a vote or advances durable state.
struct ReplayFrame {
    start: Cursor,
    end: Cursor,
    source: Option<Arc<Location>>,
    entry: Record,
}

struct Log {
    history: Option<History>,
    file: File,
    cold: Option<cold::Prefix>,
    checksum: [u8; 32],
    offset: u64,
    fault: bool,
}
impl Log {
    fn cursor(&self) -> Cursor {
        Cursor {
            offset: self.offset,
            checksum: self.checksum,
        }
    }
    fn source(&self) -> Option<Arc<frames::Dictionary>> {
        self.history
            .as_ref()
            .filter(|h| h.age < WINDOW)
            .map(|h| h.values.clone())
    }

    fn location(&self) -> Option<Arc<Location>> {
        self.history.as_ref().filter(|h| h.age != 0).map(|h| {
            if !h.second {
                h.location
                    .primary
                    .clone()
                    .unwrap_or_else(|| h.location.clone())
            } else {
                h.location.clone()
            }
        })
    }

    fn install(&mut self, update: Update, start: Cursor) -> Result<()> {
        match update {
            Update::Keep => (),
            Update::Use(extension, second) => {
                let h = self
                    .history
                    .as_mut()
                    .filter(|h| h.age < WINDOW)
                    .ok_or("Missing or expired V8 source")?;
                if let Some(values) = extension.filter(|_| h.age == 0) {
                    if h.location.primary.is_some() {
                        return Err("Invalid secondary source rotation".into());
                    }
                    h.location = Arc::new(Location {
                        primary: Some(h.location.clone()),
                        start,
                        digest: self.checksum,
                    });
                    h.values = Arc::new(values);
                }
                h.second = second;
                h.age += 1;
            }
            Update::Replace(dict) => {
                self.history = dict.map(|values| History {
                    location: Arc::new(Location {
                        primary: None,
                        start,
                        digest: self.checksum,
                    }),
                    values: Arc::new(values),
                    age: 0,
                    second: false,
                });
            }
        }
        Ok(())
    }

    fn replay_frames(
        &mut self,
        pipeline: bool,
        mut consume: impl FnMut(ReplayFrame) -> Result<()>,
    ) -> Result<()> {
        const MIN_PIPELINE: u64 = 512 * 1024;
        if !pipeline
            || (self.file.metadata()?.len() < MIN_PIPELINE
                && self
                    .cold
                    .as_ref()
                    .is_none_or(|prefix| prefix.cold_size() < MIN_PIPELINE))
        {
            while let Some(row) = self.next()? {
                consume(row)?;
            }
            return Ok(());
        }
        std::thread::scope(|scope| {
            let (sender, receiver) = std::sync::mpsc::sync_channel(1);
            let worker = std::thread::Builder::new()
                .name("journal-reader".into())
                .stack_size(4 << 20)
                .spawn_scoped(scope, move || -> Result<()> {
                    while let Some(row) = self.next()? {
                        if sender.send(row).is_err() {
                            // Validator rejected a record. Its error wins.
                            break;
                        }
                    }
                    Ok(())
                })?;
            // Dropping the iterator on failure also drops the receiver,
            // unblocking the producer before joining it.
            let validation = receiver.into_iter().try_for_each(consume);
            let reads = worker.join().map_err(|_| "Journal reader interrupted")?;
            validation?;
            reads
        })
    }

    fn next(&mut self) -> Result<Option<ReplayFrame>> {
        let start = self.cursor();
        let Some((bytes, _)) = self.raw_frame()? else {
            return Ok(None);
        };
        let source = self.source();
        let raw = frames::unpack_with(&bytes, MAX_ENTRY, source.as_deref())?;
        let entry: Record = serde_json::from_slice(&raw)?;
        self.install(entry.update(&bytes, source.as_ref())?, start)?;
        Ok(Some(ReplayFrame {
            start,
            end: self.cursor(),
            source: self.location(),
            entry,
        }))
    }

    fn seek_to(&mut self, start: Cursor) -> Result<()> {
        match &mut self.cold {
            Some(cold) if start.offset < cold.end => {
                cold.seek(start.offset)?;
            }
            Some(cold) => {
                self.file
                    .seek(SeekFrom::Start(cold.hot_offset(start.offset)?))?;
            }
            None => {
                self.file.seek(SeekFrom::Start(start.offset))?;
            }
        }
        self.offset = start.offset;
        self.checksum = start.checksum;
        Ok(())
    }

    // Random reads are separate from append state. Re-read and authenticate
    // the exact source even if its dictionary is still present in memory.
    fn independent(&mut self, location: &Arc<Location>) -> Result<Arc<frames::Dictionary>> {
        let base = location
            .primary
            .as_ref()
            .map(|parent| self.independent(parent))
            .transpose()?;
        self.seek_to(location.start)?;
        let (bytes, sum) = self.raw_frame()?.ok_or("Missing V8 source frame")?;
        if sum != location.digest {
            return Err("Changed V8 source".into());
        }
        if let Some(active) = &self.history
            && Arc::ptr_eq(&active.location, location)
        {
            // Only reuse the immutable decoded dictionary after re-reading
            // the source and comparing the original pinned frame checksum.
            return Ok(active.values.clone());
        }
        if let Some(active) = &self.history
            && active
                .location
                .primary
                .as_ref()
                .is_some_and(|parent| Arc::ptr_eq(parent, location))
        {
            return active
                .values
                .primary_handle()
                .ok_or_else(|| "Missing primary dictionary".into());
        }
        if frames::needs_source(&bytes) != base.is_some() {
            return Err("Wrong dictionary source type".into());
        }
        let raw = frames::unpack_with(&bytes, MAX_ENTRY, base.as_deref())?;
        let entry: Record = serde_json::from_slice(&raw)?;
        entry
            .rows()
            .and_then(|rows| match base {
                Some(ref dict) => frames::Dictionary::extend(dict, rows),
                None => frames::Dictionary::from_rows(rows),
            })
            .map(Arc::new)
            .ok_or_else(|| "Invalid independent V8 source".into())
    }

    fn detached(&mut self, source: Option<&frames::Dictionary>) -> Result<Record> {
        let (bytes, _) = self.raw_frame()?.ok_or("Missing historical frame")?;
        if frames::needs_source(&bytes) != source.is_some() {
            return Err("Archive dictionary mismatch".into());
        }
        let raw = frames::unpack_with(&bytes, MAX_ENTRY, source)?;
        Ok(serde_json::from_slice(&raw)?)
    }

    // Read a single exact frame from any layout. Every read, including a
    // cold object or a maintenance copy, checks the original seat hash chain.
    fn raw_frame(&mut self) -> Result<Option<RawFrame>> {
        let frame = match &mut self.cold {
            Some(prefix) if self.offset < prefix.end => Some(prefix.frame(self.offset)?),
            Some(prefix) => match &mut prefix.stream {
                Some(stream) => stream.frame(self.offset - prefix.end)?,
                None => Self::read_file(&mut self.file, None)?,
            },
            None => Self::read_file(&mut self.file, None)?,
        };
        let Some((bytes, sum)) = frame else {
            return Ok(None);
        };
        if sum != self.hash(&bytes) {
            return Err("Journal checksum mismatch".into());
        }
        self.checksum = sum;
        self.offset += 36 + bytes.len() as u64;
        Ok(Some((bytes, sum)))
    }

    fn read_file(file: &mut File, remaining: Option<u64>) -> Result<Option<RawFrame>> {
        let mut size = [0u8; 4];
        if file.read(&mut size[..1])? == 0 {
            return Ok(None);
        }
        file.read_exact(&mut size[1..])?;
        let count = u32::from_be_bytes(size) as usize;
        if !(1..=MAX_ENTRY).contains(&count) || remaining.is_some_and(|n| n < count as u64 + 36) {
            return Err("Invalid journal frame".into());
        }
        let mut bytes = vec![0; count];
        file.read_exact(&mut bytes)?;
        let mut sum = [0u8; 32];
        file.read_exact(&mut sum)?;
        Ok(Some((bytes, sum)))
    }

    fn hash(&self, bytes: &[u8]) -> [u8; 32] {
        EncodedRecord::hash(self.checksum, bytes)
    }
    fn append(&mut self, record: &Record) -> Result<()> {
        let frame = match self.source() {
            Some(source) => EncodedRecord::prepare(record, self.checksum, Some(&source))?,
            None => EncodedRecord::new(record, self.checksum)?,
        };
        self.append_encoded(frame)
    }
    fn append_encoded(&mut self, frame: EncodedRecord) -> Result<()> {
        let EncodedRecord {
            update,
            previous,
            mut bytes,
            sum,
        } = frame;
        if self.fault || previous != self.checksum {
            return Err("Unhealthy storage or changed journal head".into());
        }
        if matches!(update, Update::Use(..)) && self.source().is_none() {
            return Err("Expired V8 source".into());
        }
        let cursor = self.cursor();
        let start = self.offset;
        self.fault = true;
        let physical = match &self.cold {
            Some(cold) => cold.hot_offset(start)?,
            None => start,
        };
        if self.file.seek(SeekFrom::End(0))? != physical {
            return Err("Unexpected journal length".into());
        }
        let count = bytes.len();
        if let Some(prefix) = &mut self.cold
            && let Some(stream) = &mut prefix.stream
        {
            stream.append(
                start
                    .checked_sub(prefix.end)
                    .ok_or("Invalid stream offset")?,
                &bytes,
                &sum,
            )?;
        } else {
            self.file.write_all(&(count as u32).to_be_bytes())?;
            // Packed vectors normally retain ample spare capacity from JSON.
            // Coalesce the trailing checksum without reallocating the payload.
            if bytes.capacity() - count >= sum.len() {
                bytes.extend_from_slice(&sum);
                self.file.write_all(&bytes)?;
            } else {
                self.file.write_all(&bytes)?;
                self.file.write_all(&sum)?;
            }
            self.file.sync_all()?;
        }
        self.offset += 36 + count as u64;
        self.checksum = sum;
        self.install(update, cursor)?;
        self.fault = false;
        Ok(())
    }
}

fn signer_key(replica: &Replica, seat: u8) -> Result<Vec<u8>> {
    let state = replica.state();
    let keys = state["operators"]
        .as_array()
        .and_then(|v| v.last())
        .map_or(&state["validatorKeys"], |row| &row["roster"]["keys"]);
    Ok(BASE64.decode(
        keys[usize::from(seat - 1)]
            .as_str()
            .ok_or("Missing operator")?
            .as_bytes(),
    )?)
}
fn permit_message(id: u8, replica: &Replica, target: &Value) -> Result<Vec<u8>> {
    let h = replica.progress()?;
    let roster: crate::execution::Handoff = serde_json::from_value(target.clone())?;
    let next_time = replica.state()["timestamp"]
        .as_u64()
        .ok_or("Invalid state time")?
        + 1;
    crate::execution::apply_candidate(
        replica.state(),
        &[],
        h.height + 1,
        next_time,
        Some(&roster),
    )?;
    Ok(serde_json::to_vec(&(
        "OTH/operator/permit/18",
        id,
        h.genesis,
        h.tip,
        h.height,
        target,
    ))?)
}

// This is a bounded hint. The caller reads the original block and checks the
// transaction ID again. Rebuild only from the certified replay at startup.
type Recent = std::collections::VecDeque<(String, u64, usize)>;
fn remember(recent: &mut Recent, block: &Value) {
    if let (Some(height), Some(txs)) = (block["height"].as_u64(), block["txs"].as_array()) {
        for (position, tx) in txs.iter().enumerate() {
            if let Some(id) = tx["id"].as_str() {
                if recent.len() == 8192 {
                    recent.pop_front();
                }
                recent.push_back((id.to_string(), height, position));
            }
        }
    }
}
pub(crate) struct Journal {
    recent: Recent,
    // One durable certificate for the forwarding RPC. Historical lookups
    // and recovery always read and checksum the journal itself.
    receipt: Option<Value>,
    replica: Replica,
    seat: u8,
    log: Log,
    pending: Option<Reservation>,
    permit: Option<Value>,
    // Store record positions instead of retaining every full certificate in RAM.
    blocks: Vec<BlockIndex>,
}
/// Only returned after the exact proposal has passed execution and acquired
/// its durable lock. Borrow the journal until the local signature is checked.
pub(crate) struct ReservedVote<'a> {
    journal: &'a Journal,
    signer: &'a HybridSigningKey,
    public: Vec<u8>,
    hash: String,
}
impl ReservedVote<'_> {
    pub(crate) fn sign(self) -> Result<Value> {
        let id = self.journal.seat;
        let msg = vote_message(id, &self.hash);
        let sig = self.signer.sign_envelope(&msg)?;
        verify_envelope(&self.public, &msg, &sig)?;
        Ok(json!({"id":id,"signature":BASE64.encode(&sig)}))
    }
}
impl Journal {
    pub fn open(dir: &Path, seat: u8, cfg: &Enrollment) -> Result<Self> {
        let key = format!("OTH_JOURNAL_PIN_{seat}");
        let pin = match std::env::var(&key) {
            Ok(value) => Some(value),
            Err(std::env::VarError::NotPresent) => None,
            Err(_) => return Err(format!("Invalid {key}").into()),
        };
        Self::open_pinned(dir, seat, cfg, pin.as_deref())
    }

    /// A pin from a trusted stopped-seat inspection covers the exact chain
    /// through that record, including any pending vote. Always replay from
    /// genesis and validate newer records in full before permitting a vote.
    fn open_pinned(dir: &Path, seat: u8, cfg: &Enrollment, pin: Option<&str>) -> Result<Self> {
        let cold = std::env::var_os(format!("OTH_COLD_STORE_{seat}")).map(std::path::PathBuf::from);
        Self::replay(dir, seat, cfg, pin, &dir.join("votes.oth"), cold.as_deref())
    }

    fn replay(
        dir: &Path,
        seat: u8,
        cfg: &Enrollment,
        pin: Option<&str>,
        path: &Path,
        root: Option<&Path>,
    ) -> Result<Self> {
        Self::replay_mode(dir, seat, cfg, pin, path, root, true)
    }

    fn replay_mode(
        dir: &Path,
        seat: u8,
        cfg: &Enrollment,
        pin: Option<&str>,
        path: &Path,
        root: Option<&Path>,
        pipeline: bool,
    ) -> Result<Self> {
        if seat == 0 || usize::from(seat) > cfg.transport_keys.len() {
            return Err("Invalid voting identity".into());
        }
        let anchor: Option<[u8; 32]> = pin
            .map(|s| -> Result<_> {
                if !crate::valid_hash(s) {
                    return Err("Expected a lowercase SHA3-256 journal pin".into());
                }
                let mut bytes = [0; 32];
                data_encoding::HEXLOWER
                    .decode_mut(s.as_bytes(), &mut bytes)
                    .map_err(|e| e.error)?;
                Ok(bytes)
            })
            .transpose()?;
        if root.is_some() {
            if anchor.is_none() {
                return Err("Tiered journal requires an independent checkpoint".into());
            }
            cold::regular(path)?;
        }
        let mut file = OpenOptions::new().read(true).write(true).open(path)?;
        file.try_lock().map_err(|_| "Journal already in use")?;
        let expected = header(seat, &cfg.identity_pin(dir, seat)?);
        let mut first = vec![0; expected.len()];
        file.read_exact(&mut first)?;
        if first != expected {
            return Err("Journal identity mismatch".into());
        }
        let cold = root
            .map(|root| cold::Prefix::load(root, &mut file, &expected))
            .transpose()?;
        let mut log = Log {
            history: None,
            file,
            cold,
            offset: first.len() as u64,
            checksum: Sha3_256::digest(first).into(),
            fault: false,
        };
        let mut replica = Replica::from_genesis(&cfg.pin, cfg.genesis.clone())?;
        let mut pending = None;
        let mut permit: Option<Value> = None;
        let mut blocks = Vec::new();
        let mut recent = Recent::new();
        let split = log.cold.as_ref().map(|p| Cursor {
            offset: p.end,
            checksum: p.pin,
        });
        let floor = log.cold.as_ref().and_then(|p| p.floor).or(split);
        let mut passed_split = split.is_none();
        let mut passed_floor = floor.is_none();
        let mut anchored = anchor.is_none() || (floor.is_none() && anchor == Some(log.checksum));
        log.replay_frames(
            pipeline,
            |ReplayFrame {
                 start: head,
                 end,
                 source,
                 entry,
             }| {
                match entry {
                    Record::Permit { target, signature } => {
                        if pending.is_some() || permit.is_some() {
                            return Err("Duplicate handoff permit".into());
                        }
                        let msg = permit_message(seat, &replica, &target)?;
                        let key = signer_key(&replica, seat)?;
                        let bytes = BASE64.decode(signature.as_bytes())?;
                        verify_envelope(&key, &msg, &bytes)?;
                        permit = Some(target);
                    }
                    Record::Reserve {
                        proposal,
                        proposer,
                        eligible,
                    } => {
                        require_suite04(&proposal)?;
                        if proposal.get("handoff") != permit.as_ref() {
                            return Err("Unauthorized stored proposal".into());
                        }
                        if pending.is_some() || !eligible.contains(&seat) {
                            return Err("Invalid or conflicting vote reservation".into());
                        }
                        let time = proposal["timestamp"]
                            .as_u64()
                            .ok_or("Missing reservation time")?;
                        replica.prepare_proposal(
                            proposer,
                            &eligible,
                            &[],
                            proposal.clone(),
                            time,
                        )?;
                        pending = Some(Reservation {
                            start: head,
                            digest: end.checksum,
                            proposal,
                        });
                    }
                    Record::Finalize { .. } | Record::FinalizeReservedV1 { .. } => {
                        let (start, block) = entry.restore(pending.take(), head)?;
                        require_suite04(&block)?;
                        remember(&mut recent, &block);
                        replica.commit(block)?;
                        blocks.push(BlockIndex {
                            source,
                            end: end.offset,
                            start,
                            digest: end.checksum,
                        });
                        permit = None;
                    }
                }

                // A retained suffix is mandatory through its original staged
                // tip. Independently authenticate that boundary or a later pin.
                for (point, reached) in [(split, &mut passed_split), (floor, &mut passed_floor)] {
                    if let Some(expected) = point
                        && !*reached
                        && end.offset >= expected.offset
                    {
                        if end.offset != expected.offset
                            || end.checksum != expected.checksum
                            || pending.is_some()
                            || permit.is_some()
                            || blocks.is_empty()
                        {
                            return Err("Invalid cold or retained journal boundary".into());
                        }
                        *reached = true;
                    }
                }
                anchored |= passed_floor && anchor == Some(end.checksum);
                Ok(())
            },
        )?;
        if !passed_split || !passed_floor {
            return Err("Incomplete cold or retained journal".into());
        }
        cold::usage(&log)?;
        if !anchored {
            return Err(
                "Journal does not contain the trusted checkpoint. Check for rollback.".into(),
            );
        }
        Ok(Self {
            replica,
            seat,
            log,
            pending,
            permit,
            blocks,
            recent,
            receipt: None,
        })
    }

    pub fn active(&self, cfg: &Enrollment) -> Result<bool> {
        let state = self.reader()?.state();
        let last = state["operators"].as_array().and_then(|rows| rows.last());
        Ok(match last {
            Some(row) => {
                row["roster"]["commitment"] == cfg.commitment()?
                    && row["roster"]["keys"] == json!(cfg.keys()?)
                    && row["roster"]["operatorCheckins"].as_bool().unwrap_or(false)
                        == cfg.operator_checkins
                    && row["roster"]
                        .get("retained")
                        .map_or(cfg.retained.is_empty(), |ids| ids == &json!(cfg.retained))
            }
            None => cfg.successors.is_empty(),
        })
    }
    pub fn permit(&self) -> Option<&Value> {
        self.permit.as_ref()
    }

    pub fn check_permit(
        &self,
        cfg: &Enrollment,
        signer: &HybridSigningKey,
        target: &Enrollment,
    ) -> Result<(Value, Vec<u8>)> {
        if self.pending.is_some()
            || self.permit.is_some()
            || !self.active(cfg)?
            || signer_key(self.reader()?, self.seat)? != signer.public_key()
        {
            return Err("Refusing handoff permit".into());
        }
        cfg.check_successor(target)?;
        let roster = serde_json::to_value(crate::execution::Handoff {
            commitment: target.commitment()?,
            keys: target.successors.clone(),
            operator_checkins: target.operator_checkins,
            retained: target.retained.clone(),
        })?;
        let msg = permit_message(self.seat, self.reader()?, &roster)?;
        Ok((roster, msg))
    }
    pub fn authorize(
        &mut self,
        cfg: &Enrollment,
        signer: &HybridSigningKey,
        target: &Enrollment,
    ) -> Result<Value> {
        let (roster, msg) = self.check_permit(cfg, signer, target)?;
        let sig = signer.sign_envelope(&msg)?;
        verify_envelope(&signer.public_key(), &msg, &sig)?;
        self.log.append(&Record::Permit {
            target: roster.clone(),
            signature: BASE64.encode(&sig),
        })?;
        self.permit = Some(roster);
        Ok(
            json!({"seat":self.seat,"parent":self.progress()?.tip,"commitment":target.commitment()?}),
        )
    }
    pub fn reader(&self) -> Result<&Replica> {
        if self.log.fault {
            return Err("Storage error requires offline recovery".into());
        }
        Ok(&self.replica)
    }
    pub fn progress(&self) -> Result<Progress> {
        self.reader()?.progress()
    }
    pub(crate) fn pin(&self) -> Result<String> {
        self.reader()?;
        Ok(data_encoding::HEXLOWER.encode(&self.log.checksum))
    }
    pub(crate) fn propose(
        &mut self,
        head: &Progress,
        txs: &[Value],
        handoff: Option<&Value>,
        now: u64,
    ) -> Result<Value> {
        self.reader()?;
        self.replica.propose(head, txs, handoff, now)
    }
    /// Byte offset reached by the authenticated replay, including the journal header.
    pub(crate) fn validated_length(&self) -> u64 {
        self.log.offset
    }

    pub(crate) fn storage_usage(&self) -> Result<Value> {
        self.reader()?;
        cold::usage(&self.log)
    }

    pub fn pending(&self) -> Option<&Value> {
        self.pending.as_ref().map(|lock| &lock.proposal)
    }
    pub(crate) fn receipt(&mut self, height: u64) -> Result<Value> {
        let current = self.progress()?;
        if current.height == height
            && let Some(certified) = self.receipt.take()
        {
            if certified["height"] != height || certified["hash"] != current.tip {
                return Err("Receipt does not match local finality".into());
            }
            return Ok(certified);
        }
        self.block(height)
    }
    pub fn block(&mut self, height: u64) -> Result<Value> {
        let idx = usize::try_from(height.checked_sub(1).ok_or("Genesis has no certificate")?)?;
        let index = self.blocks.get(idx).ok_or("Unknown block height")?;
        self.reader()?;
        let (offset, checksum) = (self.log.offset, self.log.checksum);
        self.log.fault = true;
        let start = index.start;
        let source = index
            .source
            .as_ref()
            .map(|slot| self.log.independent(slot))
            .transpose()?;
        self.log.seek_to(start)?;
        let entry = self.log.detached(source.as_deref())?;
        let block = match entry {
            Record::Reserve { proposal, .. } => {
                let head = self.log.cursor();
                let lock = Reservation {
                    start,
                    digest: head.checksum,
                    proposal,
                };
                let seal @ Record::FinalizeReservedV1 { .. } = self.log.detached(None)? else {
                    return Err("Missing archive seal".into());
                };
                seal.restore(Some(lock), head)?.1
            }
            Record::Finalize { block } => block,
            _ => return Err("Invalid archive index".into()),
        };
        if self.log.offset != index.end
            || self.log.checksum != index.digest
            || block["height"] != height
        {
            return Err("Archive commitment mismatch".into());
        }
        self.log.offset = offset;
        self.log.checksum = checksum;
        self.log.fault = false;
        Ok(block)
    }
    pub fn vote(
        &mut self,
        signer: &HybridSigningKey,
        proposer: u8,
        eligible: &[u8],
        locks: &[u8],
        candidate: &Value,
        now: u64,
    ) -> Result<Value> {
        self.reserve_vote(signer, proposer, eligible, locks, candidate, now)?
            .sign()
    }
    pub(crate) fn reserve_vote<'a>(
        &'a mut self,
        signer: &'a HybridSigningKey,
        proposer: u8,
        eligible: &[u8],
        locks: &[u8],
        candidate: &Value,
        now: u64,
    ) -> Result<ReservedVote<'a>> {
        if !eligible.contains(&self.seat) {
            return Err("Local voter absent".into());
        }
        // Check before persisting a reservation. A valid signature by a key
        // belonging to some other seat cannot authorize a local vote.
        let public = signer.public_key();
        if signer_key(self.reader()?, self.seat)? != public
            || candidate.get("handoff") != self.permit.as_ref()
        {
            return Err("Vote signer does not match enrolled seat".into());
        }
        require_suite04(candidate)?;
        let pending = self.pending();
        if pending.is_some_and(|old| old != candidate) {
            return Err("Conflicting vote at reserved height".into());
        }
        let start = self.log.cursor();
        let row = pending.is_none().then(|| Record::Reserve {
            proposal: candidate.clone(),
            proposer,
            eligible: eligible.to_vec(),
        });
        let mut verify = || {
            self.replica
                .prepare_ref(proposer, eligible, locks, candidate, now)
        };
        // Only compute bytes on the worker. It never receives a file handle,
        // authority to vote, a private key or the ability to publish state.
        // The journal remains exclusively held throughout this scope.
        let source = self.log.source();
        let (hash, frame) = std::thread::scope(|scope| -> Result<_> {
            let encoder = row
                .as_ref()
                .filter(|_| {
                    candidate["txs"]
                        .as_array()
                        .is_some_and(|txs| txs.len() >= 8)
                })
                .and_then(|record| {
                    std::thread::Builder::new()
                        .stack_size(4 << 20)
                        .spawn_scoped(scope, move || {
                            EncodedRecord::prepare(record, start.checksum, source.as_ref())
                        })
                        .ok()
                });
            let result = verify();
            let encoded = encoder
                .map(|job| job.join())
                .transpose()
                .map_err(|_| "Reservation encoding interrupted")?;
            let (hash, _) = result?;
            Ok((hash, encoded.transpose()?))
        })?;
        if let Some(row) = row {
            match frame {
                Some(encoded) => self.log.append_encoded(encoded)?,
                None => self.log.append(&row)?,
            }
            let Record::Reserve { proposal, .. } = row else {
                unreachable!()
            };
            self.pending = Some(Reservation {
                start,
                digest: self.log.checksum,
                proposal,
            });
        }
        Ok(ReservedVote {
            journal: self,
            signer,
            public,
            hash,
        })
    }
    // Restore the exact, locally verified proposal from the durable vote
    // reservation. Never build a block from partial peer-supplied fields.
    // The ordinary commit path still checks every signature and fsyncs.
    pub(crate) fn seal(&mut self, hash: &str, votes: Vec<Value>) -> Result<Progress> {
        let mut block = self
            .pending()
            .filter(|p| p["hash"] == hash)
            .ok_or("Missing matching reservation")?
            .clone();
        block["votes"] = Value::Array(votes);
        self.commit(block)
    }
    pub fn commit(&mut self, block: Value) -> Result<Progress> {
        require_suite04(&block)?;
        self.reader()?;
        let previous = self.log.checksum;
        let source = self.log.source();
        let (start, record) =
            Record::finalization(&block, self.pending.as_ref(), self.log.cursor())?;
        let index = &mut self.blocks;
        let log = &mut self.log;
        let progress = std::thread::scope(|scope| {
            // One optional worker per locked journal, only for large batches.
            // Serialization can overlap verification, but even a complete
            // frame is dropped on any error before the persistence callback.
            let worker = if block["txs"].as_array().is_some_and(|rows| rows.len() >= 8) {
                std::thread::Builder::new()
                    .stack_size(4 << 20)
                    .spawn_scoped(scope, || {
                        EncodedRecord::prepare(&record, previous, source.as_ref())
                    })
                    .ok()
            } else {
                None
            };
            self.replica.commit_durable(&block, || {
                match worker {
                    Some(job) => log
                        .append_encoded(job.join().map_err(|_| "Journal encoding interrupted")??)?,
                    None => log.append(&record)?,
                };
                index.push(BlockIndex {
                    source: log.location(),
                    end: log.offset,
                    start,
                    digest: log.checksum,
                });
                Ok(())
            })
        })?;
        self.pending = None;
        self.permit = None;
        remember(&mut self.recent, &block);
        self.receipt = Some(block);
        Ok(progress)
    }
    pub(crate) fn locate(&self, id: &str) -> Option<(u64, usize)> {
        self.recent
            .iter()
            .rev()
            .find(|entry| entry.0 == id)
            .map(|(_, h, p)| (*h, *p))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{execution, mesh, verify::digest};
    use data_encoding::HEXLOWER;
    use rand::{TryRng, rngs::SysRng};
    use std::{fs, path::PathBuf};
    use zeroize::Zeroizing;

    const LIVE: &[u8] = &[1, 2, 3, 4];

    struct Fixture {
        dir: PathBuf,
        cfg: Enrollment,
        voters: Vec<HybridSigningKey>,
        payment: Value,
        treasury: HybridSigningKey,
    }

    impl Drop for Fixture {
        fn drop(&mut self) {
            let _ = fs::remove_file(self.path());
            let _ = fs::remove_dir(&self.dir);
        }
    }

    impl Fixture {
        fn new() -> Result<Self> {
            let voters = (0..4)
                .map(|_| HybridSigningKey::generate())
                .collect::<Result<Vec<_>>>()?;
            let keys: Vec<_> = voters
                .iter()
                .map(|k| BASE64.encode(&k.public_key()))
                .collect();
            let mut transport_keys = Vec::new();
            for _ in &keys {
                let mut seed = Zeroizing::new([0u8; 32]);
                SysRng.try_fill_bytes(seed.as_mut())?;
                transport_keys.push(mesh::transport_public_key(&seed)?);
            }
            let treasury = HybridSigningKey::generate()?;
            let genesis = execution::genesis(&treasury.address()?, &keys)?;
            let pin = digest(
                "GENESIS",
                &json!({"keys": keys, "block": {
                    "height":0, "timestamp":0, "prevHash":"0".repeat(64),
                    "txs":[], "stateRoot":execution::state_root(&genesis)?
                }}),
            )?;
            let payment = treasury.sign_transfer(
                genesis["network"].as_str().unwrap(),
                1,
                &voters[0].address()?,
                42,
                "Journal test",
            )?;
            let cfg = Enrollment {
                genesis,
                pin,
                first_port: 24000,
                transport_keys,
                hosts: vec![],
                successors: vec![],
                operator_checkins: false,
                retained: vec![],
            };
            let mut nonce = [0u8; 16];
            SysRng.try_fill_bytes(&mut nonce)?;
            let dir = std::env::temp_dir().join(format!("oth-journal-{}", HEXLOWER.encode(&nonce)));
            fs::create_dir(&dir)?;
            let f = Self {
                dir,
                cfg,
                voters,
                payment,
                treasury,
            };
            initialize(&f.dir, 1, &f.cfg.commitment()?)?;
            Ok(f)
        }

        fn path(&self) -> PathBuf {
            self.dir.join("votes.oth")
        }
        fn open(&self) -> Result<Journal> {
            Journal::open(&self.dir, 1, &self.cfg)
        }

        fn proposal(&self, time: u64) -> Result<Value> {
            let next = execution::apply_block(
                &self.cfg.genesis,
                std::slice::from_ref(&self.payment),
                1,
                time,
            )?;
            let mut p = json!({"height":1,"timestamp":time,"prevHash":self.cfg.pin,
                "txs":[self.payment],"stateRoot":execution::state_root(&next)?});
            p["hash"] = json!(digest("BLOCK", &p)?);
            Ok(p)
        }

        fn certify(&self, proposal: &Value, local: Value) -> Result<Value> {
            let mut votes = vec![local];
            for id in [2u8, 3] {
                let msg = vote_message(id, proposal["hash"].as_str().unwrap());
                let sig = self.voters[usize::from(id - 1)].sign_envelope(&msg)?;
                votes.push(json!({"id":id,"signature":BASE64.encode(&sig)}));
            }
            let mut block = proposal.clone();
            block["votes"] = Value::Array(votes);
            Ok(block)
        }
    }

    #[test]
    fn trusted_journal_pin_covers_reservations_and_detects_whole_record_rollback() -> Result<()> {
        let f = Fixture::new()?;
        let baseline = fs::read(f.path())?;
        let open = |pin: &str| Journal::open_pinned(&f.dir, 1, &f.cfg, Some(pin));
        let mut journal = f.open()?;
        let genesis = journal.pin()?;
        let proposal = f.proposal(1)?;
        let vote = journal.vote(&f.voters[0], 1, LIVE, &[], &proposal, 1)?;
        let lock = journal.pin()?;
        drop(journal);
        let reserved = fs::read(f.path())?;
        assert_ne!(lock, genesis);
        let mut recovered = open(&lock)?;
        assert_eq!(recovered.pending(), Some(&proposal));
        let block = f.certify(&proposal, vote)?;
        recovered.commit(block.clone())?;
        let final_pin = recovered.pin()?;
        drop(recovered);
        assert_ne!(lock, final_pin);
        for pin in [&genesis, &lock, &final_pin] {
            let mut replay = open(pin)?;
            assert_eq!(replay.block(1)?, block);
            assert_eq!(replay.pin()?, final_pin);
        }
        for pin in ["", "abc", &"A".repeat(64), &"0".repeat(64)] {
            assert!(open(pin).is_err());
        }
        // Both files contain a valid prefix and no truncated frames.
        // A newer offline checkpoint must still prevent signing.
        for earlier in [&baseline, &reserved] {
            fs::write(f.path(), earlier)?;
            assert!(open(&final_pin).is_err());
            assert_eq!(fs::read(f.path())?, *earlier);
        }
        fs::write(f.path(), baseline)?;
        assert!(open(&lock).is_err());
        Ok(())
    }

    #[test]
    fn journal_wire_preserves_serde_order_and_escapes() -> Result<()> {
        let wire = BASE64.encode(&[73; 38_974]);
        for proposal in [
            json!({"txs":[]}),
            json!({"txs":[{"publicKey": BASE64.encode(&[8;2001]),"signature": wire,
                "escaped": {"\n": "tab\t", "q": "\""}},null]}),
            json!({"txs":[{"signature":format!("{wire}\"\\\t")}] }),
            json!({"txs":null}),
        ] {
            for row in [
                Record::Reserve {
                    proposal: proposal.clone(),
                    proposer: 3,
                    eligible: vec![1, 3, 4],
                },
                Record::Finalize { block: proposal },
            ] {
                assert_eq!(row.wire()?, serde_json::to_vec(&row)?);
            }
        }
        Ok(())
    }

    #[test]
    fn suite_preflight_requires_exact_hybrid_field_lengths_and_canonical_padding() -> Result<()> {
        let tx = Fixture::new()?.payment.clone();
        require_transfers04(std::slice::from_ref(&tx))?;
        for (field, size) in [("publicKey", 2001), ("signature", 38974)] {
            let mut body = tx.clone();
            let mut bytes = vec![4u8; size];
            bytes[0] = 3;
            body[field] = json!(BASE64.encode(&bytes));
            assert!(require_transfers04(std::slice::from_ref(&body)).is_err());
            bytes[0] = 4;
            if size == 2001 {
                bytes.pop();
            } else {
                bytes.push(4);
            }
            body[field] = json!(BASE64.encode(&bytes));
            assert_eq!(
                body[field].as_str().unwrap().len(),
                tx[field].as_str().unwrap().len()
            );
            assert!(require_transfers04(std::slice::from_ref(&body)).is_err());
            let mut wire = tx[field].as_str().unwrap().to_owned();
            wire.replace_range(4..8, "AA==");
            body[field] = json!(wire);
            assert!(require_transfers04(std::slice::from_ref(&body)).is_err());
        }
        Ok(())
    }

    #[test]
    fn in_place_suite_check_matches_full_field_round_trip() -> Result<()> {
        let tx = json!({"publicKey":BASE64.encode(&[4u8;2001]),"signature":BASE64.encode(&vec![4;38974])});
        for (field, size) in [("publicKey", 2001), ("signature", 38974)] {
            let raw = tx[field].as_str().unwrap();
            let mut variants = Vec::new();
            for pos in [
                0,
                1,
                3,
                31,
                raw.len() / 2,
                raw.len() - 5,
                raw.len() - 3,
                raw.len() - 1,
            ] {
                for ch in ['A', 'Q', 'R', '=', '/', '?', '\n', '"', '\\'] {
                    let mut wire = raw.to_owned();
                    wire.replace_range(pos..=pos, &ch.to_string());
                    variants.push(wire);
                }
            }
            for pos in [3, raw.len() - 5] {
                let mut wire = raw.to_owned();
                wire.replace_range(pos..pos + 2, "π");
                variants.push(wire);
            }
            for wire in variants {
                let valid = crate::verify::decode64(&wire)
                    .is_ok_and(|b| b.len() == size && b.first() == Some(&4));
                let mut altered = tx.clone();
                altered[field] = Value::String(wire);
                assert_eq!(require_transfers04(&[altered]).is_ok(), valid);
            }
        }
        Ok(())
    }

    #[test]
    fn missing_or_foreign_journal_is_never_initialized_on_open() -> Result<()> {
        let f = Fixture::new()?;
        let header = fs::read(f.path())?;
        let writer = f.open()?;
        assert!(f.open().is_err(), "second writer accepted");
        drop(writer);
        assert!(Journal::open(&f.dir, 2, &f.cfg).is_err());
        let mut other = f.cfg.clone();
        other.first_port += 1;
        assert!(Journal::open(&f.dir, 1, &other).is_err());
        assert!(initialize(&f.dir, 1, &f.cfg.commitment()?).is_err());
        assert_eq!(fs::read(f.path())?, header);
        fs::remove_file(f.path())?;
        assert!(f.open().is_err());
        assert!(!f.path().exists());
        Ok(())
    }

    #[test]
    fn only_the_enrolled_signer_can_reserve_a_vote() -> Result<()> {
        let f = Fixture::new()?;
        let mut journal = f.open()?;
        let initial = journal.log.offset;
        let proposal = f.proposal(1)?;
        assert!(
            journal
                .vote(&f.voters[1], 1, LIVE, &[], &proposal, 1)
                .is_err()
        );
        assert!(
            journal
                .vote(&f.voters[0], 2, &[2, 3, 4], &[], &proposal, 1)
                .is_err()
        );
        assert!(journal.pending().is_none());
        assert_eq!(journal.log.file.metadata()?.len(), initial);
        Ok(())
    }

    #[test]
    fn crash_after_sync_before_signing_preserves_lock_until_verified_finality() -> Result<()> {
        let f = Fixture::new()?;
        let proposal = f.proposal(1)?;
        let other = f.proposal(2)?;
        let mut first = f.open()?;
        // Both proposals are independently valid at this height.
        first
            .reader()?
            .check_proposal(1, LIVE, &[], other.clone(), 2)?;
        first.log.append(&Record::Reserve {
            proposal: proposal.clone(),
            proposer: 1,
            eligible: LIVE.to_vec(),
        })?;
        let reserved = first.log.offset;
        // Simulate a crash at the durable write boundary, before publishing
        // in-memory pending state and before generating the signature.
        drop(first);
        let mut recovered = f.open()?;
        assert_eq!(recovered.pending(), Some(&proposal));
        assert!(
            recovered
                .vote(&f.voters[0], 1, LIVE, &[], &other, 2)
                .is_err()
        );
        let vote = recovered.vote(&f.voters[0], 1, LIVE, &[], &proposal, 2)?;
        assert_eq!(
            recovered.log.offset, reserved,
            "retry wrote a duplicate lock"
        );
        let block = f.certify(&proposal, vote)?;
        let mut insufficient = block.clone();
        insufficient["votes"].as_array_mut().unwrap().pop();
        assert!(recovered.commit(insufficient).is_err());
        assert_eq!(recovered.pending(), Some(&proposal));
        assert_eq!(recovered.log.offset, reserved);
        assert_eq!(recovered.commit(block.clone())?.height, 1);
        assert!(recovered.pending().is_none());
        drop(recovered);
        let mut replayed = f.open()?;
        assert_eq!(replayed.progress()?.tip, block["hash"]);
        assert_eq!(replayed.block(1)?, block);
        assert!(replayed.pending().is_none());
        assert!(
            replayed
                .vote(&f.voters[0], 1, LIVE, &[], &other, 2)
                .is_err()
        );
        Ok(())
    }

    #[test]
    fn replay_rejects_a_second_reservation_even_with_valid_checksums() -> Result<()> {
        let f = Fixture::new()?;
        let mut journal = f.open()?;
        journal.vote(&f.voters[0], 1, LIVE, &[], &f.proposal(1)?, 1)?;
        // Write an otherwise valid row using the low-level storage interface.
        // Replay must enforce the voting rule in addition to the checksum.
        journal.log.append(&Record::Reserve {
            proposal: f.proposal(2)?,
            proposer: 1,
            eligible: LIVE.to_vec(),
        })?;
        drop(journal);
        let before = fs::read(f.path())?;
        let error = f.open().err().expect("conflicting reservations accepted");
        assert!(error.to_string().contains("conflicting vote reservation"));
        assert_eq!(fs::read(f.path())?, before);
        Ok(())
    }

    #[test]
    fn failed_finalization_write_never_advances_the_head_or_unblocks_voting() -> Result<()> {
        let f = Fixture::new()?;
        let mut journal = f.open()?;
        let proposal = f.proposal(1)?;
        let vote = journal.vote(&f.voters[0], 1, LIVE, &[], &proposal, 1)?;
        let block = f.certify(&proposal, vote)?;
        // Force an unexpected tail between verification and persistence.
        journal.log.file.set_len(journal.log.offset + 1)?;
        assert!(journal.commit(block).is_err());
        assert_eq!(journal.replica.progress()?.height, 0);
        assert_eq!(journal.pending(), Some(&proposal));
        assert!(journal.blocks.is_empty());
        assert!(journal.progress().is_err());
        assert!(
            journal
                .vote(&f.voters[0], 1, LIVE, &[], &proposal, 1)
                .is_err()
        );
        drop(journal);
        assert!(f.open().is_err());
        Ok(())
    }

    #[test]
    fn torn_frames_corrupt_bytes_and_invalid_lengths_are_never_repaired_silently() -> Result<()> {
        let f = Fixture::new()?;
        let mut journal = f.open()?;
        let start = journal.log.offset as usize;
        journal.vote(&f.voters[0], 1, LIVE, &[], &f.proposal(1)?, 1)?;
        drop(journal);
        let full = fs::read(f.path())?;
        let end = full.len();
        for cut in [
            0,
            start - 1,
            start + 1,
            start + 3,
            start + 4,
            end - 33,
            end - 32,
            end - 1,
        ] {
            fs::write(f.path(), &full[..cut])?;
            assert!(f.open().is_err(), "accepted truncated journal at {cut}");
            assert_eq!(fs::read(f.path())?, &full[..cut]);
        }
        for index in [0, start + 4, end - 1] {
            let mut damaged = full.clone();
            damaged[index] ^= 1;
            fs::write(f.path(), &damaged)?;
            assert!(f.open().is_err(), "accepted changed byte at {index}");
            assert_eq!(fs::read(f.path())?, damaged);
        }
        for size in [0u32, MAX_ENTRY as u32 + 1, u32::MAX] {
            let mut damaged = full.clone();
            damaged[start..start + 4].copy_from_slice(&size.to_be_bytes());
            fs::write(f.path(), &damaged)?;
            assert!(f.open().is_err());
        }
        fs::write(f.path(), &full)?;
        assert_eq!(f.open()?.pending(), Some(&f.proposal(1)?));
        Ok(())
    }

    fn mutate_signature(record: &mut Value, offset: usize) -> Result<()> {
        let mut bytes = BASE64.decode(record["signature"].as_str().unwrap().as_bytes())?;
        bytes[offset] ^= 1;
        record["signature"] = json!(BASE64.encode(&bytes));
        Ok(())
    }

    #[test]
    fn legacy_compact_imported_and_superseding_blocks_share_one_archive() -> Result<()> {
        let f = Fixture::new()?;
        let mut log = f.open()?;
        let mut archive = Vec::new();
        for height in 1..=4 {
            let head = log.progress()?;
            let tx = f.treasury.sign_transfer(
                f.cfg.genesis["network"].as_str().unwrap(),
                height,
                &f.voters[0].address()?,
                42,
                "Mixed archive",
            )?;
            let txs = [tx];
            let proposal = log.propose(&head, &txs, None, height)?;
            let start = log.log.offset;
            let leader = head.leader_order[0];
            let vote = if height <= 2 {
                log.vote(&f.voters[0], leader, LIVE, &[], &proposal, height)?
            } else {
                if height == 4 {
                    // This seat held a different lock, superseded by a quorum
                    // of the other three seats. The final row must stand alone.
                    let other = log.propose(&head, &txs, None, height + 1)?;
                    log.vote(&f.voters[0], leader, LIVE, &[], &other, height + 1)?;
                }
                let msg = vote_message(4, proposal["hash"].as_str().unwrap());
                let sig = f.voters[3].sign_envelope(&msg)?;
                json!({"id":4,"signature":BASE64.encode(&sig)})
            };
            let block = f.certify(&proposal, vote)?;
            let position = log.log.offset;
            if height == 1 {
                // Pre-upgrade writers repeated the entire proposal at commit.
                log.log.append(&Record::Finalize {
                    block: block.clone(),
                })?;
                drop(log);
                log = f.open()?;
            } else {
                log.commit(block.clone())?;
            }
            let indexed = log.blocks.last().unwrap().start.offset;
            assert_eq!(indexed, if height == 2 { start } else { position });
            assert_eq!(log.block(height)?, block);
            assert_eq!(log.block(1)?["height"], 1);
            archive.push(block);
        }
        drop(log);
        let mut log = f.open()?;
        assert_eq!(log.progress()?.height, 4);
        assert!(log.pending().is_none());
        for i in [3, 1, 0, 2, 1] {
            assert_eq!(log.block(i as u64 + 1)?, archive[i]);
            let id = archive[i]["txs"][0]["id"].as_str().unwrap();
            assert_eq!(log.locate(id), Some((i as u64 + 1, 0)));
        }
        Ok(())
    }

    #[test]
    fn replay_checks_compact_references_and_both_vote_components() -> Result<()> {
        let f = Fixture::new()?;
        let blank = fs::read(f.path())?;
        let proposal = f.proposal(1)?;
        let mut journal = f.open()?;
        let vote = journal.vote(&f.voters[0], 1, LIVE, &[], &proposal, 1)?;
        let digest = journal.log.checksum;
        let hash = proposal["hash"].as_str().unwrap().to_owned();
        let block = f.certify(&proposal, vote)?;
        let votes = block["votes"].as_array().unwrap();
        drop(journal);
        let locked = fs::read(f.path())?;
        for case in 0..5 {
            fs::write(f.path(), if case == 0 { &blank } else { &locked })?;
            let mut j = f.open()?;
            let mut seal = Record::FinalizeReservedV1 {
                reservation: digest,
                hash: hash.clone(),
                votes: votes.clone(),
            };
            if let Record::FinalizeReservedV1 {
                reservation,
                hash,
                votes,
            } = &mut seal
            {
                match case {
                    0 => {} // No earlier lock.
                    1 => reservation[0] ^= 1,
                    2 => *hash = "0".repeat(64),
                    3 => mutate_signature(&mut votes[0], 1)?,
                    _ => mutate_signature(&mut votes[0], 38973)?,
                }
            }
            // Valid frame checksums never replace certificate verification.
            j.log.append(&seal)?;
            drop(j);
            let before = fs::read(f.path())?;
            assert!(f.open().is_err(), "accepted damaged seal {case}");
            assert_eq!(fs::read(f.path())?, before);
        }
        fs::write(f.path(), &locked)?;
        let mut j = f.open()?;
        j.commit(block)?;
        drop(j);
        let complete = fs::read(f.path())?;
        for end in [locked.len() + 1, complete.len() - 33, complete.len() - 1] {
            fs::write(f.path(), &complete[..end])?;
            assert!(f.open().is_err(), "accepted partial seal");
            assert_eq!(fs::read(f.path())?, &complete[..end]);
        }
        Ok(())
    }

    #[test]
    fn archive_reads_pin_the_verified_final_frame_even_after_rechecksumming() -> Result<()> {
        let f = Fixture::new()?;
        let p = f.proposal(1)?;
        let mut j = f.open()?;
        let vote = j.vote(&f.voters[0], 1, LIVE, &[], &p, 1)?;
        let block = f.certify(&p, vote)?;
        let head = j.log.cursor();
        let (_, mut seal) = Record::finalization(&block, j.pending.as_ref(), head)?;
        j.commit(block.clone())?;
        assert_eq!(j.block(1)?, block);
        // Mutate only the vote order. Even a still-valid certificate must
        // not silently replace the exact archive accepted by a live reader.
        let Record::FinalizeReservedV1 { votes, .. } = &mut seal else {
            panic!("expected compact seal")
        };
        votes.swap(0, 1);
        let changed = EncodedRecord::new(&seal, head.checksum)?;
        assert_eq!(head.offset + 36 + changed.bytes.len() as u64, j.log.offset);
        j.log.file.seek(SeekFrom::Start(head.offset + 4))?;
        j.log.file.write_all(&changed.bytes)?;
        j.log.file.write_all(&changed.sum)?;
        assert!(j.block(1).is_err());
        assert!(j.progress().is_err());
        Ok(())
    }

    #[test]
    fn packed_snapshot_is_smaller_and_authenticated_before_any_bootstrap_write() -> Result<()> {
        use crate::{
            archive::{self, SnapshotFormat},
            node::checkpoint,
        };
        let f = Fixture::new()?;
        let mut source = f.open()?;
        let mut blocks = vec![];
        for n in 1..=2 {
            let head = source.progress()?;
            let tx = f.treasury.sign_transfer(
                f.cfg.genesis["network"].as_str().unwrap(),
                n,
                &f.voters[0].address()?,
                42,
                "Packed archive",
            )?;
            let p = source.propose(&head, &[tx], None, n)?;
            let vote = source.vote(&f.voters[0], head.leader_order[0], LIVE, &[], &p, n)?;
            let block = f.certify(&p, vote)?;
            source.commit(block.clone())?;
            blocks.push(block);
        }
        let head = source.progress()?;
        let path = f.dir.join("packed");
        let original = f.dir.join("original");
        let reported = checkpoint::export(&mut source, &path, SnapshotFormat::Packed)?;
        checkpoint::export(&mut source, &original, SnapshotFormat::Json)?;
        assert!(checkpoint::export(&mut source, &path, SnapshotFormat::Packed).is_err());
        let archive = fs::read(&path)?;
        let legacy = fs::read(&original)?;
        assert!(archive.len() * 100 < legacy.len() * 76);
        let pin = HEXLOWER.encode(&Sha3_256::digest(&archive));
        assert_eq!(reported["digest"], pin);
        let child = f.dir.join("receiver");
        fs::create_dir(&child)?;
        initialize(&child, 2, &f.cfg.commitment()?)?;
        let mut dest = Journal::open(&child, 2, &f.cfg)?;
        let before = dest.log.offset;
        let invalid = f.dir.join("invalid");
        for field in ["votes", "txs"] {
            for offset in [1, 38973] {
                let mut edited = blocks.clone();
                mutate_signature(&mut edited[1][field][0], offset)?;
                let mut bad = archive::header(&head, SnapshotFormat::Packed);
                for row in edited {
                    let wire = archive::encode_block(&row, SnapshotFormat::Packed)?;
                    bad.extend_from_slice(&(wire.len() as u32).to_be_bytes());
                    bad.extend_from_slice(&wire);
                }
                let digest = HEXLOWER.encode(&Sha3_256::digest(&bad));
                fs::write(&invalid, &bad)?;
                assert!(checkpoint::import(&mut dest, &f.cfg, &invalid, &digest).is_err());
                assert_eq!(dest.log.offset, before);
                assert_eq!(dest.progress()?.height, 0);
            }
        }
        // A sound digest over the wrong encoding must still be rejected.
        for (mut bytes, packed) in [
            (archive.clone(), SnapshotFormat::Json),
            (archive.clone(), SnapshotFormat::Compact),
            (legacy, SnapshotFormat::Packed),
        ] {
            bytes[..archive::HEADER_LEN].copy_from_slice(&archive::header(&head, packed));
            let digest = HEXLOWER.encode(&Sha3_256::digest(&bytes));
            fs::write(&invalid, &bytes)?;
            assert!(checkpoint::import(&mut dest, &f.cfg, &invalid, &digest).is_err());
            assert_eq!(dest.log.offset, before);
        }
        let actual = checkpoint::import(&mut dest, &f.cfg, &path, &pin)?;
        assert_eq!(actual.tip, head.tip);
        drop(dest);
        let mut replay = Journal::open(&child, 2, &f.cfg)?;
        assert_eq!(replay.block(1)?, blocks[0]);
        assert_eq!(replay.block(2)?, blocks[1]);
        drop(replay);

        let compact = f.dir.join("compact");
        let report = checkpoint::export(&mut source, &compact, SnapshotFormat::Compact)?;
        let compact_pin = report["digest"].as_str().unwrap();
        assert!(fs::metadata(&compact)?.len() < archive.len() as u64);
        let third = f.dir.join("compact-seat");
        fs::create_dir(&third)?;
        initialize(&third, 3, &f.cfg.commitment()?)?;
        let mut receiver = Journal::open(&third, 3, &f.cfg)?;
        let restored = checkpoint::import(&mut receiver, &f.cfg, &compact, compact_pin)?;
        assert_eq!(restored.tip, head.tip);
        drop(receiver);
        let mut replay = Journal::open(&third, 3, &f.cfg)?;
        assert_eq!(replay.block(1)?, blocks[0]);
        assert_eq!(replay.block(2)?, blocks[1]);
        drop(replay);
        fs::remove_file(third.join("votes.oth"))?;
        fs::remove_dir(third)?;
        for file in [path, original, invalid, compact, child.join("votes.oth")] {
            fs::remove_file(file)?;
        }
        fs::remove_dir(child)?;
        Ok(())
    }

    #[test]
    fn signed_snapshot_transport_replays_before_writing_and_never_overwrites() -> Result<()> {
        use crate::archive;
        let f = Fixture::new()?;
        let mut journal = f.open()?;
        let proposal = f.proposal(1)?;
        let vote = journal.vote(&f.voters[0], 1, LIVE, &[], &proposal, 1)?;
        let head = journal.commit(f.certify(&proposal, vote)?)?;
        let certificate = journal.block(1)?;
        let snapshot = |block: &Value| -> Result<Vec<u8>> {
            let raw = serde_json::to_vec(block)?;
            let mut bytes = archive::header(&head, archive::SnapshotFormat::Json);
            bytes.extend_from_slice(&(raw.len() as u32).to_be_bytes());
            bytes.extend_from_slice(&raw);
            Ok(bytes)
        };
        let bytes = snapshot(&certificate)?;
        let pin = HEXLOWER.encode(&Sha3_256::digest(&bytes));
        let run = |op: &str, src: &str, digest: &str, dest: Option<&str>| -> Result<()> {
            let mut args = vec![
                op.to_owned(),
                f.dir.display().to_string(),
                f.cfg.commitment()?,
                f.dir.join(src).display().to_string(),
                digest.to_string(),
            ];
            if let Some(name) = dest {
                args.push(f.dir.join(name).display().to_string());
            }
            archive::command(&args)
        };
        fs::write(f.dir.join("committee.json"), serde_json::to_vec(&f.cfg)?)?;
        fs::write(f.dir.join("snapshot"), &bytes)?;
        run("verify", "snapshot", &pin, None)?;
        assert!(run("split", "snapshot", &"0".repeat(64), Some("parts")).is_err());
        assert!(!f.dir.join("parts").exists());
        run("split", "snapshot", &pin, Some("parts"))?;
        assert!(run("split", "snapshot", &pin, Some("parts")).is_err());
        run("join", "parts", &pin, Some("copy"))?;
        assert_eq!(fs::read(f.dir.join("copy"))?, bytes);
        assert!(run("join", "parts", &pin, Some("copy")).is_err());
        let part = f.dir.join("parts/part-000000.bin");
        fs::write(&part, &bytes[..bytes.len() - 1])?;
        assert!(run("join", "parts", &pin, Some("other")).is_err());
        assert!(!f.dir.join("other").exists());
        // A matching SHA3 digest cannot authorize a modified vote.
        for i in [1, 38973] {
            let mut bad = certificate.clone();
            mutate_signature(&mut bad["votes"][1], i)?;
            let bytes = snapshot(&bad)?;
            let changed = HEXLOWER.encode(&Sha3_256::digest(&bytes));
            fs::write(f.dir.join("snapshot"), &bytes)?;
            assert!(run("verify", "snapshot", &changed, None).is_err());
        }
        fs::remove_file(part)?;
        for name in ["parts/manifest.json", "snapshot", "copy", "committee.json"] {
            fs::remove_file(f.dir.join(name))?;
        }
        fs::remove_dir(f.dir.join("parts"))?;
        Ok(())
    }

    #[test]
    fn staged_successor_checks_election_and_every_hybrid_vote_before_seal() -> Result<()> {
        let f = Fixture::new()?;
        let mut journal = f.open()?;
        let parent = journal.progress()?;
        let p = journal.propose(&parent, std::slice::from_ref(&f.payment), None, 1)?;
        assert_eq!(p, f.proposal(1)?);
        let hash = p["hash"].as_str().unwrap();
        assert!(journal.seal(hash, vec![]).is_err());
        assert!(journal.vote(&f.voters[0], 2, LIVE, &[], &p, 1).is_err());
        assert!(journal.pending().is_none());
        let vote = journal.vote(&f.voters[0], 1, LIVE, &[], &p, 1)?;
        let block = f.certify(&p, vote)?;
        let votes = block["votes"].as_array().unwrap();
        assert!(journal.seal(&"a".repeat(64), votes.clone()).is_err());
        assert!(journal.seal(hash, votes[..2].to_vec()).is_err());
        for offset in [1, 38973] {
            let mut changed = votes.clone();
            mutate_signature(&mut changed[2], offset)?;
            assert!(journal.seal(hash, changed).is_err());
        }
        assert_eq!(journal.pending(), Some(&p));
        assert_eq!(journal.progress()?.tip, parent.tip);
        drop(journal);
        let mut reopened = f.open()?;
        assert_eq!(reopened.seal(hash, votes.clone())?.tip, hash);
        assert!(reopened.receipt(2).is_err());
        assert_eq!(reopened.receipt(1)?, block);
        assert!(reopened.receipt.is_none());
        assert_eq!(reopened.receipt(1)?, block);
        reopened.log.fault = true;
        assert!(reopened.receipt(1).is_err());
        reopened.log.fault = false;
        assert!(reopened.pending().is_none());
        assert!(reopened.seal(hash, votes.clone()).is_err());
        assert!(
            reopened
                .propose(&parent, std::slice::from_ref(&f.payment), None, 2)
                .is_err()
        );
        drop(reopened);
        assert_eq!(f.open()?.block(1)?, block);
        Ok(())
    }

    #[test]
    fn valid_quorum_cannot_reuse_a_prepared_state_with_changed_wallet_signatures() -> Result<()> {
        let f = Fixture::new()?;
        let mut journal = f.open()?;
        let p = f.proposal(1)?;
        let vote = journal.vote(&f.voters[0], 1, LIVE, &[], &p, 1)?;
        for offset in [1, 38973] {
            let mut changed = p.clone();
            mutate_signature(&mut changed["txs"][0], offset)?;
            changed.as_object_mut().unwrap().remove("hash");
            let hash = digest("BLOCK", &changed)?;
            changed["hash"] = json!(hash);
            let sig = f.voters[0].sign_envelope(&vote_message(1, &hash))?;
            let alternate = f.certify(&changed, json!({"id":1,"signature":BASE64.encode(&sig)}))?;
            assert!(journal.commit(alternate).is_err());
            assert_eq!(journal.progress()?.height, 0);
            assert_eq!(journal.pending(), Some(&p));
            journal.vote(&f.voters[0], 1, LIVE, &[], &p, 1)?;
        }
        assert_eq!(journal.commit(f.certify(&p, vote)?)?.height, 1);
        Ok(())
    }

    #[test]
    fn interrupted_reservation_survives_without_issuing_a_vote() -> Result<()> {
        let f = Fixture::new()?;
        let p = f.proposal(1)?;
        let mut journal = f.open()?;
        {
            let _unissued = journal.reserve_vote(&f.voters[0], 1, LIVE, &[], &p, 1)?;
        }
        drop(journal);
        let mut recovered = f.open()?;
        assert_eq!(recovered.pending(), Some(&p));
        assert!(
            recovered
                .vote(&f.voters[0], 1, LIVE, &[], &f.proposal(2)?, 2)
                .is_err()
        );
        let vote = recovered.vote(&f.voters[0], 1, LIVE, &[], &p, 2)?;
        assert_eq!(recovered.commit(f.certify(&p, vote)?)?.height, 1);
        Ok(())
    }

    #[test]
    fn parallel_record_encoding_cannot_publish_invalid_votes_or_stale_frames() -> Result<()> {
        let f = Fixture::new()?;
        let mut journal = f.open()?;
        let mut txs = vec![f.payment.clone()];
        for nonce in 2..=8 {
            txs.push(f.treasury.sign_transfer(
                f.cfg.genesis["network"].as_str().unwrap(),
                nonce,
                &f.voters[0].address()?,
                42,
                "Journal batch",
            )?);
        }
        let proposal = journal.propose(&journal.progress()?, &txs, None, 1)?;
        let before = journal.log.checksum;
        let local = journal.vote(&f.voters[0], 1, LIVE, &[], &proposal, 1)?;
        let block = f.certify(&proposal, local)?;
        let stale = EncodedRecord::new(
            &Record::Finalize {
                block: block.clone(),
            },
            before,
        )?;
        let size = fs::metadata(f.path())?.len();
        assert!(journal.log.append_encoded(stale).is_err());
        for offset in [1, 38973] {
            let mut bad = block.clone();
            mutate_signature(&mut bad["votes"][2], offset)?;
            assert!(journal.commit(bad).is_err());
            assert_eq!(journal.pending(), Some(&proposal));
            assert_eq!(fs::metadata(f.path())?.len(), size);
            assert_eq!(journal.progress()?.height, 0);
        }
        let head = journal.commit(block.clone())?;
        assert_eq!(head.transactions, 8);
        assert_eq!(head.votes, 3);
        let compact_len = fs::metadata(f.path())?.len() - size;
        let full_len = 36
            + EncodedRecord::new(
                &Record::Finalize {
                    block: block.clone(),
                },
                before,
            )?
            .bytes
            .len() as u64;
        assert!(compact_len * 2 < full_len);
        assert_eq!(journal.block(1)?, block);
        drop(journal);
        let mut reopened = f.open()?;
        assert_eq!(reopened.progress()?.tip, head.tip);
        assert_eq!(reopened.block(1)?, block);
        Ok(())
    }

    fn next_certified(journal: &mut Journal, f: &Fixture) -> Result<Value> {
        let head = journal.progress()?;
        let height = head.height + 1;
        let payment = f.treasury.sign_transfer(
            f.cfg.genesis["network"].as_str().unwrap(),
            height,
            &f.voters[0].address()?,
            42,
            "Tiered replay",
        )?;
        let proposal = journal.propose(&head, &[payment], None, height)?;
        let vote = journal.vote(
            &f.voters[0],
            head.leader_order[0],
            LIVE,
            &[],
            &proposal,
            height,
        )?;
        let block = f.certify(&proposal, vote)?;
        journal.commit(block.clone())?;
        Ok(block)
    }

    #[test]
    fn v8_interleaves_independent_and_dependent_full_certificates() -> Result<()> {
        let f = Fixture::new()?;
        let mut source = f.open()?;
        let other = f.dir.join("peer");
        fs::create_dir(&other)?;
        initialize(&other, 2, &f.cfg.commitment()?)?;
        let mut peer = Journal::open(&other, 2, &f.cfg)?;
        let mut expected = Vec::new();
        for i in 0..4 {
            let block = next_certified(&mut source, &f)?;
            let entry = Record::Finalize {
                block: block.clone(),
            };
            if i % 2 == 0 {
                // An older independent V7 import resets the source even
                // when a newer receipt could reference a previous frame.
                let independent = EncodedRecord::new(&entry, peer.log.checksum)?;
                assert!(!frames::needs_source(&independent.bytes));
                peer.log.append_encoded(independent)?;
            } else {
                peer.log.append(&entry)?;
            }
            drop(peer);
            peer = Journal::open(&other, 2, &f.cfg)?;
            assert_eq!(peer.blocks[i].source.is_some(), i % 2 != 0);
            expected.push(block);
        }
        for i in [3, 1, 4, 2] {
            assert_eq!(peer.block(i)?, expected[i as usize - 1]);
        }
        let pin = peer.pin()?;
        drop(peer);
        // A forged V8 frame with a fresh rolling checksum still undergoes
        // ordinary signature, block and certificate verification at replay.
        let next = next_certified(&mut source, &f)?;
        for at in [1, 38973] {
            let mut bad = next.clone();
            mutate_signature(&mut bad["txs"][0], at)?;
            let mut peer = Journal::open_pinned(&other, 2, &f.cfg, Some(&pin))?;
            let length = peer.validated_length();
            peer.log.append(&Record::Finalize { block: bad })?;
            drop(peer);
            assert!(Journal::open(&other, 2, &f.cfg).is_err());
            // Return only the isolated fixture to the pre-tamper state.
            OpenOptions::new()
                .write(true)
                .open(other.join("votes.oth"))?
                .set_len(length)?;
        }
        fs::remove_file(other.join("votes.oth"))?;
        fs::remove_dir(other)?;
        Ok(())
    }

    #[test]
    fn v10_measures_complete_live_records_on_the_same_signed_batches() -> Result<()> {
        for size in [32u64, 48] {
            let f = Fixture::new()?;
            let mut log = f.open()?;
            let mut blocks = Vec::new();
            let mut totals = [log.validated_length(); 4];
            let mut previous = [log.log.checksum; 4];
            for height in 1..=3 {
                let rows = (1..=size)
                    .map(|n| {
                        f.treasury.sign_transfer(
                            f.cfg.genesis["network"].as_str().unwrap(),
                            (height - 1) * size + n,
                            &f.voters[0].address()?,
                            42,
                            "Measured journal",
                        )
                    })
                    .collect::<Result<Vec<_>>>()?;
                let head = log.progress()?;
                let proposal = log.propose(&head, &rows, None, height)?;
                let start = log.log.cursor();
                let record = Record::Reserve {
                    proposal: proposal.clone(),
                    proposer: head.leader_order[0],
                    eligible: LIVE.to_vec(),
                };
                let source = log.log.source();
                let raw = serde_json::to_vec(&record)?;
                let versions = [
                    frames::legacy(raw.clone(), None)?,
                    match source.as_deref() {
                        Some(dict) => frames::delta_v8(raw.clone(), dict)?,
                        None => frames::legacy(raw.clone(), None)?,
                    },
                    frames::legacy(
                        raw.clone(),
                        source.as_deref().map(frames::Dictionary::primary),
                    )?,
                    match source.as_deref() {
                        Some(dict) => frames::previous_delta(raw.clone(), dict)?,
                        None => frames::journal(raw.clone())?,
                    },
                ];
                if let Some(dict) = source.as_deref() {
                    let mut samples = [Vec::new(), Vec::new()];
                    let old = frames::build39_delta(raw.clone(), dict)?;
                    let new = frames::delta(raw.clone(), dict)?;
                    assert_eq!(
                        frames::unpack_with(&old, MAX_ENTRY, Some(dict))?.as_ref(),
                        &raw
                    );
                    assert!(new.len() <= old.len());
                    assert!(new.len() <= versions[3].len());
                    // Compare the same proposal with both encoders. Include
                    // compact JSON generation and range selection, excluding
                    // signing, hashing and disk I/O. Verify bytes out of band.
                    let mut costs = [Vec::new(), Vec::new()];
                    for i in 0..12 {
                        for x in [i % 2, 1 - i % 2] {
                            let begin = std::time::Instant::now();
                            let packed = if x == 0 {
                                frames::build39_delta(serde_json::to_vec(&record)?, dict)?
                            } else {
                                frames::delta(record.wire()?, dict)?
                            };
                            costs[x].push(begin.elapsed().as_micros());
                            assert_eq!(packed, if x == 0 { &old } else { &new }.as_slice());
                        }
                    }
                    eprintln!(
                        "Reservation: {}",
                        json!({"payments":size,"height":height,
                            "previousBytes":old.len(),"currentBytes":new.len(),
                            "previousUs":costs[0],"currentUs":costs[1]})
                    );
                    for wire in [&versions[3], &new] {
                        assert_eq!(
                            frames::unpack_with(wire, MAX_ENTRY, Some(dict))?.as_ref(),
                            &raw
                        );
                    }
                    for i in 0..12 {
                        for x in [i % 2, 1 - i % 2] {
                            let input = raw.clone();
                            let start = std::time::Instant::now();
                            let packed = if x == 0 {
                                frames::previous_delta(input, dict)?
                            } else {
                                frames::delta(input, dict)?
                            };
                            samples[x].push(start.elapsed().as_micros());
                            assert_eq!(packed, if x == 0 { &versions[3] } else { &new }.as_slice());
                        }
                    }
                    eprintln!(
                        "Encoding: {}",
                        json!({"payments":size,"height":height,"priorUs":samples[0],"currentUs":samples[1]})
                    );
                }
                let vote = log.vote(
                    &f.voters[0],
                    head.leader_order[0],
                    LIVE,
                    &[],
                    &proposal,
                    height,
                )?;
                let reservation = log.log.cursor();
                let block = f.certify(&proposal, vote)?;
                let mut lengths = [0u64; 4];
                for (i, bytes) in versions.iter().enumerate() {
                    let digest = EncodedRecord::hash(previous[i], bytes);
                    let mut seal =
                        Record::finalization(&block, log.pending.as_ref(), reservation)?.1;
                    let Record::FinalizeReservedV1 {
                        reservation: sum, ..
                    } = &mut seal
                    else {
                        unreachable!()
                    };
                    *sum = digest;
                    let encoded = if i == 3 {
                        frames::journal(serde_json::to_vec(&seal)?)?
                    } else {
                        frames::legacy(serde_json::to_vec(&seal)?, None)?
                    };
                    previous[i] = EncodedRecord::hash(digest, &encoded);
                    lengths[i] = (bytes.len() + encoded.len() + 72) as u64;
                    totals[i] += lengths[i];
                }
                assert!(reservation.offset - start.offset <= versions[2].len() as u64 + 36);
                log.commit(block.clone())?;
                let current = log.validated_length() - start.offset;
                blocks.push(block);
                assert!(current < lengths[2]);
                assert!(current <= lengths[3]);
                eprintln!(
                    "Live record: {}",
                    json!({
                        "payments":size,"height":height,"votes":3,
                        "v7Bytes":lengths[0],"v7Cumulative":totals[0],
                        "v8Bytes":lengths[1],"v8Cumulative":totals[1],
                        "v9Bytes":lengths[2],"v9Cumulative":totals[2],
                        "build37Bytes":lengths[3],"build37Cumulative":totals[3],
                        "build38Bytes":current,"build38Cumulative":log.validated_length()
                    })
                );
            }
            let pin = log.pin()?;
            drop(log);
            let mut times = [Vec::new(), Vec::new()];
            for mode in [false, true, true, false, false, true] {
                let now = std::time::Instant::now();
                let loaded =
                    Journal::replay_mode(&f.dir, 1, &f.cfg, Some(&pin), &f.path(), None, mode)?;
                times[usize::from(mode)].push(now.elapsed().as_micros());
                assert_eq!(loaded.pin()?, pin);
                assert_eq!(loaded.progress()?.tip, blocks[2]["hash"]);
                assert_eq!(loaded.progress()?.transactions, 3 * size);
            }
            eprintln!(
                "Replay: {}",
                json!({"payments":size,"blocks":3,"sequentialUs":times[0],"pipelineUs":times[1]})
            );
            let mut replay = Journal::open_pinned(&f.dir, 1, &f.cfg, Some(&pin))?;
            assert_eq!(replay.pin()?, pin);
            for n in [3, 1, 2, 3] {
                assert_eq!(replay.block(n)?, blocks[n as usize - 1]);
            }
            // A cached extension still requires re-reading its exact source.
            // A valid rolling checksum over changed bytes is insufficient.
            if let Some(location) = replay.blocks[2].source.as_ref()
                && location.primary.is_some()
            {
                let start = location.start;
                let file = &mut replay.log.file;
                file.seek(SeekFrom::Start(start.offset))?;
                let (mut raw, _) = Log::read_file(file, None)?.unwrap();
                raw[9] ^= 1;
                file.seek(SeekFrom::Start(start.offset + 4))?;
                file.write_all(&raw)?;
                file.write_all(&EncodedRecord::hash(start.checksum, &raw))?;
                assert!(replay.block(3).is_err());
                assert!(replay.progress().is_err());
                drop(replay);
                assert!(Journal::open_pinned(&f.dir, 1, &f.cfg, Some(&pin)).is_err());
            }
        }
        Ok(())
    }

    #[test]
    fn v8_bounded_sources_survive_reservation_restart_and_random_access() -> Result<()> {
        let f = Fixture::new()?;
        let mut j = f.open()?;
        let mut blocks = Vec::new();
        for i in 0..=WINDOW + 2 {
            let block = next_certified(&mut j, &f)?;
            let age = i % (WINDOW + 1);
            let context = j.log.history.as_ref().unwrap();
            assert_eq!(context.age, age);
            assert_eq!(j.blocks.last().unwrap().source.is_some(), age != 0);
            blocks.push(block);
        }
        let head = j.progress()?;
        let n = head.height + 1;
        let row = f.treasury.sign_transfer(
            f.cfg.genesis["network"].as_str().unwrap(),
            n,
            &f.voters[0].address()?,
            27,
            "After rotation",
        )?;
        let proposal = j.propose(&head, &[row], None, n)?;
        let _vote = j.vote(&f.voters[0], head.leader_order[0], LIVE, &[], &proposal, n)?;
        let reserved = j.pin()?;
        drop(j);
        let mut log = Journal::open_pinned(&f.dir, 1, &f.cfg, Some(&reserved))?;
        assert_eq!(log.pending(), Some(&proposal));
        let local = log.vote(&f.voters[0], head.leader_order[0], LIVE, &[], &proposal, n)?;
        assert_eq!(log.pin()?, reserved);
        let block = f.certify(&proposal, local)?;
        log.commit(block.clone())?;
        blocks.push(block);
        for (i, block) in blocks.iter().enumerate().rev() {
            assert_eq!(log.block(i as u64 + 1)?, *block);
        }
        let follow = next_certified(&mut log, &f)?;
        drop(log);
        assert_eq!(f.open()?.block(n + 1)?, follow);
        Ok(())
    }

    #[test]
    fn v8_corrupt_source_fails_closed_even_with_memory_cache() -> Result<()> {
        let f = Fixture::new()?;
        let mut log = f.open()?;
        next_certified(&mut log, &f)?;
        let second = next_certified(&mut log, &f)?;
        assert_eq!(log.block(2)?, second);
        let location = log.blocks[1].source.as_ref().unwrap();
        let start = location.start;
        log.log.file.seek(SeekFrom::Start(start.offset))?;
        let (mut bytes, _) = Log::read_file(&mut log.log.file, None)?.unwrap();
        bytes[9] ^= 1;
        let replaced = EncodedRecord::hash(start.checksum, &bytes);
        log.log.file.seek(SeekFrom::Start(start.offset + 4))?;
        log.log.file.write_all(&bytes)?;
        log.log.file.write_all(&replaced)?;
        assert!(log.block(2).is_err());
        assert!(log.progress().is_err());
        drop(log);
        assert!(f.open().is_err());
        Ok(())
    }

    #[test]
    fn stream_rollover_replays_pending_votes_and_restores_exact_bytes() -> Result<()> {
        let f = Fixture::new()?;
        let dir = f.dir.canonicalize()?;
        let root = dir.with_extension("stream");
        fs::create_dir(&root)?;
        let marker = dir.join("stream.oth");
        let mut original = f.open()?;
        let stale = original.pin()?;
        let mut blocks = vec![next_certified(&mut original, &f)?];
        let pin = original.pin()?;
        drop(original);
        let before = fs::read(f.path())?;
        let stage = |trusted: &str, limit: u64| {
            cold::prepare_stream(f.open()?, &f.dir, &f.cfg, trusted, &marker, &root, limit)
        };
        assert!(stage(&stale, 65_536).is_err());
        assert!(stage(&pin, 65_535).is_err());
        assert!(stage(&pin, 1_073_741_825).is_err());
        assert!(!marker.exists());
        assert!(fs::read_dir(&root)?.next().is_none());
        let report = stage(&pin, 65_536)?;
        assert_eq!(report["format"], "OTH-STORAGE-40");
        assert_eq!(report["restoreVerified"], true);
        assert_eq!(report["installed"], false);
        assert!(stage(&pin, 65_536).is_err());
        let identity = fs::read(&marker)?;
        assert_eq!(report["hotBytes"], identity.len().to_string());
        let parts = root.join(format!("{pin}.stream"));
        let replay =
            |anchor: &str| Journal::replay(&f.dir, 1, &f.cfg, Some(anchor), &marker, Some(&root));
        assert!(replay(&stale).is_err());
        assert!(Journal::replay(&f.dir, 1, &f.cfg, None, &marker, Some(&root)).is_err());
        assert!(Journal::replay(&f.dir, 1, &f.cfg, Some(&pin), &marker, None).is_err());
        let duplicate = dir.join("duplicate.oth");
        fs::copy(&marker, &duplicate)?;
        let mut log = replay(&pin)?;
        assert!(Journal::replay(&f.dir, 1, &f.cfg, Some(&pin), &duplicate, Some(&root)).is_err());
        let head = log.progress()?;
        let height = head.height + 1;
        let tx = f.treasury.sign_transfer(
            f.cfg.genesis["network"].as_str().unwrap(),
            height,
            &f.voters[0].address()?,
            42,
            "Stream replay",
        )?;
        let proposal = log.propose(&head, &[tx], None, height)?;
        let vote = log.vote(
            &f.voters[0],
            head.leader_order[0],
            LIVE,
            &[],
            &proposal,
            height,
        )?;
        let reserved = log.pin()?;
        drop(log);
        let mut log = replay(&reserved)?;
        assert_eq!(log.pending(), Some(&proposal));
        let block = f.certify(&proposal, vote)?;
        log.commit(block.clone())?;
        blocks.push(block);
        for _ in 0..3 {
            blocks.push(next_certified(&mut log, &f)?);
        }
        let latest = log.pin()?;
        let usage = log.storage_usage()?;
        assert_eq!(usage["mode"], "stream");
        assert_eq!(usage["segmentLimitBytes"], "65536");
        assert_eq!(usage["hotBytes"], report["hotBytes"]);
        let n = usage["segments"].as_u64().unwrap();
        assert!(n >= 3);
        drop(log);
        let mut log = replay(&latest)?;
        assert_eq!(log.storage_usage()?, usage);
        for i in [4, 1, 3, 5, 2] {
            assert_eq!(log.block(i)?, blocks[i as usize - 1]);
        }
        let mut expected = before.clone();
        for i in 0..n {
            let bytes = fs::read(parts.join(format!("{i:016x}.part")))?;
            assert!(!bytes.is_empty() && bytes.len() <= 65_536);
            if i + 1 < n {
                assert_eq!(bytes.len(), 65_536);
            }
            expected.extend_from_slice(&bytes);
        }
        assert_eq!(usage["logicalBytes"], expected.len().to_string());
        // Replay identical proposals and *existing* certificates into a plain
        // journal, without signing any new votes. Compare both encoders and
        // the eventual recovery file byte-for-byte.
        let reference = dir.join("reference.oth");
        fs::write(&reference, &before)?;
        let mut plain = Journal::replay(&f.dir, 1, &f.cfg, Some(&pin), &reference, None)?;
        for block in &blocks[1..] {
            let mut proposal = block.clone();
            proposal.as_object_mut().unwrap().remove("votes");
            let head = plain.progress()?;
            plain.reserve_vote(
                &f.voters[0],
                head.leader_order[0],
                LIVE,
                &[],
                &proposal,
                head.height + 1,
            )?;
            plain.commit(block.clone())?;
        }
        assert_eq!(plain.pin()?, latest);
        drop(plain);
        assert_eq!(fs::read(&reference)?, expected);
        let full = dir.join("restore.oth");
        let result = cold::prepare(log, &f.dir, &f.cfg, &latest, &full, None)?;
        assert_eq!(result["restoreVerified"], true);
        assert_eq!(fs::read(&full)?, expected);
        assert_eq!(fs::read(&marker)?, identity);
        assert_eq!(fs::read(f.path())?, before);
        eprintln!("Streaming: {usage}");
        // Any inconsistent data or cursor blocks admission, including a torn
        // append when an older (otherwise valid) prefix anchor is supplied.
        let cursor = parts.join("commits");
        let rows = fs::read(&cursor)?;
        let mut bad = rows.clone();
        bad[identity.len() + 10] ^= 1;
        fs::write(&cursor, &bad)?;
        assert!(replay(&pin).is_err());
        fs::write(&cursor, &rows[..rows.len() - 1])?;
        assert!(replay(&pin).is_err());
        fs::write(&cursor, &rows[..rows.len() - 40])?;
        assert!(replay(&pin).is_err());
        fs::write(&cursor, &rows)?;
        let first = parts.join("0000000000000000.part");
        let mut data = fs::read(&first)?;
        data[15] ^= 1;
        fs::write(&first, &data)?;
        assert!(replay(&latest).is_err());
        data[15] ^= 1;
        fs::write(&first, &data)?;
        let last = parts.join(format!("{:016x}.part", n - 1));
        let data = fs::read(&last)?;
        fs::write(&last, &data[..data.len() - 1])?;
        assert!(replay(&pin).is_err());
        fs::write(&last, &data)?;
        let mut log = replay(&latest)?;
        let head = log.progress()?;
        let tx = f.treasury.sign_transfer(
            f.cfg.genesis["network"].as_str().unwrap(),
            head.height + 1,
            &f.voters[0].address()?,
            42,
            "Stream replay",
        )?;
        let proposal = log.propose(&head, &[tx], None, head.height + 1)?;
        if data.len() == 65_536 {
            fs::write(parts.join(format!("{n:016x}.part")), [1])?;
        } else {
            OpenOptions::new()
                .append(true)
                .open(&last)?
                .write_all(&[1])?;
        }
        assert!(
            log.vote(
                &f.voters[0],
                head.leader_order[0],
                LIVE,
                &[],
                &proposal,
                head.height + 1
            )
            .is_err()
        );
        assert!(log.progress().is_err());
        drop(log);
        assert!(replay(&latest).is_err());
        for path in [marker, duplicate, full, reference] {
            fs::remove_file(path)?;
        }
        for path in [&parts, &root] {
            for entry in fs::read_dir(path)? {
                fs::remove_file(entry?.path())?;
            }
            fs::remove_dir(path)?;
        }
        Ok(())
    }

    #[test]
    fn automatic_retention_handles_exact_cutoffs_and_verifies_reconstruction() -> Result<()> {
        let f = Fixture::new()?;
        let dir = f.dir.canonicalize()?;
        let root = dir.with_extension("automatic");
        fs::create_dir(&root)?;
        let hot = dir.join("staged.oth");
        let mut log = f.open()?;
        let stale = log.pin()?;
        let mut blocks = Vec::new();
        for _ in 0..5 {
            blocks.push(next_certified(&mut log, &f)?);
        }
        let pin = log.pin()?;
        let size = log.validated_length();
        let end = log.blocks[2].end;
        let marker =
            (header(1, &f.cfg.commitment()?).len() + b"\xffOTH/COLD/35\0".len() + 80) as u64;
        let budget = size - end + marker;
        drop(log);
        let original = fs::read(f.path())?;
        let run = |trusted: &str, target: u64, min: u64, stage: bool| {
            cold::automatic(
                f.open()?,
                &f.dir,
                &f.cfg,
                trusted,
                target,
                min,
                stage.then_some((hot.as_path(), root.as_path())),
            )
        };
        assert!(run(&stale, budget, 2, true).is_err());
        assert!(run(&pin, 0, 1, true).is_err());
        assert!(run(&pin, budget, 0, true).is_err());
        assert_eq!(run(&pin, size, 2, true)?["status"], "within-budget");
        assert_eq!(run(&pin, budget, 6, true)?["status"], "too-few-blocks");
        assert_eq!(
            run(&pin, budget - 1, 2, true)?["status"],
            "insufficient-budget"
        );
        assert_eq!(run(&pin, budget - 1, 1, false)?["keepBlocks"], 1);
        let planned = run(&pin, budget, 1, false)?;
        assert_eq!(planned["keepBlocks"], 2);
        assert_eq!(planned["archiveHeight"], 3);
        assert_eq!(planned["status"], "ready");
        assert!(!hot.exists());
        assert!(fs::read_dir(&root)?.next().is_none());
        let report = run(&pin, budget, 1, true)?;
        assert_eq!(report["status"], "staged");
        assert_eq!(report["restoreVerified"], true);
        assert_eq!(report["installed"], false);
        assert_eq!(report["hotBytes"], budget.to_string());
        assert_eq!(report["archivePin"], planned["archivePin"]);
        assert_eq!(fs::metadata(&hot)?.len(), budget);
        assert!(run(&pin, budget, 1, true).is_err());
        let reopen = || Journal::replay(&f.dir, 1, &f.cfg, Some(&pin), &hot, Some(&root));
        assert_eq!(
            cold::automatic(reopen()?, &f.dir, &f.cfg, &pin, budget, 2, None)?["status"],
            "within-budget"
        );
        assert_eq!(
            cold::automatic(reopen()?, &f.dir, &f.cfg, &pin, budget, 3, None)?["status"],
            "window-too-short"
        );
        let mut staged = reopen()?;
        for i in [5, 2, 4] {
            assert_eq!(staged.block(i)?, blocks[i as usize - 1]);
        }
        let out = dir.join("restored.oth");
        let restored = cold::prepare(staged, &f.dir, &f.cfg, &pin, &out, None)?;
        assert_eq!(restored["restoreVerified"], true);
        assert_eq!(fs::read(&out)?, original);
        assert_eq!(fs::read(f.path())?, original);
        eprintln!(
            "Automatic: {}",
            json!({"logicalBytes":size,"hotBytes":budget,"archiveBytes":end,"blocks":5,"keep":2,"restoreVerified":true})
        );
        for path in [hot, out] {
            fs::remove_file(path)?;
        }
        for entry in fs::read_dir(&root)? {
            fs::remove_file(entry?.path())?;
        }
        fs::remove_dir(root)?;
        Ok(())
    }

    #[test]
    fn retained_prefix_guards_the_hot_tip_restores_and_reuses_only_exact_archives() -> Result<()> {
        let f = Fixture::new()?;
        let dir = f.dir.canonicalize()?;
        let root = dir.with_extension("retained");
        fs::create_dir(&root)?;
        let hot = dir.join("new.oth");
        let mut j = f.open()?;
        let mut blocks = Vec::new();
        for _ in 0..5 {
            blocks.push(next_certified(&mut j, &f)?);
        }
        let archive_pin = j.pin()?;
        let split = j.validated_length();
        blocks.push(next_certified(&mut j, &f)?);
        let pin = j.pin()?;
        let total = j.validated_length();
        // The validation consumer may reject early while the bounded reader
        // already has another record queued. It must wake and join cleanly.
        j.log.seek_to(j.blocks[0].start)?;
        assert!(
            j.log
                .replay_frames(true, |_| Err("reject test record".into()))
                .is_err()
        );
        drop(j);
        let original = fs::read(f.path())?;
        let stage = |trusted: &str, output: &Path, archive: &Path, count| {
            cold::prepare_retained(f.open()?, &f.dir, &f.cfg, trusted, output, archive, count)
        };
        for count in [0, 6, 7, u64::MAX] {
            assert!(stage(&pin, &hot, &root, count).is_err());
        }
        assert!(stage(&archive_pin, &hot, &root, 1).is_err());
        assert!(stage(&pin, &hot, &dir, 1).is_err());
        assert!(stage(&pin, &root.join("bad.oth"), &root, 1).is_err());
        assert!(!hot.exists());
        assert!(fs::read_dir(&root)?.next().is_none());
        let info = stage(&pin, &hot, &root, 1)?;
        assert_eq!(info["format"], "OTH-STORAGE-35");
        assert_eq!(info["archivePin"], archive_pin);
        assert_eq!(info["archiveHeight"], 5);
        assert_eq!(info["keepBlocks"], 1);
        assert_eq!(info["coldBytes"], split.to_string());
        assert_eq!(info["journalPin"], pin);
        let active = fs::read(&hot)?;
        let hot_bytes = active.len() as u64;
        assert_eq!(info["hotBytes"], hot_bytes.to_string());
        assert!(hot_bytes < total / 3);
        assert_eq!(
            &active[active.len() - (total - split) as usize..],
            &original[split as usize..]
        );
        assert!(stage(&pin, &hot, &root, 1).is_err());
        let duplicate = dir.join("copy.oth");
        let again = stage(&pin, &duplicate, &root, 1)?;
        assert_eq!(again["newIndexBytes"], "0");
        assert_eq!(again["newObjectBytes"], "0");
        assert_eq!(again["addedBytes"], hot_bytes.to_string());
        assert_eq!(fs::read(&duplicate)?, active);
        eprintln!(
            "Retention: {}",
            json!({
                "blocks":6, "keep":1, "logicalBytes":total, "archiveBytes":split,
                "hotBytes":hot_bytes, "newObjectBytes":info["newObjectBytes"],
                "indexBytes":info["coldIndexBytes"], "restagedBytes":again["addedBytes"]
            })
        );
        let open =
            |trusted: Option<&str>| Journal::replay(&f.dir, 1, &f.cfg, trusted, &hot, Some(&root));
        assert!(open(None).is_err());
        assert!(open(Some(&archive_pin)).is_err());
        let full = dir.join("restored.oth");
        let mut retained = open(Some(&pin))?;
        assert_eq!(retained.storage_usage()?["mode"], "retained");
        assert_eq!(retained.block(6)?, blocks[5]);
        assert_eq!(retained.block(1)?, blocks[0]);
        assert_eq!(retained.block(3)?, blocks[2]);
        cold::prepare(retained, &f.dir, &f.cfg, &pin, &full, None)?;
        assert_eq!(fs::read(&full)?, original);
        let marker = active.len() - (total - split) as usize;
        fs::write(&hot, &active[..marker])?;
        assert!(open(Some(&archive_pin)).is_err());
        assert!(open(Some(&pin)).is_err());
        let mut changed = active.clone();
        changed[marker - 1] ^= 1;
        fs::write(&hot, &changed)?;
        assert!(open(Some(&pin)).is_err());
        fs::write(&hot, &active)?;
        let index = root.join(format!("{archive_pin}.idx"));
        let raw = fs::read(&index)?;
        let mut altered = raw.clone();
        altered[raw.len() - 1] ^= 1;
        fs::write(&index, &altered)?;
        assert!(open(Some(&pin)).is_err());
        let bad = dir.join("invalid.oth");
        assert!(stage(&pin, &bad, &root, 1).is_err());
        assert_eq!(fs::read(&index)?, altered);
        if bad.exists() {
            fs::remove_file(&bad)?;
        }
        fs::write(&index, &raw)?;
        let mut log = open(Some(&pin))?;
        let next = next_certified(&mut log, &f)?;
        let newer = log.pin()?;
        drop(log);
        let mut reopened = open(Some(&newer))?;
        assert_eq!(reopened.block(7)?, next);
        assert_eq!(reopened.block(6)?, blocks[5]);
        let later = dir.join("later.oth");
        cold::prepare(reopened, &f.dir, &f.cfg, &newer, &later, None)?;
        let mut expected = original.clone();
        expected.extend_from_slice(&fs::read(&hot)?[active.len()..]);
        assert_eq!(fs::read(&later)?, expected);
        assert_eq!(fs::read(f.path())?, original);
        for path in [later, full, hot, duplicate] {
            fs::remove_file(path)?;
        }
        for item in fs::read_dir(&root)? {
            fs::remove_file(item?.path())?;
        }
        fs::remove_dir(root)?;
        Ok(())
    }

    #[test]
    fn mixed_voters_and_catchup_share_complete_signed_history() -> Result<()> {
        let f = Fixture::new()?;
        let dir = f.dir.canonicalize()?;
        let classic = dir.join("classic");
        let shared = dir.join("shared");
        fs::create_dir(&classic)?;
        fs::create_dir(&shared)?;
        let mut seats = Vec::new();
        for id in 1..=4u8 {
            let path = dir.join(format!("source{id}"));
            fs::create_dir(&path)?;
            initialize(&path, id, &f.cfg.commitment()?)?;
            seats.push((path.clone(), Journal::open(&path, id, &f.cfg)?));
        }
        let mut blocks = Vec::new();
        for height in 1..=3 {
            let rows = (1..=32)
                .map(|n| {
                    f.treasury.sign_transfer(
                        f.cfg.genesis["network"].as_str().unwrap(),
                        (height - 1) * 32 + n,
                        &f.voters[0].address()?,
                        42,
                        "Shared history with catch-up",
                    )
                })
                .collect::<Result<Vec<_>>>()?;
            let head = seats[0].1.progress()?;
            let mut block = seats[0].1.propose(&head, &rows, None, height)?;
            let mut votes = Vec::new();
            for (i, (_, seat)) in seats.iter_mut().take(3).enumerate() {
                votes.push(seat.vote(
                    &f.voters[i],
                    head.leader_order[0],
                    LIVE,
                    &[],
                    &block,
                    height,
                )?);
            }
            block["votes"] = Value::Array(votes);
            // The fourth validator receives a complete certificate and never
            // signs the proposal. All seats commit the identical signed block.
            for (_, seat) in &mut seats {
                seat.commit(block.clone())?;
            }
            blocks.push(block);
        }
        let (mut logical, mut added, mut markers, mut split) = (0u64, 0u64, 0u64, 0u64);
        // Export the catching-up seat first. Object discovery must work in
        // either direction without any seat depending on another's index.
        for (i, (path, mut seat)) in seats.into_iter().enumerate().rev() {
            let id = (i + 1) as u8;
            let pin = seat.pin()?;
            let hot = dir.join(format!("marker{id}.oth"));
            let restored = dir.join(format!("restored{id}.oth"));
            let original = path.join("votes.oth");
            logical += fs::metadata(&original)?.len();
            cold::classic_archive(&mut seat, &path, &f.cfg, &classic)?;
            let report = cold::prepare_shared(seat, &path, &f.cfg, &pin, &hot, &shared)?;
            let open =
                |root: &Path| Journal::replay(&path, id, &f.cfg, Some(&pin), &hot, Some(root));
            let check = |root: &Path| -> Result<Journal> {
                let mut journal = open(root)?;
                for h in [3, 1, 2] {
                    assert_eq!(&journal.block(h)?, &blocks[h as usize - 1]);
                }
                assert_eq!(journal.pin()?, pin);
                Ok(journal)
            };
            drop(check(&classic)?);
            let current = check(&shared)?;
            cold::prepare(current, &path, &f.cfg, &pin, &restored, None)?;
            assert_eq!(fs::read(&restored)?, fs::read(&original)?);
            added += report["addedBytes"].as_str().unwrap().parse::<u64>()?;
            markers += fs::metadata(&hot)?.len();
            split += report["splitRows"].as_u64().unwrap();
            if id == 4 {
                let index = shared.join(format!("{pin}.idx"));
                let good = fs::read(&index)?;
                let start = good.len() - 334;
                let row = &good[start..];
                assert_eq!(&row[76..78], &u16::MAX.to_be_bytes());
                assert_ne!(&row[82..114], &[0; 32]);
                for at in [44, 78, 82, 114, 115, 116, 117, 333] {
                    let mut bad = good.clone();
                    bad[start + at] ^= 0x80;
                    fs::write(&index, bad)?;
                    assert!(open(&shared).is_err());
                }
                fs::write(&index, good.as_slice())?;
                let object = shared.join(format!("{}.obj", HEXLOWER.encode(&row[82..114])));
                let mut votes = fs::read(&object)?;
                votes[1] ^= 1;
                fs::write(&object, &votes)?;
                assert!(open(&shared).is_err());
                fs::remove_file(&object)?;
                assert!(open(&shared).is_err());
                votes[1] ^= 1;
                fs::write(&object, &votes)?;
                assert_eq!(open(&shared)?.pin()?, pin);
            }
            for file in [original, restored, hot] {
                fs::remove_file(file)?;
            }
            fs::remove_dir(path)?;
        }
        let measure = |root: &Path| -> Result<u64> {
            let mut sum = markers;
            for entry in fs::read_dir(root)? {
                let file = entry?;
                sum += file.metadata()?.len();
                fs::remove_file(file.path())?;
            }
            fs::remove_dir(root)?;
            Ok(sum)
        };
        let before = measure(&classic)?;
        let after = measure(&shared)?;
        eprintln!(
            "Mixed history: {}",
            json!({
                "blocks":3,"paymentsPerBlock":32,"seats":4,"voters":3,"catchupSeats":1,
                "originalBytes":logical,"classicBytes":before,"sharedBytes":after,
                "markerBytes":markers,"splitRows":split,"restoredSeats":4,
            })
        );
        assert_eq!(added, after);
        assert!(split >= 18 && after * 100 < before * 65);
        Ok(())
    }

    #[test]
    fn shared_history_four_seats_32_payments_exact_signed_restoration() -> Result<()> {
        let f = Fixture::new()?;
        let dir = f.dir.canonicalize()?;
        let root = dir.join("shared");
        fs::create_dir(&root)?;
        let rows = (1..=32)
            .map(|nonce| {
                f.treasury.sign_transfer(
                    f.cfg.genesis["network"].as_str().unwrap(),
                    nonce,
                    &f.voters[0].address()?,
                    42,
                    "Shared snapshot",
                )
            })
            .collect::<Result<Vec<_>>>()?;
        let mut logs = Vec::new();
        for id in 1..=4u8 {
            let source = dir.join(format!("source{id}"));
            fs::create_dir(&source)?;
            initialize(&source, id, &f.cfg.commitment()?)?;
            logs.push((source.clone(), Journal::open(&source, id, &f.cfg)?));
        }
        let head = logs[0].1.progress()?;
        let mut block = logs[0].1.propose(&head, &rows, None, 1)?;
        let mut votes = Vec::new();
        for (i, (_, log)) in logs.iter_mut().enumerate() {
            votes.push(log.vote(&f.voters[i], head.leader_order[0], LIVE, &[], &block, 1)?);
        }
        block["votes"] = json!(votes);
        let (mut logical, mut added, mut markers, mut reused) = (0u64, 0u64, 0u64, 0u64);
        for (i, (source, mut log)) in logs.into_iter().enumerate() {
            log.commit(block.clone())?;
            let pin = log.pin()?;
            let bytes = log.validated_length();
            assert_eq!(log.storage_usage()?["mode"], "full");
            let hot = dir.join(format!("marker{i}.oth"));
            let result = cold::prepare_shared(log, &source, &f.cfg, &pin, &hot, &root)?;
            let mut mounted = Journal::replay(
                &source,
                (i + 1) as u8,
                &f.cfg,
                Some(&pin),
                &hot,
                Some(&root),
            )?;
            assert_eq!(mounted.block(1)?, block);
            assert_eq!(mounted.pin()?, pin);
            let info = mounted.storage_usage()?;
            assert_eq!(info["mode"], "shared");
            assert_eq!(info["logicalBytes"], bytes.to_string());
            assert_eq!(info["hotBytes"], result["hotBytes"]);
            let restored = dir.join(format!("restored{i}.oth"));
            cold::prepare(mounted, &source, &f.cfg, &pin, &restored, None)?;
            let original = source.join("votes.oth");
            assert_eq!(fs::read(&restored)?, fs::read(&original)?);
            logical += bytes;
            added += result["addedBytes"].as_str().unwrap().parse::<u64>()?;
            reused += result["objectsReused"].as_u64().unwrap();
            markers += fs::metadata(&hot)?.len();
            for path in [original, restored, hot] {
                fs::remove_file(path)?;
            }
            fs::remove_dir(source)?;
        }
        let mut observed = markers;
        for entry in fs::read_dir(&root)? {
            let file = entry?;
            observed += file.metadata()?.len();
            fs::remove_file(file.path())?;
        }
        fs::remove_dir(root)?;
        eprintln!(
            "Shared history: {}",
            json!({"payments":32,"votes":4,"seats":4,"originalBytes":logical,
            "sharedBytes":observed,"markers":markers,"reusedObjects":reused})
        );
        assert_eq!(added, observed);
        assert!(reused >= 3 && observed < logical / 2);
        Ok(())
    }

    #[test]
    fn shared_history_reuse_strict_pins_and_corruption() -> Result<()> {
        let f = Fixture::new()?;
        let dir = f.dir.canonicalize()?;
        let root = dir.join("shared");
        fs::create_dir(&root)?;
        let hot = dir.join("new.oth");
        let mut journal = f.open()?;
        let first = next_certified(&mut journal, &f)?;
        let old = journal.pin()?;
        let second = next_certified(&mut journal, &f)?;
        let pin = journal.pin()?;

        cold::prepare_shared(journal, &f.dir, &f.cfg, &pin, &hot, &root)?;
        let original = fs::read(f.path())?;
        let copy = dir.join("copy.oth");
        assert!(cold::prepare_shared(f.open()?, &f.dir, &f.cfg, &pin, &copy, &root).is_err());
        assert!(!copy.exists());
        let open = |pin: Option<&str>, root: Option<&Path>| {
            Journal::replay(&f.dir, 1, &f.cfg, pin, &hot, root)
        };
        assert!(open(None, Some(&root)).is_err());
        assert!(open(Some(&old), Some(&root)).is_err());
        assert!(open(Some(&pin), Some(&dir)).is_err());
        assert!(open(Some(&pin), None).is_err());
        let mut tiered = open(Some(&pin), Some(&root))?;
        assert_eq!(tiered.block(2)?, second);
        assert_eq!(tiered.block(1)?, first);
        let third = next_certified(&mut tiered, &f)?;
        let latest = tiered.pin()?;
        assert_eq!(tiered.block(3)?, third);
        let size = tiered.validated_length();
        let result = cold::prepare_shared(tiered, &f.dir, &f.cfg, &latest, &copy, &root)?;
        assert!(result["objectsReused"].as_u64().unwrap() >= 4);
        assert!(result["objectsWritten"].as_u64().unwrap() >= 1);
        let mut mounted = Journal::replay(&f.dir, 1, &f.cfg, Some(&latest), &copy, Some(&root))?;
        assert_eq!(mounted.block(3)?, third);
        assert_eq!(mounted.block(1)?, first);
        let out = dir.join("restored.oth");
        cold::prepare(mounted, &f.dir, &f.cfg, &latest, &out, None)?;
        assert_eq!(fs::metadata(&out)?.len(), size);
        assert!(fs::read(&out)?.starts_with(&original));
        let idx = root.join(format!("{pin}.idx"));
        let data = fs::read(&idx)?;
        fs::write(&idx, &data[..data.len() - 1])?;
        assert!(open(Some(&latest), Some(&root)).is_err());
        const WIDTH: usize = 334;
        let last = data.len() - WIDTH;
        for at in [
            0,
            last,
            last + 8,
            last + 12,
            last + 44,
            last + 76,
            last + WIDTH - 1,
        ] {
            let mut tamper = data.clone();
            tamper[at] ^= 0x80;
            fs::write(&idx, tamper)?;
            assert!(open(Some(&latest), Some(&root)).is_err());
        }
        fs::write(&idx, &data)?;
        let path = root.join(format!(
            "{}.obj",
            HEXLOWER.encode(&data[last + 44..last + 76])
        ));
        let mut bytes = fs::read(&path)?;
        bytes[1] ^= 1;
        fs::write(&path, &bytes)?;
        assert!(open(Some(&latest), Some(&root)).is_err());
        fs::remove_file(&path)?;
        assert!(open(Some(&latest), Some(&root)).is_err());
        bytes[1] ^= 1;
        fs::write(&path, &bytes)?;
        assert_eq!(open(Some(&latest), Some(&root))?.pin()?, latest);
        assert_eq!(fs::read(f.path())?, original);
        for path in [hot, copy, out] {
            fs::remove_file(path)?;
        }
        for file in fs::read_dir(&root)? {
            fs::remove_file(file?.path())?;
        }
        fs::remove_dir(root)?;
        Ok(())
    }

    #[test]
    fn cold_stage_preserves_authority_checks_random_access_and_repeated_offload() -> Result<()> {
        let f = Fixture::new()?;
        // Resolve platform aliases in the test directory before testing
        // the strict staging policy (macOS /var is a symlink).
        let dir = f.dir.canonicalize()?;
        let root = dir.join("private");
        fs::create_dir(&root)?;
        let hot = dir.join("new.oth");
        let mut journal = f.open()?;
        let old_pin = journal.pin()?;
        let first = next_certified(&mut journal, &f)?;
        let pin = journal.pin()?;
        drop(journal);
        let original = fs::read(f.path())?;
        let stage = |pin: &str| -> Result<Value> {
            cold::prepare(f.open()?, &f.dir, &f.cfg, pin, &hot, Some(&root))
        };
        assert!(stage(&old_pin).is_err());
        assert!(!hot.exists());
        assert!(stage(&pin)?["installed"] == false);
        let prefix = root.join(format!("{pin}.oth"));
        assert!(fs::metadata(&hot)?.len() < 200);
        assert_eq!(fs::read(f.path())?, original);
        assert_eq!(fs::read(&prefix)?, original);
        assert!(stage(&pin).is_err());
        let reopen = |pin: Option<&str>, root: Option<&Path>| {
            Journal::replay(&f.dir, 1, &f.cfg, pin, &hot, root)
        };
        assert!(reopen(None, Some(&root)).is_err());
        assert!(reopen(Some(&old_pin), Some(&root)).is_err());
        assert!(reopen(Some(&pin), None).is_err());
        assert!(reopen(Some(&pin), Some(&dir)).is_err());
        let mut tiered = reopen(Some(&pin), Some(&root))?;
        assert_eq!(tiered.block(1)?, first);
        let second = next_certified(&mut tiered, &f)?;
        let newer_pin = tiered.pin()?;
        let third = next_certified(&mut tiered, &f)?;
        assert_eq!(tiered.block(2)?, second);
        assert_eq!(tiered.block(1)?, first);
        assert_eq!(tiered.block(3)?, third);
        let latest = tiered.pin()?;
        drop(tiered);
        let mut tiered = reopen(Some(&newer_pin), Some(&root))?;
        assert_eq!(tiered.pin()?, latest);
        assert_eq!(tiered.block(1)?, first);
        assert_eq!(tiered.block(2)?, second);
        assert_eq!(tiered.block(3)?, third);
        let restored = dir.join("full.oth");
        cold::prepare(tiered, &f.dir, &f.cfg, &latest, &restored, None)?;
        let full = fs::read(&restored)?;
        assert!(full.starts_with(&original));
        assert_eq!(fs::read(&prefix)?, original);
        let mut complete = Journal::replay(&f.dir, 1, &f.cfg, Some(&latest), &restored, None)?;
        assert_eq!(complete.block(2)?, second);
        assert_eq!(complete.block(3)?, third);
        drop(complete);

        let restaged = dir.join("again.oth");
        let other = dir.join("next");
        fs::create_dir(&other)?;
        cold::prepare(
            reopen(Some(&pin), Some(&root))?,
            &f.dir,
            &f.cfg,
            &latest,
            &restaged,
            Some(&other),
        )?;
        let merged = other.join(format!("{latest}.oth"));
        assert_eq!(fs::read(&merged)?, full);
        let mut copy = Journal::replay(&f.dir, 1, &f.cfg, Some(&latest), &restaged, Some(&other))?;
        assert_eq!(copy.block(1)?, first);
        assert_eq!(copy.block(3)?, third);
        drop(copy);

        // Wrong digest, truncation and replacing a prefix with a longer
        // otherwise valid history are all fatal.
        for bad in [
            original[..original.len() - 1].to_vec(),
            {
                let mut data = original.clone();
                let i = data.len() / 2;
                data[i] ^= 1;
                data
            },
            full,
        ] {
            fs::write(&prefix, bad)?;
            assert!(reopen(Some(&pin), Some(&root)).is_err());
        }
        fs::remove_file(&prefix)?;
        assert!(reopen(Some(&pin), Some(&root)).is_err());
        for path in [hot, restored, restaged, merged] {
            fs::remove_file(path)?;
        }
        fs::remove_dir(&root)?;
        fs::remove_dir(&other)?;
        Ok(())
    }

    #[test]
    fn cold_stage_rejects_pending_vote_without_writes() -> Result<()> {
        let f = Fixture::new()?;
        let dir = f.dir.canonicalize()?;
        let root = dir.join("private");
        let dest = dir.join("new.oth");
        fs::create_dir(&root)?;
        let mut journal = f.open()?;
        let pin = journal.pin()?;
        assert!(cold::prepare(journal, &f.dir, &f.cfg, &pin, &dest, Some(&root)).is_err());
        journal = f.open()?;
        next_certified(&mut journal, &f)?;
        let head = journal.progress()?;
        let proposal = journal.propose(&head, &[], None, 2)?;
        journal.vote(&f.voters[0], head.leader_order[0], LIVE, &[], &proposal, 2)?;
        let pin = journal.pin()?;
        assert!(cold::prepare(journal, &f.dir, &f.cfg, &pin, &dest, Some(&root)).is_err());
        assert!(!dest.exists() && fs::read_dir(&root)?.next().is_none());
        assert_eq!(f.open()?.pending(), Some(&proposal));
        fs::remove_dir(root)?;
        Ok(())
    }
}
