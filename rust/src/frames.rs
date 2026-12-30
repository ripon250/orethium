//! Lossless on-disk encoding. Both JSON and Build 27 V1 records remain
//! readable. V2 adds 32-byte digests and short text dictionary entries. No
//! dictionary survives a record. No signature or consensus field is omitted.
use crate::Result;
use base64_simd::{AsOut, STANDARD};
use data_encoding::HEXLOWER;
use std::{borrow::Cow, collections::HashMap};

const V1: &[u8] = b"\xffOTH\x01";
const V2: &[u8] = b"\xffOTH\x02";
// V3 is local to live journals. Snapshot 28 always emits V2 so old
// independently pinned snapshot digests continue to verify. Never reorder.
const V3: &[u8] = b"\xffOTH\x03";
const KEY: u8 = 0xfa;
const SHORT_REF: u8 = 0xfb;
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
fn binary(part: &[u8]) -> Option<Vec<u8>> {
    if !part.len().is_multiple_of(4)
        || !(MIN_BINARY.div_ceil(3) * 4..=MAX_BINARY.div_ceil(3) * 4).contains(&part.len())
    {
        return None;
    }
    let bytes = crate::verify::decode64(std::str::from_utf8(part).ok()?).ok()?;
    (MIN_BINARY..=MAX_BINARY)
        .contains(&bytes.len())
        .then_some(bytes)
}

pub(crate) fn pack(raw: Vec<u8>) -> Result<Vec<u8>> {
    encode::<false>(raw)
}

pub(crate) fn journal(raw: Vec<u8>) -> Result<Vec<u8>> {
    encode::<true>(raw)
}

fn encode<const COMPACT: bool>(raw: Vec<u8>) -> Result<Vec<u8>> {
    // Reserved tag bytes cannot occur in UTF-8. Quote boundaries are just
    // cheap candidate ranges, including when a quote is escaped.
    let text = std::str::from_utf8(&raw)?;
    let mut out = Vec::with_capacity(raw.len());
    out.extend_from_slice(if COMPACT { V3 } else { V2 });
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
        if COMPACT
            && begin > last
            && raw.get(i + 1) == Some(&b':')
            && let Some(k) = KEYS.iter().position(|&key| key == part)
        {
            out.extend_from_slice(&raw[last..begin - 1]);
            out.extend_from_slice(&[KEY, k as u8]);
            last = i + 2;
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
            out.extend_from_slice(&raw[last..begin]);
            if COMPACT && id <= 255 {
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
            } else {
                out.extend_from_slice(&[TEXT, part.len() as u8]);
                out.extend_from_slice(part);
            }
        } else if let Some(bytes) = binary(part) {
            out.extend_from_slice(&raw[last..begin]);
            out.push(BLOB);
            out.extend_from_slice(&(bytes.len() as u16).to_be_bytes());
            out.extend_from_slice(&bytes);
        } else {
            continue;
        }
        last = i;
        fields.insert(key, (part, count as u16));
        count += 1;
    }
    out.extend_from_slice(&raw[last..]);
    Ok(if out.len() < raw.len() { out } else { raw })
}

pub(crate) fn unpack(stored: &[u8], limit: usize) -> Result<Cow<'_, [u8]>> {
    if stored.len() > limit {
        return Err("Oversized record".into());
    }
    let v3 = stored.starts_with(V3);
    let (mut input, v2) = if let Some(body) = stored.strip_prefix(V3) {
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
    let mut has_key = false;
    while !input.is_empty() {
        let i = input.iter().position(|&v| v >= KEY).unwrap_or(input.len());
        if i > limit - out.len() {
            return Err("Expanded journal limit".into());
        }
        out.extend_from_slice(&input[..i]);
        input = &input[i..];
        if input.is_empty() {
            break;
        }
        let start = out.len();
        match input {
            [KEY, id, rest @ ..] if v3 => {
                let key = KEYS.get(usize::from(*id)).ok_or("Unknown field marker")?;
                if key.len() + 3 > limit - start {
                    return Err("Expanded field limit".into());
                }
                out.push(b'"');
                out.extend_from_slice(key);
                out.extend_from_slice(b"\":");
                has_key = true;
                input = rest;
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
        for len in [128, 129, 130, 2001, 38974, 65535] {
            let bytes = vec![7; len];
            let wire = BASE64.encode(&bytes);
            assert_eq!(binary(wire.as_bytes()).as_deref(), Some(bytes.as_slice()));
        }
        let bad = [
            format!("{}AB==", "A".repeat(172)),     // Nonzero trailing bits.
            format!("{}AA=A", "A".repeat(172)),     // Interior padding.
            format!("{}AA==AAAA", "A".repeat(172)), // Concatenated strings.
            format!("{}AAA", "A".repeat(172)),      // Missing padding.
            format!("{}A===", "A".repeat(172)),
        ];
        for value in &bad {
            assert!(binary(value.as_bytes()).is_none());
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
        assert!(compact.starts_with(V3));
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
        assert!(frame.starts_with(V3));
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
    fn non_binary_records_keep_the_original_encoding() -> Result<()> {
        let raw = serde_json::to_vec(&serde_json::json!({"memo":"@".repeat(1500)}))?;
        assert_eq!(pack(raw.clone())?, raw);
        Ok(())
    }
}
