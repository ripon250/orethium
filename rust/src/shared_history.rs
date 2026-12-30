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
        if let Some(reader) = &mut self.existing {
            let (stored, prior) = reader.frame(&mut self.index, offset, self.end)?;
            if stored != bytes || &prior != sum {
                return Err("Retained archive does not match source".into());
            }
            self.stats.reused += 1;
            self.stats.reused_bytes = reader.object_bytes();
            return Ok(());
        }
        let start = cut(bytes);
        let tail = &bytes[start..];
        let id = digest(tail);
        self.stats.put(&object_path(self.root, &id), tail)?;
        let mut row = [0u8; WIDTH];
        row[..8].copy_from_slice(&offset.to_be_bytes());
        row[8..12].copy_from_slice(&(bytes.len() as u32).to_be_bytes());
        row[12..44].copy_from_slice(sum);
        row[44..76].copy_from_slice(&id);
        row[76..78].copy_from_slice(&(start as u16).to_be_bytes());
        row[78..78 + start].copy_from_slice(&bytes[..start]);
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

pub(super) fn build(log: &mut Log, first: &[u8], root: &Path) -> Result<Stats> {
    let mut archive = Archive::open(root, first, log.offset, &log.checksum, false)?;
    walk(log, first, |offset, bytes, sum| {
        archive.append(offset, bytes, sum)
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
        let inline = usize::from(u16::from_be_bytes(row[76..78].try_into()?));
        let last = offset + n as u64 + 36;
        if offset != expected
            || !(1..=MAX_ENTRY).contains(&n)
            || inline > INLINE
            || inline >= n
            || last > end
            || (self.row + 1 == self.count) != (last == end)
            || row[78 + inline..].iter().any(|b| *b != 0)
        {
            return Err("Invalid shared history row".into());
        }
        let id = &row[44..76];
        let mut object = checked_object(&object_path(&self.root, id), n - inline)?;
        let mut payload = vec![0; n];
        payload[..inline].copy_from_slice(&row[78..78 + inline]);
        object.read_exact(&mut payload[inline..])?;
        if digest(&payload[inline..]) != id || cut(&payload) != inline {
            return Err("Corrupt or noncanonical shared history object".into());
        }
        if self.row == self.visited {
            self.visited += 1;
            self.object_bytes += (n - inline) as u64;
        }
        self.row += 1;
        Ok((payload, row[12..44].try_into()?))
    }
}
