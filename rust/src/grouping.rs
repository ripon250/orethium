//! Opt-in coalescing for independent, ordinary transfers on a single verified
//! parent. Atomic lists, privileged actions and the browser bypass this queue.
//! There is exactly one submission attempt per group, even after a disconnect.
use super::{Reader, Shared};
use crate::rpc::{Query, failure};
use serde_json::{Value, json};
use std::{
    collections::BTreeSet,
    sync::mpsc::{SyncSender, sync_channel},
    thread,
    time::{Duration, Instant},
};

const LIMIT: usize = 16;
const WINDOW: Duration = Duration::from_millis(8);
pub(super) type Queue = SyncSender<Intent>;

pub(super) struct Intent {
    id: u32,
    tip: String,
    tx: Value,
    reply: SyncSender<Value>,
}

impl Intent {
    fn reject(&self, code: i32, reason: &str) {
        let _ = self.reply.try_send(failure(Some(self.id), code, reason));
    }
}

pub(super) fn enqueue(queue: &Queue, query: Query) -> Value {
    let id = Some(query.id);
    let invalid = || {
        failure(
            id,
            -32602,
            "Expected a pinned tip and one ordinary transfer",
        )
    };
    let mut params = query.params.into_iter();
    let (Some(Value::String(tip)), Some(Value::Array(mut rows)), None) =
        (params.next(), params.next(), params.next())
    else {
        return invalid();
    };
    if query.jsonrpc != "2.0"
        || !crate::valid_hash(&tip)
        || rows.len() != 1
        || rows[0]["action"]["type"] != "transfer"
        || !rows[0]["from"].as_str().is_some_and(crate::valid_address)
        || !rows[0]["action"]["to"]
            .as_str()
            .is_some_and(crate::valid_address)
    {
        return invalid();
    }
    let (reply, result) = sync_channel(1);
    let intent = Intent {
        id: query.id,
        tip,
        tx: rows.remove(0),
        reply,
    };
    if queue.try_send(intent).is_err() {
        return failure(id, -32007, "Queue unavailable. Reconcile original ID");
    }
    result
        .recv_timeout(Duration::from_secs(60))
        .unwrap_or_else(|_| {
            failure(
                id,
                -32004,
                "Unconfirmed. Reconcile original ID before retrying",
            )
        })
}

pub(super) fn start(shared: Shared) -> crate::Result<Queue> {
    let (queue, next) = sync_channel::<Intent>(LIMIT);
    thread::Builder::new()
        .name("oth-transfer-group".into())
        .stack_size(8 << 20)
        .spawn(move || {
            while let Ok(first) = next.recv() {
                let start = Instant::now();
                let mut group = vec![first];
                while group.len() < LIMIT {
                    let Some(wait) = WINDOW.checked_sub(start.elapsed()) else {
                        break;
                    };
                    let Ok(intent) = next.recv_timeout(wait) else {
                        break;
                    };
                    group.push(intent);
                }
                match shared.lock() {
                    Ok(mut state) => dispatch(&mut state, group),
                    Err(_) => {
                        for intent in group {
                            intent.reject(-32001, "Replica unavailable");
                        }
                    }
                }
            }
        })?;
    Ok(queue)
}

// Each lane works from the same immutable authenticated tip. Preserve arrival
// order for conflicting accounts and never publish a partial set of checks.
fn preflight<T: Sync>(
    requests: &[T],
    check: impl Fn(&T) -> bool + Sync,
) -> crate::Result<Vec<bool>> {
    if requests.len() > LIMIT {
        return Err("Oversized preflight group".into());
    }
    let lanes = thread::available_parallelism()
        .map_or(1, usize::from)
        .min(4)
        .min(requests.len());
    if lanes < 2 {
        return Ok(requests.iter().map(check).collect());
    }
    thread::scope(|scope| {
        let mut workers = Vec::with_capacity(lanes - 1);
        let mut pieces = requests.chunks(requests.len().div_ceil(lanes));
        let first = pieces.next().ok_or("Empty preflight")?;
        let verify = &check;
        for piece in pieces {
            workers.push(
                thread::Builder::new()
                    .name("oth-group-check".into())
                    .stack_size(8 << 20)
                    .spawn_scoped(scope, move || piece.iter().map(verify).collect::<Vec<_>>())?,
            );
        }
        let mut result: Vec<_> = first.iter().map(verify).collect();
        for job in workers {
            result.extend(job.join().map_err(|_| "Interrupted preflight")?);
        }
        if result.len() != requests.len() {
            return Err("Incomplete preflight".into());
        }
        Ok(result)
    })
}

// Invalid signatures and stale nonces cannot reserve another wallet's address.
// Check each request in isolation before using its addresses for exclusion.
// submit_verified repeats full execution for the exact combined block.
fn dispatch(reader: &mut Reader, group: Vec<Intent>) {
    reader.last_stream_refresh = None;
    let source = &mut reader.source;
    let Ok((port, head)) = source
        .refresh()
        .and_then(|p| Ok((p, source.replica.progress()?)))
    else {
        for i in group {
            i.reject(-32001, "No synchronized source");
        }
        return;
    };
    let state = source.replica.state();
    let Ok(valid) = preflight(&group, |intent| {
        intent.tip == head.tip
            && crate::node::check_submission(state, head.height, std::slice::from_ref(&intent.tx))
                .is_ok()
    }) else {
        for intent in group {
            intent.reject(-32001, "Preflight unavailable");
        }
        return;
    };
    let mut accounts = BTreeSet::new();
    let mut accepted = Vec::new();
    for (i, checked) in group.into_iter().zip(valid) {
        if i.tip != head.tip {
            i.reject(-32003, "Stale preflight tip");
            continue;
        }
        if !checked {
            i.reject(-32006, "Local checks rejected transfer before submission");
            continue;
        }
        let (Some(from), Some(to)) = (i.tx["from"].as_str(), i.tx["action"]["to"].as_str()) else {
            i.reject(-32602, "Missing transfer address");
            continue;
        };
        if accounts.contains(from) || accounts.contains(to) {
            i.reject(-32007, "Overlapping accounts. Reconcile original ID");
            continue;
        }
        accounts.insert(from.to_owned());
        accounts.insert(to.to_owned());
        accepted.push(i);
    }
    let count = accepted.len();
    if count == 0 {
        return;
    }
    let rows = accepted.iter_mut().map(|i| i.tx.take()).collect::<Vec<_>>();
    let ids = rows.iter().map(|tx| tx["id"].clone()).collect::<Vec<_>>();
    let outcome = crate::node::submit_verified(&mut source.replica, port, rows);
    for (index, intent) in accepted.into_iter().enumerate() {
        match &outcome {
            Ok(next) => {
                let answer = json!({"jsonrpc":"2.0","id":intent.id,"result":{
                    "previousTip":head.tip,"head":next,"ids":[ids[index]],"index":index,"blockTransactions":count
                }});
                let _ = intent.reply.try_send(answer);
            }
            Err(e) if e.is::<crate::node::LocalRejection>() => {
                intent.reject(-32006, "Group rejected before submission")
            }
            Err(_) => intent.reject(-32004, "Unconfirmed. Reconcile original ID before retrying"),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn preflight_preserves_order_and_rejection_positions() {
        for n in 0..=LIMIT {
            let ids: Vec<_> = (0..n).collect();
            assert_eq!(
                preflight(&ids, |v| v % 3 != 0).unwrap(),
                ids.iter().map(|v| v % 3 != 0).collect::<Vec<_>>()
            );
        }
        assert!(preflight(&[0; LIMIT + 1], |_| true).is_err());
    }
    #[test]
    fn rejects_invalid_method_parameters_without_queueing() {
        let (queue, reader) = sync_channel(1);
        for params in [
            vec![],
            vec![json!("a".repeat(64)), json!([])],
            vec![json!("a".repeat(64)), json!([{}, {}])],
            vec![json!("b".repeat(64)), json!([{"action":{"type":"stake"}}])],
        ] {
            let reply = enqueue(
                &queue,
                Query {
                    method: "oth_submitGrouped".into(),
                    jsonrpc: "2.0".into(),
                    id: 20,
                    params,
                },
            );
            assert_eq!(reply["id"], 20);
            assert_eq!(reply["error"]["code"], -32602);
            assert!(reader.try_recv().is_err());
        }
    }
}
