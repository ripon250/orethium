//! Content-addressed backing for verified private cold journal prefixes.
//! The per-seat index contains offsets, literal prefix bytes and the exact
//! 32-byte checksums of the original frames. Every read reconstructs the
//! payload before the existing journal and signature checks. A shared object
//! grants no authority to vote. This module never reaps or overwrites files.
use super::{Log, RawFrame, Result, new_private, regular, walk};
use crate::journal::MAX_ENTRY;
use data_encoding::HEXLOWER;
use serde_json::{Value, json};
use sha3::{Digest, Sha3_256};
use std::{
    fs::File,
    io::{ErrorKind, Read, Seek, SeekFrom, Write},
    path::{Path, PathBuf},
};

const MAGIC: &[u8] = b"OTH/SHARED/33\0";
const DOMAIN: &[u8] = b"OTH/SHARED/OBJECT/33\0";
const INLINE: usize = 256;
// logical offset (8), full length (4), original checksum (32), object
// digest (32), inline length (2), left-aligned literal bytes (256).
const WIDTH: usize = 78 + INLINE;

pub(super) fn index_path(root: &Path, pin: &[u8]) -> PathBuf {
    root.join(format!("{}.idx", HEXLOWER.encode(pin)))
}

fn object_path(root: &Path, digest: &[u8]) -> PathBuf {
    root.join(format!("{}.obj", HEXLOWER.encode(digest)))
}

fn digest(bytes: &[u8]) -> [u8; 32] {
    Sha3_256::new()
        .chain_update(DOMAIN)
        .chain_update(bytes)
        .finalize()
        .into()
}

// Some compact vote seals have a seat-specific reservation followed by a
// common quorum. Preserve its literal prefix separately if a short field
// boundary is available. This is a byte split and never parses consensus.
fn cut(bytes: &[u8]) -> usize {
    bytes[..bytes.len().min(INLINE)]
        .windows(3)
        .position(|part| matches!(part, [0xfa, 20 | 52 | 84 | 116, b'[']))
        .unwrap_or(0)
}

// Build 37 keeps the original row width. 0xffff is outside the legal
// 0..=256 literal length range, so an older reader rejects a split row.
// Object 1 holds a proposal body or a vote array. Object 2, when present,
// holds a vote array. The introduction, separator and ending remain literal.
// There are no object chains or unbounded lists of references.
const SPLIT: u16 = u16::MAX;
const LITERALS: usize = 117;
const MIN_OBJECT: usize = 4096;

#[derive(Debug, PartialEq, Eq)]
struct Parts {
    first: std::ops::Range<usize>,
    second: std::ops::Range<usize>,
}

impl Parts {
    fn valid(&self, n: usize) -> bool {
        self.first.start < self.first.end
            && self.first.end <= self.second.start
            && self.second.start <= self.second.end
            && self.second.end <= n
            && self.first.len() >= MIN_OBJECT
            && (self.second.is_empty() || self.second.len() >= MIN_OBJECT)
            && n - self.first.len() - self.second.len() <= WIDTH - LITERALS
    }

    // These markers are only split hints for V7..V10. Even a coincidental
    // byte match inside a blob cannot change the output or authorize reuse.
    // A whole proposal and the same proposal inside an imported certificate
    // have different wrappers but can share their complete inner bytes.
    fn locate(bytes: &[u8]) -> Option<Self> {
        let n = bytes.len();
        if n < MIN_OBJECT || !bytes.starts_with(b"\xffOTH") || !matches!(bytes[4], 7..=10) {
            return None;
        }
        // The first vote begins with its id. Requiring that next field as
        // well avoids treating incidental bytes in a signature as a boundary.
        let votes = |m: &[u8]| matches!(m, [0xfa, 20 | 52 | 84 | 116, b'[', 0xfa, 35]);
        let head = &bytes[..24];
        let single = |first| Self {
            first,
            second: n..n,
        };
        let parts = if let Some(at) = head
            .windows(2)
            .position(|m| matches!(m, [0xfa, 22 | 54 | 86 | 118]))
        {
            // "proposal": <body ending in txs> },"proposer":
            let end = n - 64
                + bytes[n - 64..]
                    .windows(4)
                    .rposition(|m| matches!(m, [b']', b'}', 0xfa, 23 | 55 | 87 | 119]))?
                + 1;
            single(at + 2..end)
        } else if let Some(at) = head
            .windows(2)
            .position(|m| matches!(m, [0xfa, 25 | 57 | 89 | 121]))
        {
            // "block": <same body> ,"votes":[...]}}
            if !bytes.ends_with(b"]}}") {
                return None;
            }
            let end = bytes
                .windows(6)
                .rposition(|m| m[0] == b']' && votes(&m[1..]))?
                + 1;
            Self {
                first: at + 2..end,
                second: end + 2..n - 2,
            }
        } else {
            // A seal with an exact reservation and a final "votes":[...]}.
            let at = bytes[..INLINE].windows(5).position(votes)?;
            if !bytes.ends_with(b"]}") {
                return None;
            }
            single(at + 2..n - 1)
        };
        parts.valid(n).then_some(parts)
    }

    fn store(
        &self,
        row: &mut [u8; WIDTH],
        bytes: &[u8],
        root: &Path,
        stats: &mut Stats,
    ) -> Result<()> {
        row[76..78].copy_from_slice(&SPLIT.to_be_bytes());
        row[78..82].copy_from_slice(&(self.first.len() as u32).to_be_bytes());
        for (range, slot) in [(&self.first, 44), (&self.second, 82)] {
            if !range.is_empty() {
                let value = &bytes[range.clone()];
                let id = digest(value);
                stats.put(&object_path(root, &id), value)?;
                row[slot..slot + 32].copy_from_slice(&id);
            }
        }
        let mut pos = LITERALS;
        for (i, literal) in [
            &bytes[..self.first.start],
            &bytes[self.first.end..self.second.start],
            &bytes[self.second.end..],
        ]
        .into_iter()
        .enumerate()
        {
            row[114 + i] = u8::try_from(literal.len())?;
            row[pos..pos + literal.len()].copy_from_slice(literal);
            pos += literal.len();
        }
        Ok(())
    }

    fn restore(row: &[u8; WIDTH], bytes: &mut [u8], root: &Path) -> Result<(usize, u64)> {
        let n = bytes.len();
        let len = u32::from_be_bytes(row[78..82].try_into()?) as usize;
        let [pre, mid, post] = [row[114], row[115], row[116]].map(usize::from);
        let literals = pre + mid + post;
        if literals > WIDTH - LITERALS
            || len > n.saturating_sub(literals)
            || literals > n
            || row[LITERALS + literals..].iter().any(|&b| b != 0)
        {
            return Err("Invalid split history lengths".into());
        }
        let parts = Self {
            first: pre..pre + len,
            second: pre + len + mid..n - post,
        };
        if !parts.valid(n) || (parts.second.is_empty() && row[82..114] != [0; 32]) {
            return Err("Invalid split history objects".into());
        }
        let mut pos = LITERALS;
        for range in [
            0..pre,
            parts.first.end..parts.second.start,
            parts.second.end..n,
        ] {
            let next = pos + range.len();
            bytes[range].copy_from_slice(&row[pos..next]);
            pos = next;
        }
        read_object(root, &row[44..76], &mut bytes[parts.first.clone()])?;
        let count = if parts.second.is_empty() {
            1
        } else {
            read_object(root, &row[82..114], &mut bytes[parts.second.clone()])?;
            2
        };
        if Self::locate(bytes).as_ref() != Some(&parts) {
            return Err("Noncanonical split history row".into());
        }
        Ok((n - literals, count))
    }
}

fn read_object(root: &Path, id: &[u8], value: &mut [u8]) -> Result<()> {
    let mut object = checked_object(&object_path(root, id), value.len())?;
    object.read_exact(value)?;
    if digest(value) != id {
        return Err("Corrupt shared history object".into());
    }
    Ok(())
}

fn header(first: &[u8], end: u64, pin: &[u8]) -> Vec<u8> {
    [MAGIC, first, &end.to_be_bytes(), pin].concat()
}

fn checked_object(path: &Path, n: usize) -> Result<File> {
    regular(path)?;
    let file = File::open(path)?;
    file.try_lock_shared()
        .map_err(|_| "Shared cold object unavailable")?;
    if file.metadata()?.len() != n as u64 {
        return Err("Unexpected shared object length".into());
    }
    Ok(file)
}

#[derive(Default)]
pub(super) struct Stats {
    new_bytes: u64,
    reused_bytes: u64,
    written: u64,
    reused: u64,
    index: u64,
    new_index: u64,
    split_rows: u64,
}

impl Stats {
    // Equal digests locate candidates. Reuse requires exact byte equality.
    fn put(&mut self, path: &Path, value: &[u8]) -> Result<()> {
        match new_private(path) {
            Ok(mut file) => {
                file.write_all(value)?;
                file.sync_all()?;
                self.written += 1;
                self.new_bytes += value.len() as u64;
            }
            Err(e) if e.kind() == ErrorKind::AlreadyExists => {
                let mut file = checked_object(path, value.len())?;
                let mut buffer = [0u8; 8192];
                for chunk in value.chunks(buffer.len()) {
                    file.read_exact(&mut buffer[..chunk.len()])?;
                    if &buffer[..chunk.len()] != chunk {
                        return Err("Existing shared object differs".into());
                    }
                }
                self.reused += 1;
                self.reused_bytes += value.len() as u64;
            }
            Err(e) => return Err(e.into()),
        }
        Ok(())
    }

    pub(super) fn report(&self, result: &mut Value, hot: u64) {
        result["format"] = json!("OTH-STORAGE-33");
        result["coldIndexBytes"] = json!(self.index.to_string());
        result["newObjectBytes"] = json!(self.new_bytes.to_string());
        result["reusedObjectBytes"] = json!(self.reused_bytes.to_string());
        result["splitRows"] = json!(self.split_rows);
        result["objectsWritten"] = json!(self.written);
        result["objectsReused"] = json!(self.reused);
        result["newIndexBytes"] = json!(self.new_index.to_string());
        result["addedBytes"] = json!((hot + self.new_index + self.new_bytes).to_string());
    }
}

// A retained generation may attach a previously authenticated prefix.
// Compare every literal payload and seat checksum during staging even when
// the index already exists. The original share command remains create-only.
pub(super) struct Archive<'a> {
    root: &'a Path,
    index: File,
    existing: Option<Reader>,
    stats: Stats,
    end: u64,
}

impl<'a> Archive<'a> {
    pub(super) fn open(
        root: &'a Path,
        first: &[u8],
        end: u64,
        pin: &[u8],
        reuse: bool,
    ) -> Result<Self> {
        let path = index_path(root, pin);
        let (index, existing) = if reuse && path.try_exists()? {
            regular(&path)?;
            let mut file = File::open(&path)?;
            file.try_lock_shared()
                .map_err(|_| "Retained index unavailable")?;
            let reader = Reader::open(root, &mut file, first, end, pin)?;
            (file, Some(reader))
        } else {
            let mut file = new_private(&path)?;
            file.write_all(&header(first, end, pin))?;
            (file, None)
        };
        Ok(Self {
            root,
            index,
            existing,
            stats: Stats::default(),
            end,
        })
    }

    pub(super) fn append(&mut self, offset: u64, bytes: &[u8], sum: &[u8; 32]) -> Result<()> {
        self.append_profile(offset, bytes, sum, true)
    }

    fn append_profile(
        &mut self,
        offset: u64,
        bytes: &[u8],
        sum: &[u8; 32],
        split: bool,
    ) -> Result<()> {
        if let Some(reader) = &mut self.existing {
            let (stored, prior) = reader.frame(&mut self.index, offset, self.end)?;
            if stored != bytes || &prior != sum {
                return Err("Retained archive does not match source".into());
            }
            self.stats.reused = reader.object_count;
            self.stats.split_rows = reader.split_rows;
            self.stats.reused_bytes = reader.object_bytes();
            return Ok(());
        }
        let start = cut(bytes);
        let tail = &bytes[start..];
        let id = digest(tail);
        let classic = object_path(self.root, &id);
        let mut row = [0u8; WIDTH];
        row[..8].copy_from_slice(&offset.to_be_bytes());
        row[8..12].copy_from_slice(&(bytes.len() as u32).to_be_bytes());
        row[12..44].copy_from_slice(sum);
        // Prefer a matching historical whole object when upgrading an existing
        // store. The byte-for-byte comparison in put still applies.
        if split
            && let Some(parts) = Parts::locate(bytes)
            && !classic.try_exists()?
        {
            parts.store(&mut row, bytes, self.root, &mut self.stats)?;
            self.stats.split_rows += 1;
        } else {
            self.stats.put(&classic, tail)?;
            row[44..76].copy_from_slice(&id);
            row[76..78].copy_from_slice(&(start as u16).to_be_bytes());
            row[78..78 + start].copy_from_slice(&bytes[..start]);
        }
        self.index.write_all(&row)?;
        Ok(())
    }

    pub(super) fn finish(mut self) -> Result<Stats> {
        if self.existing.is_none() {
            self.index.sync_all()?;
            self.stats.new_index = self.index.metadata()?.len();
        }
        self.stats.index = self.index.metadata()?.len();
        Ok(self.stats)
    }
}

pub(super) fn build(log: &mut Log, first: &[u8], root: &Path, split: bool) -> Result<Stats> {
    let mut archive = Archive::open(root, first, log.offset, &log.checksum, false)?;
    walk(log, first, |offset, bytes, sum| {
        archive.append_profile(offset, bytes, sum, split)
    })?;
    archive.finish()
}

pub(super) struct Reader {
    root: PathBuf,
    start: u64,
    length: u64,
    count: u64,
    row: u64,
    // Only the initial sequential replay contributes to the byte count.
    visited: u64,
    object_bytes: u64,
    object_count: u64,
    split_rows: u64,
}

impl Reader {
    pub(super) fn open(
        root: &Path,
        file: &mut File,
        first: &[u8],
        end: u64,
        pin: &[u8],
    ) -> Result<Self> {
        let expected = header(first, end, pin);
        let mut intro = vec![0; expected.len()];
        file.read_exact(&mut intro)?;
        let start = intro.len() as u64;
        let length = file.metadata()?.len();
        let size = length.checked_sub(start).ok_or("Truncated shared index")?;
        let count = size / WIDTH as u64;
        if intro != expected
            || count == 0
            || !size.is_multiple_of(WIDTH as u64)
            || count > (end - first.len() as u64) / 37
        {
            return Err("Invalid shared history header".into());
        }
        Ok(Self {
            root: root.to_owned(),
            start,
            length,
            count,
            row: 0,
            visited: 0,
            object_bytes: 0,
            object_count: 0,
            split_rows: 0,
        })
    }

    pub(super) fn index_len(&self) -> u64 {
        self.length
    }
    pub(super) fn object_bytes(&self) -> u64 {
        self.object_bytes
    }

    // The original journal index uses logical byte offsets. Locate a row on
    // disk with bounded binary search without a second in-memory copy.
    pub(super) fn seek(&mut self, file: &mut File, position: u64) -> Result<()> {
        let (mut lo, mut hi) = (0, self.count);
        while lo < hi {
            let mid = lo + (hi - lo) / 2;
            let physical = self.start + mid * WIDTH as u64;
            file.seek(SeekFrom::Start(physical))?;
            let mut offset = [0; 8];
            file.read_exact(&mut offset)?;
            match u64::from_be_bytes(offset).cmp(&position) {
                std::cmp::Ordering::Less => lo = mid + 1,
                std::cmp::Ordering::Greater => hi = mid,
                std::cmp::Ordering::Equal => {
                    self.row = mid;
                    file.seek(SeekFrom::Start(physical))?;
                    return Ok(());
                }
            }
        }
        Err("Unindexed shared history offset".into())
    }

    pub(super) fn frame(&mut self, file: &mut File, offset: u64, end: u64) -> Result<RawFrame> {
        if self.row >= self.count || file.metadata()?.len() != self.length {
            return Err("Changed shared index length".into());
        }
        let mut row = [0; WIDTH];
        file.read_exact(&mut row)?;
        let expected = u64::from_be_bytes(row[..8].try_into()?);
        let n = u32::from_be_bytes(row[8..12].try_into()?) as usize;
        let kind = u16::from_be_bytes(row[76..78].try_into()?);
        let last = offset + n as u64 + 36;
        if offset != expected
            || !(1..=MAX_ENTRY).contains(&n)
            || last > end
            || (self.row + 1 == self.count) != (last == end)
        {
            return Err("Invalid shared history row".into());
        }
        let mut payload = vec![0; n];
        let (bytes, count) = if kind == SPLIT {
            Parts::restore(&row, &mut payload, &self.root)?
        } else {
            let inline = usize::from(kind);
            if inline > INLINE || inline >= n || row[78 + inline..].iter().any(|b| *b != 0) {
                return Err("Invalid shared history literals".into());
            }
            payload[..inline].copy_from_slice(&row[78..78 + inline]);
            read_object(&self.root, &row[44..76], &mut payload[inline..])?;
            if cut(&payload) != inline {
                return Err("Noncanonical shared history object".into());
            }
            (n - inline, 1)
        };
        if self.row == self.visited {
            self.visited += 1;
            self.object_bytes += bytes as u64;
            self.object_count += count;
            self.split_rows += u64::from(kind == SPLIT);
        }
        self.row += 1;
        Ok((payload, row[12..44].try_into()?))
    }
}
