//! Verification and segmented transport of public snapshots only.
//! The caller supplies the independently authenticated enrollment commitment
//! and digest. A transport manifest is never an authority for either.
#[path = "archive_transport.rs"]
mod transport;
use crate::{
    Result,
    journal::{frames, require_suite04},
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
    io::{self, BufReader, Cursor, Read, Seek, SeekFrom, Write},
    path::Path,
};

const MAGIC: &[u8] = b"OTH/SNAPSHOT/18\0";
const PACKED_MAGIC: &[u8; MAGIC.len()] = b"OTH/SNAPSHOT/28\0";
const COMPACT_MAGIC: &[u8; MAGIC.len()] = b"OTH/SNAPSHOT/31\0";
#[derive(Clone, Copy, Eq, PartialEq)]
pub(crate) enum SnapshotFormat {
    Json,
    Packed,
    Compact,
}
impl SnapshotFormat {
    fn magic(self) -> &'static [u8] {
        match self {
            Self::Json => MAGIC,
            Self::Packed => PACKED_MAGIC,
            Self::Compact => COMPACT_MAGIC,
        }
    }

    fn parse(header: &[u8]) -> Result<Self> {
        [Self::Json, Self::Packed, Self::Compact]
            .into_iter()
            .find(|format| header.starts_with(format.magic()))
            .ok_or_else(|| "Unknown snapshot format".into())
    }
}
pub(crate) const HEADER_LEN: usize = MAGIC.len() + 136;
pub(crate) const MAX_BLOCKS: u64 = 1_000_000;
pub(crate) const MAX_BLOCK: usize = 4 * 1024 * 1024;
pub(crate) fn header(h: &Progress, format: SnapshotFormat) -> Vec<u8> {
    [
        format.magic(),
        h.genesis.as_bytes(),
        &h.height.to_be_bytes(),
        h.tip.as_bytes(),
    ]
    .concat()
}

// Each snapshot version pins one deterministic encoding. In particular,
// Snapshot 31 stays at V5 even if the live journal later changes format.
pub(crate) fn encode_block(block: &Value, format: SnapshotFormat) -> Result<Vec<u8>> {
    let bytes = serde_json::to_vec(block)?;
    if bytes.len() > MAX_BLOCK {
        return Err("Oversized archive entry".into());
    }
    match format {
        SnapshotFormat::Json => Ok(bytes),
        SnapshotFormat::Packed => frames::pack(bytes),
        SnapshotFormat::Compact => frames::snapshot31(bytes),
    }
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
    let format = SnapshotFormat::parse(&bytes)?;
    if &bytes[MAGIC.len()..k] != cfg.pin.as_bytes()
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
        let block: Value = if format != SnapshotFormat::Json {
            serde_json::from_slice(&frames::unpack(&raw, MAX_BLOCK)?)?
        } else {
            serde_json::from_slice(&raw)?
        };
        require_suite04(&block)?;
        if encode_block(&block, format)? != raw {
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
        || bytes != header(&head, format)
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

fn parse_manifest(raw: &[u8], pin: &str) -> Result<Manifest> {
    // Bound the number of strings before Serde allocates the vector. A
    // canonical manifest has three field separators plus one per part gap.
    if raw.len() as u64 > MANIFEST_LIMIT
        || raw.iter().filter(|&&b| b == b',').count() as u64 > MAX_BYTES.div_ceil(CHUNK as u64) + 2
    {
        return Err("Manifest too large".into());
    }
    let m: Manifest = serde_json::from_slice(raw)?;
    if m.format != FORMAT
        || m.digest != pin
        || !(HEADER_LEN as u64..=MAX_BYTES).contains(&m.bytes)
        || m.parts.len() as u64 != m.bytes.div_ceil(CHUNK as u64)
        || !m.parts.iter().all(|h| valid_hash(h))
        || serde_json::to_vec(&m)? != raw
    {
        return Err("Invalid snapshot manifest".into());
    }
    Ok(m)
}

fn manifest(dir: &Path, pin: &str) -> Result<Manifest> {
    if !dir.symlink_metadata()?.is_dir() {
        return Err("Expected archive directory".into());
    }
    let mut raw = Vec::new();
    locked(&dir.join("manifest.json"))?
        .take(MANIFEST_LIMIT + 1)
        .read_to_end(&mut raw)?;
    let m = parse_manifest(&raw, pin)?;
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

// Do not publish anything at the requested name until a second full replay
// authenticates the on-disk bytes. The output directory belongs to the operator.
fn publish_verified(
    cfg: &Enrollment,
    out: &Path,
    write: impl FnOnce(&mut File) -> Result<(String, Option<Progress>, Value)>,
) -> Result<Value> {
    use rand::{TryRng, rngs::SysRng};
    if out.try_exists()? || out.file_name().is_none() {
        return Err("A new archive filename is required".into());
    }
    let mut suffix = [0u8; 16];
    SysRng.try_fill_bytes(&mut suffix)?;
    let staging = out.with_file_name(format!(".oth-{}.partial", HEXLOWER.encode(&suffix)));
    let mut file = new_file(&staging)?;
    let result = (|| -> Result<Value> {
        let (pin, original, mut result) = write(&mut file)?;
        file.sync_all()?;
        drop(file);
        let mut stored = BufReader::new(locked(&staging)?);
        let head = verify(&mut stored, cfg, &pin, None, |_| {})?;
        if let Some(expected) = original
            && serde_json::to_value(expected)? != serde_json::to_value(&head)?
        {
            return Err("Replayed state differs from original snapshot".into());
        }
        result["digest"] = json!(pin);
        result["head"] = json!(head);
        result["bytes"] = json!(stored.get_ref().metadata()?.len());
        result["publicLaunch"] = json!(false);
        fs::hard_link(&staging, out)?;
        Ok(result)
    })();
    fs::remove_file(staging)?;
    result
}

fn migrate(cfg: &Enrollment, input: &Path, pin: &str, output: &Path) -> Result<Value> {
    let mut src = BufReader::new(locked(input)?);
    let head = verify(&mut src, cfg, pin, None, |_| {})?;
    let original_bytes = src.get_ref().metadata()?.len();
    src.rewind()?;
    let mut raw = vec![0; HEADER_LEN];
    src.read_exact(&mut raw)?;
    let prior = SnapshotFormat::parse(&raw)?;
    let mut before = Sha3_256::new().chain_update(&raw);
    let compact = SnapshotFormat::Compact;
    let first = header(&head, compact);
    let mut after = Sha3_256::new().chain_update(&first);
    publish_verified(cfg, output, |out| {
        out.write_all(&first)?;
        for _ in 0..head.height {
            let data = frame(&mut src)?;
            before.update((data.len() as u32).to_be_bytes());
            before.update(&data);
            let bytes = match prior {
                SnapshotFormat::Json => std::borrow::Cow::Borrowed(data.as_slice()),
                _ => frames::unpack(&data, MAX_BLOCK)?,
            };
            let signed: Value = serde_json::from_slice(&bytes)?;
            let packed = encode_block(&signed, compact)?;
            let len = (packed.len() as u32).to_be_bytes();
            out.write_all(&len)?;
            out.write_all(&packed)?;
            after.update(len);
            after.update(&packed);
        }
        if src.read(&mut [0])? != 0 || HEXLOWER.encode(&before.finalize()) != pin {
            return Err("Source changed during migration".into());
        }
        Ok((
            HEXLOWER.encode(&after.finalize()),
            Some(head),
            json!({"format":31,"sourceDigest":pin,"sourceBytes":original_bytes}),
        ))
    })
}

// Operators mount public snapshot parts read-only. Every accepted part has
// a fixed name and the exact digest from an independently pinned manifest.
fn recover(
    cfg: &Enrollment,
    roots: &[&Path],
    pin: &str,
    manifest_pin: &str,
    output: &Path,
) -> Result<Value> {
    if !(2..=8).contains(&roots.len()) || !valid_hash(manifest_pin) {
        return Err("Expected a manifest pin and two to eight archive directories".into());
    }
    let trusted = roots
        .iter()
        .filter_map(|dir| manifest(dir, pin).ok())
        .find(|m| serde_json::to_vec(m).is_ok_and(|raw| sha(&raw) == manifest_pin))
        .ok_or("No matching independently pinned manifest")?;
    let mut served = vec![0usize; roots.len()];
    publish_verified(cfg, output, |out| {
        for (i, expected) in trusted.parts.iter().enumerate() {
            let size = (trusted.bytes - i as u64 * CHUNK as u64).min(CHUNK as u64);
            let mut block = Vec::new();
            let mut found = false;
            for (j, dir) in roots.iter().enumerate() {
                if !dir.symlink_metadata().is_ok_and(|d| d.is_dir()) {
                    continue;
                }
                let Ok(f) = locked(&dir.join(part_name(i))) else {
                    continue;
                };
                block.clear();
                if f.take(size + 1).read_to_end(&mut block).is_ok()
                    && block.len() as u64 == size
                    && sha(&block) == *expected
                {
                    out.write_all(&block)?;
                    served[j] += 1;
                    found = true;
                    break;
                }
            }
            if !found {
                return Err(format!("No verified archive copy for part {i}").into());
            }
        }
        Ok((
            pin.into(),
            None,
            json!({"parts":trusted.parts.len(),"partsBySource":served,"manifestSha3":manifest_pin}),
        ))
    })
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
    let mut result =
        json!({"head":head,"digest":pin,"parts":input.seen.len(),"bytes":input.length});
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
        let raw = serde_json::to_vec(&m)?;
        save(&output.join("manifest.json"), &raw)?;
        result["manifestSha3"] = json!(sha(&raw));
    }
    Ok(result)
}

// A cold delta records the new public snapshot header and precisely the frames
// after a separately pinned base. It never refers to a path, a secret or a live
// journal. No recursive deltas. Both pins are required independently on read.
const DELTA_MAGIC: &[u8] = b"OTH/SNAPSHOT/DELTA/25\0";
enum Delta<'a> {
    Create(&'a Path),
    Check,
    Expand(&'a Path),
}

// Recheck the exact records authenticated in the first pass before copying.
// File locks are cooperative on some systems.
fn copy_records(file: &mut File, hashes: &[[u8; 32]], out: &mut File) -> Result<()> {
    let mut input = BufReader::new(file);
    for expected in hashes {
        let raw = frame(&mut input)?;
        if Sha3_256::digest(&raw).as_slice() != expected {
            return Err("Archive frame changed during copy".into());
        }
        out.write_all(&(raw.len() as u32).to_be_bytes())?;
        out.write_all(&raw)?;
    }
    if input.read(&mut [0])? != 0 {
        return Err("Unexpected archive tail during copy".into());
    }
    Ok(())
}

fn incremental(
    cfg: &Enrollment,
    source: &Path,
    pin: &str,
    base: &Path,
    base_pin: &str,
    mode: Delta<'_>,
) -> Result<Value> {
    if !valid_hash(pin) || !valid_hash(base_pin) || pin == base_pin {
        return Err("Two distinct snapshot SHA3-256 pins required".into());
    }
    let preamble = [DELTA_MAGIC, base_pin.as_bytes(), pin.as_bytes()].concat();
    let mut old = locked(base)?;
    let prior = verify(&mut BufReader::new(&mut old), cfg, base_pin, None, |_| {})?;
    let old_len = old.metadata()?.len();
    let header_len = HEADER_LEN as u64;
    if prior.height == 0 || old_len <= header_len + preamble.len() as u64 || old_len > MAX_BYTES {
        return Err("Expected a nonempty verified base archive".into());
    }
    let mut current = locked(source)?;
    let creating = matches!(mode, Delta::Create(_));
    if !creating {
        let mut received = vec![0; preamble.len()];
        current.read_exact(&mut received)?;
        if received != preamble {
            return Err("Incorrect archive delta version or digest pair".into());
        }
    }
    let mut new_header = [0; HEADER_LEN];
    current.read_exact(&mut new_header)?;
    old.seek(SeekFrom::Start(header_len))?;
    let shared = if creating { 0 } else { old_len - header_len };
    let stream = Cursor::new(new_header)
        .chain((&mut old).take(shared))
        .chain(&mut current);

    // A matching tip alone does not authenticate the exact vote certificates.
    // Hash the logical prefix including all frame lengths and the original
    // header. Reject even a valid alternative ordering of the base votes.
    // Deltas always use the same format as the base. The authenticated
    // prefix includes this marker, so mixed-format pairs fail closed.
    let mut prefix =
        Sha3_256::new().chain_update(header(&prior, SnapshotFormat::parse(&new_header)?));
    let mut count = 0;
    let mut bytes = header_len;
    let mut prefix_bytes = header_len;
    let mut hashes: Vec<[u8; 32]> = Vec::new();
    let mut stream = BufReader::new(stream);
    let head = verify(&mut stream, cfg, pin, Some(&prior), |raw| {
        count += 1;
        bytes += 4 + raw.len() as u64;
        if count <= prior.height {
            prefix.update((raw.len() as u32).to_be_bytes());
            prefix.update(raw);
            prefix_bytes = bytes;
        }
        if matches!(mode, Delta::Expand(_)) || (creating && count > prior.height) {
            hashes.push(Sha3_256::digest(raw).into());
        }
    })?;
    if head.height <= prior.height
        || prefix_bytes != old_len
        || old.metadata()?.len() != old_len
        || HEXLOWER.encode(&prefix.finalize()) != base_pin
    {
        return Err("Base snapshot must be an exact, strictly shorter history".into());
    }
    let delta_bytes = preamble.len() as u64 + header_len + bytes - old_len;
    if current.metadata()?.len() != if creating { bytes } else { delta_bytes } {
        return Err("Snapshot changed size during verification".into());
    }
    if let Delta::Create(output) | Delta::Expand(output) = mode {
        // Create only after replay. Write the header last, so an interruption
        // cannot leave a recognizable snapshot containing a partial body.
        let mut out = new_file(output)?;
        let mut output_header = Vec::new();
        if creating {
            output_header.extend_from_slice(&preamble);
        }
        output_header.extend_from_slice(&new_header);
        out.seek(SeekFrom::Start(output_header.len() as u64))?;
        if creating {
            current.seek(SeekFrom::Start(old_len))?;
            copy_records(&mut current, &hashes, &mut out)?;
        } else {
            let (before, after) = hashes.split_at(prior.height as usize);
            old.seek(SeekFrom::Start(header_len))?;
            copy_records(&mut old, before, &mut out)?;
            current.seek(SeekFrom::Start(header_len + preamble.len() as u64))?;
            copy_records(&mut current, after, &mut out)?;
        }
        out.sync_data()?;
        out.rewind()?;
        out.write_all(&output_header)?;
        out.sync_all()?;
    }
    Ok(json!({"head":head,"digest":pin,"baseDigest":base_pin,
        "baseHeight":prior.height,"bytes":bytes,"baseBytes":old_len,
        "deltaBytes":delta_bytes,"savedBytes":bytes-delta_bytes}))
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
        ("serve", [manifest_pin, port]) => transport::serve(&cfg, input, pin, manifest_pin, port)?,
        ("fetch", [manifest_pin, out]) => {
            transport::fetch(&cfg, source, pin, manifest_pin, Path::new(out))?
        }
        ("migrate", [out]) => migrate(&cfg, input, pin, Path::new(out))?,
        ("recover", [manifest_pin, out, others @ ..]) if (1..=7).contains(&others.len()) => {
            let dirs = std::iter::once(input)
                .chain(others.iter().map(Path::new))
                .collect::<Vec<_>>();
            recover(&cfg, &dirs, pin, manifest_pin, Path::new(out))?
        }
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
        ("delta" | "expand" | "check-delta", [base, base_pin, output @ ..]) => {
            let mode = match (op.as_str(), output) {
                ("delta", [path]) => Delta::Create(Path::new(path)),
                ("expand", [path]) => Delta::Expand(Path::new(path)),
                ("check-delta", []) => Delta::Check,
                _ => return Err("Invalid archive delta output arguments".into()),
            };
            incremental(&cfg, input, pin, Path::new(base), base_pin, mode)?
        }
        _ => return Err("Invalid archive operation or arguments".into()),
    };
    println!("{report}");
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{
        HybridSigningKey, execution, mesh,
        verify::{digest, vote_message},
    };
    use data_encoding::BASE64;
    use rand::{TryRng, rngs::SysRng};
    use std::path::PathBuf;

    struct Archives {
        cfg: Enrollment,
        dir: PathBuf,
        base: String,
        newer: String,
    }

    impl Drop for Archives {
        fn drop(&mut self) {
            for name in [
                "committee.json",
                "old",
                "new",
                "delta",
                "expanded",
                "damaged",
                "changed",
                "invalid",
            ] {
                let _ = fs::remove_file(self.dir.join(name));
            }
            let _ = fs::remove_dir(&self.dir);
        }
    }

    fn encode_record(raw: &Value) -> Result<Vec<u8>> {
        let body = serde_json::to_vec(raw)?;
        let mut record = (body.len() as u32).to_be_bytes().to_vec();
        record.extend_from_slice(&body);
        Ok(record)
    }

    impl Archives {
        fn create() -> Result<Self> {
            Self::create_with_format(SnapshotFormat::Json)
        }
        fn create_with_format(format: SnapshotFormat) -> Result<Self> {
            let pay = HybridSigningKey::generate()?;
            let voters = (0..4)
                .map(|_| HybridSigningKey::generate())
                .collect::<Result<Vec<_>>>()?;
            let mut keys = Vec::new();
            let mut transport_keys = Vec::new();
            for signer in &voters {
                keys.push(BASE64.encode(&signer.public_key()));
                let mut seed = zeroize::Zeroizing::new([0; 32]);
                SysRng.try_fill_bytes(seed.as_mut())?;
                transport_keys.push(mesh::transport_public_key(&seed)?);
            }
            let genesis = execution::genesis(&pay.address()?, &keys)?;
            let pin = digest(
                "GENESIS",
                &json!({"keys":keys,"block":{"height":0,"timestamp":0,
                    "prevHash":"0".repeat(64),"txs":[],"stateRoot":execution::state_root(&genesis)?}}),
            )?;
            let mut replica = Replica::from_genesis(&pin, genesis.clone())?;
            let mut history = Vec::new();
            let mut snapshots = vec![];
            for height in 1..=3 {
                let tx = pay.sign_transfer(
                    genesis["network"].as_str().unwrap(),
                    height,
                    &voters[0].address()?,
                    7,
                    "Incremental snapshot",
                )?;
                let mut block = replica.propose(&replica.progress()?, &[tx], None, height)?;
                let mut votes = vec![];
                for id in 1..=3 {
                    let msg = vote_message(id, block["hash"].as_str().unwrap());
                    let signature = voters[id as usize - 1].sign_envelope(&msg)?;
                    votes.push(json!({"id":id,"signature":BASE64.encode(&signature)}));
                }
                block["votes"] = Value::Array(votes);
                let wire = encode_block(&block, format)?;
                history.extend_from_slice(&(wire.len() as u32).to_be_bytes());
                history.extend_from_slice(&wire);
                let mut snapshot = header(&replica.commit(block)?, format);
                snapshot.extend_from_slice(&history);
                snapshots.push(snapshot);
            }
            let mut nonce = [0; 16];
            SysRng.try_fill_bytes(&mut nonce)?;
            let dir = std::env::temp_dir().join(format!("oth-delta-{}", HEXLOWER.encode(&nonce)));
            fs::create_dir(&dir)?;
            let result = Self {
                dir,
                cfg: Enrollment {
                    genesis,
                    pin,
                    first_port: 22000,
                    transport_keys,
                    hosts: vec![],
                    successors: vec![],
                    operator_checkins: false,
                    retained: vec![],
                },
                base: sha(&snapshots[0]),
                newer: sha(&snapshots[2]),
            };
            save(
                &result.dir.join("committee.json"),
                &serde_json::to_vec(&result.cfg)?,
            )?;
            save(&result.dir.join("old"), &snapshots[0])?;
            save(&result.dir.join("new"), &snapshots[2])?;
            Ok(result)
        }

        fn run(&self, cmd: &str, input: &str, output: Option<&str>) -> Result<()> {
            let path = |s: &str| self.dir.join(s).display().to_string();
            let mut argv = vec![
                cmd.to_owned(),
                self.dir.display().to_string(),
                self.cfg.commitment()?,
                path(input),
                self.newer.clone(),
                path("old"),
                self.base.clone(),
            ];
            if let Some(out) = output {
                argv.push(path(out));
            }
            command(&argv)
        }
    }

    #[test]
    fn convert_then_recover_public_parts_without_trusting_the_operator() -> Result<()> {
        for fmt in [
            SnapshotFormat::Json,
            SnapshotFormat::Packed,
            SnapshotFormat::Compact,
        ] {
            let a = Archives::create_with_format(fmt)?;
            let source = a.dir.join("new");
            let out = a.dir.join("migrated");
            let recovered = a.dir.join("recovered");
            assert!(migrate(&a.cfg, &source, &a.base, &out).is_err());
            assert!(!out.exists());
            let result = migrate(&a.cfg, &source, &a.newer, &out)?;
            let pin = result["digest"].as_str().unwrap();
            assert!(migrate(&a.cfg, &source, &a.newer, &out).is_err());
            assert_eq!(sha(&fs::read(&source)?), a.newer);
            assert!(fs::read(&out)?.starts_with(COMPACT_MAGIC));
            if fmt == SnapshotFormat::Compact {
                assert_eq!(pin, a.newer);
            }
            let primary = a.dir.join("primary");
            let backup = a.dir.join("backup");
            let parts = transfer(&a.cfg, pin, Source::Single(locked(&out)?), &primary)?;
            let root = parts["manifestSha3"].as_str().unwrap();
            fs::create_dir(&backup)?;
            fs::copy(primary.join(part_name(0)), backup.join(part_name(0)))?;
            fs::write(primary.join(part_name(0)), b"corrupt")?;
            let dirs: [&Path; 2] = [&primary, &backup];
            assert!(recover(&a.cfg, &dirs, pin, &"0".repeat(64), &recovered).is_err());
            assert!(recover(&a.cfg, &[&primary, &a.dir], pin, root, &recovered).is_err());
            assert!(!recovered.exists());
            let ok = recover(&a.cfg, &dirs, pin, root, &recovered)?;
            assert_eq!(ok["partsBySource"], json!([0, 1]));
            assert_eq!(fs::read(&out)?, fs::read(&recovered)?);
            assert!(recover(&a.cfg, &dirs, pin, root, &recovered).is_err());
        }
        Ok(())
    }
    #[test]
    fn packed_snapshot_delta_restores_exact_binary_certificate_frames() -> Result<()> {
        let a = Archives::create_with_format(SnapshotFormat::Packed)?;
        a.run("delta", "new", Some("delta"))?;
        a.run("check-delta", "delta", None)?;
        a.run("expand", "delta", Some("expanded"))?;
        assert_eq!(
            fs::read(a.dir.join("new"))?,
            fs::read(a.dir.join("expanded"))?
        );
        Ok(())
    }

    #[test]
    fn compact_snapshots_expand_exactly_and_reject_format_substitution() -> Result<()> {
        let a = Archives::create_with_format(SnapshotFormat::Compact)?;
        let mut new = fs::read(a.dir.join("new"))?;
        assert!(new.starts_with(COMPACT_MAGIC));
        a.run("delta", "new", Some("delta"))?;
        a.run("check-delta", "delta", None)?;
        a.run("expand", "delta", Some("expanded"))?;
        assert_eq!(fs::read(a.dir.join("expanded"))?, new);
        new[..MAGIC.len()].copy_from_slice(PACKED_MAGIC);
        let changed = sha(&new);
        assert!(verify(&mut new.as_slice(), &a.cfg, &changed, None, |_| {}).is_err());
        Ok(())
    }

    #[test]
    fn incremental_public_archive_round_trip_replays_and_never_overwrites() -> Result<()> {
        let a = Archives::create()?;
        let old = fs::read(a.dir.join("old"))?;
        let new = fs::read(a.dir.join("new"))?;
        a.run("delta", "new", Some("delta"))?;
        a.run("check-delta", "delta", None)?;
        let record = fs::read(a.dir.join("delta"))?;
        assert!(record.len() < new.len());
        assert_eq!(
            &record[DELTA_MAGIC.len() + 128 + HEADER_LEN..],
            &new[old.len()..]
        );
        assert!(a.run("delta", "new", Some("delta")).is_err());
        assert!(a.run("expand", "delta", Some("old")).is_err());
        assert!(a.run("expand", "delta", Some("new")).is_err());
        a.run("expand", "delta", Some("expanded"))?;
        assert_eq!(fs::read(a.dir.join("expanded"))?, new);
        assert_eq!(fs::read(a.dir.join("old"))?, old);
        assert_eq!(fs::read(a.dir.join("new"))?, new);
        assert_eq!(fs::read(a.dir.join("delta"))?, record);
        Ok(())
    }

    #[test]
    fn invalid_pins_bad_delta_headers_and_tails_fail_before_output() -> Result<()> {
        let mut a = Archives::create()?;
        a.run("delta", "new", Some("delta"))?;
        let record = fs::read(a.dir.join("delta"))?;
        for i in [
            0,
            DELTA_MAGIC.len(),
            DELTA_MAGIC.len() + 64,
            DELTA_MAGIC.len() + 128,
            record.len() - 2,
        ] {
            let mut bad = record.clone();
            bad[i] ^= 1;
            fs::write(a.dir.join("damaged"), bad)?;
            assert!(a.run("expand", "damaged", Some("invalid")).is_err());
            assert!(!a.dir.join("invalid").exists());
        }
        fs::write(a.dir.join("damaged"), &record[..record.len() - 1])?;
        assert!(a.run("check-delta", "damaged", None).is_err());
        let mut extended = record;
        extended.push(0);
        fs::write(a.dir.join("damaged"), extended)?;
        assert!(a.run("expand", "damaged", Some("invalid")).is_err());
        assert!(a.run("check-delta", "delta", Some("invalid")).is_err());
        assert!(a.run("expand", "delta", None).is_err());
        assert!(a.run("delta", "new", None).is_err());
        std::mem::swap(&mut a.newer, &mut a.base);
        assert!(a.run("check-delta", "delta", None).is_err());
        assert!(a.run("delta", "new", Some("invalid")).is_err());
        assert!(!a.dir.join("invalid").exists());
        Ok(())
    }

    #[test]
    fn same_tip_but_different_valid_certificate_must_not_be_deduplicated() -> Result<()> {
        let mut a = Archives::create()?;
        let mut old = fs::read(a.dir.join("old"))?;
        let mut block: Value = serde_json::from_slice(&frame(&mut &old[HEADER_LEN..])?)?;
        block["votes"].as_array_mut().unwrap().swap(0, 1);
        old.truncate(HEADER_LEN);
        old.extend_from_slice(&encode_record(&block)?);
        let changed = sha(&old);
        assert_ne!(changed, a.base);
        verify(&mut &old[..], &a.cfg, &changed, None, |_| {})?;
        fs::write(a.dir.join("old"), &old)?;
        a.base = changed;
        assert!(a.run("delta", "new", Some("invalid")).is_err());
        assert!(!a.dir.join("invalid").exists());
        Ok(())
    }

    #[test]
    fn fresh_matching_digests_never_bypass_either_hybrid_component_in_delta() -> Result<()> {
        let mut a = Archives::create()?;
        let old_len = fs::metadata(a.dir.join("old"))?.len() as usize;
        let new = fs::read(a.dir.join("new"))?;
        let mut rest = &new[old_len..];
        let raw = frame(&mut rest)?;
        for sign in ["txs", "votes"] {
            for offset in [1, 38973] {
                let mut block: Value = serde_json::from_slice(&raw)?;
                let field = &mut block[sign][0]["signature"];
                let mut signature = BASE64.decode(field.as_str().unwrap().as_bytes())?;
                signature[offset] ^= 1;
                *field = json!(BASE64.encode(&signature));
                let mut bad = new[..old_len].to_vec();
                bad.extend_from_slice(&encode_record(&block)?);
                bad.extend_from_slice(rest);
                a.newer = sha(&bad);
                let delta = [
                    DELTA_MAGIC,
                    a.base.as_bytes(),
                    a.newer.as_bytes(),
                    &bad[..HEADER_LEN],
                    &bad[old_len..],
                ]
                .concat();
                fs::write(a.dir.join("damaged"), delta)?;
                assert!(a.run("expand", "damaged", Some("invalid")).is_err());
                fs::write(a.dir.join("changed"), bad)?;
                assert!(a.run("delta", "changed", Some("invalid")).is_err());
                assert!(!a.dir.join("invalid").exists());
            }
        }
        Ok(())
    }
}
