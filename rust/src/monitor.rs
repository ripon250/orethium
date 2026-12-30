//! Replay each local RPC source independently. A matching set of observations
//! measures availability only. It cannot authorize a vote or prove ownership.
use crate::{
    Client, Result,
    validator::{Progress, Replica},
    vault::Enrollment,
};
use serde_json::json;
use std::{
    io::{self, Write},
    thread,
    time::Duration,
};

#[path = "payqueue.rs"]
pub(crate) mod payqueue;

struct Source {
    port: u16,
    replay: Replica,
}

fn seats(cfg: &Enrollment) -> Result<Vec<Source>> {
    let n = cfg.transport_keys.len();
    if !matches!(n, 4 | 7) {
        return Err("Unsupported committee".into());
    }
    (1..=n as u8)
        .map(|id| {
            Ok(Source {
                port: cfg.api(id),
                replay: Replica::from_genesis(&cfg.pin, cfg.genesis.clone())?,
            })
        })
        .collect()
}

fn sample(source: &mut Source) -> Result<Progress> {
    let client = Client::with_timeout(source.port, Duration::from_secs(15));
    let head = source.replay.sync(&client)?;
    let state = source.replay.state();
    let issued = state["issued"].as_u64().ok_or("Missing issuance")?;
    let mined = state["economy"]["mined"]
        .as_u64()
        .ok_or("Missing mined supply")?;
    if state["supply"] != crate::SUPPLY
        || issued > crate::SUPPLY
        || issued.checked_sub(crate::PREMINE) != Some(mined)
        || crate::execution::state_root(state)? != head.state_root
    {
        return Err("Inconsistent accounting in replay".into());
    }
    Ok(head)
}

fn collect(sources: &mut [Source]) -> Result<Vec<Option<Progress>>> {
    thread::scope(|scope| {
        let mut tasks = Vec::with_capacity(sources.len());
        for source in sources {
            tasks.push(
                thread::Builder::new()
                    .name("seat-replay".into())
                    .spawn_scoped(scope, move || sample(source).ok())?,
            );
        }
        tasks
            .into_iter()
            .map(|task| task.join().map_err(|_| "Seat replay worker failed".into()))
            .collect()
    })
}

fn same(a: &Progress, b: &Progress) -> bool {
    a.genesis == b.genesis
        && a.network == b.network
        && a.height == b.height
        && a.tip == b.tip
        && a.state_root == b.state_root
        && a.transactions == b.transactions
        && a.votes == b.votes
        && a.leader_order == b.leader_order
}

/// Do not select a stale majority if a newer verified tip is already known.
/// A concurrent tip change can make a sample inconclusive. Rerun at a quiet tip.
fn select(
    rows: &[Option<Progress>],
    previous: Option<&Progress>,
) -> Result<(Progress, Vec<usize>)> {
    if !matches!(rows.len(), 4 | 7) {
        return Err("Unsupported committee".into());
    }
    let head = rows
        .iter()
        .flatten()
        .max_by_key(|h| h.height)
        .ok_or("No verified sources")?;
    if previous.is_some_and(|old| {
        head.height < old.height
            || (head.height == old.height && !same(head, old))
            || head.network != old.network
            || head.genesis != old.genesis
            || head.transactions < old.transactions
    }) {
        return Err("Network or confirmed history moved backwards".into());
    }
    let mut matching = Vec::new();
    for (index, row) in rows.iter().enumerate() {
        let Some(row) = row else { continue };
        if row.network != head.network
            || row.genesis != head.genesis
            || rows[..index]
                .iter()
                .flatten()
                .any(|h| h.height == row.height && !same(h, row))
        {
            return Err("Incompatible certified observations".into());
        }
        if same(row, head) {
            matching.push(index)
        }
    }
    if matching.len() <= rows.len() * 2 / 3 {
        return Err("Latest certified tip has insufficient matching observations".into());
    }
    Ok((head.clone(), matching))
}

/// Trigger only authenticated peer catch-up, never ingest a block or adopt a
/// state supplied by the orchestration channel. Validate the resulting views
/// independently before reporting the committee ready.
pub(crate) fn reconcile(
    cfg: &Enrollment,
    heights: &[u64],
    deadline: std::time::Instant,
) -> Result<()> {
    let target = *heights.iter().max().ok_or("Empty local roster")?;
    for (index, &initial) in heights.iter().enumerate() {
        let mut current = initial;
        let port = cfg.api((index + 1) as u8);
        while current < target {
            let left = deadline
                .checked_duration_since(std::time::Instant::now())
                .ok_or("Seat synchronization timed out")?;
            let client = Client::with_timeout(port, left.min(Duration::from_secs(30)));
            let mut response = client
                .agent
                .post(format!("http://127.0.0.1:{port}/rpc"))
                .header("Content-Type", "application/json")
                .send(serde_json::to_vec(
                    &json!({"jsonrpc":"2.0","method":"oth_sync","id":1,"params":[]}),
                )?)?;
            let raw = response
                .body_mut()
                .with_config()
                .limit(65536)
                .read_to_vec()?;
            let reply: serde_json::Value = serde_json::from_slice(&raw)?;
            let head = &reply["result"]["head"];
            let height = head["height"].as_u64().ok_or("Invalid catch-up height")?;
            if response.status() != 200
                || reply["jsonrpc"] != "2.0"
                || reply["id"] != 1
                || reply.get("error").is_some()
                || head["genesis"] != cfg.pin
                || height <= current
            {
                return Err("Seat could not recover through its authenticated peers".into());
            }
            current = height;
        }
    }
    let mut members = seats(cfg)?;
    let rows = collect(&mut members)?;
    let (head, matching) = select(&rows, None)?;
    if head.height < target || matching.len() != members.len() {
        return Err("Local histories diverged during startup".into());
    }
    Ok(())
}

pub(crate) fn source(cfg: &Enrollment) -> Result<(u16, Replica)> {
    let mut members = seats(cfg)?;
    let rows = collect(&mut members)?;
    let (_, matching) = select(&rows, None)?;
    let selected = members.swap_remove(matching[0]);
    Ok((selected.port, selected.replay))
}

pub(crate) fn run(cfg: &Enrollment, count: u64, delay: Duration) -> Result<()> {
    walk(cfg, count, delay, |row| {
        let mut out = io::stdout().lock();
        writeln!(out, "{row}")?;
        out.flush()?;
        Ok(())
    })
}

pub(crate) fn walk(
    cfg: &Enrollment,
    count: u64,
    delay: Duration,
    mut emit: impl FnMut(&serde_json::Value) -> Result<()>,
) -> Result<()> {
    let mut members = seats(cfg)?;
    let mut prior = None;
    for index in 1..=count {
        if index > 1 {
            thread::sleep(delay);
        }
        let rows = collect(&mut members)?;
        let (head, matching) = select(&rows, prior.as_ref())?;
        let missing: Vec<_> = rows
            .iter()
            .enumerate()
            .filter_map(|(i, h)| h.is_none().then_some(i + 1))
            .collect();
        let behind: Vec<_> = rows
            .iter()
            .enumerate()
            .filter_map(|(i, h)| {
                h.as_ref()
                    .is_some_and(|r| r.height < head.height)
                    .then_some(i + 1)
            })
            .collect();
        let issued = members[matching[0]].replay.state()["issued"]
            .as_u64()
            .ok_or("Invalid supply")?;
        let result = json!({"format":"OTH-MONITOR-32","sample":index,"seats":members.len(),
            "quorum":members.len()*2/3+1,"head":head,"suite":4,"issuedMicroOth":issued.to_string(),
            "matching":matching.iter().map(|i|i+1).collect::<Vec<_>>(),
            "unverified":missing,"behind":behind,"allSynced":matching.len()==members.len(),
            "independenceVerified":false,"publicLaunch":false});
        emit(&result)?;
        prior = Some(head);
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    fn row(h: u64) -> Progress {
        Progress {
            genesis: "test".into(),
            network: "network".into(),
            tip: h.to_string(),
            state_root: "root".into(),
            height: h,
            transactions: h,
            votes: h * 3,
            leader_order: vec![1, 2, 3, 4],
        }
    }
    #[test]
    fn missing_founder_and_lagging_sources_are_not_counted() -> Result<()> {
        for (n, q) in [(4, 3), (7, 5)] {
            let mut v = vec![Some(row(5)); n];
            v[0] = None;
            if n == 7 {
                v[6] = Some(row(4))
            }
            assert_eq!(select(&v, None)?.1, (1..=q).collect::<Vec<_>>());
            v[1] = None;
            assert!(select(&v, None).is_err());
        }
        Ok(())
    }
    #[test]
    fn rejects_stale_majority_conflict_and_regression() {
        let mut v = vec![Some(row(5)); 4];
        assert!(select(&v, Some(&row(6))).is_err());
        v[3] = Some(row(6));
        assert!(select(&v, None).is_err());
        let mut other = row(5);
        other.state_root = "different".into();
        v[3] = Some(other);
        assert!(select(&v, None).is_err());
        assert!(select(&[None, None, None, None], None).is_err());
    }
}

// Read one signed batch at a time. The typed wire objects reject duplicate
// fields, including those inside the transfer, before a submission is made.
#[derive(serde::Deserialize, serde::Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Payment {
    chain_id: String,
    from: String,
    nonce: u64,
    public_key: String,
    signature: String,
    id: String,
    action: Transfer,
}

#[derive(serde::Deserialize, serde::Serialize)]
#[serde(deny_unknown_fields)]
struct Transfer {
    #[serde(rename = "type")]
    kind: String,
    network: String,
    to: String,
    amount: u64,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "present_memo"
    )]
    memo: Option<String>,
}

fn present_memo<'de, D: serde::Deserializer<'de>>(
    de: D,
) -> std::result::Result<Option<String>, D::Error> {
    <String as serde::Deserialize>::deserialize(de).map(Some)
}

fn batch(line: &[u8], network: &str) -> Result<Vec<serde_json::Value>> {
    let rows: Vec<Payment> = serde_json::from_slice(line)
        .map_err(|_| "Expected an array of signed transfers with no extra fields")?;
    validated(rows, network, payqueue::Mode::Fixed)
}

fn validated(
    rows: Vec<Payment>,
    network: &str,
    mode: payqueue::Mode,
) -> Result<Vec<serde_json::Value>> {
    if rows.is_empty() || rows.len() > mode.limit() {
        return Err("Invalid signed payment count".into());
    }
    let mut ids = std::collections::BTreeSet::new();
    for row in &rows {
        if row.action.network != network
            || row.action.kind != "transfer"
            || row.id.len() != 64
            || !row
                .id
                .bytes()
                .all(|b| b.is_ascii_hexdigit() && !b.is_ascii_lowercase())
            || !ids.insert(&row.id)
        {
            return Err("Wrong network, action or transaction identifier".into());
        }
    }
    let txs = rows
        .into_iter()
        .map(serde_json::to_value)
        .collect::<std::result::Result<Vec<_>, _>>()?;
    crate::journal::require_transfers04(&txs)?;
    if crate::verify::transactions_len(&txs)? > payqueue::MAX_BATCH {
        return Err("Payment group exceeds the wire limit".into());
    }
    Ok(txs)
}

pub(crate) fn stream(cfg: &Enrollment) -> Result<()> {
    use std::io::{BufRead, Read};
    let mut members = seats(cfg)?;
    let network = cfg.genesis["network"].as_str().ok_or("No network")?;
    let mut previous = None;
    let mut input = io::stdin().lock();
    let mut line = Vec::new();
    let mut index = 0_u64;
    loop {
        line.clear();
        const MAX: u64 = 3 * 1024 * 1024;
        let len = (&mut input).take(MAX + 2).read_until(b'\n', &mut line)?;
        if len == 0 {
            return if index > 0 {
                Ok(())
            } else {
                Err("Empty payment stream".into())
            };
        }
        if line.pop() != Some(b'\n') || line.len() as u64 > MAX {
            return Err("Incomplete or oversized payment line".into());
        }
        let txs = batch(&line, network)?;
        index = index.checked_add(1).ok_or("Stream index overflow")?;
        previous = Some(submit(&mut members, previous.as_ref(), index, txs)?);
    }
}

fn submit(
    members: &mut [Source],
    previous: Option<&Progress>,
    index: u64,
    txs: Vec<serde_json::Value>,
) -> Result<Progress> {
    let ids: Vec<String> = txs
        .iter()
        .map(|t| t["id"].as_str().unwrap_or_default().to_owned())
        .collect();
    let (head, matching) = select(&collect(members)?, previous)?;
    // Prefer the leader when available. All local seats can relay.
    let chosen = matching
        .iter()
        .copied()
        .find(|id| Some(&((*id + 1) as u8)) == head.leader_order.first())
        .unwrap_or(matching[0]);
    let seat = &mut members[chosen];
    eprintln!(
        "Batch {index}. Reconcile these IDs before retrying: {}",
        ids.join(",")
    );
    // submit_verified checks both signatures, simulates the ordered batch
    // and validates the complete returned certificate against this replica.
    let committed = crate::node::submit_verified(&mut seat.replay, seat.port, txs)?;
    let (confirmed, agree) = select(&collect(members)?, Some(&committed))?;
    if !same(&confirmed, &committed) {
        return Err("Head changed after submission. Reconcile the listed IDs".into());
    }
    let row = json!({"format":"OTH-RECEIPT-33","batch":index,"ids":ids,"confirmed":confirmed,
            "matching":agree.iter().map(|id|id+1).collect::<Vec<_>>(),"suite":4,"publicLaunch":false});
    let mut out = io::stdout().lock();
    writeln!(out, "{row}")?;
    out.flush()?;
    Ok(confirmed)
}

#[cfg(test)]
mod stream_tests {
    use super::*;
    #[test]
    fn duplicate_fields_and_ambiguous_memos_are_refused() {
        let plain = r#"{"type":"transfer","network":"A","to":"B","amount":1}"#;
        let valid: Transfer = serde_json::from_str(plain).unwrap();
        assert_eq!(valid.memo, None);
        for extra in [
            r#","memo":null"#,
            r#","amount":2"#,
            r#","network":"C""#,
            r#","memo":"1","memo":"2""#,
            r#","extra":false"#,
        ] {
            let raw = format!("{}{extra}}}", &plain[..plain.len() - 1]);
            assert!(serde_json::from_str::<Transfer>(&raw).is_err());
        }
        assert!(batch(b"[]", "A").is_err());
        assert!(batch(b"{}", "A").is_err());
    }
}
