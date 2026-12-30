//! An optional read-only prefix for a stopped-seat journal. Splitting changes
//! placement only. The logical bytes, authority checks, pins and full replay
//! remain identical. The operator installs prepared output while offline.
//! No command truncates, replaces or removes a live or archived file.
use super::{Cursor, Enrollment, Journal, Log, RawFrame, Result, header, vault};
#[path = "shared_history.rs"]
mod shared_history;
use data_encoding::HEXLOWER;
use serde_json::{Value, json};
use sha3::Digest;
use std::{
    fs::{self, File, OpenOptions},
    io::{Read, Seek, SeekFrom, Write},
    path::{Component, Path},
};

// 0xff cannot begin a legal frame length. A reader without the configured
// cold volume therefore rejects this header instead of starting at genesis.
const MAGIC: &[u8] = b"\xffOTH/COLD/32\0";
const SHARED: &[u8; MAGIC.len()] = b"\xffOTH/COLD/33\0";
const RETAINED: &[u8; MAGIC.len()] = b"\xffOTH/COLD/35\0";
const EXTRA: usize = MAGIC.len() + 8 + 32;
const GUARD: usize = 8 + 32;

pub(super) struct Prefix {
    file: File,
    shared: Option<shared_history::Reader>,
    pub(super) end: u64,
    pub(super) pin: [u8; 32],
    pub(super) floor: Option<Cursor>,
    hot_start: u64,
}

fn linked(meta: &fs::Metadata) -> bool {
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        if meta.file_attributes() & 0x400 != 0 {
            return true;
        }
    }
    meta.is_symlink()
}

// Cold volumes and staging directories are operator-controlled. Reject links
// and parent traversal. Never accept a filesystem path from a journal marker.
fn directory(root: &Path) -> Result<()> {
    if !root.is_absolute() || root.components().any(|c| c == Component::ParentDir) {
        return Err("Expected absolute operator directory".into());
    }
    for path in root.ancestors() {
        let meta = fs::symlink_metadata(path)?;
        if !meta.is_dir() || linked(&meta) {
            return Err("Unexpected link or non-directory in storage path".into());
        }
    }
    Ok(())
}
pub(super) fn regular(path: &Path) -> Result<()> {
    let meta = fs::symlink_metadata(path)?;
    if !meta.is_file() || linked(&meta) {
        return Err("Expected ordinary journal file".into());
    }
    Ok(())
}
fn unused(path: &Path) -> Result<()> {
    directory(path.parent().ok_or("Missing output directory")?)?;
    let name = path
        .file_name()
        .and_then(|s| s.to_str())
        .ok_or("Missing output name")?;
    if name.contains(':')
        || name.ends_with([' ', '.'])
        || !name.ends_with(".oth")
        || path.try_exists()?
    {
        return Err("Use a new .oth file under a private directory".into());
    }
    Ok(())
}

impl Prefix {
    pub(super) fn load(root: &Path, hot: &mut File, expected: &[u8]) -> Result<Self> {
        directory(root)?;
        let mut marker = [0; EXTRA];
        hot.read_exact(&mut marker)?;
        let retained = marker.starts_with(RETAINED);
        let shared = retained || marker.starts_with(SHARED);
        if !shared && !marker.starts_with(MAGIC) {
            return Err("Missing cold journal marker".into());
        }
        let (len, digest) = marker[MAGIC.len()..].split_at(8);
        let end = u64::from_be_bytes(len.try_into()?);
        if end <= expected.len() as u64 || end > i64::MAX as u64 {
            return Err("Invalid cold journal size".into());
        }
        let pin = digest.try_into()?;
        let mut hot_start = (expected.len() + EXTRA) as u64;
        let floor = if retained {
            let mut guard = [0; GUARD];
            hot.read_exact(&mut guard)?;
            hot_start += GUARD as u64;
            let offset = u64::from_be_bytes(guard[..8].try_into()?);
            if offset <= end
                || offset > i64::MAX as u64
                || hot.metadata()?.len() < hot_start + (offset - end)
            {
                return Err("Truncated or invalid retained journal".into());
            }
            Some(Cursor {
                offset,
                checksum: guard[8..].try_into()?,
            })
        } else {
            None
        };
        let path = if shared {
            shared_history::index_path(root, digest)
        } else {
            root.join(format!("{}.oth", HEXLOWER.encode(digest)))
        };
        regular(&path)?;
        let mut file = File::open(path)?;
        file.try_lock_shared().map_err(|_| "Cold journal in use")?;
        let shared = if shared {
            Some(shared_history::Reader::open(
                root, &mut file, expected, end, digest,
            )?)
        } else {
            let mut original = vec![0; expected.len()];
            file.read_exact(&mut original)?;
            if original != expected || file.metadata()?.len() != end {
                return Err("Cold prefix identity or length mismatch".into());
            }
            None
        };
        Ok(Self {
            file,
            shared,
            end,
            pin,
            hot_start,
            floor,
        })
    }

    pub(super) fn seek(&mut self, position: u64) -> Result<()> {
        if let Some(shared) = &mut self.shared {
            shared.seek(&mut self.file, position)?;
        } else {
            self.file.seek(SeekFrom::Start(position))?;
        }
        Ok(())
    }
    pub(super) fn frame(&mut self, offset: u64) -> Result<RawFrame> {
        if let Some(shared) = &mut self.shared {
            shared.frame(&mut self.file, offset, self.end)
        } else {
            Log::read_file(&mut self.file, Some(self.end - offset))?
                .ok_or_else(|| "Truncated cold prefix".into())
        }
    }
    pub(super) fn hot_offset(&self, logical: u64) -> Result<u64> {
        if self.file.metadata()?.len() != self.shared.as_ref().map_or(self.end, |r| r.index_len()) {
            return Err("Cold journal length changed".into());
        }
        logical
            .checked_sub(self.end)
            .and_then(|n| n.checked_add(self.hot_start))
            .ok_or_else(|| "Invalid active journal offset".into())
    }
}

pub(super) fn usage(log: &Log) -> Result<Value> {
    let hot = log.file.metadata()?.len();
    let mut mode = "full";
    let (mut prefix_bytes, mut index, mut object_refs) = (0, 0, 0);
    if let Some(cold) = &log.cold {
        if cold.hot_offset(log.offset)? != hot {
            return Err("Journal placement changed".into());
        }
        prefix_bytes = cold.end;
        if let Some(shared) = &cold.shared {
            mode = if cold.floor.is_some() {
                "retained"
            } else {
                "shared"
            };
            index = shared.index_len();
            object_refs = shared.object_bytes();
        } else {
            mode = "tiered";
        }
    } else if hot != log.offset {
        return Err("Journal length changed".into());
    }
    let referenced = if index > 0 {
        object_refs + index
    } else {
        prefix_bytes
    };
    Ok(json!({
        "mode":mode, "logicalBytes":log.offset.to_string(), "hotBytes":hot.to_string(),
        "coldLogicalBytes":prefix_bytes.to_string(), "coldIndexBytes":index.to_string(),
        "coldObjectReferenceBytes":object_refs.to_string(),
        "referencedBytes":(hot + referenced).to_string(),
        "scope":"file lengths with references counted per occurrence, excludes allocation overhead"
    }))
}

fn new_private(path: &Path) -> std::io::Result<File> {
    let mut options = OpenOptions::new();
    options.create_new(true).write(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    options.open(path)
}

// A maintenance pass owns the stopped, locked journal. Stream original bytes
// in order regardless of prior placement. No decoded object is reserialized.
fn walk(
    log: &mut Log,
    first: &[u8],
    mut write: impl FnMut(u64, &[u8], &[u8; 32]) -> Result<()>,
) -> Result<()> {
    let last = log.cursor();
    log.file.rewind()?;
    let mut header = vec![0; first.len()];
    log.file.read_exact(&mut header)?;
    if header != first {
        return Err("Journal identity changed".into());
    }
    log.offset = first.len() as u64;
    log.checksum = sha3::Sha3_256::digest(first).into();
    if let Some(cold) = &mut log.cold {
        cold.seek(log.offset)?;
        log.file.seek(SeekFrom::Start(cold.hot_start))?;
    }
    while log.offset < last.offset {
        let offset = log.offset;
        let (bytes, sum) = log.raw_frame()?.ok_or("Truncated maintenance source")?;
        write(offset, &bytes, &sum)?;
    }
    if log.offset != last.offset || log.checksum != last.checksum {
        return Err("Journal changed during maintenance".into());
    }
    usage(log)?;
    Ok(())
}

fn flatten(log: &mut Log, first: &[u8], dest: &Path) -> Result<()> {
    let mut out = new_private(dest)?;
    out.write_all(first)?;
    walk(log, first, |_, bytes, sum| {
        out.write_all(&(bytes.len() as u32).to_be_bytes())?;
        out.write_all(bytes)?;
        out.write_all(sum)?;
        Ok(())
    })?;
    out.sync_all()?;
    Ok(())
}

enum Layout<'a> {
    Restore,
    Tiered(&'a Path),
    Shared(&'a Path),
    Retained(&'a Path, u64),
}

pub(super) fn prepare(
    journal: Journal,
    dir: &Path,
    cfg: &Enrollment,
    pin: &str,
    output: &Path,
    cold_dir: Option<&Path>,
) -> Result<Value> {
    produce(
        journal,
        dir,
        cfg,
        pin,
        output,
        cold_dir.map_or(Layout::Restore, Layout::Tiered),
    )
}

pub(super) fn prepare_shared(
    journal: Journal,
    dir: &Path,
    cfg: &Enrollment,
    pin: &str,
    output: &Path,
    root: &Path,
) -> Result<Value> {
    produce(journal, dir, cfg, pin, output, Layout::Shared(root))
}

// Only finalized, contiguous record ranges may cross a storage boundary.
// A superseded reservation or permit belongs with its eventual certificate.
// The independently pinned full tip remains mandatory after installation.
fn retain(
    log: &mut Log,
    first: &[u8],
    root: &Path,
    output: &Path,
    split: Cursor,
) -> Result<(u64, shared_history::Stats)> {
    let last = log.cursor();
    if split.offset <= (first.len() + EXTRA + GUARD) as u64 || split.offset >= last.offset {
        return Err("Invalid finalized storage boundary".into());
    }
    let mut archive =
        shared_history::Archive::open(root, first, split.offset, &split.checksum, true)?;
    let mut hot = new_private(output)?;
    hot.write_all(first)?;
    hot.write_all(RETAINED)?;
    for point in [split, last] {
        hot.write_all(&point.offset.to_be_bytes())?;
        hot.write_all(&point.checksum)?;
    }
    let mut reached = false;
    walk(log, first, |offset, bytes, sum| {
        if reached {
            hot.write_all(&(bytes.len() as u32).to_be_bytes())?;
            hot.write_all(bytes)?;
            hot.write_all(sum)?;
        } else {
            let next = offset + bytes.len() as u64 + 36;
            if next > split.offset || (next == split.offset && *sum != split.checksum) {
                return Err("Changed finalized storage boundary".into());
            }
            archive.append(offset, bytes, sum)?;
            reached = next == split.offset;
        }
        Ok(())
    })?;
    if !reached {
        return Err("Missing certified archive boundary".into());
    }
    let stats = archive.finish()?;
    hot.sync_all()?;
    let bytes = hot.metadata()?.len();
    if bytes != (first.len() + EXTRA + GUARD) as u64 + (last.offset - split.offset) {
        return Err("Changed retained suffix size".into());
    }
    Ok((bytes, stats))
}

pub(super) fn prepare_retained(
    journal: Journal,
    dir: &Path,
    cfg: &Enrollment,
    pin: &str,
    output: &Path,
    root: &Path,
    keep: u64,
) -> Result<Value> {
    produce(journal, dir, cfg, pin, output, Layout::Retained(root, keep))
}

fn produce(
    mut journal: Journal,
    dir: &Path,
    cfg: &Enrollment,
    pin: &str,
    output: &Path,
    layout: Layout<'_>,
) -> Result<Value> {
    let seat = journal.seat;
    let head = journal.progress()?;
    let bytes = journal.validated_length();
    if journal.pin()? != pin
        || head.height == 0
        || journal.pending().is_some()
        || journal.permit().is_some()
        || !journal.active(cfg)?
    {
        return Err("Require the exact trusted pin of a stopped, finalized active seat".into());
    }
    unused(output)?;
    let first = header(seat, &cfg.identity_pin(dir, seat)?);
    // Independently replay the staged output while holding the source lock.
    // Failure leaves new output in quarantine and never alters the active file.
    let verify = |path: &Path, root: Option<&Path>| -> Result<()> {
        let copy = Journal::replay(dir, seat, cfg, Some(pin), path, root)?;
        if copy.pin()? != pin
            || copy.validated_length() != bytes
            || serde_json::to_value(copy.progress()?)? != serde_json::to_value(&head)?
            || copy.pending().is_some()
            || copy.permit().is_some()
        {
            return Err("Staged journal changed during verification".into());
        }
        Ok(())
    };
    let mut stats = None;
    let mut retained = None;
    let root = match layout {
        Layout::Retained(root, keep) => {
            directory(root)?;
            let canonical = root.canonicalize()?;
            let source = dir.canonicalize()?;
            if canonical.starts_with(&source)
                || source.starts_with(&canonical)
                || output
                    .parent()
                    .ok_or("Missing output directory")?
                    .canonicalize()?
                    .starts_with(&canonical)
            {
                return Err("Isolate the archive from both seat and hot file".into());
            }
            if keep == 0 || keep >= head.height {
                return Err("Keep at least one block and archive at least one block".into());
            }
            let height = head.height - keep;
            let block = journal
                .blocks
                .get(usize::try_from(height - 1)?)
                .ok_or("Missing finalized boundary")?;
            let split = Cursor {
                offset: block.end,
                checksum: block.digest,
            };
            let (hot, result) = retain(&mut journal.log, &first, root, output, split)?;
            stats = Some(result);
            retained = Some((hot, split, height, keep));
            Some(root)
        }
        Layout::Tiered(root) => {
            directory(root)?;
            let path = root.join(format!("{pin}.oth"));
            if path == output || fs::read_dir(root)?.next().is_some() {
                return Err("Use an empty private cold directory and a separate output".into());
            }
            unused(&path)?;
            flatten(&mut journal.log, &first, &path)?;
            verify(&path, None)?;
            Some(root)
        }
        Layout::Shared(root) => {
            directory(root)?;
            if output
                .parent()
                .ok_or("Missing marker directory")?
                .canonicalize()?
                == root.canonicalize()?
            {
                return Err("Keep active files outside the shared archive".into());
            }
            stats = Some(shared_history::build(&mut journal.log, &first, root)?);
            Some(root)
        }
        Layout::Restore if journal.log.cold.is_some() => {
            flatten(&mut journal.log, &first, output)?;
            verify(output, None)?;
            None
        }
        Layout::Restore => return Err("Expected a tiered journal to restore".into()),
    };
    let hot = if let Some((hot, _, _, _)) = retained {
        verify(output, root)?;
        hot
    } else if let Some(root) = root {
        let mut marker = first;
        marker.extend_from_slice(if stats.is_some() { SHARED } else { MAGIC });
        marker.extend_from_slice(&bytes.to_be_bytes());
        marker.extend_from_slice(&journal.log.checksum);
        vault::create(output, &marker)?;
        verify(output, Some(root))?;
        marker.len() as u64
    } else {
        bytes
    };
    let mut report = json!({
        "format":"OTH-STORAGE-32", "seat":seat, "journalPin":pin,
        "head":head, "suite":4, "publicLaunch":false, "installed":false,
        "journalBytes":bytes.to_string(), "hotBytes":hot.to_string(),
        "coldBytes":if root.is_some() {bytes} else {0}.to_string(),
    });
    if let Some(stats) = stats {
        stats.report(&mut report, hot);
    }
    if let Some((_, split, height, keep)) = retained {
        report["format"] = json!("OTH-STORAGE-35");
        report["archiveHeight"] = json!(height);
        report["archivePin"] = json!(HEXLOWER.encode(&split.checksum));
        report["coldBytes"] = json!(split.offset.to_string());
        report["keepBlocks"] = json!(keep);
    }
    Ok(report)
}

pub fn storage(args: &[String]) -> Result<()> {
    let mut count = None;
    let (seat_dir, commitment, pin, output, root) = match args {
        [op, dir, cfg, pin, dest, root, keep] if op == "retain" => {
            let n = keep.parse::<u64>()?;
            if n == 0 || n.to_string() != *keep {
                return Err("Expected positive retained block count".into());
            }
            count = Some(n);
            (dir, cfg, pin, dest, Some(Path::new(root)))
        }
        [op, dir, cfg, pin, dest, root] if op == "stage" || op == "share" => {
            (dir, cfg, pin, dest, Some(Path::new(root)))
        }
        [op, dir, cfg, pin, dest] if op == "restore" => (dir, cfg, pin, dest, None),
        _ => {
            return Err(
                "Expected storage stage, share, retain or restore on a stopped seat".into(),
            );
        }
    };
    if !crate::valid_hash(pin) {
        return Err("Missing trusted journal checkpoint".into());
    }
    let dir = Path::new(seat_dir);
    let cfg = Enrollment::load(dir, commitment)?;
    let seat = vault::open(dir, &cfg, &vault::read_password()?)?.id;
    regular(&dir.join("votes.oth"))?;
    let journal = Journal::open(dir, seat, &cfg)?;
    let result = if let Some(keep) = count {
        prepare_retained(
            journal,
            dir,
            &cfg,
            pin,
            Path::new(output),
            root.ok_or("Missing cold store")?,
            keep,
        )?
    } else if args[0] == "share" {
        prepare_shared(
            journal,
            dir,
            &cfg,
            pin,
            Path::new(output),
            root.ok_or("Missing cold store")?,
        )?
    } else {
        prepare(journal, dir, &cfg, pin, Path::new(output), root)?
    };
    println!("{result}");
    Ok(())
}
