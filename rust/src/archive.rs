//! Offline verification and segmented transport of public snapshots only.
//! The caller supplies the independently authenticated enrollment commitment
//! and digest. A transport manifest is never an authority for either.
use crate::{
    Result,
    journal::require_suite04,
    valid_hash,
    validator::{Progress, Replica},
    vault::Enrollment,
};
use data_encoding::HEXLOWER;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha3::{Digest, Sha3_256};
use std::{
    fs::{self, File, OpenOptions},
    io::{self, BufReader, Cursor, Read, Seek, Write},
    path::Path,
};

const MAGIC: &[u8] = b"OTH/SNAPSHOT/18\0";
pub(crate) const HEADER_LEN: usize = MAGIC.len() + 136;
pub(crate) const MAX_BLOCKS: u64 = 1_000_000;
pub(crate) const MAX_BLOCK: usize = 4 * 1024 * 1024;
pub(crate) fn header(h: &Progress) -> Vec<u8> {
    [
        MAGIC,
        h.genesis.as_bytes(),
        &h.height.to_be_bytes(),
        h.tip.as_bytes(),
    ]
    .concat()
}

pub(crate) fn frame(file: &mut impl Read) -> Result<Vec<u8>> {
    let mut size = [0; 4];
    file.read_exact(&mut size)?;
    let n = u32::from_be_bytes(size) as usize;
    if !(1..=MAX_BLOCK).contains(&n) {
        return Err("Invalid snapshot entry".into());
    }
    let mut bytes = vec![0; n];
    file.read_exact(&mut bytes)?;
    Ok(bytes)
}

/// Common to live bootstrap and offline transport. Frame observers only
/// collect in-memory metadata. Persistence starts after this returns success.
pub(crate) fn verify(
    file: &mut impl Read,
    cfg: &Enrollment,
    pin: &str,
    local: Option<&Progress>,
    mut observe: impl FnMut(&[u8]),
) -> Result<Progress> {
    if !valid_hash(pin) {
        return Err("Snapshot digest pin required".into());
    }
    let mut bytes = vec![0; HEADER_LEN];
    file.read_exact(&mut bytes)?;
    let k = MAGIC.len() + 64;
    let count = u64::from_be_bytes(bytes[k..k + 8].try_into()?);
    if !bytes.starts_with(MAGIC)
        || &bytes[MAGIC.len()..k] != cfg.pin.as_bytes()
        || local.is_some_and(|h| count < h.height)
        || count > MAX_BLOCKS
    {
        return Err("Snapshot for another network or unsupported height".into());
    }
    let mut sum = Sha3_256::new().chain_update(&bytes);
    let mut replica = Replica::from_genesis(&cfg.pin, cfg.genesis.clone())?;
    for h in 1..=count {
        let raw = frame(file)?;
        sum.update((raw.len() as u32).to_be_bytes());
        sum.update(&raw);
        let block: Value = serde_json::from_slice(&raw)?;
        require_suite04(&block)?;
        if serde_json::to_vec(&block)? != raw {
            return Err("Noncanonical snapshot row".into());
        }
        let next = replica.commit(block)?;
        if local.is_some_and(|l| h == l.height && next.tip != l.tip) {
            return Err("Snapshot forks the local journal".into());
        }
        observe(&raw);
    }
    let head = replica.progress()?;
    if file.read(&mut [0])? != 0
        || bytes != header(&head)
        || HEXLOWER.encode(&sum.finalize()) != pin
    {
        return Err("Snapshot integrity check failed".into());
    }
    Ok(head)
}

const CHUNK: usize = 16 * 1024 * 1024;
const MAX_BYTES: u64 = HEADER_LEN as u64 + MAX_BLOCKS * (MAX_BLOCK as u64 + 4);
const MANIFEST_LIMIT: u64 = 18 * 1024 * 1024;
const FORMAT: &str = "OTH-SNAPSHOT-PARTS-1";

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Manifest {
    format: String,
    digest: String,
    bytes: u64,
    parts: Vec<String>,
}

fn sha(bytes: &[u8]) -> String {
    HEXLOWER.encode(&Sha3_256::digest(bytes))
}
fn part_name(i: usize) -> String {
    format!("part-{i:06}.bin")
}

fn locked(path: &Path) -> io::Result<File> {
    if !path.symlink_metadata()?.is_file() {
        return Err(io::Error::other("Expected regular archive file"));
    }
    let file = File::open(path)?;
    file.try_lock_shared()
        .map_err(|_| io::Error::other("Archive file in use"))?;
    Ok(file)
}
fn new_file(path: &Path) -> io::Result<File> {
    OpenOptions::new().create_new(true).write(true).open(path)
}
fn save(path: &Path, data: &[u8]) -> io::Result<()> {
    let mut out = new_file(path)?;
    out.write_all(data)?;
    out.sync_all()
}

// Keep at most one transport segment in memory. Pin every segment seen in the
// authenticated first pass, then require the same bytes again before copying.
struct Segments<'a> {
    source: Source<'a>,
    segment: Cursor<Vec<u8>>,
    seen: Vec<String>,
    length: u64,
}
enum Source<'a> {
    Single(File),
    Directory(&'a Path, Manifest),
}
impl Source<'_> {
    fn chunk(&mut self, i: usize) -> io::Result<Vec<u8>> {
        let mut data = Vec::new();
        match self {
            Self::Single(file) => {
                file.take(CHUNK as u64).read_to_end(&mut data)?;
            }
            Self::Directory(dir, m) => {
                let Some(digest) = m.parts.get(i) else {
                    return Ok(data);
                };
                let size = (m.bytes - i as u64 * CHUNK as u64).min(CHUNK as u64);
                locked(&dir.join(part_name(i)))?
                    .take(size + 1)
                    .read_to_end(&mut data)?;
                if data.len() as u64 != size || sha(&data) != *digest {
                    return Err(io::Error::other("Mismatched archive segment"));
                }
            }
        }
        Ok(data)
    }
}
impl Read for Segments<'_> {
    fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
        if buf.is_empty() {
            return Ok(0);
        }
        if self.segment.position() == self.segment.get_ref().len() as u64 {
            self.segment = Cursor::default();
            let data = self.source.chunk(self.seen.len())?;
            if data.is_empty() {
                return Ok(0);
            }
            self.length += data.len() as u64;
            if self.length > MAX_BYTES {
                return Err(io::Error::other("Snapshot too large"));
            }
            self.seen.push(sha(&data));
            self.segment = Cursor::new(data);
        }
        self.segment.read(buf)
    }
}

fn manifest(dir: &Path, pin: &str) -> Result<Manifest> {
    if !dir.symlink_metadata()?.is_dir() {
        return Err("Expected archive directory".into());
    }
    let mut raw = Vec::new();
    locked(&dir.join("manifest.json"))?
        .take(MANIFEST_LIMIT + 1)
        .read_to_end(&mut raw)?;
    // Bound the number of strings before Serde allocates the vector. A
    // canonical manifest has three field separators plus one per part gap.
    if raw.len() as u64 > MANIFEST_LIMIT
        || raw.iter().filter(|&&b| b == b',').count() as u64 > MAX_BYTES.div_ceil(CHUNK as u64) + 2
    {
        return Err("Manifest too large".into());
    }
    let m: Manifest = serde_json::from_slice(&raw)?;
    if m.format != FORMAT
        || m.digest != pin
        || !(HEADER_LEN as u64..=MAX_BYTES).contains(&m.bytes)
        || m.parts.len() as u64 != m.bytes.div_ceil(CHUNK as u64)
        || !m.parts.iter().all(|h| valid_hash(h))
        || serde_json::to_vec(&m)? != raw
    {
        return Err("Invalid snapshot manifest".into());
    }
    // Reject unexpected directory contents. File names always come from
    // numeric positions, and never from the transport manifest.
    let mut count = 0;
    for item in fs::read_dir(dir)?.take(m.parts.len() + 2) {
        item?;
        count += 1;
    }
    if count != m.parts.len() + 1 {
        return Err("Unexpected snapshot directory contents".into());
    }
    Ok(m)
}

fn transfer(cfg: &Enrollment, pin: &str, source: Source<'_>, output: &Path) -> Result<Value> {
    if output.try_exists()? {
        return Err("Archive output must be new".into());
    }
    let mut input = Segments {
        source,
        segment: Cursor::new(Vec::new()),
        seen: vec![],
        length: 0,
    };
    let head = verify(&mut input, cfg, pin, None, |_| {})?;
    let result = json!({"head":head,"digest":pin,"parts":input.seen.len(),"bytes":input.length});
    let mut output_file = match &mut input.source {
        Source::Single(file) => {
            file.rewind()?;
            fs::create_dir(output)?;
            None
        }
        Source::Directory(_, _) => Some(new_file(output)?),
    };
    for (i, expected) in input.seen.iter().enumerate() {
        let part = input.source.chunk(i)?;
        if sha(&part) != *expected {
            return Err("Snapshot changed between passes".into());
        }
        match &mut output_file {
            Some(file) => file.write_all(&part)?,
            None => save(&output.join(part_name(i)), &part)?,
        }
    }
    if !input.source.chunk(input.seen.len())?.is_empty() {
        return Err("Unexpected snapshot tail".into());
    }
    if let Some(file) = output_file {
        file.sync_all()?;
    } else {
        let m = Manifest {
            format: FORMAT.into(),
            digest: pin.into(),
            bytes: input.length,
            parts: input.seen,
        };
        save(&output.join("manifest.json"), &serde_json::to_vec(&m)?)?;
    }
    Ok(result)
}

pub fn command(args: &[String]) -> Result<()> {
    let [op, roster, commitment, source, pin, extra @ ..] = args else {
        return Err(
            "Expected archive operation, roster, commitment, input and snapshot digest".into(),
        );
    };
    if !valid_hash(pin) {
        return Err("Snapshot SHA3-256 digest required".into());
    }
    let cfg = Enrollment::load(Path::new(roster), commitment)?;
    let input = Path::new(source);
    let report = match (op.as_str(), extra) {
        ("verify", []) => {
            let mut stream = BufReader::new(locked(input)?);
            let head = verify(&mut stream, &cfg, pin, None, |_| {})?;
            json!({"head":head,"digest":pin})
        }
        ("split", [out]) => transfer(&cfg, pin, Source::Single(locked(input)?), Path::new(out))?,
        ("join", [out]) => transfer(
            &cfg,
            pin,
            Source::Directory(input, manifest(input, pin)?),
            Path::new(out),
        )?,
        _ => return Err("Expected archive verify, split or join with correct output paths".into()),
    };
    println!("{report}");
    Ok(())
}
