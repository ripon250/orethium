//! CPU-bound signature checks only. No private keys, ledger handles or
//! references to the caller's stack enter these bounded queues.
use crate::Result;
use std::{
    sync::{
        LazyLock,
        mpsc::{SyncSender, TrySendError, sync_channel},
    },
    thread,
};

type Job = Box<dyn FnOnce() + Send>;

// At most three background lanes plus the caller. A saturated or unavailable
// lane runs the same checks on the caller. No inter-worker dependencies.
static LANES: LazyLock<Vec<SyncSender<Job>>> = LazyLock::new(|| {
    let count = thread::available_parallelism()
        .map_or(1, usize::from)
        .min(4);
    (1..count)
        .filter_map(|id| {
            let (send, receive) = sync_channel::<Job>(1);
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

/// One result per input, in the original order even if a later lane fails
/// first. An interrupted check fails the whole operation, never a partial zip.
pub(crate) fn ordered<T: Clone + Send + 'static, U: Send + 'static>(
    items: &[T],
    check: fn(&T) -> U,
) -> Result<Vec<U>> {
    if items.len() < 2 || LANES.is_empty() {
        return Ok(items.iter().map(check).collect());
    }
    let width = items.len().min(LANES.len() + 1);
    let mut pending = Vec::with_capacity(width - 1);
    for (i, lane) in LANES.iter().take(width - 1).enumerate() {
        let slice = items[i * items.len() / width..(i + 1) * items.len() / width].to_vec();
        let (send, receive) = sync_channel(1);
        let task: Job = Box::new(move || {
            let _ = send.send(slice.iter().map(check).collect::<Vec<_>>());
        });
        if let Err(TrySendError::Full(run) | TrySendError::Disconnected(run)) = lane.try_send(task)
        {
            run();
        }
        pending.push(receive);
    }
    let tail = items[(width - 1) * items.len() / width..]
        .iter()
        .map(check)
        .collect::<Vec<_>>();
    let mut output = Vec::with_capacity(items.len());
    for work in pending {
        output.extend(work.recv().map_err(|_| "Signature verifier interrupted")?);
    }
    output.extend(tail);
    if output.len() != items.len() {
        return Err("Incomplete signature checks".into());
    }
    Ok(output)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn worker_results_match_sequential_order_under_contention() {
        thread::scope(|scope| {
            for id in 0..8 {
                scope.spawn(move || {
                    for size in [0, 1, 2, 3, 4, 7, 32, 47, 48, 4096] {
                        let source: Vec<_> = (0..size).map(|n| (id, n)).collect();
                        let actual = ordered(&source, |&(who, n)| {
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
}
