//! Verify two detached source review statements against out-of-band pins.
//! No signing, publication, report retrieval or release authorization.
use crate::{Result, distribution::KEY, valid_hash, verify};
use data_encoding::{BASE64, HEXLOWER};
use serde::{
    Deserialize,
    de::{MapAccess, Visitor, value::MapAccessDeserializer},
};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{
    fmt,
    fs::{self, File},
    io::Read,
    path::Path,
};

const MAX_FILE: u64 = 262_144;
const ML_END: usize = 1 + 1952;

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct Statement {
    public_key: String,
    report: String,
    signature: String,
}

// Require JSON objects. A derived struct alone also accepts positional arrays.
struct Record(Statement);
impl<'de> Deserialize<'de> for Record {
    fn deserialize<D: serde::Deserializer<'de>>(d: D) -> std::result::Result<Self, D::Error> {
        struct Object;
        impl<'de> Visitor<'de> for Object {
            type Value = Record;
            fn expecting(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
                f.write_str("a review object")
            }
            fn visit_map<A: MapAccess<'de>>(
                self,
                fields: A,
            ) -> std::result::Result<Record, A::Error> {
                Statement::deserialize(MapAccessDeserializer::new(fields)).map(Record)
            }
        }
        d.deserialize_map(Object)
    }
}

fn message(subject: &str, report: &str) -> Result<Vec<u8>> {
    if !valid_hash(subject) || !valid_hash(report) {
        return Err("Expected lowercase SHA-256 manifest and report digests".into());
    }
    let mut bytes = b"OTH/OFFLINE-REVIEW/1\0".to_vec();
    bytes.extend(verify::canonical(
        &json!({"subject":subject,"report":report}),
    )?);
    Ok(bytes)
}

fn digest(bytes: &[u8]) -> String {
    HEXLOWER.encode(&Sha256::digest(bytes))
}

fn envelope(encoded: &str, size: usize) -> Result<Vec<u8>> {
    if encoded.len() != size.div_ceil(3) * 4 {
        return Err("Invalid Suite 04 review field length".into());
    }
    let raw = BASE64.decode(encoded.as_bytes())?;
    if raw.len() != size || raw.first() != Some(&4) || BASE64.encode(&raw) != encoded {
        return Err("Expected canonical Suite 04 review field".into());
    }
    Ok(raw)
}

fn verify_reviews(subject: &str, pins: [&str; 2], data: &[u8]) -> Result<Value> {
    if !valid_hash(subject)
        || pins[0] == pins[1]
        || pins.iter().any(|&pin| !valid_hash(pin) || pin == KEY)
    {
        return Err(
            "Expected a manifest SHA-256 and two distinct non-publisher reviewer pins".into(),
        );
    }
    if data.len() as u64 > MAX_FILE {
        return Err("Oversized review file".into());
    }
    let rows: [Record; 2] =
        serde_json::from_slice(data).map_err(|_| "Expected two strict review objects")?;
    if rows[0].0.report == rows[1].0.report {
        return Err("Reviewer reports must be distinct".into());
    }
    let mut first: Option<Vec<u8>> = None;
    for (Record(row), pin) in rows.into_iter().zip(pins) {
        let key = envelope(&row.public_key, ML_END + 48)?;
        if digest(&key) != pin {
            return Err("Reviewer key does not match its pin".into());
        }
        if let Some(previous) = &first
            && (previous[1..ML_END] == key[1..ML_END] || previous[ML_END..] == key[ML_END..])
        {
            return Err("Reviewer key component reused".into());
        }
        let signature = envelope(&row.signature, 1 + 3309 + 35664)?;
        verify::verify_envelope(&key, &message(subject, &row.report)?, &signature)?;
        first = Some(key);
    }
    Ok(json!({"subject":subject,"verifiedStatements":2,"publicLaunch":false}))
}

/// The subject is the caller's trusted source manifest digest, not a value
/// selected by the statement file. Pins bind each reviewer in file order.
pub fn command(args: &[String]) -> Result<Value> {
    let [subject, file, first, second] = args else {
        return Err("Expected MANIFEST_SHA256 REPORTS_JSON PIN1 PIN2".into());
    };
    let path = Path::new(file);
    let info = fs::symlink_metadata(path)?;
    if !info.is_file() || !(1..=MAX_FILE).contains(&info.len()) {
        return Err("Expected a regular review file of at most 256 KiB".into());
    }
    let handle = File::open(path)?;
    let opened = handle.metadata()?;
    if !opened.is_file() || opened.len() != info.len() {
        return Err("Review file changed".into());
    }
    let mut data = Vec::with_capacity(info.len() as usize);
    handle.take(MAX_FILE + 1).read_to_end(&mut data)?;
    if data.len() as u64 != info.len() {
        return Err("Review file changed during read".into());
    }
    verify_reviews(subject, [first, second], &data)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{HybridSigningKey, wallet};
    use rand::{TryRng, rngs::SysRng};
    use std::io::Write;
    use zeroize::Zeroizing;

    fn signed(key: &HybridSigningKey, subject: &str, report: &str) -> Result<Value> {
        let signature = key.sign_envelope(&message(subject, report)?)?;
        Ok(
            json!({"publicKey":BASE64.encode(&key.public_key()),"report":report,"signature":BASE64.encode(&signature)}),
        )
    }

    #[test]
    fn offline_statements_bind_pins_subject_reports_and_both_signatures() -> Result<()> {
        let subject = digest(b"fixture subject");
        let one = HybridSigningKey::generate()?;
        let two = HybridSigningKey::generate()?;
        let a = digest(&one.public_key());
        let b = digest(&two.public_key());
        let pins = [a.as_str(), b.as_str()];
        let r1 = digest(b"first test statement");
        let r2 = digest(b"second test statement");
        assert_eq!(
            message(&subject, &r1)?,
            format!("OTH/OFFLINE-REVIEW/1\0{{\"report\":\"{r1}\",\"subject\":\"{subject}\"}}")
                .as_bytes()
        );
        let rows = [signed(&one, &subject, &r1)?, signed(&two, &subject, &r2)?];
        let bytes = serde_json::to_vec(&rows)?;
        let expected = json!({"subject":subject,"verifiedStatements":2,"publicLaunch":false});
        assert_eq!(verify_reviews(&subject, pins, &bytes)?, expected);
        assert!(verify_reviews(&r1, pins, &bytes).is_err());
        assert!(verify_reviews(&subject, [&b, &a], &bytes).is_err());
        assert!(verify_reviews(&subject, [&a, &a], &bytes).is_err());
        assert!(verify_reviews(&subject, [KEY, &b], &bytes).is_err());
        assert!(verify_reviews(&subject.to_uppercase(), pins, &bytes).is_err());
        let duplicate = [rows[0].clone(), signed(&two, &subject, &r1)?];
        assert!(verify_reviews(&subject, pins, &serde_json::to_vec(&duplicate)?).is_err());
        for position in [0, 1, 3310] {
            let mut altered = rows.clone();
            let mut sig = BASE64.decode(altered[1]["signature"].as_str().unwrap().as_bytes())?;
            sig[position] ^= 1;
            altered[1]["signature"] = json!(BASE64.encode(&sig));
            assert!(verify_reviews(&subject, pins, &serde_json::to_vec(&altered)?).is_err());
        }
        let mut changed = rows.clone();
        changed[1]["report"] = json!(digest(b"modified report"));
        assert!(verify_reviews(&subject, pins, &serde_json::to_vec(&changed)?).is_err());

        let path = std::env::temp_dir().join(format!("oth-reviews-{a}.json"));
        let mut file = File::create_new(&path)?;
        file.write_all(&bytes)?;
        let args = [subject, path.to_string_lossy().into_owned(), a, b];
        assert_eq!(command(&args)?, expected);
        file.set_len(MAX_FILE + 1)?;
        assert!(command(&args).is_err());
        drop(file);
        fs::remove_file(path)?;
        Ok(())
    }

    #[test]
    fn otherwise_valid_statements_cannot_share_either_key_component() -> Result<()> {
        let subject = digest(b"test");
        let mut seed = Zeroizing::new([0u8; wallet::SEED_BYTES]);
        SysRng
            .try_fill_bytes(&mut seed[..])
            .map_err(|_| "No test entropy")?;
        let one = wallet::key_from_seed(&seed[..])?;
        let a = digest(&one.public_key());
        let row = signed(&one, &subject, &digest(b"report 1"))?;
        for changed in [0, 32] {
            let mut altered = seed.clone();
            altered[changed] ^= 1;
            let two = wallet::key_from_seed(&altered[..])?;
            let b = digest(&two.public_key());
            assert_ne!(a, b);
            let second = signed(&two, &subject, &digest(b"report 2"))?;
            let data = serde_json::to_vec(&[row.clone(), second])?;
            let error = verify_reviews(&subject, [&a, &b], &data).unwrap_err();
            assert_eq!(error.to_string(), "Reviewer key component reused");
        }
        Ok(())
    }

    #[test]
    fn review_schema_is_exact() {
        let row = r#"{"publicKey":"p","report":"r","signature":"s"}"#;
        for invalid in [
            r#"["p","r","s"]"#,
            r#"{"publicKey":"p","publicKey":"p","report":"r","signature":"s"}"#,
            r#"{"publicKey":"p","report":"r","signature":"s","other":0}"#,
            r#"{"report":"r"}"#,
        ] {
            assert!(serde_json::from_str::<[Record; 2]>(&format!("[{invalid},{row}]")).is_err());
        }
        for invalid in [
            format!("[{row}]"),
            format!("[{row},{row},{row}]"),
            format!("[{row},{row}]false"),
        ] {
            assert!(serde_json::from_str::<[Record; 2]>(&invalid).is_err());
        }
    }
}
