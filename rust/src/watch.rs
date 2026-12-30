//! Read-only, bounded observation logs for local operators. Preserve the SHA-256
//! printed at completion on a separate trusted system. It authenticates the file
//! only relative to that pin and is never a launch attestation.
use crate::{Result, vault::Enrollment};
use data_encoding::HEXLOWER;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{
    fs::{File, OpenOptions},
    io::{BufRead, BufReader, Read, Write},
    path::Path,
    time::{Duration, Instant},
};

const LIMIT: usize = 8192;

fn put(file: &mut File, digest: &mut Sha256, value: &Value) -> Result<()> {
    let mut bytes = serde_json::to_vec(value)?;
    bytes.push(b'\n');
    if bytes.len() > LIMIT {
        return Err("Observation record too large".into());
    }
    file.write_all(&bytes)?;
    digest.update(&bytes);
    Ok(())
}

pub(crate) fn record(cfg: &Enrollment, count: u64, ms: u64, path: &Path) -> Result<()> {
    let mut file = OpenOptions::new().create_new(true).write(true).open(path)?;
    let mut hash = Sha256::new();
    put(
        &mut file,
        &mut hash,
        &json!({"format":"OTH-OBSERVATIONS-33","genesis":cfg.pin,"network":cfg.genesis["network"],
        "seats":cfg.transport_keys.len(),"samples":count,"intervalMs":ms,"suite":4,"publicLaunch":false}),
    )?;
    let start = Instant::now();
    crate::monitor::walk(cfg, count, Duration::from_millis(ms), |row| {
        put(
            &mut file,
            &mut hash,
            &json!({"elapsedMs":u64::try_from(start.elapsed().as_millis())?,"status":row}),
        )
    })?;
    file.sync_all()?;
    drop(file);
    let anchor = HEXLOWER.encode(&hash.finalize());
    println!("{}", inspect(cfg, path, &anchor)?);
    Ok(())
}

fn next(input: &mut impl BufRead, digest: &mut Sha256) -> Result<Value> {
    let mut bytes = Vec::new();
    input
        .take((LIMIT + 1) as u64)
        .read_until(b'\n', &mut bytes)?;
    if bytes.len() > LIMIT || bytes.last() != Some(&b'\n') {
        return Err("Missing, incomplete or oversized observation".into());
    }
    digest.update(&bytes);
    bytes.pop();
    let row: Value = serde_json::from_slice(&bytes)?;
    if serde_json::to_vec(&row)? != bytes {
        return Err("Unexpected observation encoding".into());
    }
    Ok(row)
}
fn integer(row: &Value, key: &str) -> Result<u64> {
    row[key]
        .as_u64()
        .ok_or_else(|| "Missing observation counter".into())
}

fn partition(status: &Value, seats: usize) -> Result<usize> {
    let mut seen = vec![false; seats];
    let mut synced = 0;
    for name in ["matching", "behind", "unverified"] {
        let ids = status[name].as_array().ok_or("Expected seat IDs")?;
        let mut last = 0;
        for id in ids {
            let n = usize::try_from(id.as_u64().ok_or("Invalid seat number")?)?;
            if n <= last || n > seats || seen[n - 1] {
                return Err("Duplicate or invalid seat".into());
            }
            seen[n - 1] = true;
            last = n;
        }
        if name == "matching" {
            synced = ids.len()
        }
    }
    let threshold = seats * 2 / 3 + 1;
    if !seen.iter().all(|s| *s)
        || synced < threshold
        || status["quorum"] != threshold
        || status["allSynced"] != (synced == seats)
    {
        return Err("Invalid quorum record".into());
    }
    Ok(synced)
}

pub(crate) fn inspect(cfg: &Enrollment, path: &Path, anchor: &str) -> Result<Value> {
    if !crate::valid_hash(anchor) || !path.symlink_metadata()?.is_file() {
        return Err("Expected a regular log and an independently retained SHA-256".into());
    }
    let mut input = BufReader::new(File::open(path)?);
    let mut digest = Sha256::new();
    let header = next(&mut input, &mut digest)?;
    let seats = cfg.transport_keys.len();
    let count = integer(&header, "samples")?;
    let delay = integer(&header, "intervalMs")?;
    if header["format"] != "OTH-OBSERVATIONS-33"
        || header["suite"] != 4
        || header["publicLaunch"] != false
        || header["genesis"] != cfg.pin
        || header["network"] != cfg.genesis["network"]
        || header["seats"] != seats
        || !matches!(seats, 4 | 7)
        || !(1..=604_800).contains(&count)
        || !(250..=3_600_000).contains(&delay)
        || (count - 1) * delay > 604_800_000
    {
        return Err("Invalid observation plan".into());
    }
    let mut elapsed = 0;
    let mut full = 0;
    let mut prior: Option<Value> = None;
    for i in 1..=count {
        let row = next(&mut input, &mut digest)?;
        let status = &row["status"];
        let now = integer(&row, "elapsedMs")?;
        let head = &status["head"];
        let height = integer(head, "height")?;
        let transactions = integer(head, "transactions")?;
        if status["format"] != "OTH-MONITOR-32"
            || status["sample"] != i
            || status["seats"] != seats
            || status["suite"] != 4
            || status["publicLaunch"] != false
            || status["independenceVerified"] != false
            || head["genesis"] != cfg.pin
            || head["network"] != cfg.genesis["network"]
            || !["stateRoot", "tip"]
                .iter()
                .all(|k| head[*k].as_str().is_some_and(crate::valid_hash))
            || (i > 1 && now.checked_sub(elapsed).is_none_or(|d| d < delay))
        {
            return Err("Invalid or reordered observation".into());
        }
        if let Some(ref previous) = prior {
            let h = integer(previous, "height")?;
            if height < h
                || transactions < integer(previous, "transactions")?
                || (height == h && previous != head)
            {
                return Err("Inconsistent observation history".into());
            }
        }
        elapsed = now;
        full += u64::from(partition(status, seats)? == seats);
        prior = Some(head.clone());
    }
    if !input.fill_buf()?.is_empty() || HEXLOWER.encode(&digest.finalize()) != anchor {
        return Err("Unexpected trailing bytes or mismatched log pin".into());
    }
    Ok(
        json!({"format":"OTH-OBSERVATIONS-33","genesis":cfg.pin,"anchor":anchor,"seats":seats,
        "samples":count,"allSeatsSyncedSamples":full,"elapsedMs":elapsed,"lastHead":prior,
        "suite":4,"independenceVerified":false,"publicLaunch":false}),
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn observation_reader_bounds_and_framing() {
        for row in ["{}", "{ \"a\":1}\n", "{\"a\":1,\"a\":1}\n", "\n"] {
            assert!(next(&mut row.as_bytes(), &mut Sha256::new()).is_err());
        }
        let oversized = format!("\"{}\"\n", "a".repeat(LIMIT));
        assert!(next(&mut oversized.as_bytes(), &mut Sha256::new()).is_err());
        assert!(next(&mut b"{}\n".as_slice(), &mut Sha256::new()).is_ok());
    }
    #[test]
    fn require_unique_complete_seat_partition() {
        let good =
            json!({"matching":[1,3,4],"behind":[],"unverified":[2],"quorum":3,"allSynced":false});
        assert_eq!(partition(&good, 4).unwrap(), 3);
        for (key, bad) in [
            ("matching", json!([1, 2, 4])),
            ("matching", json!([0, 3, 4])),
            ("unverified", json!([])),
            ("matching", json!([1, 3])),
            ("behind", json!([5])),
            ("allSynced", json!(true)),
            ("quorum", json!(2)),
        ] {
            let mut v = good.clone();
            v[key] = bad;
            assert!(partition(&v, 4).is_err());
        }
    }
}
