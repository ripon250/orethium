//! Offline verifier for the OTH-TRIAL-28 operator driver. The externally
//! recorded SHA-256 anchor binds the complete ordered byte stream. These
//! measurements are advisory, never signatures or evidence of independence.
use crate::{Result, field, valid_hash};
use data_encoding::HEXLOWER;
use serde::Deserialize;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{fs, path::Path};

const MAX_ROUNDS: usize = 16_384;
const MAX_EXACT: u64 = 9_007_199_254_740_991;
fn pin(s: &str) -> bool {
    valid_hash(s) && s.bytes().any(|x| x != b'0')
}
fn hash(bytes: &[u8]) -> String {
    HEXLOWER.encode(&Sha256::digest(bytes))
}
fn positive(value: f64) -> bool {
    value.is_finite() && value > 0.0 && value <= MAX_EXACT as f64
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Plan {
    format: String,
    challenge: String,
    executable: String,
    runner: String,
    seconds: u64,
    seats: usize,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Round {
    previous: String,
    index: usize,
    elapsed_ms: u64,
    rows: (Handoff, Rotation, Stake, Load),
}
// The harness includes diagnostic fields beyond these required checks.
// Strongly typed fields reject duplicate keys, strings for numbers and nulls.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Handoff {
    retired_rejected: bool,
    independent_vaults: usize,
    restored: usize,
    invalid_bootstrap_unchanged: bool,
    public_launch: bool,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Rotation {
    signed_preflight: bool,
    application_reviewed: bool,
    seats: usize,
    quorum: usize,
    below_quorum: usize,
    physical_hosts: usize,
    wrong_parent_rejected: bool,
    altered_applications_rejected: usize,
    below_quorum_journals_unchanged: bool,
    all_recovered: bool,
}
#[derive(Deserialize)]
struct Stake {
    seats: usize,
    epoch: u64,
    claimed: bool,
    unstaked: bool,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Load {
    single_host: bool,
    seats: usize,
    suite: u8,
    public_launch: bool,
    quorum: usize,
    blocks: u64,
    transactions: u64,
    transactions_per_block: u64,
    signing: String,
    checked_every_active_tip: bool,
    checked_both_balances_and_nonce: bool,
    replayed_seats: usize,
    final_height: u64,
    window_seconds: u64,
    genesis: String,
    tip: String,
    state_root: String,
    elapsed_ms: f64,
    replay_ms: f64,
    observed_wall_tps: f64,
    recoveries: [Recovery; 2],
    journal_growth: Vec<Growth>,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Recovery {
    start: u64,
    end: u64,
    offline: Vec<usize>,
    recovered_ms: f64,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Growth {
    id: usize,
    before_bytes: u64,
    after_bytes: u64,
    delta: u64,
    bytes_per_transaction: f64,
}

impl Growth {
    fn valid(&self, id: usize) -> bool {
        self.id == id
            && self.before_bytes > 0
            && self.after_bytes <= MAX_EXACT
            && self.delta > 0
            && self.after_bytes.checked_sub(self.before_bytes) == Some(self.delta)
            && self.bytes_per_transaction == self.delta as f64 / 4096.0
    }
}
impl Recovery {
    fn matches(&self, first: u64, last: u64, missing: &[usize]) -> bool {
        self.start == first
            && self.end == last
            && self.offline == missing
            && positive(self.recovered_ms)
    }
}
impl Round {
    fn check(&self, n: usize) -> Result<()> {
        let q = n * 2 / 3 + 1;
        let (a, b, c, d) = &self.rows;
        if !a.retired_rejected
            || a.independent_vaults != 2 * n
            || a.restored != n
            || !a.invalid_bootstrap_unchanged
            || a.public_launch
            || !b.signed_preflight
            || !b.application_reviewed
            || b.seats != n
            || b.quorum != q
            || b.below_quorum != q - 1
            || b.physical_hosts != 1
            || !b.wrong_parent_rejected
            || b.altered_applications_rejected != 2
            || !b.below_quorum_journals_unchanged
            || !b.all_recovered
            || c.seats != n
            || c.epoch != 2
            || !c.claimed
            || !c.unstaked
        {
            return Err("Missing operator handoff, rotation, quorum or staking evidence".into());
        }
        if !d.single_host
            || d.seats != n
            || d.suite != 4
            || d.public_launch
            || d.quorum != q
            || d.blocks != 128
            || d.transactions != 4096
            || d.transactions_per_block != 32
            || d.signing != "parallel"
            || !d.checked_every_active_tip
            || !d.checked_both_balances_and_nonce
            || d.replayed_seats != n
            || d.final_height != 150
            || d.window_seconds != 0
            || ![&d.genesis, &d.tip, &d.state_root]
                .into_iter()
                .all(|h| pin(h))
            || !positive(d.elapsed_ms)
            || !positive(d.replay_ms)
            || !positive(d.observed_wall_tps)
            || d.elapsed_ms + d.replay_ms > self.elapsed_ms as f64
            || (409_600_000.0 / d.elapsed_ms).round() / 100.0 != d.observed_wall_tps
            || !d.recoveries[0].matches(24, 40, &[1])
            || !d.recoveries[1].matches(80, 112, if n == 4 { &[4] } else { &[6, 7] })
            || d.journal_growth.len() != n
            || !d
                .journal_growth
                .iter()
                .enumerate()
                .all(|(i, row)| row.valid(i + 1))
        {
            return Err("Invalid load, recovery schedule, replay or journal measurements".into());
        }
        Ok(())
    }
}
fn count(dir: &Path) -> Result<usize> {
    if !fs::symlink_metadata(dir)?.is_dir() {
        return Err("Expected a trial directory".into());
    }
    let mut files = 0usize;
    for entry in fs::read_dir(dir)? {
        if !entry?.file_type()?.is_file() || files > MAX_ROUNDS {
            return Err("Unexpected trial contents".into());
        }
        files += 1;
    }
    files
        .checked_sub(1)
        .ok_or_else(|| "Missing trial plan".into())
}
pub fn verify(args: &[String]) -> Result<Value> {
    let [action, path, anchor] = args else {
        return Err("Expected trial verify DIRECTORY EXTERNAL_ANCHOR".into());
    };
    if action != "verify" || !pin(anchor) {
        return Err("Expected verify and an external trial pin".into());
    }
    let dir = Path::new(path);
    let n = count(dir)?;
    let raw = field::read(&dir.join("plan.json"), 8192)?;
    let plan: Plan = serde_json::from_slice(&raw)?;
    if plan.format != "OTH-TRIAL-28"
        || !pin(&plan.challenge)
        || !pin(&plan.executable)
        || !pin(&plan.runner)
        || !matches!(plan.seats, 4 | 7)
        || !(1..=604800).contains(&plan.seconds)
    {
        return Err("Invalid operator plan".into());
    }
    let mut previous = hash(&raw);
    let mut elapsed = 0u64;
    let mut load = 0.0;
    for index in 1..=n {
        let bytes = field::read(&dir.join(format!("{index:05}.json")), 8192)?;
        let round: Round = serde_json::from_slice(&bytes)?;
        if round.previous != previous
            || round.index != index
            || elapsed >= plan.seconds * 1000
            || round.elapsed_ms == 0
        {
            return Err("Broken trial sequence or extra round".into());
        }
        round.check(plan.seats)?;
        elapsed = elapsed
            .checked_add(round.elapsed_ms)
            .filter(|t| *t <= MAX_EXACT)
            .ok_or("Invalid operator time")?;
        load += round.rows.3.elapsed_ms;
        previous = hash(&bytes);
    }
    if previous != *anchor || count(dir)? != n {
        return Err("Trial changed or anchor mismatch".into());
    }
    let transfers = n * 4096;
    let tps = (n != 0).then(|| (transfers as f64 * 100_000.0 / load).round() / 100.0);
    Ok(
        json!({"singleHost":true,"publicLaunch":false,"independenceVerified":false,"suite":4,
    "seats":plan.seats,"seconds":plan.seconds,"rounds":n,"transfers":transfers,"measuredMs":elapsed,
    "loadMs":load,"loadTps":tps,"anchor":previous,"complete":elapsed>=plan.seconds*1000,"interrupted":false}),
    )
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn rejects_inconsistent_bytes_and_outage_members() {
        let mut g = Growth {
            id: 1,
            before_bytes: 4,
            after_bytes: 4100,
            delta: 4096,
            bytes_per_transaction: 1.0,
        };
        assert!(g.valid(1));
        g.after_bytes = 1;
        assert!(!g.valid(1));
        let r = Recovery {
            start: 80,
            end: 112,
            offline: vec![6, 7],
            recovered_ms: 0.5,
        };
        assert!(r.matches(80, 112, &[6, 7]));
        assert!(!r.matches(80, 112, &[7]));
    }
    #[test]
    fn strict_plan_and_anchor() {
        assert!(!pin(&"0".repeat(64)));
        assert!(pin(&"b".repeat(64)));
        assert!(serde_json::from_str::<Plan>(r#"{"seats":4,"seats":7,"format":"OTH-TRIAL-28","executable":"x","runner":"x","challenge":"x","seconds":1}"#).is_err());
        assert!(verify(&["verify".into(), ".".into(), "".into()]).is_err());
    }
}
