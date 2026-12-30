//! Native HTTP adapters. Cross-network reads require an operator-pinned pilot.
//! Requests can never select a remote destination or relay a mutation.
use super::{Portal, Query, Sources, web_explorer, web_services, web_state, web_write};
use crate::Result;
use serde_json::{Value, json};
use std::{
    collections::BTreeSet,
    sync::Mutex,
    time::{Duration, Instant},
};

type Reply = (u16, Value);
fn fail(status: u16, msg: &str) -> Reply {
    (status, json!({"error":msg}))
}

fn pilot_route(path: &str) -> Option<String> {
    let tail = path.strip_prefix("/api/testnet/")?;
    if matches!(tail, "status" | "providers" | "committee") {
        return Some(format!("/api/{tail}"));
    }
    let (kind, id) = tail.split_once('/')?;
    if !matches!(kind, "block" | "credits" | "account" | "transaction")
        || id.is_empty()
        || id.len() > 64
        || !id.bytes().all(|b| b.is_ascii_alphanumeric())
    {
        return None;
    }
    let target = format!("/api/{tail}");
    web_explorer::accepts(&target).then_some(target)
}
pub(super) fn get(path: &str) -> bool {
    path == "/api/snapshot" || pilot_route(path).is_some()
}
pub(super) fn post(path: &str) -> bool {
    matches!(
        path,
        "/api/testnet/submit" | "/api/testnet/demo-coins" | "/api/rpc"
    )
}
fn pilot_read(src: &mut Sources, path: &str) -> Result<Reply> {
    let h = src.replica.progress()?;
    if h.leader_order.len() != 7 || h.genesis != src.pin {
        return Ok(fail(409, "A pinned seven-seat pilot is required"));
    }
    let value = if web_state::accepts(path) {
        web_state::read(src, path)
    } else {
        web_explorer::read(src, path)
    };
    Ok(match value {
        Ok(Some(data)) => (200, data),
        Ok(None) => fail(404, "No pilot record"),
        Err(_) => fail(400, "Invalid pilot lookup"),
    })
}
fn snapshot(src: &mut Sources) -> Result<Reply> {
    let head = src.replica.progress()?;
    let too_big = || fail(413, "Use the streaming archive CLI for larger histories");
    if head.height > 16 {
        return Ok(too_big());
    }
    let committee = web_state::read(src, "/api/committee")?.ok_or("No committee")?;
    let start = Instant::now();
    let mut blocks = Vec::with_capacity(head.height as usize + 1);
    let mut remaining = 8 * 1024 * 1024usize;
    for height in 0..=head.height {
        if start.elapsed() > Duration::from_secs(4) {
            return Ok(fail(503, "Use the archive CLI for slower sources"));
        }
        let block = src.verified_block(height)?;
        let Some(next) = remaining.checked_sub(serde_json::to_vec(&block)?.len()) else {
            return Ok(too_big());
        };
        remaining = next;
        blocks.push(block);
    }
    if blocks.last().is_none_or(|b| b["hash"] != head.tip) || head.genesis != src.pin {
        return Err("Snapshot head mismatch".into());
    }
    let state = src.replica.state();
    if serde_json::to_vec(&state)?.len() + serde_json::to_vec(&committee)?.len() + 512 > remaining {
        return Ok(too_big());
    }
    Ok((
        200,
        json!({"format":if head.leader_order.len()==4 {"OTH-SNAPSHOT-3"}else{"OTH-PILOT-SNAPSHOT-1"},
        "keys":committee["keys"],"genesis":committee["genesis"],"state":state,"blocks":blocks,"tip":head.tip}),
    ))
}
pub(super) fn get_verified(shared: &Mutex<Portal>, path: &str) -> Result<Reply> {
    let mut local = shared.lock().map_err(|_| "Portal unavailable")?;
    if path == "/api/snapshot" {
        local.sources.refresh()?;
        return snapshot(&mut local.sources);
    }
    let target = pilot_route(path).ok_or("Invalid pilot endpoint")?;
    if local.sources.replica.progress()?.leader_order.len() == 7 {
        local.sources.refresh()?;
        return pilot_read(&mut local.sources, &target);
    }
    let Some(link) = local.pilot.clone() else {
        return Ok(fail(503, "No linked pilot"));
    };
    drop(local);
    let mut pilot = link.lock().map_err(|_| "Pilot unavailable")?;
    // A read of account state never depends on the cached summary.
    if let Some(src) = pilot.sources.as_mut() {
        src.refresh()?;
    } else {
        pilot.summary()?;
    }
    let src = pilot.sources.as_mut().ok_or("Pilot disconnected")?;
    pilot_read(src, &target)
}
fn read_batch(body: &[u8]) -> Result<Vec<Query>> {
    if body.len() > 16 * 1024 {
        return Err("Batch exceeds limit".into());
    }
    let rows: Vec<Query> = serde_json::from_slice(body)?;
    let mut ids = BTreeSet::new();
    if !(1..=16).contains(&rows.len())
        || rows.iter().any(|r| {
            r.jsonrpc != "2.0"
                || !ids.insert(r.id)
                || !matches!(
                    r.method.as_str(),
                    "oth_getHead"
                        | "oth_getSupply"
                        | "oth_getAccount"
                        | "oth_getMining"
                        | "oth_getToken"
                        | "oth_getReceiptSummary"
                )
        })
    {
        return Err("Expected unique read requests".into());
    }
    Ok(rows)
}
pub(super) fn write(app: &mut Portal, path: &str, body: &[u8]) -> Result<Reply> {
    if path == "/api/rpc" {
        if body.iter().find(|b| !b.is_ascii_whitespace()) == Some(&b'[') {
            let batch = read_batch(body)?;
            if app.sources.refresh().is_err() {
                return Ok(fail(503, "Verified head unavailable"));
            }
            let replies = batch
                .into_iter()
                .map(|q| app.sources.read_query(q, false))
                .collect();
            return Ok((200, Value::Array(replies)));
        }
        let q: Query = serde_json::from_slice(body)?;
        // Use exactly the reader dispatch table. Neither form can perform
        // worker pairing, simulation, key operations or transaction submission.
        return Ok((200, app.sources.read_query(q, true)));
    }
    if app.sources.replica.progress()?.leader_order.len() != 7 {
        return Ok(fail(
            403,
            "Open the seven-seat pilot directly. Cross-network writes are disabled.",
        ));
    }
    if path == "/api/testnet/demo-coins" {
        app.sources.refresh()?;
        return web_services::fund(app, body, true);
    }
    if path == "/api/testnet/submit" {
        let input: Value = serde_json::from_slice(body)?;
        if !input["txs"].as_array().is_some_and(|txs| {
            (1..=48).contains(&txs.len())
                && txs.iter().all(|tx| {
                    matches!(
                        tx["action"]["type"].as_str(),
                        Some("transfer" | "multiTransfer")
                    )
                })
        }) {
            return Ok(fail(400, "Only signed pilot payments are supported"));
        }
        return web_write::handle(app, "/api/submit", body);
    }
    Ok(fail(404, "Unknown route"))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn pilot_read_allowlist() {
        for path in [
            "state",
            "snapshot",
            "faucet",
            "../status",
            "account//x",
            "block/",
            "block/1?x",
            "block/%2f",
            "auth/session",
            "submit",
            "providers?port=8000",
        ] {
            assert!(!get(&format!("/api/testnet/{path}")))
        }
        for path in ["committee", "status", "providers", "block/1", "credits/1"] {
            assert!(get(&format!("/api/testnet/{path}")))
        }
    }
    #[test]
    fn read_batches_are_bounded_and_never_write() {
        let a = json!({"jsonrpc":"2.0","method":"oth_getHead","id":5});
        let check = |rows: Vec<Value>| read_batch(&serde_json::to_vec(&rows).unwrap()).is_ok();
        assert!(check(vec![a.clone()]));
        assert!(!check(vec![]));
        assert!(!check(vec![a.clone(), a.clone()]));
        assert!(!check(
            (0..17)
                .map(|i| json!({"jsonrpc":"2.0","method":"oth_getHead","id":i}))
                .collect()
        ));
        for method in [
            "oth_submitActions",
            "oth_openWorker",
            "oth_simulateActions",
            "oth_submitVerified",
        ] {
            assert!(!check(vec![
                a.clone(),
                json!({"jsonrpc":"2.0","method":method,"id":6})
            ]))
        }
        assert!(read_batch(&vec![b' '; 16 * 1024 + 1]).is_err());
    }
}
