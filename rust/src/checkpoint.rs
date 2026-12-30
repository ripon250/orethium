//! Portable public snapshot. No operator keys or vote reservations are exported.
//! Bootstrap verifies the complete chain before appending to the existing journal.
use crate::{
    Result,
    archive::{
        HEADER_LEN, MAX_BLOCK, MAX_BLOCKS, SnapshotFormat, encode_block, frame, header, verify,
    },
    journal::{Journal, frames as codec},
    valid_hash,
    validator::Progress,
    vault::Enrollment,
};
use data_encoding::HEXLOWER;
use serde_json::Value;
use sha3::{Digest, Sha3_256};
use std::{
    fs::{File, OpenOptions},
    io::{BufReader, BufWriter, Seek, SeekFrom, Write},
    path::Path,
};

pub fn export(journal: &mut Journal, path: &Path, format: SnapshotFormat) -> Result<Value> {
    let h = journal.progress()?;
    if h.height > MAX_BLOCKS {
        return Err("Devnet snapshot count exceeded".into());
    }
    let mut out = BufWriter::new(OpenOptions::new().create_new(true).write(true).open(path)?);
    let mut sum = Sha3_256::new();
    let mut write = |raw: &[u8]| -> Result<()> {
        sum.update(raw);
        out.write_all(raw)?;
        Ok(())
    };
    write(&header(&h, format))?;
    for height in 1..=h.height {
        let bytes = encode_block(&journal.block(height)?, format)?;
        write(&(bytes.len() as u32).to_be_bytes())?;
        write(&bytes)?;
    }
    out.flush()?;
    out.get_ref().sync_all()?;
    Ok(serde_json::json!({"head":h,"digest":HEXLOWER.encode(&sum.finalize())}))
}
pub fn import(journal: &mut Journal, cfg: &Enrollment, path: &Path, pin: &str) -> Result<Progress> {
    if !valid_hash(pin) {
        return Err("Snapshot digest pin required".into());
    }
    let source = File::open(path)?;
    source.try_lock_shared().map_err(|_| "Snapshot in use")?;
    let mut file = BufReader::new(source);
    let local = journal.progress()?;
    let mut frames = Vec::new();
    verify(&mut file, cfg, pin, Some(&local), |raw| {
        frames.push(Sha3_256::digest(raw));
    })?;
    // Retrying a failed disk append always starts from the last durable certificate.
    // Each row is matched to the authenticated first pass before applying it.
    file.seek(SeekFrom::Start(HEADER_LEN as u64))?;
    for (i, hash) in frames.into_iter().enumerate() {
        let raw = frame(&mut file)?;
        if Sha3_256::digest(&raw) != hash {
            return Err("Snapshot changed on disk".into());
        }
        if i as u64 >= local.height {
            journal.commit(serde_json::from_slice(&codec::unpack(&raw, MAX_BLOCK)?)?)?;
        }
    }
    journal.progress()
}
