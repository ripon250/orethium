//! Verify detached field reports with independently supplied pins. This
//! authenticates statements, never physical devices, hosts or a launch.
use crate::{Result, valid_hash, verify};
use data_encoding::{BASE64, HEXLOWER};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{
    collections::BTreeSet,
    fs::{self, File},
    io::Read,
    path::Path,
    time::{SystemTime, UNIX_EPOCH},
};

fn now() -> Result<u64> {
    Ok(SystemTime::now()
        .duration_since(UNIX_EPOCH)?
        .as_millis()
        .try_into()?)
}

fn digest(bytes: &[u8]) -> String {
    HEXLOWER.encode(&Sha256::digest(bytes))
}

pub(crate) fn read(path: &Path, max: u64) -> Result<Vec<u8>> {
    let info = fs::symlink_metadata(path)?;
    if !info.is_file() || !(1..=max).contains(&info.len()) {
        return Err("Invalid evidence file or size".into());
    }
    let file = File::open(path)?;
    let same = |meta: fs::Metadata| -> Result<()> {
        #[cfg(unix)]
        {
            use std::os::unix::fs::MetadataExt;
            if (info.dev(), info.ino()) != (meta.dev(), meta.ino()) {
                return Err("Evidence file changed".into());
            }
        }
        if !meta.is_file() || info.len() != meta.len() || info.modified()? != meta.modified()? {
            return Err("Evidence file changed".into());
        }
        Ok(())
    };
    same(file.metadata()?)?;
    let mut data = Vec::with_capacity(info.len() as usize);
    (&file).take(info.len() + 1).read_to_end(&mut data)?;
    same(file.metadata()?)?;
    same(fs::symlink_metadata(path)?)?;
    if data.len() as u64 != info.len() {
        return Err("Evidence file changed during read".into());
    }
    Ok(data)
}

fn line(bytes: &[u8]) -> &[u8] {
    bytes
        .strip_suffix(b"\r\n")
        .or_else(|| bytes.strip_suffix(b"\n"))
        .unwrap_or(bytes)
}

fn document(bytes: &[u8]) -> Result<Value> {
    let raw = line(bytes);
    let value: Value = serde_json::from_slice(raw)?;
    // The canonical encoder rejects noninteger and unsafe JSON numbers.
    // For this schema all strings are free of control characters. Reordering
    // keys preserves compact length, while duplicate names, extra escaping
    // or whitespace strictly enlarge the input.
    if !value.is_object() || verify::canonical(&value)?.len() != raw.len() {
        return Err("Expected compact unambiguous evidence JSON".into());
    }
    Ok(value)
}

fn fields(v: &Value, names: &[&str]) -> Result<()> {
    if !v
        .as_object()
        .is_some_and(|m| m.len() == names.len() && names.iter().all(|n| m.contains_key(*n)))
    {
        return Err("Unexpected evidence fields".into());
    }
    Ok(())
}

fn text(v: &Value) -> Result<&str> {
    v.as_str().ok_or_else(|| "Expected evidence text".into())
}

#[derive(Default)]
struct Components {
    ml: BTreeSet<Vec<u8>>,
    slh: BTreeSet<Vec<u8>>,
}

impl Components {
    fn include(&mut self, encoded: &str) -> Result<Vec<u8>> {
        if encoded.len() != 2668 {
            return Err("Expected a Suite 04 field key".into());
        }
        let raw = BASE64.decode(encoded.as_bytes())?;
        if raw.len() != 2001
            || raw[0] != 4
            || BASE64.encode(&raw) != encoded
            || !self.ml.insert(raw[1..1953].to_vec())
            || !self.slh.insert(raw[1953..].to_vec())
        {
            return Err("Invalid or repeated Suite 04 key component".into());
        }
        Ok(raw)
    }
}

fn verify_trial(
    manifest: &str,
    context: &Value,
    block: &Value,
    directory: &Path,
    output: Option<(&str, &Path, &Path)>,
) -> Result<Value> {
    fields(
        context,
        &[
            "format",
            "build",
            "manifestSHA256",
            "challenge",
            "expiresAt",
            "network",
            "prevHash",
            "height",
            "transaction",
            "committee",
            "reviewers",
        ],
    )?;
    let start = now()?;
    let expires = context["expiresAt"]
        .as_u64()
        .ok_or("Missing trial expiry")?;
    if context["format"] != "OTH-FIELD-1"
        || context["build"] != 40
        || context["manifestSHA256"] != manifest
        || !["challenge", "network", "prevHash"]
            .iter()
            .all(|k| context[*k].as_str().is_some_and(valid_hash))
        || context["height"].as_u64().unwrap_or(0) == 0
        || expires <= start
        || expires > start + 14 * 86_400_000
    {
        return Err("Wrong field context, expiry or source pin".into());
    }
    let committee: Vec<String> = serde_json::from_value(context["committee"].clone())?;
    let panel = context["reviewers"]
        .as_array()
        .ok_or("Expected reviewers")?;
    if !matches!(committee.len(), 4 | 7) || !(3..=16).contains(&panel.len()) {
        return Err("Invalid trial committee or review panel".into());
    }
    let mut components = Components::default();
    for key in &committee {
        components.include(key)?;
    }
    fields(
        block,
        &[
            "height",
            "prevHash",
            "hash",
            "stateRoot",
            "timestamp",
            "txs",
            "votes",
        ],
    )?;
    if block["height"] != context["height"]
        || block["prevHash"] != context["prevHash"]
        || !valid_hash(text(&block["stateRoot"])?)
        || !block["timestamp"]
            .as_u64()
            .is_some_and(|n| (1..=start).contains(&n))
        || !block["txs"].as_array().is_some_and(|a| a.len() == 1)
    {
        return Err("Expected the pinned trial block".into());
    }
    for vote in block["votes"].as_array().ok_or("Expected votes")? {
        fields(vote, &["id", "signature"])?;
    }
    let tx = &block["txs"][0];
    fields(
        tx,
        &[
            "chainId",
            "from",
            "nonce",
            "publicKey",
            "action",
            "id",
            "signature",
        ],
    )?;
    components.include(text(&tx["publicKey"])?)?;
    let action = &tx["action"];
    if !matches!(action["type"].as_str(), Some("transfer" | "multiTransfer"))
        || action["network"] != context["network"]
        || tx["id"] != context["transaction"]
        || (action["type"] == "transfer"
            && !action.as_object().is_some_and(|m| {
                m.keys()
                    .all(|k| matches!(k.as_str(), "type" | "amount" | "to" | "network" | "memo"))
            }))
        || tx["from"] != verify::authenticated_signer(tx)?
    {
        return Err("Expected the pinned Suite 04 trial payment".into());
    }
    verify::field_certificate(&committee, block)?;
    let context_hash = digest(&verify::canonical(context)?);
    let block_hash = digest(&verify::canonical(block)?);
    let mut ids = BTreeSet::new();
    let mut hosts = 0;
    let mut message = None;
    for reviewer in panel {
        fields(reviewer, &["id", "role", "publicKey", "artifactSHA256"])?;
        let id = text(&reviewer["id"])?;
        if !matches!(id.as_bytes(), [b'r', b'0'..=b'9', b'0'..=b'9'])
            || !ids.insert(id)
            || !valid_hash(text(&reviewer["artifactSHA256"])?)
        {
            return Err("Invalid reviewer or artifact".into());
        }
        let key = components.include(text(&reviewer["publicKey"])?)?;
        let tests = match text(&reviewer["role"])? {
            "host" => {
                hosts += 1;
                json!([
                    "isolatedHost",
                    "outage",
                    "quorumProgress",
                    "rejoined",
                    "matchingTip"
                ])
            }
            "android" | "ios" => json!([
                "physicalDevice",
                "coldLaunch",
                "review",
                "cancel",
                "tamperRejected",
                "signedPayment"
            ]),
            _ => return Err("Invalid reviewer role".into()),
        };
        if let Some((who, artifact, _)) = output {
            if who != id {
                continue;
            }
            if digest(&read(artifact, 128 * 1024 * 1024)?) != reviewer["artifactSHA256"] {
                return Err("Device or host artifact pin mismatch".into());
            }
        }
        let report = document(&read(&directory.join(format!("{id}.json")), 2048)?)?;
        if report != json!({"id":id,"blockHash":block["hash"],"tests":tests}) {
            return Err("Unexpected trial report".into());
        }
        let mut bytes = b"OTH/FIELD-EVIDENCE/1\0".to_vec();
        bytes.extend(verify::canonical(&json!({
            "contextSHA256":context_hash,"blockSHA256":block_hash,"report":report,
            "role":reviewer["role"],"artifactSHA256":reviewer["artifactSHA256"]
        }))?);
        if output.is_some() {
            message = Some(bytes);
            continue;
        }
        let raw = read(&directory.join(format!("{id}.sig")), 53000)?;
        let signature = BASE64.decode(line(&raw))?;
        if BASE64.encode(&signature).as_bytes() != line(&raw) {
            return Err("Invalid detached signature encoding".into());
        }
        verify::verify_envelope(&key, &bytes, &signature)?;
    }
    if hosts < 2 || hosts == panel.len() || now()? >= expires {
        return Err("Incomplete or expired trial".into());
    }
    if let Some((who, _, path)) = output {
        return crate::qualification::export(who, path, message);
    }
    Ok(
        json!({"verifiedReports":panel.len(),"hostReports":hosts,"deviceReports":panel.len()-hosts,
        "suite":4,"publicLaunch":false,"physicalIndependenceVerified":false,"releaseGateChanged":false}),
    )
}

/// Pin the exact context file bytes, including any final line ending.
/// The signed statements use the canonical digests shared with the SDK.
pub fn command(args: &[String]) -> Result<Value> {
    Ok(inspect(args)?.0)
}

pub fn prepare(args: &[String]) -> Result<Value> {
    let [manifest, context, pin, block, reports, id, artifact, out] = args else {
        return Err(
            "Expected a pinned field context, block, reports, ID, artifact and new output".into(),
        );
    };
    let (ctx, observed) = load(context, pin, block, reports, manifest)?;
    verify_trial(
        manifest,
        &ctx,
        &observed,
        Path::new(reports),
        Some((id, Path::new(artifact), Path::new(out))),
    )
}

pub(crate) fn inspect(args: &[String]) -> Result<(Value, Value, Value)> {
    let [manifest, context, pin, block, reports] = args else {
        return Err(
            "Expected MANIFEST_SHA256 CONTEXT CONTEXT_SHA256 BLOCK REPORT_DIRECTORY".into(),
        );
    };
    let (ctx, observed) = load(context, pin, block, reports, manifest)?;
    let result = verify_trial(manifest, &ctx, &observed, Path::new(reports), None)?;
    Ok((result, ctx, observed))
}

fn load(
    context: &str,
    pin: &str,
    block: &str,
    reports: &str,
    manifest: &str,
) -> Result<(Value, Value)> {
    if !valid_hash(manifest) || !valid_hash(pin) || !fs::symlink_metadata(reports)?.is_dir() {
        return Err("Invalid source pin, context pin or report directory".into());
    }
    let raw = read(Path::new(context), 128 * 1024)?;
    if digest(&raw) != *pin {
        return Err("Trial context pin mismatch".into());
    }
    let ctx = document(&raw)?;
    let observed = document(&read(Path::new(block), 1024 * 1024)?)?;
    Ok((ctx, observed))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn documents_allow_unsorted_fields_but_reject_ambiguous_encoding() -> Result<()> {
        assert_eq!(
            document(b"{\"z\":1,\"a\":\"x\"}\r\n")?,
            json!({"a":"x","z":1})
        );
        for bad in [
            r#"{"a":{"b":0,"b":0}}"#,
            r#"{"a":1.0}"#,
            r#"{"a":9e1}"#,
            r#"{"a":9007199254740992}"#,
            r#"{"a": 1}"#,
            r#"{"a":"\u0061"}"#,
            r#"[]"#,
        ] {
            assert!(document(bad.as_bytes()).is_err());
        }
        Ok(())
    }

    #[test]
    fn all_participants_need_distinct_components() -> Result<()> {
        let mut bytes = vec![1u8; 2001];
        bytes[0] = 4;
        for pos in [1, 1953] {
            let mut components = Components::default();
            components.include(&BASE64.encode(&bytes))?;
            let mut other = bytes.clone();
            other[pos] ^= 1;
            assert!(components.include(&BASE64.encode(&other)).is_err());
        }
        Ok(())
    }
}
