//! One bounded, independent source for V8 live frames. Only canonical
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
    slots: Vec<u16>,
}

impl Dictionary {
    // Only full, independent reservations or certificates are sources. The
    // order is fixed by the transaction array, never an object map's order.
    // Each pair is public key followed by signature. A block outside the
    // bounds still works normally as a self-contained record.
    pub(crate) fn from_rows(rows: &[Value]) -> Option<Self> {
        if !(1..=MAX_ROWS).contains(&rows.len()) {
            return None;
        }
        let mut values: Vec<Arc<[u8]>> = Vec::with_capacity(rows.len() * 2);
        let mut slots = vec![u16::MAX; SLOTS];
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
                let id = BASE | values.len() as u16;
                for (i, span) in part.as_chunks::<WIDTH>().0.iter().enumerate() {
                    slots[slot(span, i)] = id;
                }
                values.push(part.into());
            }
        }
        Some(Self { values, slots })
    }

    pub(super) fn key(&self, id: u8) -> Option<&[u8]> {
        self.values.get(usize::from(id) * 2).map(AsRef::as_ref)
    }

    pub(super) fn find_key(&self, part: &[u8]) -> Option<u8> {
        if part.len() != base64_simd::STANDARD.encoded_length(KEY) {
            return None;
        }
        let id = self.slots[slot(part, 0)].checked_sub(BASE)?;
        let index = u8::try_from(id / 2).ok()?;
        (self.key(index)? == part).then_some(index)
    }

    pub(super) fn span(&self, id: u16, i: usize) -> Option<&[u8]> {
        let value = self.values.get(usize::from(id.checked_sub(BASE)?))?;
        let span = value.get(i * WIDTH..(i + 1) * WIDTH)?;
        (span[WIDTH - 1] != b'=').then_some(span)
    }

    pub(super) fn find_span(&self, key: usize, span: &[u8], i: usize) -> Option<u16> {
        let id = self.slots[key];
        (self.span(id, i)? == span).then_some(id)
    }
}
