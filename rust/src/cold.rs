//! An optional read-only prefix for a stopped-seat journal. Splitting changes
//! placement only. The logical bytes, authority checks, pins and full replay
//! remain identical. The operator installs prepared output while offline.
//! No command truncates, replaces or removes a live or archived file.
use super::{Enrollment, Journal, Result, header, vault};
use data_encoding::HEXLOWER;
use serde_json::{Value, json};
use std::{
    fs::{self, File, OpenOptions},
    io::{self, Read, Seek, SeekFrom},
    path::{Component, Path},
};

// 0xff cannot begin a legal frame length. A reader without the configured
// cold volume therefore rejects this header instead of starting at genesis.
const MAGIC: &[u8] = b"\xffOTH/COLD/32\0";
const EXTRA: usize = MAGIC.len() + 8 + 32;

pub(super) struct Prefix {
    pub(super) file: File,
    pub(super) end: u64,
    pub(super) pin: [u8; 32],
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
        if !marker.starts_with(MAGIC) {
            return Err("Missing cold journal marker".into());
        }
        let (len, digest) = marker[MAGIC.len()..].split_at(8);
        let end = u64::from_be_bytes(len.try_into()?);
        if end <= expected.len() as u64 || end > i64::MAX as u64 {
            return Err("Invalid cold journal size".into());
        }
        let pin = digest.try_into()?;
        let path = root.join(format!("{}.oth", HEXLOWER.encode(digest)));
        regular(&path)?;
        let mut file = File::open(path)?;
        file.try_lock_shared().map_err(|_| "Cold journal in use")?;
        let mut original = vec![0; expected.len()];
        file.read_exact(&mut original)?;
        if original != expected || file.metadata()?.len() != end {
            return Err("Cold prefix identity or length mismatch".into());
        }
        Ok(Self {
            file,
            end,
            pin,
            hot_start: (expected.len() + EXTRA) as u64,
        })
    }

    pub(super) fn hot_offset(&self, logical: u64) -> Result<u64> {
        if self.file.metadata()?.len() != self.end {
            return Err("Cold journal length changed".into());
        }
        logical
            .checked_sub(self.end)
            .and_then(|n| n.checked_add(self.hot_start))
            .ok_or_else(|| "Invalid active journal offset".into())
    }
}

fn copy_exact(file: &mut File, start: u64, length: u64, out: &mut File) -> Result<()> {
    if file.metadata()?.len() != start.checked_add(length).ok_or("Bad journal length")? {
        return Err("Unexpected source journal size".into());
    }
    file.seek(SeekFrom::Start(start))?;
    if io::copy(&mut file.take(length), out)? != length {
        return Err("Incomplete journal copy".into());
    }
    Ok(())
}

/// Stream the complete logical history into a new file, including any
/// existing cold prefix. Restaging never creates a chain of dependencies.
fn flatten(journal: &mut Journal, dest: &Path) -> Result<()> {
    let mut options = OpenOptions::new();
    options.create_new(true).write(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let mut out = options.open(dest)?;
    let log = &mut journal.log;
    let (skip, remaining) = match &mut log.cold {
        Some(prefix) => {
            copy_exact(&mut prefix.file, 0, prefix.end, &mut out)?;
            (
                prefix.hot_start,
                log.offset.checked_sub(prefix.end).ok_or("Invalid split")?,
            )
        }
        None => (0, log.offset),
    };
    copy_exact(&mut log.file, skip, remaining, &mut out)?;
    out.sync_all()?;
    Ok(())
}

pub(super) fn prepare(
    mut journal: Journal,
    dir: &Path,
    cfg: &Enrollment,
    pin: &str,
    output: &Path,
    cold_dir: Option<&Path>,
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
    let dest = match cold_dir {
        Some(root) => {
            directory(root)?;
            let path = root.join(format!("{pin}.oth"));
            if path == output || fs::read_dir(root)?.next().is_some() {
                return Err("Use an empty private cold directory and a separate output".into());
            }
            unused(&path)?;
            path
        }
        None if journal.log.cold.is_some() => output.to_owned(),
        None => return Err("Expected a tiered journal to restore".into()),
    };
    flatten(&mut journal, &dest)?;
    // Verify copied bytes independently while still holding the original
    // lock. An incomplete or subsequently altered output must not be installed.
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
    verify(&dest, None)?;
    let hot = if let Some(root) = cold_dir {
        let mut marker = header(seat, &cfg.identity_pin(dir, seat)?);
        marker.extend_from_slice(MAGIC);
        marker.extend_from_slice(&bytes.to_be_bytes());
        marker.extend_from_slice(&journal.log.checksum);
        vault::create(output, &marker)?;
        verify(output, Some(root))?;
        marker.len() as u64
    } else {
        bytes
    };
    Ok(json!({
        "format":"OTH-STORAGE-32", "seat":seat, "journalPin":pin,
        "head":head, "suite":4, "publicLaunch":false, "installed":false,
        "journalBytes":bytes.to_string(), "hotBytes":hot.to_string(),
        "coldBytes":if cold_dir.is_some() {bytes} else {0}.to_string(),
    }))
}

pub fn storage(args: &[String]) -> Result<()> {
    let (seat_dir, commitment, pin, output, root) = match args {
        [op, dir, cfg, pin, dest, root] if op == "stage" => {
            (dir, cfg, pin, dest, Some(Path::new(root)))
        }
        [op, dir, cfg, pin, dest] if op == "restore" => (dir, cfg, pin, dest, None),
        _ => return Err("Expected storage stage or restore on a stopped seat".into()),
    };
    if !crate::valid_hash(pin) {
        return Err("Missing trusted journal checkpoint".into());
    }
    let dir = Path::new(seat_dir);
    let cfg = Enrollment::load(dir, commitment)?;
    let seat = vault::open(dir, &cfg, &vault::read_password()?)?.id;
    regular(&dir.join("votes.oth"))?;
    let journal = Journal::open(dir, seat, &cfg)?;
    println!(
        "{}",
        prepare(journal, dir, &cfg, pin, Path::new(output), root)?
    );
    Ok(())
}
