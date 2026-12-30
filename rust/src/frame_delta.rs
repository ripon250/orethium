//! A bounded, authenticated dictionary for V8 through V11. Only canonical
//! public wire data participates. An index hit is never sufficient for a
//! reference. Every byte must match before the encoder omits a literal.
use super::{MAX_REFS, MIN_BINARY};
use serde_json::Value;
use std::sync::Arc;

pub(super) const TILE: usize = 96;
pub(super) const SLOTS: usize = 65_536;
pub(super) const BASE: u16 = 0x8000;
const _: () = assert!(MAX_REFS < BASE as usize);
const WIDTH: usize = TILE / 3 * 4;
const MAX_ROWS: usize = 64;
const KEY: usize = 2001;
const SIG: usize = 38974;
const _: () = assert!(MIN_BINARY < KEY && KEY < SIG);

pub(super) fn slot(chunk: &[u8], i: usize) -> usize {
    let sample = u64::from_le_bytes(chunk[..8].try_into().unwrap());
    ((sample ^ i as u64).wrapping_mul(0x9e37_79b9_7f4a_7c15) >> 48) as usize
}

pub(crate) struct Dictionary {
    values: Vec<Arc<[u8]>>,
    slots: Box<[u16]>,
    primary: Option<Arc<Self>>,
}

impl Dictionary {
    // Only full reservations or certificates supply dictionary values. The
    // order is fixed by the transaction array, never an object map's order.
    // Each pair is public key followed by signature. A block outside the
    // bounds still works normally as a self-contained record.
    pub(crate) fn from_rows(rows: &[Value]) -> Option<Self> {
        if !(1..=MAX_ROWS).contains(&rows.len()) {
            return None;
        }
        let mut slots = vec![u16::MAX; SLOTS];
        let values = Self::values(rows, 0, &mut slots)?;
        Some(Self {
            values,
            slots: slots.into(),
            primary: None,
        })
    }

    fn values(rows: &[Value], start: usize, slots: &mut [u16]) -> Option<Vec<Arc<[u8]>>> {
        let mut values: Vec<Arc<[u8]>> = Vec::with_capacity(rows.len() * 2);
        for tx in rows {
            for (field, size) in [("publicKey", KEY), ("signature", SIG)] {
                let part = tx.get(field)?.as_str()?.as_bytes();
                if part.len() != base64_simd::STANDARD.encoded_length(size)
                    || base64_simd::STANDARD.decoded_length(part).ok()? != size
                    || base64_simd::STANDARD.check(part).is_err()
                {
                    return None;
                }
                if size == KEY && values.len() >= 2 {
                    let last = &values[values.len() - 2];
                    if last.as_ref() == part {
                        values.push(last.clone());
                        continue;
                    }
                }
                let id = BASE | (start + values.len()) as u16;
                for (i, span) in part.as_chunks::<WIDTH>().0.iter().enumerate() {
                    slots[slot(span, i)] = id;
                }
                values.push(part.into());
            }
        }
        Some(values)
    }

    pub(crate) fn primary(&self) -> &Self {
        self.primary.as_deref().unwrap_or(self)
    }

    pub(crate) fn primary_handle(&self) -> Option<Arc<Self>> {
        self.primary.clone()
    }

    pub(crate) fn extended(&self) -> bool {
        self.primary.is_some()
    }

    // One dependent source can augment the independent one. No recursion.
    // Keep both indices separate. Primary tile references and legacy frames
    // use the same IDs as before. The second table costs 128 KiB per active
    // journal dictionary and is built only once per source window.
    pub(crate) fn extend(base: &Arc<Self>, rows: &[Value]) -> Option<Self> {
        if base.extended() || !(1..=MAX_ROWS).contains(&rows.len()) {
            return None;
        }
        let mut slots = vec![u16::MAX; SLOTS];
        let second = Self::values(rows, base.values.len(), &mut slots)?;
        let mut values = Vec::with_capacity(base.values.len() + second.len());
        values.extend(base.values.iter().cloned());
        values.extend(second);
        Some(Self {
            values,
            slots: slots.into(),
            primary: Some(base.clone()),
        })
    }

    pub(super) fn uses_extra(&self, id: u16) -> bool {
        self.extended() && id >= BASE + self.primary().values.len() as u16
    }

    pub(super) fn key(&self, id: u8) -> Option<&[u8]> {
        self.values.get(usize::from(id) * 2).map(AsRef::as_ref)
    }

    pub(super) fn find_key(&self, part: &[u8]) -> Option<u8> {
        if part.len() != base64_simd::STANDARD.encoded_length(KEY) {
            return None;
        }
        let id = self.primary().slots[slot(part, 0)].checked_sub(BASE)?;
        let index = u8::try_from(id / 2).ok()?;
        (self.key(index)? == part).then_some(index)
    }

    pub(super) fn value(&self, id: u16) -> Option<&[u8]> {
        self.values
            .get(usize::from(id.checked_sub(BASE)?))
            .map(AsRef::as_ref)
    }

    // A V9 candidate must strictly beat the best V8 representation. Compare
    // complete encoded quartets, including the canonical terminal padding.
    // Short probes can disqualify entries but never establish a match.
    pub(super) fn shorter_tail(&self, part: &[u8], best: usize) -> Option<(u16, usize)> {
        let mut limit = best.saturating_sub(5);
        if limit <= 3 || part.len() < 68 {
            return None;
        }
        let suffix = part.len() - 64;
        let mut result = None;
        let primary = self.primary().values.len();
        // The second source costs one version byte. Retain a prior suffix
        // on a tie, including ties after paying for that byte.
        for (i, val) in self.values[..primary]
            .iter()
            .enumerate()
            .rev()
            .chain(self.values.iter().enumerate().skip(primary).rev())
        {
            if i >= primary && limit <= 6 {
                break;
            }
            let probe = (limit.div_ceil(3) * 4).min(part.len());
            if val.len() != part.len()
                || val[probe - 4..probe] != part[probe - 4..probe]
                || val[suffix..] != part[suffix..]
            {
                continue;
            }
            let mut prefix = suffix;
            while prefix > 64 && val[prefix - 64..prefix] == part[prefix - 64..prefix] {
                prefix -= 64;
            }
            while prefix > 4 && val[prefix - 4..prefix] == part[prefix - 4..prefix] {
                prefix -= 4;
            }
            let bytes = prefix / 4 * 3;
            if bytes + usize::from(i >= primary) < limit {
                result = Some((BASE | i as u16, bytes));
                limit = bytes;
                if limit == 3 {
                    break;
                }
            }
        }
        result
    }

    pub(super) fn span(&self, id: u16, i: usize) -> Option<&[u8]> {
        let value = self.values.get(usize::from(id.checked_sub(BASE)?))?;
        let span = value.get(i * WIDTH..(i + 1) * WIDTH)?;
        (span[WIDTH - 1] != b'=').then_some(span)
    }

    pub(super) fn find_span(&self, key: usize, span: &[u8], i: usize) -> Option<u16> {
        let id = self.primary().slots[key];
        (self.span(id, i)? == span).then_some(id)
    }

    // Secondary IDs may appear only inside a V11 range or suffix.
    pub(super) fn extra_span(&self, key: usize, span: &[u8], i: usize) -> Option<u16> {
        let id = self.slots[key];
        (self.uses_extra(id) && self.span(id, i)? == span).then_some(id)
    }
}
