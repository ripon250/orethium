//! Lossless on-disk encoding. Both JSON and Build 27 V1 records remain
//! readable. V1 through V7 are self-contained. V8 through V10 use one
//! earlier independent record. V11 can also refer to its first dependent
//! record. No signature or consensus field is omitted.
use crate::Result;
use base64_simd::{AsOut, STANDARD};
use data_encoding::{HEXLOWER, HEXUPPER};
use std::{
    borrow::Cow,
    collections::{HashMap, VecDeque},
};

const V1: &[u8] = b"\xffOTH\x01";
const V2: &[u8] = b"\xffOTH\x02";
// V3 is local to live journals. Snapshot 28 always emits V2 so old
// independently pinned snapshot digests continue to verify. Never reorder.
const V3: &[u8] = b"\xffOTH\x03";
// V4 is also live-only. References always name bytes already reconstructed
// in this frame. Neither decoding nor random access needs an earlier block.
const V4: &[u8] = b"\xffOTH\x04";
// V5 also backs Snapshot 31. These encoding parameters are part of its
// canonical representation. Add a new version before changing them.
const V5: &[u8] = b"\xffOTH\x05";
// V6 through V10 are live-only. Snapshot 31 retains its frozen V5 encoding.
const V6: &[u8] = b"\xffOTH\x06";
#[path = "frame_delta.rs"]
mod frame_delta;
pub(crate) use frame_delta::Dictionary;
const V8: &[u8] = b"\xffOTH\x08";
const V9: &[u8] = b"\xffOTH\x09";
#[path = "frame_runs.rs"]
mod frame_runs;
const V10: &[u8] = b"\xffOTH\x0a";
// V11 adds one bounded dictionary source to a V9 or V10 range frame.
const V11: &[u8] = b"\xffOTH\x0b";
const RUNS: u8 = 0xf5;
const SOURCE_KEY: u8 = 0xf6;
const V7: &[u8] = b"\xffOTH\x07";
// V7 uses two formerly unused high bits in the key marker to preserve
// common punctuation immediately preceding a field. Never consume bytes
// already covered by another marker, including a prior quoted reference.
const PUNCTUATION: [&[u8]; 4] = [b"", b"{", b",", b"\","];
const FIELD_MASK: u8 = 0x1f;
const _: () = assert!(KEYS.len() <= 32);

fn punctuation(prefix: &[u8]) -> u8 {
    match prefix {
        [.., b'"', b','] => 3,
        [.., b','] => 2,
        [.., b'{'] => 1,
        _ => 0,
    }
}
const TILES: u8 = 0xf7;
const UPPER: u8 = 0xf8;
const LOOKBACK: usize = 48;
const TAIL: u8 = 0xf9;
const QUOTED_REF: u8 = 0x80;
const KEY: u8 = 0xfa;
const SHORT_REF: u8 = 0xfb;
const V3_KEYS: usize = 28;
const KEYS: &[&[u8]] = &[
    b"amount",
    b"from",
    b"to",
    b"id",
    b"nonce",
    b"publicKey",
    b"signature",
    b"network",
    b"type",
    b"version",
    b"fee",
    b"memo",
    b"hash",
    b"height",
    b"timestamp",
    b"validator",
    b"validatorId",
    b"chainId",
    b"transactions",
    b"stateRoot",
    b"votes",
    b"entry",
    b"proposal",
    b"proposer",
    b"eligible",
    b"block",
    b"reservation",
    b"previousHash",
    b"action",
    b"prevHash",
    b"txs",
];
const BLOB: u8 = 0xff;
const REF: u8 = 0xfe;
const TEXT: u8 = 0xfd;
const HEX: u8 = 0xfc;
const MAX_REFS: usize = 4096;
const MIN_BINARY: usize = 128;
const MAX_BINARY: usize = 65535;
const TEXT_LEN: std::ops::RangeInclusive<usize> = 5..=127;

// Only substitute exact, canonical Base64. Preserve the literal bytes for
// concatenated strings, noncanonical padding and malformed input.
// Wire bytes are public. Reuse one bounded allocation for all large
// fields in a record. Only initialized decoder output can be returned.
fn binary<'a>(part: &[u8], scratch: &'a mut Vec<u8>) -> Option<&'a [u8]> {
    if !part.len().is_multiple_of(4)
        || !(MIN_BINARY.div_ceil(3) * 4..=MAX_BINARY.div_ceil(3) * 4).contains(&part.len())
    {
        return None;
    }
    let decoded = part.len() / 4 * 3;
    scratch.reserve(decoded + part.len());
    let (raw, canonical) = scratch.spare_capacity_mut().split_at_mut(decoded);
    let bytes = STANDARD.decode(part, raw.as_out()).ok()?;
    ((MIN_BINARY..=MAX_BINARY).contains(&bytes.len())
        && STANDARD.encode(bytes, canonical.as_out()) == part)
        .then_some(bytes)
}

pub(crate) fn pack(raw: Vec<u8>) -> Result<Vec<u8>> {
    encode::<2>(raw)
}

pub(crate) fn snapshot31(raw: Vec<u8>) -> Result<Vec<u8>> {
    encode::<5>(raw)
}

pub(crate) fn journal(raw: Vec<u8>) -> Result<Vec<u8>> {
    encode::<10>(raw)
}

// A match must contain a complete 64-byte chunk of canonical Base64.
// Compare actual encoded bytes, never a hash alone. Keep the search bounded
// even when an entire record ends in the same repeating data.
#[derive(Default)]
struct Candidates<'a> {
    recent: VecDeque<(&'a [u8], u16)>,
}
impl<'a> Candidates<'a> {
    fn insert<const VERSION: u8>(&mut self, part: &'a [u8], id: u16) -> Option<(u16, usize)> {
        let mut best = None;
        let mut shortest = part.len();
        // Entries share the same encoded length and last 64 bytes.
        // Newest wins equal lengths. A longer match must agree just
        // before the current boundary. This probe cannot prove a match.
        for &(prior, index) in self.recent.iter().rev() {
            if shortest == 4 {
                break;
            }
            if shortest < part.len()
                && part[shortest - 4..shortest] != prior[shortest - 4..shortest]
            {
                continue;
            }
            let mut i = part.len();
            while i > 64 && part[i - 64..i] == prior[i - 64..i] {
                i -= 64;
            }
            if VERSION >= 5 {
                while i > 4 && part[i - 4..i] == prior[i - 4..i] {
                    i -= 4;
                }
            }
            if i < shortest {
                shortest = i;
                // The retained prefix must end at a complete Base64 quartet.
                best = Some((index, i / 4 * 3));
            }
        }
        let window = if VERSION >= 5 { LOOKBACK } else { 4 };
        if self.recent.len() == window {
            self.recent.pop_front();
        }
        self.recent.push_back((part, id));
        best
    }
}
// V6 checks opaque binary values for equal, aligned spans. A direct-mapped
// lookup can miss a duplicate on collision. A candidate cannot be referenced
// without comparing every byte. Only complete unpadded spans are reused.
// The record-local table and one bitmap are bounded, even on repeated bytes.
const TILE: usize = 192;

const SLOTS: usize = 16_384;

#[derive(Default)]
struct Tiles<'a> {
    slots: Vec<u16>,
    blobs: Vec<&'a [u8]>,
    used_second: bool,
}

impl<'a> Tiles<'a> {
    // Tiled data starts with the decoded length, then a bit per span. A set
    // bit indexes an earlier binary value at the same offset. A clear bit
    // stores a literal span. The last 1..=TILE bytes always stay literal.
    fn write_if_smaller(
        &mut self,
        part: &'a [u8],
        bytes: &[u8],
        id: u16,
        choice: frame_runs::Choice,
        out: &mut Vec<u8>,
        source: Option<&Dictionary>,
    ) -> bool {
        let tile = if source.is_some() {
            frame_delta::TILE
        } else {
            TILE
        };
        let width = tile / 3 * 4;
        let count = (bytes.len() - 1) / tile;
        if count == 0 {
            return false;
        }
        self.slots.resize(
            if source.is_some() {
                frame_delta::SLOTS
            } else {
                SLOTS
            },
            u16::MAX,
        );
        let mut ids = [u16::MAX; MAX_BINARY / frame_delta::TILE];
        let mut refined = [u16::MAX; MAX_BINARY / frame_delta::TILE];
        let extra = source.filter(|dict| choice.refine && dict.extended());
        let mut matched = 0;
        let mut extra_matches = false;
        for (i, slot) in ids[..count].iter_mut().enumerate() {
            let pos = i * width;
            let chunk = &part[pos..pos + width];
            let key = frame_delta::slot(chunk, i);
            let index = if source.is_some() { key } else { key >> 2 };
            let old = std::mem::replace(&mut self.slots[index], id);
            if let Some(blob) = self.blobs.get(usize::from(old))
                && blob.get(pos..pos + width) == Some(chunk)
            {
                *slot = old;
                matched += 1;
            } else if let Some(found) = source.and_then(|dict| dict.find_span(key, chunk, i)) {
                *slot = found;
                matched += 1;
            }
            if choice.refine {
                refined[i] = if *slot == u16::MAX
                    && let Some(found) = extra.and_then(|dict| dict.extra_span(key, chunk, i))
                {
                    extra_matches = true;
                    found
                } else {
                    *slot
                };
            }
        }
        self.blobs.resize(usize::from(id), &[]);
        self.blobs.push(part);

        let map_size = count.div_ceil(8);
        let tiled = 3 + map_size + bytes.len() - matched * (tile - 2);
        if choice.ranges
            && (matched != 0 || extra_matches)
            && let Some(source) = source
            && let Some(used_second) = (frame_runs::Spans {
                bytes,
                part,
                local: &self.blobs,
                source,
            })
            .write(
                &ids[..count],
                choice.refine.then_some(&refined[..count]),
                choice.tail,
                tiled.min(choice.threshold - 1),
                out,
            )
        {
            self.used_second |= used_second;
            return true;
        }
        if tiled >= choice.threshold {
            return false;
        }
        out.push(TILES);
        out.extend_from_slice(&(bytes.len() as u16).to_be_bytes());
        let map = out.len();
        out.resize(map + map_size, 0);
        // Copy each contiguous literal run once. Do not split long,
        // incompressible values into hundreds of tiny copies.
        let mut literal = 0;
        for (i, &source) in ids[..count].iter().enumerate() {
            if source != u16::MAX {
                out.extend_from_slice(&bytes[literal..i * tile]);
                out[map + i / 8] |= 1 << (i % 8);
                out.extend_from_slice(&source.to_be_bytes());
                literal = (i + 1) * tile;
            }
        }
        out.extend_from_slice(&bytes[literal..]);
        true
    }
}

fn read_tiles<'a>(
    n: usize,
    input: &'a [u8],
    limit: usize,
    out: &mut Vec<u8>,
    refs: &[std::ops::Range<usize>],
    binary_ids: &[bool],
    source: Option<&Dictionary>,
) -> Result<&'a [u8]> {
    let tile = if source.is_some() {
        frame_delta::TILE
    } else {
        TILE
    };
    let width = tile / 3 * 4;
    if n < MIN_BINARY || n <= tile || STANDARD.encoded_length(n) > limit - out.len() {
        return Err("Invalid binary span length".into());
    }
    let count = (n - 1) / tile;
    let (map, mut rest) = input
        .split_at_checked(count.div_ceil(8))
        .ok_or("Missing span map")?;
    if map.iter().all(|b| *b == 0)
        || (!count.is_multiple_of(8) && map[map.len() - 1] >> (count % 8) != 0)
    {
        return Err("Invalid binary span map".into());
    }
    let mut i = 0;
    while i <= count {
        if i < count && map[i / 8] & (1 << (i % 8)) != 0 {
            let (index, following) = rest.split_at_checked(2).ok_or("Missing span reference")?;
            let id = u16::from_be_bytes(index.try_into()?);
            if id >= frame_delta::BASE {
                let span = source
                    .and_then(|dict| dict.span(id, i))
                    .ok_or("Missing independent span")?;
                out.extend_from_slice(span);
                rest = following;
                i += 1;
                continue;
            }
            let id = usize::from(id);
            let prior = refs.get(id).ok_or("Unknown span reference")?;
            if binary_ids.get(id) != Some(&true) || prior.len() < (i + 1) * width {
                return Err("Invalid binary span source".into());
            }
            let from = prior.start + i * width;
            if out[from + width - 1] == b'=' {
                return Err("Padded span source".into());
            }
            out.extend_from_within(from..from + width);
            rest = following;
            i += 1;
        } else {
            let start = i * tile;
            i += 1;
            while i <= count && (i == count || map[i / 8] & (1 << (i % 8)) == 0) {
                i += 1;
            }
            let size = (i * tile).min(n) - start;
            let (literal, following) =
                rest.split_at_checked(size).ok_or("Truncated binary span")?;
            let start = out.len();
            out.resize(start + STANDARD.encoded_length(size), 0);
            let _ = STANDARD.encode(literal, out[start..].as_out());
            rest = following;
        }
    }
    Ok(rest)
}

fn encode<const VERSION: u8>(raw: Vec<u8>) -> Result<Vec<u8>> {
    encode_with::<VERSION>(raw, None)
}

pub(crate) fn delta(raw: Vec<u8>, source: &Dictionary) -> Result<Vec<u8>> {
    encode_live::<10>(raw, Some(source), true)
}

#[cfg(test)]
pub(crate) fn build39_delta(raw: Vec<u8>, source: &Dictionary) -> Result<Vec<u8>> {
    encode_with::<10>(raw, Some(source))
}

#[cfg(test)]
pub(crate) fn previous_delta(raw: Vec<u8>, source: &Dictionary) -> Result<Vec<u8>> {
    encode_with::<10>(raw, Some(source.primary()))
}

#[cfg(test)]
pub(crate) fn legacy(raw: Vec<u8>, source: Option<&Dictionary>) -> Result<Vec<u8>> {
    if source.is_some() {
        encode_with::<9>(raw, source)
    } else {
        encode::<7>(raw)
    }
}

#[cfg(test)]
pub(crate) fn delta_v8(raw: Vec<u8>, source: &Dictionary) -> Result<Vec<u8>> {
    encode_with::<7>(raw, Some(source))
}

pub(crate) fn needs_second(frame: &[u8]) -> bool {
    frame.starts_with(V11)
}

pub(crate) fn needs_source(frame: &[u8]) -> bool {
    frame.starts_with(V11)
        || frame.starts_with(V8)
        || frame.starts_with(V9)
        || (frame.starts_with(V10) && frame.get(V10.len()) == Some(&1))
}

fn encode_with<const VERSION: u8>(raw: Vec<u8>, source: Option<&Dictionary>) -> Result<Vec<u8>> {
    encode_live::<VERSION>(raw, source, false)
}

fn encode_live<const VERSION: u8>(
    raw: Vec<u8>,
    source: Option<&Dictionary>,
    refine: bool,
) -> Result<Vec<u8>> {
    // Reserved tag bytes cannot occur in UTF-8. Quote boundaries are just
    // cheap candidate ranges, including when a quote is escaped.
    let text = std::str::from_utf8(&raw)?;
    let mut out = Vec::with_capacity(raw.len());
    out.extend_from_slice(match VERSION {
        2 => V2,
        3 => V3,
        4 => V4,
        5 => V5,
        6 => V6,
        7 | 9 | 10 if source.is_some() => V8,
        7 | 10 => V7,
        _ => return Err("Invalid journal format".into()),
    });
    let keys = if VERSION >= 4 { KEYS } else { &KEYS[..V3_KEYS] };
    let mut upgraded = false;
    let mut extended = false;
    let mut tails: HashMap<_, Candidates<'_>> = HashMap::new();
    let mut tiles = Tiles::default();
    let mut scratch = Vec::new();
    let mut previous_key = None;
    let mut fields = HashMap::new();
    let mut count = 0usize;
    let mut last = 0;
    let mut start = 0;
    for (i, _) in text.match_indices('"') {
        let part = &raw[start..i];
        let begin = start;
        start = i + 1;
        // A marker consumes the colon after a closing quote. The next
        // range can include that colon plus a number or nested structure.
        if begin < last {
            continue;
        }
        let field = previous_key.take();
        if VERSION >= 3
            && begin > last
            && raw.get(i + 1) == Some(&b':')
            && let Some(k) = keys.iter().position(|&key| key == part)
        {
            let prefix = &raw[last..begin - 1];
            let mark = if VERSION >= 7 { punctuation(prefix) } else { 0 };
            let id = k as u8 | (mark << 5);
            out.extend_from_slice(&prefix[..prefix.len() - PUNCTUATION[mark as usize].len()]);
            out.extend_from_slice(&[KEY, id]);
            previous_key = Some(id);
            last = i + 2;
            if VERSION == 10
                && source.is_none()
                && part == b"reservation"
                && let Some((sum, len)) = frame_runs::reservation(&raw[last..])
            {
                out.push(RUNS);
                out.extend_from_slice(&sum);
                last += len;
                previous_key = None;
                upgraded = true;
            }
            continue;
        }
        if part.len() < 5 || count == MAX_REFS {
            continue;
        }

        // Only large fields use a short prefix in the index. A collision
        // can cost space, never authorize a reference without full equality.
        let key = (
            part.len(),
            if part.len() > 4096 { &part[..24] } else { part },
        );
        if let Some(&(prior, id)) = fields.get(&key)
            && prior == part
        {
            // For "field":"value" store the previous key marker and a
            // single index, including both literal quotes in its expansion.
            if VERSION >= 4
                && id <= 255
                && begin == last + 1
                && let Some(k) = field
            {
                out.truncate(out.len() - 2);
                out.extend_from_slice(&[KEY, k | QUOTED_REF, id as u8]);
                last = i + 1;
                continue;
            }
            out.extend_from_slice(&raw[last..begin]);
            if VERSION >= 3 && id <= 255 {
                out.extend_from_slice(&[SHORT_REF, id as u8]);
            } else {
                out.push(REF);
                out.extend_from_slice(&u16::to_be_bytes(id));
            }
            last = i;
            continue;
        }
        if TEXT_LEN.contains(&part.len()) {
            out.extend_from_slice(&raw[last..begin]);
            let mut digest = [0u8; 32];
            if part.len() == 64 && HEXLOWER.decode_mut(part, &mut digest).is_ok() {
                out.push(HEX);
                out.extend_from_slice(&digest);
            } else if VERSION >= 6
                && part.len() == 64
                && HEXUPPER.decode_mut(part, &mut digest).is_ok()
            {
                out.push(UPPER);
                out.extend_from_slice(&digest);
            } else {
                out.extend_from_slice(&[TEXT, part.len() as u8]);
                out.extend_from_slice(part);
            }
        } else if let Some(bytes) = binary(part, &mut scratch) {
            out.extend_from_slice(&raw[last..begin]);
            let tail = if VERSION >= 4 {
                tails
                    .entry((part.len(), &part[part.len() - 64..]))
                    .or_default()
                    .insert::<VERSION>(part, count as u16)
            } else {
                None
            };
            let best = tail.map_or(bytes.len() + 3, |(_, prefix)| prefix + 5);
            let key = source.and_then(|dict| dict.find_key(part));
            let independent = if VERSION >= 9 && key.is_none() {
                source.and_then(|dict| dict.shorter_tail(part, best))
            } else {
                None
            };
            // Give the old tiled encoding priority on a tie. Preserve V8
            // byte for byte unless a source suffix is strictly smaller.
            let threshold = independent.map_or(best, |(_, prefix)| prefix + 6);
            let tag = out.len();
            let choice = frame_runs::Choice {
                threshold,
                ranges: VERSION == 10 && source.is_some(),
                refine,
                tail: independent.or(tail),
            };
            if let Some(id) = key {
                out.extend_from_slice(&[SOURCE_KEY, id]);
            } else if VERSION >= 6
                && tiles.write_if_smaller(part, bytes, count as u16, choice, &mut out, source)
            {
                upgraded |= out[tag] == RUNS;
            } else if let Some((id, prefix)) = independent.or(tail) {
                if independent.is_some() {
                    out[..V9.len()].copy_from_slice(V9);
                }
                out.push(TAIL);
                out.extend_from_slice(&id.to_be_bytes());
                out.extend_from_slice(&(prefix as u16).to_be_bytes());
                out.extend_from_slice(&bytes[..prefix]);
            } else {
                out.push(BLOB);
                out.extend_from_slice(&(bytes.len() as u16).to_be_bytes());
                out.extend_from_slice(bytes);
            }
            if matches!(out[tag], TAIL | RUNS)
                && independent.is_some_and(|(id, _)| source.is_some_and(|dict| dict.uses_extra(id)))
            {
                extended = true;
            }
        } else {
            continue;
        }
        last = i;
        fields.insert(key, (part, count as u16));
        count += 1;
    }
    out.extend_from_slice(&raw[last..]);
    if upgraded {
        out[..V10.len()].copy_from_slice(V10);
        out.insert(V10.len(), u8::from(source.is_some()));
    }
    if extended || tiles.used_second {
        let mode = out[4];
        out[..V11.len()].copy_from_slice(V11);
        out.insert(V11.len(), mode);
    }
    Ok(if out.len() < raw.len() { out } else { raw })
}

pub(crate) fn unpack(stored: &[u8], limit: usize) -> Result<Cow<'_, [u8]>> {
    unpack_with(stored, limit, None)
}

pub(crate) fn unpack_with<'a>(
    stored: &'a [u8],
    limit: usize,
    source: Option<&Dictionary>,
) -> Result<Cow<'a, [u8]>> {
    if stored.len() > limit {
        return Err("Oversized record".into());
    }
    let extended = stored.starts_with(V11);
    let source = if extended {
        if !source.is_some_and(Dictionary::extended)
            || !matches!(stored.get(V11.len()), Some(9 | 10))
        {
            return Err("Invalid or missing second journal source".into());
        }
        source
    } else {
        source.map(Dictionary::primary)
    };
    let mode = if extended { stored[V11.len()] } else { 0 };
    let v10 = mode == 10 || stored.starts_with(V10);
    let start = V10.len() + usize::from(extended);
    if v10 && (!matches!(stored.get(start), Some(0 | 1)) || (extended && stored[start] != 1)) {
        return Err("Invalid range mode".into());
    }
    let mut used_second = false;
    let mut expanded_ranges = false;
    let v9 = mode == 9 || stored.starts_with(V9);
    let mut external_tail = false;
    let v8 = needs_source(stored);
    let source = if v8 {
        Some(source.ok_or("Missing V8 source")?)
    } else {
        None
    };
    let v7 = v10 || v8 || stored.starts_with(V7);
    let v6 = v7 || stored.starts_with(V6);
    let v5 = v6 || stored.starts_with(V5);
    let v4 = v5 || stored.starts_with(V4);
    let keys = if v4 { KEYS } else { &KEYS[..V3_KEYS] };
    let v3 = v4 || stored.starts_with(V3);
    let (mut input, v2) = if v10 {
        (&stored[start + 1..], true)
    } else if v9 {
        (&stored[start..], true)
    } else if let Some(body) = stored.strip_prefix(V8) {
        (body, true)
    } else if let Some(body) = stored.strip_prefix(V7) {
        (body, true)
    } else if let Some(body) = stored.strip_prefix(V6) {
        (body, true)
    } else if let Some(body) = stored.strip_prefix(V5) {
        (body, true)
    } else if let Some(body) = stored.strip_prefix(V4) {
        (body, true)
    } else if let Some(body) = stored.strip_prefix(V3) {
        (body, true)
    } else if let Some(body) = stored.strip_prefix(V2) {
        (body, true)
    } else if let Some(body) = stored.strip_prefix(V1) {
        (body, false)
    } else if stored.first() == Some(&BLOB) {
        return Err("Unknown journal encoding".into());
    } else {
        return Ok(Cow::Borrowed(stored));
    };
    let mut out = Vec::with_capacity(stored.len().saturating_mul(4).div_ceil(3).min(limit));
    let mut refs = Vec::<std::ops::Range<usize>>::new();
    let mut binary_ids = Vec::new();
    let mut has_key = false;
    while !input.is_empty() {
        let i = input.iter().position(|&v| v >= RUNS).unwrap_or(input.len());
        if i > limit - out.len() {
            return Err("Expanded journal limit".into());
        }
        out.extend_from_slice(&input[..i]);
        input = &input[i..];
        if input.is_empty() {
            break;
        }
        let start = out.len();
        let is_binary = matches!(input[0], BLOB | TAIL | TILES | SOURCE_KEY | RUNS);
        match input {
            [KEY, id, rest @ ..] if v3 => {
                let quoted = v4 && id & QUOTED_REF != 0;
                let key_id = if quoted { id & !QUOTED_REF } else { *id };
                let (prefix, key_id) = if v7 {
                    (PUNCTUATION[(key_id >> 5) as usize], key_id & FIELD_MASK)
                } else {
                    (PUNCTUATION[0], key_id)
                };
                let key = keys
                    .get(usize::from(key_id))
                    .ok_or("Unknown field marker")?;
                if prefix.len() + key.len() + 3 > limit - start {
                    return Err("Expanded field limit".into());
                }
                out.extend_from_slice(prefix);
                out.push(b'"');
                out.extend_from_slice(key);
                out.extend_from_slice(b"\":");
                has_key = true;
                input = rest;
                if quoted {
                    let (index, following) =
                        rest.split_first().ok_or("Missing quoted reference")?;
                    let range = refs
                        .get(usize::from(*index))
                        .ok_or("Invalid quoted reference")?
                        .clone();
                    if range.len() + 2 > limit - out.len() {
                        return Err("Expanded quoted reference limit".into());
                    }
                    out.push(b'"');
                    out.extend_from_within(range);
                    out.push(b'"');
                    input = following;
                }
                continue;
            }
            [SHORT_REF, id, rest @ ..] if v3 => {
                let range = refs
                    .get(usize::from(*id))
                    .ok_or("Unknown short reference")?
                    .clone();
                if range.len() > limit - start {
                    return Err("Expanded journal limit".into());
                }
                out.extend_from_within(range);
                input = rest;
                continue;
            }
            [REF, hi, lo, rest @ ..] => {
                let id = u16::from_be_bytes([*hi, *lo]) as usize;
                let range = refs.get(id).ok_or("Unknown binary reference")?.clone();
                if range.len() > limit - start {
                    return Err("Expanded journal limit".into());
                }
                out.extend_from_within(range);
                input = rest;
                continue;
            }
            [RUNS, rest @ ..] if v10 => {
                expanded_ranges = true;
                if let Some(dict) = source {
                    input = frame_runs::read(
                        rest,
                        limit,
                        &mut out,
                        &refs,
                        &binary_ids,
                        dict,
                        &mut used_second,
                    )?;
                } else {
                    let (sum, following) = rest
                        .split_at_checked(32)
                        .ok_or("Truncated reservation checksum")?;
                    let text = serde_json::to_vec(sum)?;
                    if text.len() > limit - start {
                        return Err("Oversized reservation checksum".into());
                    }
                    out.extend_from_slice(&text);
                    input = following;
                    continue;
                }
            }
            [TAIL, hi, lo, a, b, rest @ ..] if (v9 || (v10 && v8)) && *hi >= 0x80 => {
                let id = u16::from_be_bytes([*hi, *lo]);
                let n = usize::from(u16::from_be_bytes([*a, *b]));
                let prior = source
                    .and_then(|dict| dict.value(id))
                    .ok_or("Unknown independent suffix")?;
                let len = STANDARD.encoded_length(n);
                if n == 0
                    || !n.is_multiple_of(3)
                    || n > rest.len()
                    || len + 64 > prior.len()
                    || prior.len() > limit - start
                {
                    return Err("Invalid independent suffix".into());
                }
                out.resize(start + len, 0);
                let _ = STANDARD.encode(&rest[..n], out[start..].as_out());
                out.extend_from_slice(&prior[len..]);
                input = &rest[n..];
                external_tail = true;
                used_second |= source.is_some_and(|dict| dict.uses_extra(id));
            }
            [TAIL, hi, lo, a, b, rest @ ..] if v4 => {
                let id = usize::from(u16::from_be_bytes([*hi, *lo]));
                let n = usize::from(u16::from_be_bytes([*a, *b]));
                let source = refs.get(id).ok_or("Unknown binary tail")?;
                if binary_ids.get(id) != Some(&true)
                    || n == 0
                    || !n.is_multiple_of(3)
                    || n > rest.len()
                    || source.len() > limit - start
                {
                    return Err("Invalid binary tail".into());
                }
                let len = STANDARD.encoded_length(n);
                if len + 64 > source.len() || (!v5 && !(source.len() - len).is_multiple_of(64)) {
                    return Err("Invalid binary tail boundary".into());
                }
                out.resize(start + len, 0);
                let _ = STANDARD.encode(&rest[..n], out[start..].as_out());
                out.extend_from_within(source.start + len..source.end);
                input = &rest[n..];
            }
            [SOURCE_KEY, id, rest @ ..] if v8 => {
                let key = source
                    .and_then(|dict| dict.primary().key(*id))
                    .ok_or("Unknown source key")?;
                if key.len() > limit - start {
                    return Err("Expanded independent key limit".into());
                }
                out.extend_from_slice(key);
                input = rest;
            }
            [TILES, hi, lo, rest @ ..] if v6 => {
                input = read_tiles(
                    usize::from(u16::from_be_bytes([*hi, *lo])),
                    rest,
                    limit,
                    &mut out,
                    &refs,
                    &binary_ids,
                    source.map(Dictionary::primary),
                )?;
            }
            [BLOB, hi, lo, rest @ ..] => {
                let n = u16::from_be_bytes([*hi, *lo]) as usize;
                let len = STANDARD.encoded_length(n);
                if !(MIN_BINARY..=rest.len()).contains(&n) || len > limit - start {
                    return Err("Invalid binary length".into());
                }
                out.resize(start + len, 0);
                let _ = STANDARD.encode(&rest[..n], out[start..].as_out());
                input = &rest[n..];
            }
            [TEXT, n, rest @ ..] if v2 => {
                let n = usize::from(*n);
                if !TEXT_LEN.contains(&n) || n > rest.len() || n > limit - start {
                    return Err("Invalid text length".into());
                }
                std::str::from_utf8(&rest[..n])?;
                out.extend_from_slice(&rest[..n]);
                input = &rest[n..];
            }
            [UPPER, rest @ ..] if v6 && rest.len() >= 32 && limit - start >= 64 => {
                out.resize(start + 64, 0);
                HEXUPPER.encode_mut(&rest[..32], &mut out[start..]);
                input = &rest[32..];
            }
            [HEX, rest @ ..] if v2 && rest.len() >= 32 && limit - start >= 64 => {
                out.resize(start + 64, 0);
                HEXLOWER.encode_mut(&rest[..32], &mut out[start..]);
                input = &rest[32..];
            }
            _ => return Err("Invalid or truncated journal marker".into()),
        }
        if refs.len() >= MAX_REFS {
            return Err("Journal dictionary limit".into());
        }
        refs.push(start..out.len());
        if v4 {
            binary_ids.push(is_binary);
        }
    }
    if extended && !used_second {
        return Err("Unused second journal source".into());
    }
    if v10 && !expanded_ranges {
        return Err("Empty range frame".into());
    }
    if v9 && !external_tail {
        return Err("Missing independent suffix".into());
    }
    if refs.is_empty() && !has_key {
        return Err("Empty packed frame".into());
    }
    Ok(Cow::Owned(out))
}

#[cfg(test)]
mod tests {
    use super::*;
    use data_encoding::BASE64;
    #[test]
    fn frame_roundtrip_including_binary_markers_and_unicode() -> Result<()> {
        let key = BASE64.encode(&[0xfe; 2001]);
        let signature = BASE64.encode(&[0xff; 38974]);
        let payment = serde_json::json!({"key":key, "signature":signature,"memo":"টাকা \"hello\""});
        let json = serde_json::to_vec(&vec![payment; 8])?;
        let frame = pack(json.clone())?;
        assert!(frame.len() < json.len() / 5);
        assert_eq!(&*unpack(&frame, json.len())?, json);
        assert!(unpack(&frame, json.len() - 1).is_err());
        assert_eq!(&*unpack(&json, json.len())?, json);
        Ok(())
    }
    #[test]
    fn old_frames_and_compact_metadata_expand_to_identical_bytes() -> Result<()> {
        let bytes = [0xfb; 2001];
        let before = b"[\"";
        let after = b"\",\"";
        let mut v1 = [
            V1,
            before,
            &[BLOB],
            &(bytes.len() as u16).to_be_bytes(),
            &bytes,
            after,
        ]
        .concat();
        v1.extend_from_slice(&[REF, 0, 0, b'"', b']']);
        let doc = serde_json::to_vec(&[BASE64.encode(&bytes), BASE64.encode(&bytes)])?;
        assert_eq!(unpack(&v1, doc.len())?.as_ref(), doc);
        // A short field and a larger binary field each share a prefix with
        // a different same-sized value. Neither may be replaced by the other.
        let id = "ab".repeat(32);
        let id2 = format!("{}cd", "ab".repeat(31));
        let mut other = bytes;
        other[2000] ^= 1;
        let record = serde_json::json!({
            "action": "transfer", "network":id, "id":id2, "publicKey":BASE64.encode(&bytes),
            "third":BASE64.encode(&other), "to":"OTH☃", "expense":"5.25"
        });
        let multi = serde_json::to_vec(&vec![record; 16])?;
        let frame = pack(multi.clone())?;
        assert!(frame.starts_with(V2));
        assert!(frame.len() < multi.len() / 8);
        assert_eq!(unpack(&frame, multi.len())?.as_ref(), multi);
        let mut sig = vec![0x45; 38974];
        let first = BASE64.encode(&sig);
        sig[3000] ^= 1;
        let collision = serde_json::to_vec(&[first, BASE64.encode(&sig)])?;
        let frame = pack(collision.clone())?;
        assert_eq!(unpack(&frame, collision.len())?.as_ref(), collision);
        Ok(())
    }

    #[test]
    fn compact_fields_preserve_all_padding_forms_and_noncanonical_input() -> Result<()> {
        let mut scratch = Vec::new();
        for len in [128, 129, 130, 2001, 38974, 65535, 65534, 128] {
            let bytes = vec![7; len];
            let wire = BASE64.encode(&bytes);
            assert_eq!(
                binary(wire.as_bytes(), &mut scratch),
                Some(bytes.as_slice())
            );
        }
        let bad = [
            format!("{}AB==", "A".repeat(172)),     // Nonzero trailing bits.
            format!("{}AA=A", "A".repeat(172)),     // Interior padding.
            format!("{}AA==AAAA", "A".repeat(172)), // Concatenated strings.
            format!("{}AAA", "A".repeat(172)),      // Missing padding.
            format!("{}A===", "A".repeat(172)),
        ];
        for value in &bad {
            assert!(binary(value.as_bytes(), &mut scratch).is_none());
        }
        let raw = serde_json::to_vec(&(bad, BASE64.encode(&[0xfc; 256])))?;
        assert_eq!(unpack(&pack(raw.clone())?, raw.len())?.as_ref(), raw);
        Ok(())
    }

    #[test]
    fn metadata_markers_reject_truncation_expansion_and_cross_version_use() -> Result<()> {
        for suffix in [
            &[TEXT][..],
            &[TEXT, 5, 0],
            &[TEXT, 4, 1, 2, 3, 4],
            &[HEX, 0, 0],
            &[REF, 0, 0],
            &[TEXT, 5, 0, 0, 0, 0, 0xff],
        ] {
            assert!(unpack(&[V2, suffix].concat(), 4096).is_err());
        }
        let repeated = [V2, &[HEX], &[1; 32], &[REF, 0, 0]].concat();
        assert!(unpack(&repeated, 127).is_err());
        assert_eq!(unpack(&repeated, 128)?.as_ref(), "01".repeat(64).as_bytes());
        assert!(unpack(&[V1, &repeated[V2.len()..]].concat(), 128).is_err());
        let many = [V2, &[TEXT, 5, 1, 2, 3, 4, 5].repeat(MAX_REFS + 1)].concat();
        assert!(unpack(&many, many.len()).is_err());
        Ok(())
    }

    #[test]
    fn malformed_lengths_and_references_fail_closed() {
        for suffix in [
            &[REF, 0, 0][..],
            &[BLOB],
            &[BLOB, 0, 1, 0],
            &[BLOB, 255, 255],
            &[0],
        ] {
            assert!(unpack(&[V1, suffix].concat(), 4096).is_err());
        }
        assert!(unpack(b"\xffOTH\x03", 4096).is_err());
    }
    #[test]
    fn journal_keys_preserve_pinned_archive_and_escape_boundaries() -> Result<()> {
        let parts = serde_json::json!({"from":"OTHxyzSomeKey","amount":99,"signature":BASE64.encode(&[0xfb;38974]),"memo":"escaped \"from\": 💡","to":"OTHxyzSomeKey","type":"transfer","nonce":1});
        let raw = serde_json::to_vec(&vec![parts; 32])?;
        let old = pack(raw.clone())?;
        let compact = journal(raw.clone())?;
        assert!(old.starts_with(V2));
        assert!(compact.starts_with(V7));
        assert!(compact.len() < old.len());
        for frame in [old, compact] {
            assert_eq!(unpack(&frame, raw.len())?.as_ref(), raw);
            assert!(unpack(&frame, raw.len() - 1).is_err());
        }
        let many: Vec<_> = (0..300).map(|i| format!("value{i:05}")).collect();
        let raw = serde_json::to_vec(&[&many, &many])?;
        assert_eq!(unpack(&journal(raw.clone())?, raw.len())?.as_ref(), raw);
        Ok(())
    }
    #[test]
    fn key_marker_before_long_scalar_keeps_literal_colon_unique() -> Result<()> {
        let doc = serde_json::json!({"nonce":12937292,"amount":99999999999u64,"hash":null,
           "timestamp":1234567890123u64,"entry":false,"signature":"x".repeat(33),"proposal":{"id":1}});
        let bytes = serde_json::to_vec(&doc)?;
        let frame = journal(bytes.clone())?;
        assert!(frame.starts_with(V7));
        assert_eq!(&*unpack(&frame, bytes.len())?, bytes);
        Ok(())
    }
    #[test]
    fn v3_keys_and_ranges_fail_closed() {
        for marker in [KEY, SHORT_REF] {
            for header in [V1, V2] {
                assert!(unpack(&[header, &[marker, 0]].concat(), 1024).is_err());
            }
            assert!(unpack(&[V3, &[marker]].concat(), 1024).is_err());
            assert!(unpack(&[V3, &[marker, 255]].concat(), 1024).is_err());
        }
        let repeated = [V3, &[KEY, 0].repeat(50)].concat();
        assert!(unpack(&repeated, 449).is_err());
        assert_eq!(unpack(&repeated, 450).unwrap().len(), 450);
    }
    #[test]
    fn v4_binary_tails_roundtrip_all_padding_forms_and_chained_matches() -> Result<()> {
        for n in [128, 129, 130, 2001, 38974, 65535] {
            let mut bytes = vec![0xff; n];
            let mut rows = Vec::new();
            for i in 0..9 {
                bytes[0] = i;
                bytes[16] ^= 3;
                rows.push(serde_json::json!({"signature":BASE64.encode(&bytes),
                    "memo":"shared text \"value\" 🎁","network":"cc".repeat(32)}));
            }
            // A complete repeat can also point to a previously reconstructed tail.
            rows.push(rows[8].clone());
            let raw = serde_json::to_vec(&rows)?;
            let old = encode::<3>(raw.clone())?;
            let packed = encode::<4>(raw.clone())?;
            assert!(old.starts_with(V3));
            assert!(packed.starts_with(V4));
            assert!(packed.len() < old.len());
            assert_eq!(unpack(&old, raw.len())?.as_ref(), raw);
            assert_eq!(unpack(&packed, raw.len())?.as_ref(), raw);
            let current = journal(raw.clone())?;
            assert_eq!(unpack(&current, raw.len())?.as_ref(), raw);
            assert!(current.len() <= packed.len());
            assert_eq!(journal(raw.clone())?, current);
            assert!(unpack(&packed, raw.len() - 1).is_err());
        }
        Ok(())
    }

    #[test]
    fn v4_rejects_truncated_wrong_kind_forward_and_unaligned_tail_references() -> Result<()> {
        let first = [V4, &[BLOB, 0, 144], &[0x7a; 144]].concat();
        let valid = [first.as_slice(), &[TAIL, 0, 0, 0, 48], &[0x7b; 48]].concat();
        let mut changed = [0x7a; 144];
        changed[..48].fill(0x7b);
        let original = BASE64.encode(&[0x7a; 144]) + &BASE64.encode(&changed);
        assert_eq!(unpack(&valid, 384)?.as_ref(), original.as_bytes());
        assert!(unpack(&valid, 383).is_err());
        for end in first.len() + 1..valid.len() {
            assert!(unpack(&valid[..end], 384).is_err());
        }
        for tail in [
            [TAIL, 0, 0, 0, 0],
            [TAIL, 0, 0, 0, 47],
            [TAIL, 0, 0, 0, 51],
            [TAIL, 0, 0, 0, 144],
            [TAIL, 0, 1, 0, 48],
            [TAIL, 255, 255, 0, 48],
        ] {
            let bad = [first.as_slice(), &tail, &[1; 144]].concat();
            assert!(unpack(&bad, 2048).is_err());
        }
        let text_source = [V4, &[TEXT, 68], &[b'x'; 68], &[TAIL, 0, 0, 0, 3, 1, 2, 3]].concat();
        assert!(unpack(&text_source, 256).is_err());
        for version in [V1, V2, V3] {
            assert!(unpack(&[version, &valid[V4.len()..]].concat(), 384).is_err());
        }
        Ok(())
    }
    #[test]
    fn v4_quoted_field_references_obey_legacy_and_expansion_limits() -> Result<()> {
        let prefix = [V4, &[TEXT, 5], b"first"].concat();
        let good = [prefix.as_slice(), &[KEY, QUOTED_REF, 0]].concat();
        let expected = br#"first"amount":"first""#;
        assert_eq!(unpack(&good, expected.len())?.as_ref(), expected);
        assert!(unpack(&good, expected.len() - 1).is_err());
        assert!(unpack(&good[..good.len() - 1], 64).is_err());
        assert!(unpack(&[prefix.as_slice(), &[KEY, QUOTED_REF, 1]].concat(), 64).is_err());
        assert!(unpack(&[V3, &good[V4.len()..]].concat(), 64).is_err());
        assert!(unpack(&[V3, &[KEY, V3_KEYS as u8]].concat(), 64).is_err());
        assert_eq!(
            unpack(&[V4, &[KEY, V3_KEYS as u8]].concat(), 64)?.as_ref(),
            br#""action":"#
        );
        Ok(())
    }

    #[test]
    fn v11_uses_only_the_first_dependent_dictionary_and_rejects_missing_sources() -> Result<()> {
        let source = |byte| {
            serde_json::json!({
                "publicKey":BASE64.encode(&[42;2001]),
                "signature":BASE64.encode(&vec![byte;38974]),
            })
        };
        let base = std::sync::Arc::new(Dictionary::from_rows(&[source(1u8)]).unwrap());
        let next = std::sync::Arc::new(Dictionary::extend(&base, &[source(2u8)]).unwrap());
        assert!(Dictionary::extend(&next, &[source(3u8)]).is_none());
        assert!(Dictionary::extend(&base, &[]).is_none());
        let mut bytes = vec![2; 38974];
        bytes[..153].fill(13);
        let raw = serde_json::to_vec(&BASE64.encode(&bytes))?;
        let prior = previous_delta(raw.clone(), &next)?;
        let packed = delta(raw.clone(), &next)?;
        assert!(needs_second(&packed));
        assert!(packed.len() < prior.len());
        for stored in [&prior, &packed] {
            assert_eq!(unpack_with(stored, raw.len(), Some(&next))?.as_ref(), raw);
        }
        assert!(unpack(&packed, raw.len()).is_err());
        assert!(unpack_with(&packed, raw.len(), Some(&base)).is_err());
        assert!(unpack_with(&packed, raw.len() - 1, Some(&next)).is_err());
        for n in 4..8 {
            assert!(unpack_with(&packed[..n], raw.len(), Some(&next)).is_err());
        }
        let mut old = packed.clone();
        old.remove(4);
        assert!(unpack_with(&old, raw.len(), Some(&next)).is_err());
        let mut retagged = packed.clone();
        let offset = retagged.iter().position(|&b| b == TAIL).unwrap();
        retagged[offset + 2] = 1;
        assert!(unpack_with(&retagged, raw.len(), Some(&next)).is_err());
        let mut unsupported = packed;
        unsupported[5] = 8;
        assert!(unpack_with(&unsupported, raw.len(), Some(&next)).is_err());
        Ok(())
    }

    #[test]
    fn v11_second_source_ranges_and_exact_opaque_edges() -> Result<()> {
        let row = |byte| {
            serde_json::json!({
                "publicKey":BASE64.encode(&[41;2001]),
                "signature":BASE64.encode(&vec![byte;38974]),
            })
        };
        let base = std::sync::Arc::new(Dictionary::from_rows(&[row(1u8)]).unwrap());
        let next = Dictionary::extend(&base, &[row(2u8)]).unwrap();
        let mut bytes = vec![17; 38974];
        bytes[39..513].fill(2);
        bytes[544..803].fill(1);
        bytes[1094..1473].fill(2);
        let raw = serde_json::to_vec(&BASE64.encode(&bytes))?;
        let prior = build39_delta(raw.clone(), &next)?;
        let packed = delta(raw.clone(), &next)?;
        assert_eq!(&packed[..8], &[V11, &[10, 1, b'"']].concat());
        assert_eq!(packed[8], RUNS);
        assert_eq!(packed[11], 3);
        assert_eq!(&packed[12..18], &[0, 39, 2, 1, 0x80, 3]);
        assert!(packed.len() + 800 < prior.len());
        assert_eq!(unpack_with(&packed, raw.len(), Some(&next))?.as_ref(), raw);
        assert!(unpack_with(&packed, raw.len(), Some(&base)).is_err());
        assert!(unpack_with(&packed, raw.len() - 1, Some(&next)).is_err());
        let mut bad = packed.clone();
        bad[17] = 4;
        assert!(unpack_with(&bad, raw.len(), Some(&next)).is_err());
        // A secondary reference can never masquerade as a primary frame.
        bad = packed;
        bad.remove(4);
        assert!(unpack_with(&bad, raw.len(), Some(&next)).is_err());
        Ok(())
    }

    #[test]
    fn v11_extended_ranges_keep_a_strict_size_limit() -> Result<()> {
        let row = |byte| {
            serde_json::json!({
                "publicKey":BASE64.encode(&[31;2001]),
                "signature":BASE64.encode(&vec![byte;38974]),
            })
        };
        let base = std::sync::Arc::new(Dictionary::from_rows(&[row(9u8)]).unwrap());
        let next = Dictionary::extend(&base, &[row(8u8)]).unwrap();
        for n in [128, 192, 193, 38972, 38973, 38974, 38975, 65535] {
            let mut bytes = vec![7; n];
            for (i, range) in bytes.chunks_mut(96).enumerate() {
                if i.is_multiple_of(3) {
                    range.fill(8);
                }
            }
            if n > 512 {
                bytes[199..507].fill(9);
            }
            let mut alternate = bytes.clone();
            alternate[125] ^= 1;
            let raw = serde_json::to_vec(&[BASE64.encode(&bytes), BASE64.encode(&alternate)])?;
            let old = build39_delta(raw.clone(), &next)?;
            let packed = delta(raw.clone(), &next)?;
            assert!(packed.len() <= old.len());
            assert_eq!(unpack_with(&old, raw.len(), Some(&next))?.as_ref(), raw);
            assert_eq!(unpack_with(&packed, raw.len(), Some(&next))?.as_ref(), raw);
        }
        Ok(())
    }

    #[test]
    fn v10_exact_opaque_runs_and_reservation_bytes() -> Result<()> {
        let a = vec![41; 38974];
        let rows = vec![
            serde_json::json!({"publicKey":BASE64.encode(&[42;2001]),"signature":BASE64.encode(&a)}),
        ];
        let dict = Dictionary::from_rows(&rows).unwrap();
        let mut b = a;
        b[..70].fill(17);
        b[7680..7800].fill(18);
        let mut c = b.clone();
        c[12500..13200].fill(43);
        *c.last_mut().unwrap() = 71;
        let raw = serde_json::to_vec(&[BASE64.encode(&b), BASE64.encode(&c)])?;
        let prior = legacy(raw.clone(), Some(&dict))?;
        let packed = delta(raw.clone(), &dict)?;
        assert!(packed.starts_with(V10));
        assert!(needs_source(&packed));
        assert!(packed.len() < prior.len());
        assert_eq!(unpack_with(&packed, raw.len(), Some(&dict))?.as_ref(), raw);
        assert!(unpack_with(&packed, raw.len() - 1, Some(&dict)).is_err());
        assert!(unpack(&packed, raw.len()).is_err());
        let sample =
            serde_json::to_vec(&serde_json::json!({"reservation":vec![205u8;32],"votes":[] }))?;
        let checksum = journal(sample.clone())?;
        assert!(checksum.starts_with(V10) && !needs_source(&checksum));
        assert_eq!(unpack(&checksum, sample.len())?.as_ref(), sample);
        assert!(unpack(&checksum, sample.len() - 1).is_err());
        let text = b"{\"reservation\":[1, 2, 3]}";
        let old = journal(text.to_vec())?;
        assert!(!old.starts_with(V10));
        assert_eq!(unpack(&old, text.len())?.as_ref(), text);
        Ok(())
    }

    #[test]
    fn v10_rejects_bad_range_tables_and_expansion() -> Result<()> {
        let rows = vec![
            serde_json::json!({"publicKey":BASE64.encode(&[42;2001]),"signature":BASE64.encode(&[99;38974])}),
        ];
        let dict = Dictionary::from_rows(&rows).unwrap();
        let sample = [V10, &[1, RUNS, 0, 128, 1, 0, 0, 0, 96, 0x80, 1], &[17; 32]].concat();
        let expected = BASE64.encode(&[&[99; 96][..], &[17; 32]].concat());
        assert_eq!(
            unpack_with(&sample, expected.len(), Some(&dict))?.as_ref(),
            expected.as_bytes()
        );
        for (index, value) in [(0, 2), (4, 65), (6, 1), (8, 94), (8, 129), (9, 0), (10, 2)] {
            let mut bad = sample.clone();
            bad[V10.len() + index] = value;
            assert!(unpack_with(&bad, 2048, Some(&dict)).is_err());
        }
        for length in V10.len()..sample.len() {
            assert!(unpack_with(&sample[..length], 2048, Some(&dict)).is_err());
        }
        let overlap = [
            V10,
            &[
                1, RUNS, 0, 128, 2, 0, 0, 0, 96, 0x80, 1, 0, 3, 0, 99, 0x80, 1,
            ],
            &[17; 29],
        ]
        .concat();
        assert!(unpack_with(&overlap, 2048, Some(&dict)).is_err());
        Ok(())
    }

    #[test]
    fn v9_external_suffix_only_on_strict_savings_and_no_recursive_sources() -> Result<()> {
        let key = BASE64.encode(&[0x55; 2001]);
        let a = vec![0x71; 38974];
        let rows = vec![serde_json::json!({"publicKey":key,"signature":BASE64.encode(&a)})];
        let dict = Dictionary::from_rows(&rows).unwrap();
        let mut b = a.clone();
        b[..33].fill(0x72);
        let raw = serde_json::to_vec(&[BASE64.encode(&b)])?;
        let old = delta_v8(raw.clone(), &dict)?;
        let packed = delta(raw.clone(), &dict)?;
        assert!(packed.starts_with(V9));
        assert!(old.starts_with(V8));
        assert!(packed.len() < old.len());
        for value in [&packed, &old] {
            assert_eq!(unpack_with(value, raw.len(), Some(&dict))?.as_ref(), raw);
            assert!(unpack_with(value, raw.len() - 1, Some(&dict)).is_err());
            assert!(unpack(value, raw.len()).is_err());
        }
        assert!(unpack_with(&[V9, &old[V8.len()..]].concat(), raw.len(), Some(&dict)).is_err());
        assert!(unpack_with(&[V8, &packed[V9.len()..]].concat(), raw.len(), Some(&dict)).is_err());
        for bad in [
            [TAIL, 0x80, 1, 0, 0],
            [TAIL, 0x80, 1, 0, 2],
            [TAIL, 0x80, 1, 0, 9],
            [TAIL, 0x80, 2, 0, 3],
            [TAIL, 0xff, 0xff, 0, 3],
        ] {
            let frame = [V9, &bad, &[0; 3]].concat();
            assert!(unpack_with(&frame, 1 << 20, Some(&dict)).is_err());
        }
        let unrelated = serde_json::to_vec(&[BASE64.encode(&[0x11; 38974])])?;
        assert_eq!(
            delta(unrelated.clone(), &dict)?,
            delta_v8(unrelated, &dict)?
        );
        Ok(())
    }

    #[test]
    fn v8_rejects_missing_invalid_and_out_of_bounds_sources() -> Result<()> {
        let key = BASE64.encode(&[42; 2001]);
        let sig = BASE64.encode(&[99; 38974]);
        let rows = vec![serde_json::json!({"publicKey":key, "signature":sig})];
        let dict = Dictionary::from_rows(&rows).unwrap();
        let sample = [V8, &[SOURCE_KEY, 0]].concat();
        assert_eq!(
            unpack_with(&sample, key.len(), Some(&dict))?.as_ref(),
            key.as_bytes()
        );
        assert!(unpack_with(&sample, key.len() - 1, Some(&dict)).is_err());
        assert!(unpack(&sample, key.len()).is_err());
        for malformed in [
            [V8, &[SOURCE_KEY, 1]].concat(),
            [V8, &[SOURCE_KEY]].concat(),
            [V7, &[SOURCE_KEY, 0]].concat(),
            [V8, &[TILES, 0, 128, 1, 0x80, 2], &[13; 32]].concat(),
            [V8, &[TILES, 0, 128, 1, 0x80, 1], &[13; 31]].concat(),
            [V8, &[TILES, 0, 128, 2, 0x80, 1], &[13; 32]].concat(),
        ] {
            assert!(unpack_with(&malformed, 1 << 20, Some(&dict)).is_err());
        }
        let valid = [V8, &[TILES, 0, 128, 1, 0x80, 1], &[13; 32]].concat();
        let expected = BASE64.encode(&[&[99; 96][..], &[13; 32]].concat());
        assert_eq!(
            unpack_with(&valid, expected.len(), Some(&dict))?.as_ref(),
            expected.as_bytes()
        );
        assert!(unpack_with(&valid, expected.len() - 1, Some(&dict)).is_err());
        assert!(unpack(&valid, expected.len()).is_err());
        Ok(())
    }

    #[test]
    fn v7_field_boundaries_preserve_all_punctuation_and_v6_compatibility() -> Result<()> {
        let raw = br#"[{"amount":1,"from":"same value","memo":"same value","to":"same value"},{ "amount":9, "memo" : "text"}]"#;
        let packed = journal(raw.to_vec())?;
        assert!(packed.starts_with(V7));
        assert_eq!(unpack(&packed, raw.len())?.as_ref(), raw);
        assert!(unpack(&packed, raw.len() - 1).is_err());
        assert!(unpack(&[V6, &packed[V7.len()..]].concat(), raw.len()).is_err());
        for (i, prefix) in PUNCTUATION.iter().enumerate() {
            let sample = [V7, &[KEY, (i as u8) << 5]].concat();
            let expected = [*prefix, b"\"amount\":"].concat();
            assert_eq!(unpack(&sample, expected.len())?.as_ref(), expected);
            assert!(unpack(&sample, expected.len() - 1).is_err());
        }
        assert!(unpack(&[V7, &[KEY, FIELD_MASK]].concat(), 128).is_err());
        assert!(unpack(&[V7, &[KEY, QUOTED_REF | 0x60, 0]].concat(), 128).is_err());
        Ok(())
    }

    #[test]
    fn v7_live_transfers_preserve_all_individually_signed_payloads() -> Result<()> {
        let sender = crate::HybridSigningKey::generate()?;
        let recipient = crate::HybridSigningKey::generate()?.address()?;
        let rows: Vec<_> = (1..=32)
            .map(|nonce| {
                sender.sign_transfer(
                    &"ab".repeat(32),
                    nonce,
                    &recipient,
                    42,
                    "Journal comparison",
                )
            })
            .collect::<Result<_>>()?;
        let raw = serde_json::to_vec(&serde_json::json!({"txs":rows}))?;
        let old = encode::<3>(raw.clone())?;
        let v4 = encode::<4>(raw.clone())?;
        let v2 = pack(raw.clone())?;
        let v5 = snapshot31(raw.clone())?;
        let v6 = encode::<6>(raw.clone())?;
        let packed = journal(raw.clone())?;
        assert!(v5.starts_with(V5));
        assert!(v6.starts_with(V6));
        assert!(packed.starts_with(V7));
        assert!(packed.len() < v6.len());
        assert_eq!(unpack(&v6, raw.len())?.as_ref(), raw);
        assert!(packed.len() <= v5.len());
        eprintln!(
            "32 Suite 04 transfers, V2 {} bytes, V3 {} bytes, V4 {} bytes, V5 {} bytes, V6 {} bytes, V7 {} bytes",
            v2.len(),
            old.len(),
            v4.len(),
            v5.len(),
            v6.len(),
            packed.len()
        );
        assert!(packed.len() <= v4.len());
        assert!(packed.len() < old.len());
        assert_eq!(unpack(&packed, raw.len())?.as_ref(), raw);
        Ok(())
    }

    #[test]
    fn v5_matches_older_values_on_whole_quartets_and_keeps_old_tail_rules() -> Result<()> {
        let mut fields = Vec::new();
        for i in 0..10 {
            let mut bytes = vec![i; 513];
            bytes[465..].fill(0xab);
            fields.push(bytes);
        }
        let mut last = fields[0].clone();
        last[8] = 42;
        fields.push(last);
        let raw = serde_json::to_vec(&fields.iter().map(|x| BASE64.encode(x)).collect::<Vec<_>>())?;
        let old = encode::<4>(raw.clone())?;
        let v5 = snapshot31(raw.clone())?;
        assert!(old.len() > v5.len() + 400);
        assert_eq!(unpack(&v5, raw.len())?.as_ref(), raw);
        assert!(unpack(&v5, raw.len() - 1).is_err());
        assert!(unpack(&[V4, &v5[V5.len()..]].concat(), raw.len()).is_err());
        assert_eq!(unpack(&old, raw.len())?.as_ref(), raw);
        Ok(())
    }

    #[test]
    fn v5_limits_lookup_and_rejects_bad_tails() {
        let mut tails = Candidates::default();
        for i in 0..=LOOKBACK {
            tails.insert::<5>(&[b'A'; 128], i as u16);
        }
        assert_eq!(tails.recent.len(), LOOKBACK);
        assert_eq!(tails.recent.front().unwrap().1, 1);
        let blob = [V5, &[BLOB, 0, 144], &[0x74; 144]].concat();
        for suffix in [
            &[TAIL, 0, 2, 0, 3, 1, 2, 3][..],
            &[TAIL, 0, 0, 0, 1, 1],
            &[TAIL, 0, 0, 0, 3, 1, 2],
            &[TAIL, 0, 0, 0, 0],
            &[&[TAIL, 0, 0, 0, 99][..], &[0; 99]].concat(),
        ] {
            assert!(unpack(&[blob.as_slice(), suffix].concat(), 2048).is_err());
        }
        let wrong = [V5, &[HEX], &[0; 32], &[TAIL, 0, 0, 0, 3, 1, 2, 3]].concat();
        assert!(unpack(&wrong, 2048).is_err());
    }

    #[test]
    fn non_binary_records_keep_the_original_encoding() -> Result<()> {
        let raw = serde_json::to_vec(&serde_json::json!({"memo":"@".repeat(1500)}))?;
        assert_eq!(pack(raw.clone())?, raw);
        Ok(())
    }

    #[test]
    fn v6_roundtrips_interior_spans_across_equal_and_different_lengths() -> Result<()> {
        for n in [
            TILE + 1,
            TILE + 2,
            TILE + 3,
            2 * TILE,
            16 * TILE,
            16 * TILE + 1,
            38974,
            65535,
        ] {
            let a = vec![0x1b; n];
            let mut b = a.clone();
            *b.last_mut().unwrap() = 0xf8;
            let mut c = b.clone();
            c.extend_from_slice(&[0xfe; 120]);
            let mut d = c.clone();
            d[11] ^= 17;
            *d.last_mut().unwrap() = 0x55;
            let raw = serde_json::to_vec(&[
                BASE64.encode(&a),
                BASE64.encode(&b),
                BASE64.encode(&c),
                BASE64.encode(&d),
                "A1".repeat(32),
                "a1".repeat(32),
                "Aa".repeat(32),
                "A1".repeat(32),
            ])?;
            let prior = snapshot31(raw.clone())?;
            let packed = encode::<6>(raw.clone())?;
            assert!(packed.starts_with(V6));
            assert!(packed.len() + TILE < prior.len());
            assert_eq!(encode::<6>(raw.clone())?, packed);
            assert_eq!(unpack(&packed, raw.len())?.as_ref(), raw);
            assert_eq!(unpack(&prior, raw.len())?.as_ref(), raw);
            assert!(unpack(&packed, raw.len() - 1).is_err());
            assert!(unpack(&[V5, &packed[V6.len()..]].concat(), raw.len()).is_err());
        }
        Ok(())
    }

    #[test]
    fn v6_rejects_bad_spans_cross_version_tags_and_expansion_limits() -> Result<()> {
        let literal = [V6, &[BLOB, 0, 192], &[0x77; 192]].concat();
        let valid = [TILES, 0, 193, 1, 0, 0, 1];
        let packed = [&literal[..], &valid].concat();
        let mut expanded = BASE64.encode(&[0x77; 192]);
        expanded.push_str(&BASE64.encode(&[&[0x77; 192][..], &[1]].concat()));
        assert_eq!(
            unpack(&packed, expanded.len())?.as_ref(),
            expanded.as_bytes()
        );
        assert!(unpack(&packed, expanded.len() - 1).is_err());
        for i in 1..valid.len() {
            assert!(unpack(&[&literal[..], &valid[..i]].concat(), 2048).is_err());
        }
        for bad in [
            [TILES, 0, 192, 1, 0, 0, 1],
            [TILES, 0, 193, 1, 0, 1, 1],
            [TILES, 0, 193, 0, 0, 0, 1],
            [TILES, 0, 193, 3, 0, 0, 1],
            [TILES, 0, 193, 128, 0, 0, 1],
            [TILES, 255, 255, 255, 255, 255, 255],
        ] {
            assert!(unpack(&[&literal[..], &bad].concat(), 2048).is_err());
        }
        for n in [128u8, 190, 191] {
            let source = [V6, &[BLOB, 0, n], &vec![42; usize::from(n)], &valid].concat();
            assert!(unpack(&source, 2048).is_err());
        }
        for prefix in [V1, V2, V3, V4, V5] {
            assert!(unpack(&[prefix, &[UPPER], &[0x5a; 32]].concat(), 2048).is_err());
            assert!(unpack(&[prefix, &packed[V6.len()..]].concat(), 2048).is_err());
        }
        assert!(unpack(&[V6, &[UPPER], &[0x5a; 31]].concat(), 2048).is_err());
        assert!(unpack(&[V6, &[UPPER], &[0x5a; 32]].concat(), 63).is_err());
        assert!(unpack(&[V6, &[UPPER], &[0x5a; 32], &valid].concat(), 2048).is_err());
        Ok(())
    }
}
