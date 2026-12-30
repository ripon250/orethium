//! CPU-bound signature checks only. No private keys, ledger handles or
//! references to the caller's stack enter these bounded queues.
use crate::Result;
use std::{
    borrow::Cow,
    cell::Cell,
    sync::{
        Arc, LazyLock,
        atomic::{AtomicUsize, Ordering},
        mpsc::{SyncSender, sync_channel},
    },
    thread,
};

type Job = Box<dyn FnOnce() + Send>;

const MAX_WIDTH: usize = 4;
static CPUS: LazyLock<usize> =
    LazyLock::new(|| thread::available_parallelism().map_or(1, usize::from));

thread_local! {
    static WIDTH: Cell<usize> = const { Cell::new(MAX_WIDTH) };
}

// All loopback followers check the same proposal at about the same time.
// Share the CPU budget between them instead of independently selecting four
// lanes per seat. The caller counts as one. Keep one helper for overlapping
// commitment validation with signature checks where hardware permits.
fn local_width(cpus: usize, seats: usize) -> usize {
    let followers = seats.saturating_sub(1).max(1);
    cpus.div_ceil(followers)
        .clamp(2, MAX_WIDTH)
        .min(cpus.max(1))
}

pub(crate) fn with_local_voters<T>(seats: usize, run: impl FnOnce() -> T) -> T {
    struct Reset(usize);
    impl Drop for Reset {
        fn drop(&mut self) {
            WIDTH.set(self.0);
        }
    }
    let _reset = Reset(WIDTH.replace(WIDTH.get().min(local_width(*CPUS, seats))));
    run()
}

// At most three background lanes plus the caller. A saturated or unavailable
// lane runs the same checks on the caller. No inter-worker dependencies.
static LANES: LazyLock<Vec<SyncSender<Job>>> = LazyLock::new(|| {
    let count = (*CPUS).min(MAX_WIDTH);
    (1..count)
        .filter_map(|id| {
            let (send, receive) = sync_channel::<Job>(0);
            thread::Builder::new()
                .name(format!("oth-verify-{id}"))
                .stack_size(4 << 20)
                .spawn(move || {
                    for run in receive {
                        run();
                    }
                })
                .ok()?;
            Some(send)
        })
        .collect()
});

// Every worker claims one input at a time. A busy lane cannot delay the
// remaining batch, even when several validator processes share a machine.
// Ordering of index claims is independent of publication of results: the
// channel carries the latter, so the ticket counter only needs uniqueness.
fn drain<T, U>(items: &[T], cursor: &AtomicUsize, check: fn(&T) -> U) -> Vec<(usize, U)> {
    let mut out = Vec::new();
    loop {
        let index = cursor.fetch_add(1, Ordering::Relaxed);
        let Some(item) = items.get(index) else { break };
        out.push((index, check(item)));
    }
    out
}

/// One result per input, in the original order even if a later lane fails
/// first. An interrupted check fails the whole operation, never a partial zip.
/// Owned proposal bodies are shared immutably and returned without cloning.
#[cfg(test)]
fn ordered<T: Clone + Send + Sync + 'static, U: Send + 'static>(
    items: Cow<'_, [T]>,
    check: fn(&T) -> U,
) -> Result<(Cow<'_, [T]>, Vec<U>)> {
    ordered_during(items, check, |_| Ok(()))
}

// The caller can validate the exact same immutable batch while the existing
// lanes check individual signatures. No extra threads or detached results.
pub(crate) fn ordered_during<'a, T: Clone + Send + Sync + 'static, U: Send + 'static>(
    items: Cow<'a, [T]>,
    check: fn(&T) -> U,
    validate: impl FnOnce(&[T]) -> Result<()>,
) -> Result<(Cow<'a, [T]>, Vec<U>)> {
    let limit = items.len().min(WIDTH.get());
    if limit < 2 || LANES.is_empty() {
        validate(&items)?;
        let checked = items.iter().map(check).collect();
        return Ok((items, checked));
    }
    let items = Arc::new(items.into_owned());
    let cursor = Arc::new(AtomicUsize::new(0));
    let width = limit.min(LANES.len() + 1);
    let mut pending = Vec::with_capacity(width - 1);
    for lane in LANES.iter() {
        if pending.len() == width - 1 {
            break;
        }
        let batch = items.clone();
        let next = cursor.clone();
        let (send, receive) = sync_channel(1);
        let task: Job = Box::new(move || {
            let checked = drain(&batch, &next, check);
            drop(batch);
            let _ = send.send(checked);
        });
        // No queuing behind a different request. All unclaimed inputs
        // remain available to the caller and other available workers.
        if lane.try_send(task).is_ok() {
            pending.push(receive);
        }
    }
    if let Err(error) = validate(&items) {
        // Cancel unclaimed work and wait for every active lane to release
        // this batch. Rejection never publishes a partial signature result.
        cursor.fetch_max(items.len(), Ordering::Relaxed);
        for work in pending {
            let _ = work.recv();
        }
        return Err(error);
    }
    let mut output: Vec<Option<U>> = (0..items.len()).map(|_| None).collect();
    // The caller already owns the result buffer. Fill its slots directly,
    // then merge the disjoint tickets returned by background lanes.
    loop {
        let index = cursor.fetch_add(1, Ordering::Relaxed);
        let Some(item) = items.get(index) else { break };
        output[index] = Some(check(item));
    }
    for work in pending {
        for (index, result) in work.recv().map_err(|_| "Signature verifier interrupted")? {
            output[index] = Some(result);
        }
    }
    let output = output
        .into_iter()
        .collect::<Option<Vec<_>>>()
        .ok_or("Incomplete signature checks")?;
    let items = Arc::try_unwrap(items).map_err(|_| "Unfinished signature checks")?;
    Ok((Cow::Owned(items), output))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn loopback_budget_is_scoped_and_retains_order_and_failures() -> Result<()> {
        assert_eq!(local_width(1, 7), 1);
        assert_eq!(local_width(12, 7), 2);
        assert_eq!(local_width(12, 4), 4);
        assert_eq!(local_width(18, 7), 3);
        assert_eq!(local_width(64, 7), MAX_WIDTH);
        let original = WIDTH.get();
        with_local_voters(7, || -> Result<()> {
            let limit = local_width(*CPUS, 7);
            assert_eq!(WIDTH.get(), limit);
            with_local_voters(4, || assert_eq!(WIDTH.get(), limit));
            for n in [4, 7, 32, 48] {
                let items: Vec<_> = (0..n).map(|i| (i, Arc::new(AtomicUsize::new(0)))).collect();
                let (_, checks) = ordered(Cow::Borrowed(&items), |(i, visits)| {
                    visits.fetch_add(1, Ordering::Relaxed);
                    (*i, *i % 3 != 1, thread::current().id())
                })?;
                assert_eq!(checks.len(), n);
                let mut threads = std::collections::HashSet::new();
                for ((i, calls), (checked, passed, id)) in items.iter().zip(checks) {
                    assert_eq!(calls.load(Ordering::Relaxed), 1);
                    assert_eq!((*i, *i % 3 != 1), (checked, passed));
                    threads.insert(id);
                }
                assert!(threads.len() <= limit);
            }
            Ok(())
        })?;
        assert_eq!(WIDTH.get(), original);
        Ok(())
    }

    #[test]
    fn worker_results_match_sequential_order_under_contention() {
        thread::scope(|scope| {
            for id in 0..8 {
                scope.spawn(move || {
                    for size in [0, 1, 2, 3, 4, 7, 32, 47, 48, 4096] {
                        let source: Vec<_> = (0..size).map(|n| (id, n)).collect();
                        let (_, actual) = ordered(Cow::Borrowed(&source), |&(who, n)| {
                            if n == 0 {
                                thread::yield_now()
                            }
                            (who, n)
                        })
                        .unwrap();
                        assert_eq!(actual, source);
                    }
                });
            }
        });
    }

    #[test]
    fn failed_batch_validation_is_synchronous_and_releases_all_lanes() -> Result<()> {
        let ticket = Arc::new(7);
        for len in [0, 1, 7, 32, 4096] {
            let items = vec![ticket.clone(); len];
            let allocation = items.as_ptr();
            let rejected = ordered_during(
                Cow::Owned(items),
                |v| **v,
                |batch| {
                    assert_eq!(batch.as_ptr(), allocation);
                    Err("Invalid commitment".into())
                },
            );
            assert_eq!(rejected.unwrap_err().to_string(), "Invalid commitment");
            assert_eq!(Arc::strong_count(&ticket), 1);
            let (_, verified) = ordered(Cow::Owned(vec![7; len]), |n| *n)?;
            assert_eq!(verified, vec![7; len]);
        }
        Ok(())
    }

    #[test]
    fn owned_batches_keep_their_storage_and_check_every_index_once() -> Result<()> {
        for n in [1, 4, 7, 32, 4096] {
            let items = (0..n)
                .map(|i| (i, Arc::new(AtomicUsize::new(0))))
                .collect::<Vec<_>>();
            let allocation = items.as_ptr();
            let (original, checked) = ordered(Cow::Owned(items), |(i, visits)| {
                visits.fetch_add(1, Ordering::Relaxed);
                if i % 5 == 0 {
                    thread::yield_now()
                }
                if i % 7 == 0 { Err(*i) } else { Ok(*i) }
            })?;
            assert_eq!(original.as_ptr(), allocation);
            assert_eq!(checked.len(), n);
            for ((index, visits), value) in original.iter().zip(checked) {
                assert_eq!(visits.load(Ordering::Relaxed), 1);
                assert_eq!(
                    value,
                    if index % 7 == 0 {
                        Err(*index)
                    } else {
                        Ok(*index)
                    }
                );
            }
        }
        Ok(())
    }
}
