//! Bounded V10 binary ranges. Every matched byte has already been compared
//! to the same offset in a wire value, either within this record or within
//! the one authenticated source. Only the final range may include padding.
use super::{AsOut, Dictionary, MIN_BINARY, RUNS, Result, STANDARD, frame_delta};
use std::ops::Range;

const MAX_RUNS: usize = 64;

#[derive(Clone, Copy, Default)]
struct Run {
    start: u16,
    end: u16,
    source: u16,
}

pub(super) struct Choice {
    pub threshold: usize,
    pub ranges: bool,
    pub refine: bool,
    pub tail: Option<(u16, usize)>,
}

/// Construct the old exact-tile plan and the refined plan before writing.
/// A noisy second source cannot displace a shorter original encoding.
struct Plan {
    table: [Run; MAX_RUNS],
    count: usize,
    bytes: usize,
    extra: bool,
}

impl Plan {
    fn collect(ids: &[u16], n: usize, tail: Option<(u16, usize)>) -> Option<Self> {
        let mut runs = [Run::default(); MAX_RUNS];
        let mut count = 0usize;
        let cutoff = tail.map_or(n, |(_, len)| len);
        let tile = frame_delta::TILE;
        for (i, &id) in ids.iter().enumerate() {
            let start = i * tile;
            if start >= cutoff {
                break;
            }
            if id == u16::MAX {
                continue;
            }
            let end = (start + tile).min(cutoff);
            if end - start < 24 {
                continue;
            }
            if count > 0 && runs[count - 1].source == id && runs[count - 1].end as usize == start {
                runs[count - 1].end = end as u16;
            } else {
                *runs.get_mut(count)? = Run {
                    start: start as u16,
                    end: end as u16,
                    source: id,
                };
                count += 1;
            }
        }
        if count == 0 {
            return None;
        }
        if let Some((id, start)) = tail {
            *runs.get_mut(count)? = Run {
                start: start as u16,
                end: n as u16,
                source: id,
            };
            count += 1;
        }
        let covered = runs[..count]
            .iter()
            .map(|r| usize::from(r.end - r.start))
            .sum::<usize>();
        Some(Self {
            table: runs,
            count,
            bytes: 4 + 6 * count + n - covered,
            extra: false,
        })
    }

    // Match at most one more tile on each side, in complete Base64 quartets.
    // Every byte is compared against the actual prior public wire value. Only
    // the recorded ranges change. Decoding and validation are unmodified.
    fn refine(&mut self, input: &Spans<'_>) {
        let mut lower = 0;
        for index in 0..self.count {
            let upper = if index + 1 < self.count {
                usize::from(self.table[index + 1].start)
            } else {
                input.bytes.len()
            };
            let run = &mut self.table[index];
            let prior = if run.source >= frame_delta::BASE {
                self.extra |= input.source.uses_extra(run.source);
                input.source.value(run.source)
            } else {
                input.local.get(usize::from(run.source)).copied()
            };
            let Some(prior) = prior else {
                // The tile or suffix is already a complete exact match.
                lower = usize::from(run.end);
                continue;
            };
            let start = usize::from(run.start);
            let end = usize::from(run.end);
            let mut from = start;
            let mut to = end;
            while from >= lower + 3 && start - from < frame_delta::TILE {
                let pos = from / 3 * 4;
                if prior.get(pos - 4..pos) != Some(&input.part[pos - 4..pos]) {
                    break;
                }
                from -= 3;
            }
            while to + 3 <= upper && to - end < frame_delta::TILE {
                let pos = to / 3 * 4;
                if prior.get(pos..pos + 4) != Some(&input.part[pos..pos + 4]) {
                    break;
                }
                to += 3;
            }
            self.bytes -= (start - from) + (to - end);
            run.start = from as u16;
            run.end = to as u16;
            lower = to;
        }
    }

    fn emit(&self, bytes: &[u8], out: &mut Vec<u8>) {
        out.push(RUNS);
        out.extend_from_slice(&(bytes.len() as u16).to_be_bytes());
        out.push(self.count as u8);
        for run in &self.table[..self.count] {
            for value in [run.start, run.end, run.source] {
                out.extend_from_slice(&value.to_be_bytes());
            }
        }
        let mut at = 0;
        for run in &self.table[..self.count] {
            out.extend_from_slice(&bytes[at..run.start as usize]);
            at = run.end as usize;
        }
        out.extend_from_slice(&bytes[at..]);
    }
}

pub(super) struct Spans<'a> {
    pub bytes: &'a [u8],
    pub part: &'a [u8],
    pub source: &'a Dictionary,
    pub local: &'a [&'a [u8]],
}

impl Spans<'_> {
    pub(super) fn write(
        &self,
        ids: &[u16],
        refined: Option<&[u16]>,
        tail: Option<(u16, usize)>,
        best: usize,
        out: &mut Vec<u8>,
    ) -> Option<bool> {
        let original = Plan::collect(ids, self.bytes.len(), tail);
        let mut selected = original.as_ref();
        let mut candidate =
            refined.and_then(|values| Plan::collect(values, self.bytes.len(), tail));
        if let Some(plan) = candidate.as_mut() {
            plan.refine(self);
            let cost = plan.bytes + usize::from(plan.extra);
            if cost + 1 < best && selected.is_none_or(|old| cost < old.bytes) {
                selected = Some(plan);
            }
        }
        let selected = selected?;
        if selected.bytes + 1 >= best {
            return None;
        }
        selected.emit(self.bytes, out);
        Some(selected.extra)
    }
}

fn literal<'a>(input: &'a [u8], n: usize, out: &mut Vec<u8>) -> Result<&'a [u8]> {
    let (raw, rest) = input.split_at_checked(n).ok_or("Truncated range literal")?;
    if n > 0 {
        let at = out.len();
        out.resize(at + STANDARD.encoded_length(n), 0);
        let _ = STANDARD.encode(raw, out[at..].as_out());
    }
    Ok(rest)
}

fn valid(prior: &[u8], end: usize) -> Result<()> {
    let n = STANDARD
        .decoded_length(prior)
        .map_err(|_| "Invalid binary range source")?;
    if end > n || (!end.is_multiple_of(3) && end != n) {
        return Err("Unaligned range source".into());
    }
    Ok(())
}

pub(super) fn read<'a>(
    input: &'a [u8],
    limit: usize,
    out: &mut Vec<u8>,
    refs: &[Range<usize>],
    binary: &[bool],
    source: &Dictionary,
    used_second: &mut bool,
) -> Result<&'a [u8]> {
    let [hi, lo, count, data @ ..] = input else {
        return Err("Missing binary range header".into());
    };
    let n = u16::from_be_bytes([*hi, *lo]) as usize;
    let count = usize::from(*count);
    if !(1..=MAX_RUNS).contains(&count)
        || n < MIN_BINARY
        || STANDARD.encoded_length(n) > limit - out.len()
    {
        return Err("Invalid expanded range limit".into());
    }
    let (table, mut rest) = data
        .split_at_checked(count * 6)
        .ok_or("Truncated range table")?;
    let mut at = 0;
    for &[a, b, c, d, e, f] in table.as_chunks::<6>().0 {
        let start = usize::from(u16::from_be_bytes([a, b]));
        let end = usize::from(u16::from_be_bytes([c, d]));
        let id = u16::from_be_bytes([e, f]);
        if start < at
            || !start.is_multiple_of(3)
            || end < start + 24
            || end > n
            || (end != n && !end.is_multiple_of(3))
        {
            return Err("Invalid binary range boundaries".into());
        }
        rest = literal(rest, start - at, out)?;
        let low = STANDARD.encoded_length(start);
        let high = STANDARD.encoded_length(end);
        if id >= frame_delta::BASE {
            let prior = source.value(id).ok_or("Unknown independent range")?;
            *used_second |= source.uses_extra(id);
            valid(prior, end)?;
            out.extend_from_slice(&prior[low..high]);
        } else {
            let prior = refs
                .get(usize::from(id))
                .filter(|_| binary.get(usize::from(id)) == Some(&true))
                .ok_or("Unknown local range")?;
            valid(&out[prior.clone()], end)?;
            out.extend_from_within(prior.start + low..prior.start + high);
        }
        at = end;
    }
    literal(rest, n - at, out)
}

// Only canonical 32-byte JSON arrays are encoded. This saves space in the
// seat-specific reservation checksum while preserving its exact spelling.
pub(super) fn reservation(raw: &[u8]) -> Option<([u8; 32], usize)> {
    let end = raw.iter().take(129).position(|&b| b == b']')? + 1;
    let input = &raw[..end];
    let sum: [u8; 32] = serde_json::from_slice(input).ok()?;
    (serde_json::to_vec(&sum).ok()? == input).then_some((sum, end))
}
