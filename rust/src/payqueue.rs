//! Input adapter for already signed transfers. One consumer owns the replay
//! state. No caller secrets or client-controlled retry policy are accepted.
use super::{Payment, collect, seats, select, submit, validated};
use crate::{Result, vault::Enrollment};
use serde_json::{Value, json};
use std::{
    collections::BTreeSet,
    io::{self, BufRead, Read},
    sync::mpsc::{Receiver, RecvTimeoutError, SyncSender, sync_channel},
    thread,
    time::{Duration, Instant},
};

const LIMIT: usize = 48;
const DENSE_LIMIT: usize = 56;
pub(super) const MAX_BATCH: usize = 3 * 1024 * 1024;

#[derive(Clone, Copy, PartialEq, Eq)]
pub(crate) enum Mode {
    Fixed,
    Adaptive,
    Dense,
}
impl Mode {
    pub(super) fn limit(self) -> usize {
        if self == Self::Dense {
            DENSE_LIMIT
        } else {
            LIMIT
        }
    }
}

const MAX_LINE: usize = 64 * 1024;
const MAX_IDS: usize = 4096;

enum Event {
    Item(Box<Payment>),
    End,
    Invalid,
}

fn dispatch(mut reader: impl BufRead, tx: SyncSender<Event>) {
    let mut line = Vec::new();
    loop {
        line.clear();
        let result = (&mut reader)
            .take((MAX_LINE + 2) as u64)
            .read_until(b'\n', &mut line);
        match result {
            Ok(0) => {
                let _ = tx.send(Event::End);
                return;
            }
            Ok(_) if line.pop() == Some(b'\n') && line.len() <= MAX_LINE => {
                if let Ok(row) = serde_json::from_slice(&line) {
                    if tx.send(Event::Item(row)).is_err() {
                        return;
                    }
                    continue;
                }
            }
            _ => (),
        }
        let _ = tx.send(Event::Invalid);
        return;
    }
}

/// The deadline is a hard collection limit, separate from confirmation.
/// A trickle flushes early. A continuous burst can fill a block. If a full
/// block stalls, limit the next few groups and increase cautiously on recovery.
struct Policy {
    seats: Option<usize>,
    cap: usize,
    byte_limit: Option<usize>,
}
impl Policy {
    fn new(seats: Option<usize>) -> Self {
        Self {
            seats,
            cap: LIMIT,
            byte_limit: None,
        }
    }
    fn dense() -> Self {
        Self {
            seats: None,
            cap: DENSE_LIMIT,
            byte_limit: Some(MAX_BATCH),
        }
    }

    // The typed payment has exactly the fields emitted through Value.
    // Object order cannot affect its byte count. Include both array brackets
    // and every separator, even when input lines contain extra whitespace.
    fn item_bytes(&self, row: &Payment) -> Result<usize> {
        if let Some(max) = self.byte_limit {
            let n = crate::verify::encoded_len(row)?;
            if n + 2 > max {
                return Err("Individual transfer exceeds the wire limit".into());
            }
            return Ok(n);
        }
        Ok(0)
    }
    fn delay(&self, left: Duration, count: usize) -> Duration {
        let Some(seats) = self.seats else { return left };
        let gap = match (count, seats) {
            (1, 4) => 3,
            (1, _) => 5,
            (2..=7, _) => 3,
            _ => 2,
        };
        left.min(Duration::from_millis(gap))
    }
    fn confirmed(&mut self, count: usize, elapsed: Duration) {
        let Some(n) = self.seats else { return };
        if count != self.cap {
            return;
        }
        let slow = Duration::from_millis(if n == 7 { 650 } else { 500 });
        if elapsed > slow {
            self.cap = (self.cap / 2).max(12);
        } else if elapsed < slow / 2 {
            self.cap = (self.cap + 6).min(LIMIT);
        }
    }
}
#[cfg(test)]
fn consume<T>(rx: Receiver<Event>, wait: Duration, apply: T) -> Result<()>
where
    T: FnMut(Vec<Payment>) -> Result<()>,
{
    collect_groups(rx, wait, Policy::new(None), apply)
}
fn collect_groups<T>(
    rx: Receiver<Event>,
    wait: Duration,
    mut policy: Policy,
    mut apply: T,
) -> Result<()>
where
    T: FnMut(Vec<Payment>) -> Result<()>,
{
    let mut any = false;
    let mut carried = None;
    loop {
        let mut rows = Vec::with_capacity(policy.cap);
        let first = match carried.take() {
            Some(row) => row,
            None => match rx.recv()? {
                Event::Item(row) => row,
                Event::End if any => return Ok(()),
                Event::End => return Err("Empty payment queue".into()),
                Event::Invalid => return Err("Invalid signed payment line".into()),
            },
        };
        let mut bytes = 2 + policy.item_bytes(&first)?;
        rows.push(*first);
        let deadline = Instant::now() + wait;
        let mut eof = false;
        while rows.len() < policy.cap {
            let Some(left) = deadline.checked_duration_since(Instant::now()) else {
                break;
            };
            match rx.recv_timeout(policy.delay(left, rows.len())) {
                Ok(Event::Item(row)) => {
                    bytes += 1 + policy.item_bytes(&row)?;
                    if policy.byte_limit.is_some_and(|max| bytes > max) {
                        // The next group starts with the unsubmitted item.
                        // A failed submission below still stops all progress.
                        carried = Some(row);
                        break;
                    }
                    rows.push(*row);
                }
                Ok(Event::End) => {
                    eof = true;
                    break;
                }
                Ok(Event::Invalid) => return Err("Invalid line in pending payment batch".into()),
                Err(RecvTimeoutError::Timeout) => break,
                Err(RecvTimeoutError::Disconnected) => {
                    return Err("Interrupted payment input".into());
                }
            }
        }
        let count = rows.len();
        let submitted = Instant::now();
        apply(rows)?;
        policy.confirmed(count, submitted.elapsed());
        if eof {
            return Ok(());
        }
        any = true;
    }
}

pub(crate) fn run(cfg: &Enrollment, wait: Duration, mode: Mode) -> Result<()> {
    let network = cfg.genesis["network"].as_str().ok_or("No network")?;
    let mut members = seats(cfg)?;
    let mut previous = None;
    let mut index = 0_u64;
    let policy = match mode {
        Mode::Fixed => Policy::new(None),
        Mode::Adaptive => Policy::new(Some(members.len())),
        Mode::Dense => Policy::dense(),
    };
    let (tx, rx) = sync_channel(if mode == Mode::Fixed { 4 } else { mode.limit() });
    // This reader belongs to the CLI process. It has no handle to any seat.
    // A failed submit exits the command even if the producer still has stdin open.
    thread::Builder::new()
        .name("signed-input".into())
        .spawn(move || dispatch(io::stdin().lock(), tx))?;
    collect_groups(rx, wait, policy, |rows| {
        let txs = validated(rows, network, mode)?;
        index = index.checked_add(1).ok_or("Queue index overflow")?;
        previous = Some(submit(&mut members, previous.as_ref(), index, txs)?);
        Ok(())
    })
}

fn identifiers(reader: impl Read, mode: Mode) -> Result<Vec<Value>> {
    let mut bytes = Vec::new();
    reader.take((MAX_IDS + 1) as u64).read_to_end(&mut bytes)?;
    if bytes.len() > MAX_IDS {
        return Err("Receipt request too large".into());
    }
    let ids: Vec<String> = serde_json::from_slice(&bytes)?;
    let mut seen = BTreeSet::new();
    if !(1..=mode.limit()).contains(&ids.len())
        || ids.iter().any(|id| {
            id.len() != 64
                || !id
                    .bytes()
                    .all(|b| b.is_ascii_hexdigit() && !b.is_ascii_lowercase())
                || !seen.insert(id)
        })
    {
        return Err("Expected a bounded list of unique transaction identifiers".into());
    }
    Ok(ids.into_iter().map(Value::String).collect())
}

// Rebuild each seat's index from independently certified history. Unknown
// identifiers stay unknown. A missing row never authorizes resubmission.
pub(crate) fn reconcile(cfg: &Enrollment, mode: Mode) -> Result<Value> {
    let ids = identifiers(io::stdin().lock(), mode)?;
    let mut members = seats(cfg)?;
    for source in &mut members {
        source.replay.recent = Some(crate::rpc::Recent::default());
    }
    let (head, matching) = select(&collect(&mut members)?, None)?;
    let mut agreed: Option<Vec<Value>> = None;
    for &i in &matching {
        let index = members[i].replay.recent.as_ref().ok_or("Index missing")?;
        let mut receipts = Vec::with_capacity(ids.len());
        for group in ids.chunks(28) {
            let view = index.query(&head, "oth_reconcileTransfers", &[json!(group)])?;
            let rows = view["receipts"]
                .as_array()
                .ok_or("Index missing receipts")?;
            if rows.len() != group.len() || rows.iter().zip(group).any(|(r, id)| r["id"] != *id) {
                return Err("Incomplete receipt index".into());
            }
            receipts.extend_from_slice(rows);
        }
        if agreed.as_ref().is_some_and(|first| first != &receipts) {
            return Err("Inconsistent receipt histories".into());
        }
        agreed = Some(receipts);
    }
    let receipts = agreed.ok_or("No matching index")?;
    let finalized = receipts
        .iter()
        .filter(|r| r["status"] == "finalized")
        .count();
    Ok(
        json!({"format":"OTH-RECONCILE-34","suite":4,"publicLaunch":false,
        "head":head,"matching":matching.iter().map(|i|i+1).collect::<Vec<_>>(),
        "finalized":finalized,"receipts":receipts}),
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    fn line(n: u64) -> String {
        json!({"id":"A".repeat(64),"publicKey":"p","signature":"s","chainId":"c","from":"u",
               "nonce":n,"action":{"type":"transfer","to":"v","amount":1,"network":"n"}})
        .to_string()
            + "\n"
    }
    fn feed(input: String) -> Receiver<Event> {
        let (tx, rx) = sync_channel(64);
        dispatch(input.as_bytes(), tx);
        rx
    }
    #[test]
    fn queue_bounds_and_order() -> Result<()> {
        let mut sizes = vec![];
        let mut nonces = vec![];
        consume(
            feed((1..=49).map(line).collect()),
            Duration::from_secs(1),
            |group| {
                sizes.push(group.len());
                nonces.extend(group.iter().map(|item| item.nonce));
                Ok(())
            },
        )?;
        assert_eq!(sizes, [48, 1]);
        assert_eq!(nonces, (1..=49).collect::<Vec<_>>());
        Ok(())
    }
    #[test]
    fn rejects_truncated_invalid_or_interrupted_batches() {
        for bad in [
            String::new(),
            line(1) + "{",
            line(1) + "[]\n",
            line(1) + &" ".repeat(MAX_LINE + 1) + "\n",
        ] {
            assert!(
                consume(feed(bad), Duration::from_secs(1), |_| panic!(
                    "partial application"
                ))
                .is_err()
            );
        }
        let (tx, rx) = sync_channel(1);
        tx.send(Event::Item(serde_json::from_str(&line(1)).unwrap()))
            .unwrap();
        drop(tx);
        assert!(consume(rx, Duration::from_secs(1), |_| panic!("producer lost")).is_err());
    }
    #[test]
    fn no_retry_after_an_uncertain_submission() {
        let mut calls = 0;
        let result = consume(feed(line(1).repeat(49)), Duration::from_secs(1), |_| {
            calls += 1;
            Err("Submission interrupted".into())
        });
        assert!(result.is_err());
        assert_eq!(calls, 1);
    }
    #[test]
    fn timeout_delivers_one_before_eof() -> Result<()> {
        let (tx, rx) = sync_channel(2);
        tx.send(Event::Item(serde_json::from_str(&line(1))?))?;
        let mut count = 0;
        consume(rx, Duration::from_millis(2), |rows| {
            count += rows.len();
            tx.send(Event::End)?;
            Ok(())
        })?;
        assert_eq!(count, 1);
        Ok(())
    }
    #[test]
    fn adaptive_cap_is_bounded_and_recovers_after_faster_receipts() {
        for seats in [4, 7] {
            let mut p = Policy::new(Some(seats));
            assert_eq!(
                p.delay(Duration::from_millis(1), 1),
                Duration::from_millis(1)
            );
            assert_eq!(
                p.delay(Duration::from_secs(1), 22),
                Duration::from_millis(2)
            );
            p.confirmed(1, Duration::from_secs(1));
            assert_eq!(p.cap, 48);
            p.confirmed(48, Duration::from_millis(580));
            assert_eq!(p.cap, if seats == 7 { 48 } else { 24 });
            for _ in 0..8 {
                p.confirmed(p.cap, Duration::from_secs(2));
            }
            assert_eq!(p.cap, 12);
            for _ in 0..8 {
                p.confirmed(p.cap, Duration::from_millis(40));
            }
            assert_eq!(p.cap, 48);
        }
    }
    #[test]
    fn adaptive_flush_preserves_order_and_stops_on_error() -> Result<()> {
        let mut policy = Policy::new(Some(4));
        policy.cap = 12;
        let mut seen = Vec::new();
        collect_groups(
            feed((1..=49).map(line).collect()),
            Duration::from_secs(1),
            policy,
            |batch| {
                seen.extend(batch.iter().map(|tx| tx.nonce));
                Ok(())
            },
        )?;
        assert_eq!(seen, (1..=49).collect::<Vec<_>>());
        let mut calls = 0;
        assert!(
            collect_groups(
                feed(line(1).repeat(49)),
                Duration::from_secs(1),
                Policy::new(Some(7)),
                |_| {
                    calls += 1;
                    Err("uncertain".into())
                }
            )
            .is_err()
        );
        assert_eq!(calls, 1);
        Ok(())
    }
    #[test]
    fn dense_preserves_order_and_splits_on_bytes() -> Result<()> {
        let run = |policy, count: u64| -> Result<Vec<Vec<u64>>> {
            let mut groups = vec![];
            collect_groups(
                feed((1..=count).map(line).collect()),
                Duration::from_secs(1),
                policy,
                |group| {
                    groups.push(group.into_iter().map(|row| row.nonce).collect());
                    Ok(())
                },
            )?;
            Ok(groups)
        };
        assert_eq!(
            run(Policy::dense(), 57)?,
            [(1..=56).collect::<Vec<_>>(), vec![57]]
        );
        let one: Payment = serde_json::from_str(&line(1))?;
        let size = crate::verify::encoded_len(&one)?;
        let capped = |n| Policy {
            byte_limit: Some(n),
            ..Policy::dense()
        };
        assert_eq!(
            run(capped(3 + 2 * size), 5)?,
            [vec![1, 2], vec![3, 4], vec![5]]
        );
        assert_eq!(run(capped(2 + 2 * size), 3)?, [vec![1], vec![2], vec![3]]);
        assert!(run(capped(1 + size), 1).is_err());
        let mut submitted = 0;
        assert!(
            collect_groups(
                feed(line(1).repeat(4)),
                Duration::from_secs(1),
                capped(2 + size),
                |_| {
                    submitted += 1;
                    Err("Unconfirmed".into())
                }
            )
            .is_err()
        );
        assert_eq!(submitted, 1);
        Ok(())
    }

    #[test]
    fn dense_reconcile_retains_the_default_bound() -> Result<()> {
        let ids = (1..=57).map(|n| format!("{n:064X}")).collect::<Vec<_>>();
        let dense = serde_json::to_vec(&ids[..56])?;
        assert!(identifiers(dense.as_slice(), Mode::Fixed).is_err());
        assert_eq!(identifiers(dense.as_slice(), Mode::Dense)?.len(), 56);
        assert!(identifiers(serde_json::to_vec(&ids)?.as_slice(), Mode::Dense).is_err());
        assert!(identifiers(&vec![b' '; MAX_IDS + 1][..], Mode::Dense).is_err());
        Ok(())
    }

    #[test]
    fn bounded_unique_receipt_request() {
        let ids = (1..=49).map(|n| format!("{n:064X}")).collect::<Vec<_>>();
        assert_eq!(
            identifiers(
                json!(ids[..48].to_vec()).to_string().as_bytes(),
                Mode::Fixed
            )
            .unwrap()
            .len(),
            48
        );
        for invalid in [
            json!(ids),
            json!([]),
            json!(["a".repeat(64)]),
            json!(["B".repeat(64), "B".repeat(64)]),
            json!([1]),
        ] {
            assert!(identifiers(invalid.to_string().as_bytes(), Mode::Fixed).is_err());
        }
        assert!(identifiers(&vec![b' '; MAX_IDS + 1][..], Mode::Fixed).is_err());
    }
}
