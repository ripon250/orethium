//! Offline Devnet checks. Inputs are pinned independently. A coherent set of
//! signed observations is evidence to examine, never launch authorization.
use crate::{Result, field, qualification, valid_hash, verify};
use data_encoding::HEXLOWER;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{
    collections::BTreeSet,
    fs,
    path::{Path, PathBuf},
};

const FILES: &str = include_str!("review-files.txt");
const MAX_BYTES: u64 = 32 * 1024 * 1024;

fn sha(data: &[u8]) -> String {
    HEXLOWER.encode(&Sha256::digest(data))
}
fn pin(value: &str) -> bool {
    valid_hash(value) && value.bytes().any(|b| b != b'0')
}

fn member(root: &Path, name: &str) -> Result<PathBuf> {
    let mut path = root.to_owned();
    let mut parts = name.split('/').peekable();
    while let Some(part) = parts.next() {
        if matches!(part, "" | "." | "..")
            || !part
                .bytes()
                .all(|c| c.is_ascii_alphanumeric() || b"._-".contains(&c))
        {
            return Err("Invalid source member name".into());
        }
        path.push(part);
        let entry = fs::symlink_metadata(&path)?;
        if (parts.peek().is_some() && !entry.is_dir())
            || (parts.peek().is_none() && !entry.is_file())
        {
            return Err("Source paths must be regular files and directories".into());
        }
        #[cfg(windows)]
        {
            use std::os::windows::fs::MetadataExt;
            if entry.file_attributes() & 0x400 != 0 {
                return Err("Refusing a source reparse point".into());
            }
        }
    }
    Ok(path)
}

/// Reads a closed inventory embedded at compile time. Source files are data.
/// The tool never executes scripts or reads paths supplied by a manifest.
fn manifest(root: &Path, inventory: &str, expected: Option<&str>) -> Result<Value> {
    if !fs::symlink_metadata(root)?.is_dir() || expected.is_some_and(|s| !pin(s)) {
        return Err("Invalid source root or digest".into());
    }
    let base = root.canonicalize()?;
    let mut records = Vec::new();
    let mut last = "";
    for name in inventory.lines() {
        if name <= last {
            return Err("Unsorted or repeated source member".into());
        }
        last = name;
        let file = member(&base, name)?;
        if file.canonicalize()? != file {
            return Err("Source path alias".into());
        }
        let bytes = field::read(&file, MAX_BYTES)?;
        records.push(json!({"path":name,"bytes":bytes.len(),"sha256":sha(&bytes)}));
    }
    if records.is_empty() {
        return Err("Missing source inventory".into());
    }
    let count = records.len();
    let hash = sha(&verify::canonical(
        &json!({"version":"0.11.0","algorithm":"SHA-256","records":records}),
    )?);
    if expected.is_some_and(|pin| pin != hash) {
        return Err("Release source digest mismatch".into());
    }
    Ok(
        json!({"files":count,"sha256":hash,"pinned":expected.is_some(),"algorithm":"SHA-256","publicLaunch":false}),
    )
}

pub fn source(args: &[String]) -> Result<Value> {
    let (root, expected) = match args {
        [root] => (root, None),
        [root, expected] => (root, Some(expected.as_str())),
        _ => return Err("Expected SOURCE_DIRECTORY [TRUSTED_SHA256]".into()),
    };
    manifest(Path::new(root), FILES, expected)
}

fn pinned_json(path: &str, expected: &str, limit: u64) -> Result<Value> {
    let raw = field::read(Path::new(path), limit)?;
    if !pin(expected) || sha(&raw) != expected {
        return Err("Mismatched evidence digest".into());
    }
    Ok(serde_json::from_slice(&raw)?)
}

// In addition to the independent checks in the field and review commands,
// prevent one operator from reusing either component on a second panel.
fn disjoint<'a>(keys: impl Iterator<Item = &'a Value>) -> Result<usize> {
    let mut parts = BTreeSet::new();
    let mut count = 0;
    for key in keys {
        let raw = verify::decode64(
            key.as_str()
                .filter(|s| s.len() == 2668)
                .ok_or("Missing evidence key")?,
        )?;
        if raw.len() != 2001
            || raw[0] != 4
            || sha(&raw) == crate::distribution::KEY
            || !parts.insert(raw[1..1953].to_vec())
            || !parts.insert(raw[1953..].to_vec())
        {
            return Err("Repeated or ineligible evidence signing component".into());
        }
        count += 1;
    }
    Ok(count)
}

fn cross_check(panel: &Value, trial: &Value, genesis: &Value, payment: &Value) -> Result<usize> {
    if panel["challenge"] == trial["challenge"]
        || genesis["network"] != trial["network"]
        || genesis["validatorKeys"] != trial["committee"]
        || genesis["height"] != 0
        || panel["manifestSHA256"] != trial["manifestSHA256"]
    {
        return Err("Cross-trial source, network, roster or challenge mismatch".into());
    }
    let committee = trial["committee"]
        .as_array()
        .ok_or("Missing field committee")?;
    let reviewers = panel["reviewers"].as_array().ok_or("Missing panel")?;
    let operators = trial["reviewers"].as_array().ok_or("Missing operators")?;
    if !["android", "ios"]
        .iter()
        .all(|role| operators.iter().any(|r| r["role"] == *role))
    {
        return Err("Separate Android and iOS reports required".into());
    }
    disjoint(
        committee
            .iter()
            .chain(std::iter::once(payment))
            .chain(reviewers.iter().chain(operators).map(|r| &r["publicKey"])),
    )
}

pub fn readiness(args: &[String]) -> Result<Value> {
    let [
        root,
        digest,
        panel,
        ppin,
        genesis,
        _assets,
        _reviews,
        trial,
        tpin,
        block,
        reports,
    ] = args
    else {
        return Err(
            "Expected SOURCE_ROOT SHA256 PANEL PIN GENESIS ASSETS REVIEWS TRIAL PIN BLOCK REPORTS"
                .into(),
        );
    };
    let source = manifest(Path::new(root), FILES, Some(digest))?;
    let review = qualification::command(&args[1..7], true)?;
    let (field, t, observed) = field::inspect(&[
        digest.clone(),
        trial.clone(),
        tpin.clone(),
        block.clone(),
        reports.clone(),
    ])?;
    let p = pinned_json(panel, ppin, 65536)?;
    let g = pinned_json(
        genesis,
        p["proposedGenesisSHA256"]
            .as_str()
            .ok_or("Missing genesis digest")?,
        16 * 1024 * 1024,
    )?;
    let distinct = cross_check(&p, &t, &g, &observed["txs"][0]["publicKey"])?;
    let genesis_pin = verify::digest(
        "GENESIS",
        &json!({"keys":g["validatorKeys"],"block":{"height":0,"timestamp":0,"prevHash":"0".repeat(64),"txs":[],"stateRoot":crate::execution::state_root(&g)?}}),
    )?;
    crate::validator::Replica::from_genesis(&genesis_pin, g)?;
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)?
        .as_millis();
    if [&t, &p]
        .iter()
        .any(|context| u128::from(context["expiresAt"].as_u64().unwrap_or(0)) <= now)
    {
        return Err("Evidence expired during cross-check".into());
    }
    Ok(
        json!({"build":38,"suite":4,"source":source,"genesis":genesis_pin,"distinctSigners":distinct,
        "verifiedFiles":review["verifiedFiles"],"field":field,
        "unresolvedRoles":review["unresolvedRoles"],"verifiedReviews":review["verifiedReports"],
        "independenceVerified":false,"platformSigningVerified":false,"trialHistoryReplayed":false,
        "authorized":false,"publicLaunch":false}),
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn source_pin_and_path_boundaries() -> Result<()> {
        let root = Path::new(env!("CARGO_MANIFEST_DIR"));
        let first = manifest(root, "Cargo.toml", None)?;
        let sha = first["sha256"].as_str().unwrap();
        assert_eq!(manifest(root, "Cargo.toml", Some(sha))?["pinned"], true);
        assert!(manifest(root, "Cargo.toml", Some(&"1".repeat(64))).is_err());
        for names in [
            "",
            "../Cargo.toml",
            "/Cargo.toml",
            "src/../Cargo.toml",
            "C:/Cargo.toml",
            "Cargo.toml\nCargo.toml",
            "src\\lib.rs",
            "src/lib.rs\nCargo.toml",
        ] {
            assert!(manifest(root, names, None).is_err());
        }
        let names: Vec<_> = FILES.lines().collect();
        assert!(names.len() > 800 && names.windows(2).all(|w| w[0] < w[1]));
        Ok(())
    }

    #[test]
    fn evidence_components_must_be_distinct_across_panel_boundaries() -> Result<()> {
        let key = |ml, slh| {
            let mut b = vec![ml; 2001];
            b[0] = 4;
            b[1953..].fill(slh);
            json!(data_encoding::BASE64.encode(&b))
        };
        let a = key(1, 2);
        let b = key(3, 4);
        assert_eq!(disjoint([&a, &b].into_iter())?, 2);
        for bad in [key(1, 3), key(4, 2), a.clone(), json!(null)] {
            assert!(disjoint([&a, &bad].into_iter()).is_err());
        }
        let panel = json!({"challenge":"a","manifestSHA256":"p","reviewers":[{"publicKey":a}]});
        let trial = json!({"challenge":"b","manifestSHA256":"p","network":"chain","committee":[b],"reviewers":[{"role":"android","publicKey":key(5,6)},{"role":"ios","publicKey":key(7,8)}]});
        let genesis = json!({"height":0,"network":"chain","validatorKeys":[b]});
        let payment = key(9, 10);
        assert_eq!(cross_check(&panel, &trial, &genesis, &payment)?, 5);
        for (path, value) in [
            ("/reviewers/1/role", json!("android")),
            ("/network", json!("other")),
            ("/challenge", json!("a")),
            ("/manifestSHA256", json!("changed")),
            ("/reviewers/1/publicKey", a),
        ] {
            let mut bad = trial.clone();
            *bad.pointer_mut(path).unwrap() = value;
            assert!(cross_check(&panel, &bad, &genesis, &payment).is_err());
        }
        Ok(())
    }
}

// Read the platform digest as data. In particular, never evaluate the JS
// assignment supplied inside a source checkout.
fn release_pin(text: &str, windows: bool) -> Result<&str> {
    let text = text.trim_end_matches(['\r', '\n']);
    let hash = if windows {
        text.strip_prefix("export const windowsPin = '")
            .and_then(|s| s.strip_suffix("';"))
            .ok_or("Malformed Windows digest file")?
    } else {
        text
    };
    if !pin(hash) {
        return Err("Invalid platform digest".into());
    }
    Ok(hash)
}

/// Local consistency check only. Authenticate the CLI and both pins out of
/// band. This command cannot certify its own executable or authorize launch.
pub fn inspect_release(args: &[String]) -> Result<Value> {
    let [root, source_pin, downloads, catalog_pin] = args else {
        return Err("Expected ROOT SOURCE_SHA256 DOWNLOADS CATALOG_SHA256".into());
    };
    let path = Path::new(root);
    let source = manifest(path, FILES, Some(source_pin))?;
    let (file, windows) = if cfg!(all(target_os = "windows", target_arch = "x86_64")) {
        ("network/release-pin.mjs", true)
    } else if cfg!(all(target_os = "linux", target_arch = "x86_64")) {
        ("network/linux.sha256", false)
    } else {
        return Err("No packaged runtime for this platform".into());
    };
    let raw = field::read(&member(path, file)?, 256)?;
    let expected = release_pin(std::str::from_utf8(&raw)?, windows)?;
    let binary = crate::trial::binary_pin()?;
    if binary != expected {
        return Err("This executable differs from the source runtime pin".into());
    }
    let count = crate::distribution::verified_count(Path::new(downloads), catalog_pin)?;
    // Reject changes to the pinned inventory while checking large packages.
    manifest(path, FILES, Some(source_pin))?;
    Ok(
        json!({"build":38,"suite":4,"source":source,"runtimeSha256":binary,
        "publisherSha256":crate::distribution::KEY,"catalogSha256":catalog_pin,
        "verifiedFiles":count,"platformSigningVerified":false,"independenceVerified":false,
        "publicLaunch":false}),
    )
}

#[cfg(test)]
mod release_checks {
    use super::*;

    #[test]
    fn runtime_pin_is_data_and_requires_exact_format() {
        let hash = "ab".repeat(32);
        let record = format!("export const windowsPin = '{hash}';\r\n");
        assert_eq!(release_pin(&record, true).unwrap(), hash);
        assert_eq!(release_pin(&format!("{hash}\n"), false).unwrap(), hash);
        assert!(release_pin(&record, false).is_err());
        assert!(release_pin(&hash, true).is_err());
        assert!(release_pin(&(record + "other()"), true).is_err());
        assert!(release_pin(&"0".repeat(64), false).is_err());
        assert!(release_pin(&hash.to_uppercase(), false).is_err());
    }
}
