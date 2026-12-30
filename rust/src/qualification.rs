//! Detached review evidence. Pins come from the operator, never the reports.
//! No command here loads a signing key or authorizes a public network.
use crate::{Result, distribution, valid_hash, verify};
use data_encoding::{BASE64, HEXLOWER};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{
    collections::BTreeSet,
    fs::{self, File},
    io::Read,
    path::Path,
    time::{SystemTime, UNIX_EPOCH},
};

const WINDOW: u64 = 14 * 86400000;
const ATTACHMENT: u64 = 16 * 1024 * 1024;
const ROLES: [&str; 8] = [
    "protocol-consensus",
    "cryptography",
    "economics",
    "public-operations",
    "governance",
    "hardware-custody",
    "mobile-release",
    "public-testnet",
];

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct Context {
    format: String,
    build: u64,
    challenge: String,
    issued_at: u64,
    expires_at: u64,
    #[serde(rename = "manifestSHA256")]
    manifest: String,
    #[serde(rename = "proposedGenesisSHA256")]
    genesis: String,
    #[serde(rename = "artifactCatalogSHA256")]
    catalog: String,
    reviewers: [Reviewer; 8],
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct Reviewer {
    id: String,
    role: String,
    public_key: String,
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct Statement {
    #[serde(rename = "contextSHA256")]
    pin: String,
    id: String,
    role: String,
    reviewed_at: u64,
    disposition: String,
    #[serde(rename = "reportSHA256")]
    report: String,
}

fn digest(data: &[u8]) -> String {
    HEXLOWER.encode(&Sha256::digest(data))
}
fn strong_pin(s: &str) -> bool {
    valid_hash(s) && s.bytes().any(|b| b != b'0')
}
fn now() -> Result<u64> {
    Ok(SystemTime::now()
        .duration_since(UNIX_EPOCH)?
        .as_millis()
        .try_into()?)
}

fn read(path: &Path, max: u64) -> Result<Vec<u8>> {
    let before = fs::symlink_metadata(path)?;
    if !before.is_file() || !(1..=max).contains(&before.len()) {
        return Err("Invalid evidence file or size".into());
    }
    let mut handle = File::open(path)?;
    let meta = handle.metadata()?;
    if !meta.is_file() || meta.len() != before.len() || meta.modified()? != before.modified()? {
        return Err("Evidence changed during open".into());
    }
    let mut data = Vec::with_capacity(meta.len() as usize);
    Read::by_ref(&mut handle)
        .take(max + 1)
        .read_to_end(&mut data)?;
    if data.len() as u64 != meta.len() || handle.metadata()?.modified()? != meta.modified()? {
        return Err("Evidence changed while reading".into());
    }
    Ok(data)
}

// Derived structs normally accept positional arrays too. Enforce object
// shape separately and parse into strict types to reject duplicate fields.
fn context(data: &[u8], manifest: &str, pin: &str, time: u64) -> Result<Context> {
    if !strong_pin(pin) || !strong_pin(manifest) || digest(data) != pin {
        return Err("Untrusted review context or source pin".into());
    }
    let shape: Value = serde_json::from_slice(data)?;
    if !shape["reviewers"]
        .as_array()
        .is_some_and(|list| list.iter().all(Value::is_object))
    {
        return Err("Expected reviewer objects".into());
    }
    let c: Context = serde_json::from_slice(data)?;
    if c.format != "OTH-REVIEW-1"
        || c.build != 35
        || c.manifest != manifest
        || !strong_pin(&c.challenge)
        || !strong_pin(&c.genesis)
        || !strong_pin(&c.catalog)
        || c.genesis == c.catalog
        || c.issued_at == 0
        || c.issued_at > time
        || c.expires_at <= time
        || c.expires_at - c.issued_at > WINDOW
    {
        return Err("Wrong build, source, attachments or review window".into());
    }
    Ok(c)
}

fn component(encoded: &str, len: usize) -> Result<Vec<u8>> {
    if encoded.len() != len.div_ceil(3) * 4 {
        return Err("Invalid envelope size".into());
    }
    let raw = BASE64.decode(encoded.as_bytes())?;
    if raw.len() != len || raw[0] != 4 || BASE64.encode(&raw) != encoded {
        return Err("Expected canonical Suite 04 field".into());
    }
    Ok(raw)
}

fn inspect(c: &Context, pin: &str, dir: &Path) -> Result<Value> {
    if !fs::symlink_metadata(dir)?.is_dir() {
        return Err("Expected a review directory".into());
    }
    let mut roles = BTreeSet::from(ROLES);
    let mut ids = BTreeSet::new();
    let mut parts = BTreeSet::new();
    let mut digests = BTreeSet::new();
    let mut reports = Vec::new();
    let mut unresolved = Vec::new();
    for reviewer in &c.reviewers {
        let id = &reviewer.id;
        if id.len() != 3
            || !id.starts_with('r')
            || !id.as_bytes()[1..].iter().all(u8::is_ascii_digit)
            || !ids.insert(id)
            || !roles.remove(reviewer.role.as_str())
        {
            return Err("Unknown or duplicate review ID or role".into());
        }
        let key = component(&reviewer.public_key, 2001)?;
        if digest(&key) == distribution::KEY
            || !parts.insert(key[1..1953].to_vec())
            || !parts.insert(key[1953..].to_vec())
        {
            return Err("Publisher key or repeated reviewer component".into());
        }
        let data = read(&dir.join(format!("{id}.json")), 2048)?;
        if !serde_json::from_slice::<Value>(&data)?.is_object() {
            return Err("Expected statement object".into());
        }
        let report: Statement = serde_json::from_slice(&data)?;
        if report.pin != pin
            || report.id != *id
            || report.role != reviewer.role
            || report.reviewed_at < c.issued_at
            || report.reviewed_at >= c.expires_at
            || report.reviewed_at > now()?
            || !strong_pin(&report.report)
            || !digests.insert(report.report.clone())
            || digest(&read(&dir.join(format!("{id}.report")), ATTACHMENT)?) != report.report
        {
            return Err("Mismatched or repeated report, pin, reviewer or time".into());
        }
        match report.disposition.as_str() {
            "findings" | "inconclusive" => unresolved.push(&reviewer.role),
            "no-open-findings" => {}
            _ => return Err("Unknown review disposition".into()),
        }
        let value = serde_json::to_value(report)?;
        let mut signed = b"OTH/REVIEW-EVIDENCE/1\0".to_vec();
        signed.extend(verify::canonical(&value)?);
        let bytes = read(&dir.join(format!("{id}.sig")), 53000)?;
        let text = std::str::from_utf8(&bytes)?;
        let sig = component(
            text.strip_suffix("\r\n")
                .or_else(|| text.strip_suffix('\n'))
                .unwrap_or(text),
            38974,
        )?;
        verify::verify_envelope(&key, &signed, &sig)?;
        reports.push(value);
    }
    if now()? >= c.expires_at {
        return Err("Review expired during verification".into());
    }
    Ok(
        json!({"advisoryOnly":true,"authorized":false,"publicLaunch":false,
       "releaseGateChanged":false,"reviewerIndependenceVerified":false,
       "verifiedReports":reports.len(),"reports":reports,"suite":4,"unresolvedRoles":unresolved}),
    )
}

/// In full mode, also authenticate the publisher, the exact descriptor and
/// every release member. Panel verification by itself makes no such claim.
pub fn command(args: &[String], full: bool) -> Result<Value> {
    let [manifest, file, pin, genesis, catalog, dir] = args else {
        return Err(
            "Expected SOURCE_SHA256 CONTEXT PIN GENESIS CATALOG_OR_DIRECTORY REPORTS".into(),
        );
    };
    let c = context(&read(Path::new(file), 65536)?, manifest, pin, now()?)?;
    if digest(&read(Path::new(genesis), ATTACHMENT)?) != c.genesis {
        return Err("Proposed genesis digest mismatch".into());
    }
    let path = Path::new(catalog);
    let files = if full {
        Some(distribution::verified_count(path, &c.catalog)?)
    } else {
        if digest(&read(path, ATTACHMENT)?) != c.catalog {
            return Err("Review catalog digest mismatch".into());
        }
        None
    };
    let mut out = inspect(&c, pin, Path::new(dir))?;
    out["artifactCatalogSHA256"] = json!(c.catalog);
    out["verifiedFiles"] = json!(files.unwrap_or(0));
    out["build"] = json!(c.build);
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn rejects_old_build_and_invalid_time_and_pin() -> Result<()> {
        let source = "1".repeat(64);
        let reviewers = ROLES.map(|role| json!({"id":"r01","role":role,"publicKey":"dummy"}));
        let mut row = json!({"format":"OTH-REVIEW-1","build":35,"manifestSHA256":source,"challenge":"2".repeat(64),
          "issuedAt":100,"expiresAt":200,"proposedGenesisSHA256":"3".repeat(64),
          "artifactCatalogSHA256":"4".repeat(64),"reviewers":reviewers});
        let check = |v: &Value, t| {
            let data = v.to_string();
            context(data.as_bytes(), &source, &digest(data.as_bytes()), t)
        };
        assert!(check(&row, 100).is_ok());
        assert!(check(&row, 99).is_err());
        assert!(check(&row, 200).is_err());
        assert!(context(row.to_string().as_bytes(), &source, &"a".repeat(64), 150).is_err());
        row["build"] = json!(26);
        assert!(check(&row, 150).is_err());
        row["build"] = json!(27);
        assert!(check(&row, 150).is_err());
        row["build"] = json!(28);
        assert!(check(&row, 150).is_err());
        row["build"] = json!(29);
        assert!(check(&row, 150).is_err());
        row["build"] = json!(30);
        assert!(check(&row, 150).is_err());
        row["build"] = json!(31);
        assert!(check(&row, 150).is_err());
        row["build"] = json!(32);
        assert!(check(&row, 150).is_err());
        row["build"] = json!(33);
        assert!(check(&row, 150).is_err());
        row["build"] = json!(34);
        assert!(check(&row, 150).is_err());
        row["build"] = json!(35);
        row["reviewers"][1] = json!(["r01", "economics", "dummy"]);
        assert!(check(&row, 150).is_err());
        Ok(())
    }
}
