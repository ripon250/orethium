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

fn rewind(log: &mut Log, first: &[u8]) -> Result<()> {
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
    Ok(())
}

// Prove recoverability against the locked source without writing a second
// complete journal. Compare every logical frame in order, including checksums
// and trailing length, after an independent replay of the prepared output.
fn compare(source: &mut Log, copy: &mut Log, first: &[u8]) -> Result<()> {
    let tip = copy.cursor();
    rewind(copy, first)?;
    walk(source, first, |offset, bytes, sum| {
        if copy.offset != offset {
            return Err("Restore offset changed".into());
        }
        let (other, checksum) = copy.raw_frame()?.ok_or("Truncated restore candidate")?;
        if other != bytes || checksum != *sum {
            return Err("Restored journal bytes differ".into());
        }
        Ok(())
    })?;
    if copy.offset != tip.offset || copy.checksum != tip.checksum || copy.raw_frame()?.is_some() {
        return Err("Unexpected restore length or checkpoint".into());
    }
    usage(copy)?;
    Ok(())
}

// A maintenance pass owns the stopped, locked journal. Stream original bytes
// in order regardless of prior placement. No decoded object is reserialized.
fn walk(
    log: &mut Log,
    first: &[u8],
    mut write: impl FnMut(u64, &[u8], &[u8; 32]) -> Result<()>,
) -> Result<()> {
    let last = log.cursor();
    rewind(log, first)?;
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

// Build the former 33-format indexes over the same signed fixture. Its
// active marker is identical and can be verified against either root.
#[cfg(test)]
pub(super) fn classic_archive(
    journal: &mut Journal,
    dir: &Path,
    cfg: &Enrollment,
    root: &Path,
) -> Result<()> {
    let seat = journal.seat;
    let first = header(seat, &cfg.identity_pin(dir, seat)?);
    shared_history::build(&mut journal.log, &first, root, false)?;
    Ok(())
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

// An automatic pass always authenticates and locks the original first.
// The plan is informational. Staging recomputes the cutoff from the current
// verified chain and refuses stale pins or unsafe journal states.
fn ready(journal: &Journal, cfg: &Enrollment, pin: &str) -> Result<super::Progress> {
    let head = journal.progress()?;
    if journal.pin()? != pin
        || head.height == 0
        || journal.pending().is_some()
        || journal.permit().is_some()
        || !journal.active(cfg)?
    {
        return Err("Require the exact trusted pin of a stopped, finalized active seat".into());
    }
    Ok(head)
}

pub(super) fn automatic(
    journal: Journal,
    dir: &Path,
    cfg: &Enrollment,
    pin: &str,
    budget: u64,
    minimum: u64,
    stage: Option<(&Path, &Path)>,
) -> Result<Value> {
    if budget == 0 || minimum == 0 {
        return Err("Require positive active byte budget and block floor".into());
    }
    let head = ready(&journal, cfg, pin)?;
    let seat = journal.seat;
    let total = journal.validated_length();
    let active = journal.log.file.metadata()?.len();
    let prefix = journal.log.cold.as_ref().map_or(0, |p| p.end);
    let already = journal.blocks.partition_point(|b| b.end <= prefix);
    let kept = head
        .height
        .checked_sub(already as u64)
        .ok_or("Inconsistent block count")?;
    let marker = (header(seat, &cfg.identity_pin(dir, seat)?).len() + EXTRA + GUARD) as u64;
    let remaining = |end: u64| total - end + marker;
    let least = head
        .height
        .checked_sub(minimum)
        .and_then(|n| n.checked_sub(1))
        .and_then(|i| usize::try_from(i).ok())
        .and_then(|i| journal.blocks.get(i))
        .map_or(total, |b| remaining(b.end));
    let status = if minimum > head.height {
        "too-few-blocks"
    } else if kept < minimum {
        "window-too-short"
    } else if active <= budget {
        "within-budget"
    } else if least > budget {
        "insufficient-budget"
    } else {
        "ready"
    };
    let mut result = json!({
        "format":"OTH-RETENTION-36","seat":seat,"suite":4,"head":head,
        "journalPin":pin,"journalBytes":total.to_string(),"activeBytes":active.to_string(),
        "budgetBytes":budget.to_string(),"minimumBlocks":minimum,"minimumHotBytes":least.to_string(),
        "status":status,"hotBytes":active.to_string(),"keepBlocks":kept,"archiveHeight":already,
        "archivePin":journal.log.cold.as_ref().map(|p| HEXLOWER.encode(&p.pin)),
        "staged":false,"installed":false,"restoreVerified":false,"publicLaunch":false
    });
    if status != "ready" {
        return Ok(result);
    }

    // Earliest feasible finalized boundary retains the most recent history.
    // Each height index covers all record headers, checksums and reservations.
    let index = journal
        .blocks
        .partition_point(|b| remaining(b.end) > budget);
    let cut = journal
        .blocks
        .get(index)
        .ok_or("No safe archive boundary")?;
    let height = index as u64 + 1;
    let keep = head
        .height
        .checked_sub(height)
        .ok_or("Invalid archive height")?;
    let bytes = remaining(cut.end);
    if keep < minimum || index < already || bytes > budget || bytes >= active {
        return Err("Inconsistent automatic retention plan".into());
    }
    let archive_pin = HEXLOWER.encode(&cut.digest);
    result["archiveHeight"] = json!(height);
    result["archivePin"] = json!(archive_pin);
    result["keepBlocks"] = json!(keep);
    result["hotBytes"] = json!(bytes.to_string());
    if let Some((output, root)) = stage {
        let staged = prepare_retained(journal, dir, cfg, pin, output, root, keep)?;
        if staged["archivePin"] != archive_pin
            || staged["hotBytes"] != result["hotBytes"]
            || staged["restoreVerified"] != true
        {
            return Err("Automatic staging disagrees with verified plan".into());
        }
        for field in [
            "coldBytes",
            "coldIndexBytes",
            "newIndexBytes",
            "newObjectBytes",
            "reusedObjectBytes",
            "objectsWritten",
            "objectsReused",
            "splitRows",
            "addedBytes",
        ] {
            result[field] = staged[field].clone();
        }
        result["staged"] = json!(true);
        result["status"] = json!("staged");
        result["restoreVerified"] = json!(true);
    }
    Ok(result)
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
    let head = ready(&journal, cfg, pin)?;
    let bytes = journal.validated_length();
    unused(output)?;
    let first = header(seat, &cfg.identity_pin(dir, seat)?);
    // Independently replay the staged output while holding the source lock.
    // Failure leaves new output in quarantine and never alters the active file.
    let verify = |source: &mut Log, path: &Path, root: Option<&Path>| -> Result<()> {
        let mut copy = Journal::replay(dir, seat, cfg, Some(pin), path, root)?;
        if copy.pin()? != pin
            || copy.validated_length() != bytes
            || serde_json::to_value(copy.progress()?)? != serde_json::to_value(&head)?
            || copy.pending().is_some()
            || copy.permit().is_some()
        {
            return Err("Staged journal changed during verification".into());
        }
        compare(source, &mut copy.log, &first)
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
            verify(&mut journal.log, &path, None)?;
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
            stats = Some(shared_history::build(&mut journal.log, &first, root, true)?);
            Some(root)
        }
        Layout::Restore if journal.log.cold.is_some() => {
            flatten(&mut journal.log, &first, output)?;
            verify(&mut journal.log, output, None)?;
            None
        }
        Layout::Restore => return Err("Expected a tiered journal to restore".into()),
    };
    let hot = if let Some((hot, _, _, _)) = retained {
        verify(&mut journal.log, output, root)?;
        hot
    } else if let Some(root) = root {
        let mut marker = first.clone();
        marker.extend_from_slice(if stats.is_some() { SHARED } else { MAGIC });
        marker.extend_from_slice(&bytes.to_be_bytes());
        marker.extend_from_slice(&journal.log.checksum);
        vault::create(output, &marker)?;
        verify(&mut journal.log, output, Some(root))?;
        marker.len() as u64
    } else {
        bytes
    };
    let mut report = json!({
        "format":"OTH-STORAGE-32", "seat":seat, "journalPin":pin,
        "head":head, "suite":4, "publicLaunch":false, "installed":false, "restoreVerified":true,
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

fn positive(value: &str) -> Result<u64> {
    let n = value.parse::<u64>()?;
    if n == 0 || n.to_string() != value {
        return Err("Expected a canonical positive integer".into());
    }
    Ok(n)
}

fn authenticated(dir: &Path, commitment: &str, pin: &str) -> Result<(Enrollment, Journal)> {
    if !crate::valid_hash(pin) {
        return Err("Missing trusted journal checkpoint".into());
    }
    let cfg = Enrollment::load(dir, commitment)?;
    let seat = vault::open(dir, &cfg, &vault::read_password()?)?.id;
    regular(&dir.join("votes.oth"))?;
    let journal = Journal::open(dir, seat, &cfg)?;
    Ok((cfg, journal))
}

pub fn storage(args: &[String]) -> Result<()> {
    if let [op, dir, cfg, pin, budget, minimum, extra @ ..] = args
        && matches!(op.as_str(), "auto-plan" | "auto-stage")
    {
        let stage = match (op.as_str(), extra) {
            ("auto-plan", []) => None,
            ("auto-stage", [output, root]) => Some((Path::new(output), Path::new(root))),
            _ => return Err("Invalid automatic retention arguments".into()),
        };
        let (budget, minimum) = (positive(budget)?, positive(minimum)?);
        let dir = Path::new(dir);
        let (cfg, journal) = authenticated(dir, cfg, pin)?;
        let report = automatic(journal, dir, &cfg, pin, budget, minimum, stage)?;
        println!("{report}");
        return Ok(());
    }
    let mut count = None;
    let (seat_dir, commitment, pin, output, root) = match args {
        [op, dir, cfg, pin, dest, root, keep] if op == "retain" => {
            count = Some(positive(keep)?);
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
    let dir = Path::new(seat_dir);
    let (cfg, journal) = authenticated(dir, commitment, pin)?;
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
