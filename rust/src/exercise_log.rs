//! Inspect the exercise transcript without the vault password. A separately
//! retained row count and digest detect rollback of a previously seen prefix.
//! A local transcript is never a substitute for independent review or replay.
use super::*;
use crate::valid_hash;
use data_encoding::HEXLOWER;
use sha2::{Digest, Sha256};
use std::fs;

const MAX_LOG: u64 = 16 * 1024 * 1024;

fn decode(line: &str) -> Result<Value> {
    if line.len() > 8192 {
        return Err("Oversize exercise row".into());
    }
    let row: Value = serde_json::from_str(line)?;
    if serde_json::to_string(&row)? != line {
        return Err("Noncanonical exercise data".into());
    }
    Ok(row)
}

pub(in crate::cluster) fn command(args: &[String]) -> Result<()> {
    let [root, pin, log, prev @ ..] = args else {
        return Err("Missing exercise transcript".into());
    };
    let cfg = local(Path::new(root), pin)?;
    let path = Path::new(log);
    let metadata = path.symlink_metadata()?;
    if !metadata.is_file() || metadata.len() > MAX_LOG {
        return Err("Expected a bounded exercise log".into());
    }
    let mut rows = String::new();
    use std::io::Read;
    fs::File::open(path)?
        .take(MAX_LOG + 1)
        .read_to_string(&mut rows)?;
    let prior = match prev {
        [] => None,
        [count, digest] if valid_hash(digest) => Some((quantity(count, 25000)?, digest.as_str())),
        _ => return Err("Expected previous row count and digest together".into()),
    };
    emit(inspect(
        &rows,
        &cfg.pin,
        pin,
        cfg.transport_keys.len(),
        prior,
    )?)
}

fn inspect(
    log: &str,
    genesis: &str,
    pin: &str,
    seats: usize,
    prior: Option<(u64, &str)>,
) -> Result<Value> {
    if log.len() as u64 > MAX_LOG || !log.ends_with('\n') {
        return Err("Incomplete or oversize transcript, retry after a complete row".into());
    }
    let mut rows = log.lines();
    let first = rows.next().ok_or("Expected enrollment")?;
    let header = decode(first)?;
    let fmt = "OTH-EXERCISE-36";
    let plan = Plan::parse(&[
        seats.to_string(),
        "1024".into(),
        header["blocks"].to_string(),
        header["size"].to_string(),
        header["windowSeconds"].to_string(),
    ])?;
    if header
        != json!({"stage":"ready","format":fmt,"genesis":genesis,"commitment":pin,
        "suite":4,"seats":seats,"blocks":plan.blocks,"size":plan.size,"windowSeconds":plan.window.as_secs(),
        "publicLaunch":false,"singleHost":true,"independenceVerified":false})
    {
        return Err("Exercise enrollment or policy mismatch".into());
    }
    let mut digest = Sha256::new();
    let mut count = 0u64;
    let mut check = |line: &str| -> Result<()> {
        count += 1;
        digest.update(line.as_bytes());
        digest.update(b"\n");
        if let Some((n, expected)) = prior
            && n == count
            && HEXLOWER.encode(&digest.clone().finalize()) != expected
        {
            return Err("Transcript prefix differs from the stored observation".into());
        }
        Ok(())
    };
    check(first)?;
    let mut height = 0u64;
    let mut tip = genesis.to_string();
    let mut votes = 0u64;
    let mut checked = 0u64;
    let mut recovered = 0;
    let mut elapsed = 0u64;
    let mut active = seats;
    let mut complete = false;
    for line in rows {
        if complete {
            return Err("Unexpected data after completion".into());
        }
        check(line)?;
        let row = decode(line)?;
        match row["stage"].as_str() {
            Some("confirmed") if height < plan.blocks => {
                let down = plan.missing(height);
                let rejoined = height
                    .checked_sub(1)
                    .and_then(|i| plan.missing(i))
                    .filter(|_| down.is_none());
                active = seats - usize::from(down.is_some());
                votes += active as u64;
                height += 1;
                recovered += usize::from(rejoined.is_some());
                let next = row["tip"].as_str().ok_or("Expected block digest")?;
                if !valid_hash(next)
                    || next == tip
                    || row
                        != json!({"stage":"confirmed","height":height,"tip":next,
                 "payments":height*plan.size,"rejoined":rejoined.map(|id|id+1),"newVotes":active,
                 "offlineSeat":down.map(|id|id+1),"checked":active,"recoveries":recovered})
                {
                    return Err("Unexpected confirmation, active seats or vote totals".into());
                }
                tip = next.into();
            }
            Some("heartbeat") if height > 0 && height < plan.blocks => {
                let ms = row["elapsedMs"]
                    .as_u64()
                    .ok_or("Missing heartbeat timestamp")?;
                checked += 1;
                if ms.saturating_sub(elapsed) < 30000
                    || row
                        != json!({"stage":"heartbeat","height":height,"tip":tip,"active":active,"checks":checked,"elapsedMs":ms})
                {
                    return Err("Heartbeat does not match the active seats or timeline".into());
                }
                elapsed = ms;
            }
            Some("complete") if height == plan.blocks && recovered == 2 => {
                let head = &row["head"];
                let time = row["elapsedMs"].as_u64().ok_or("Missing final timestamp")?;
                if head["genesis"] != genesis
                    || head["tip"] != tip
                    || head["height"] != height
                    || head["transactions"] != height * plan.size
                    || head["votes"] != votes
                    || !head["stateRoot"].as_str().is_some_and(valid_hash)
                    || time < elapsed
                    || u128::from(time) < plan.window.as_millis()
                    || (plan.window.as_secs() >= 172800 && checked == 0)
                    || row
                        != json!({"stage":"complete","format":fmt,"head":head,"suite":4,"liveRejoins":2,
                    "replayedSeats":seats,"payments":height*plan.size,"recoveries":2,"waitChecks":checked,
                    "elapsedMs":time,"publicLaunch":false,"singleHost":true,"independenceVerified":false})
                {
                    return Err("Incomplete final recovery or replay record".into());
                }
                elapsed = time;
                complete = true;
            }
            _ => return Err("Invalid exercise event order".into()),
        }
    }
    if prior.is_some_and(|(n, _)| n > count || n == 0) {
        return Err("Transcript shorter than the prior observation".into());
    }
    Ok(
        json!({"rows":count,"sha256":HEXLOWER.encode(&digest.finalize()),"seats":seats,"height":height,
        "payments":height*plan.size,"tip":tip,"recoveries":recovered,"checks":checked,"elapsedMs":elapsed,
        "plannedSeconds":plan.window.as_secs(),"transcriptComplete":complete,"previousVerified":prior.is_some(),
        "independenceVerified":false,"publicLaunch":false,"suite":4}),
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn progress_checks_prior_anchor_and_each_heartbeat() -> Result<()> {
        let genesis = "a".repeat(64);
        let pin = "b".repeat(64);
        let tip = "c".repeat(64);
        let start = json!({"stage":"ready","format":"OTH-EXERCISE-36","genesis":genesis,"commitment":pin,
        "suite":4,"seats":7,"blocks":128,"size":32,"windowSeconds":172800,"publicLaunch":false,
        "singleHost":true,"independenceVerified":false});
        let block = json!({"stage":"confirmed","height":1,"tip":tip,"payments":32,"rejoined":null,"newVotes":7,
            "offlineSeat":null,"checked":7,"recoveries":0});
        let heartbeat = json!({"stage":"heartbeat","height":1,"tip":tip,"active":7,"checks":1,"elapsedMs":30100});
        let lines = format!("{start}\n{block}\n");
        let report = inspect(&lines, &genesis, &pin, 7, None)?;
        let prior = Some((2, report["sha256"].as_str().unwrap()));
        let current = format!("{lines}{heartbeat}\n");
        let view = |s: &str| inspect(s, &genesis, &pin, 7, prior);
        assert_eq!(view(&current.replace('\n', "\r\n"))?["checks"], 1);
        for bad in [
            format!("{start}\n"),
            current.trim().to_string(),
            current.replace("30100", "12"),
            current.replace(&tip, &"d".repeat(64)),
            current.replace("\"active\":7", "\"active\":6"),
            current.replace("\"suite\":4", "\"suite\":3"),
            format!("{current}{heartbeat}\n"),
        ] {
            assert!(view(&bad).is_err());
        }
        Ok(())
    }
}
