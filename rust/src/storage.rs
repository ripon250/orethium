//! Maintenance is limited to obsolete Cargo incremental files. Never follow a
//! link, accept arbitrary path arguments, recurse to delete, or clean a ledger.
use data_encoding::HEXLOWER;
use orethium_local::Result;
use serde_json::json;
use sha2::{Digest, Sha256};
use std::{
    fs::{self, File},
    path::{Path, PathBuf},
    time::Duration,
};
const AGE: Duration = Duration::from_secs(7 * 86400);

fn eligible(path: &Path) -> bool {
    let parts = path
        .iter()
        .map(|s| s.to_str().unwrap_or(""))
        .collect::<Vec<_>>();
    let [
        "rust",
        "target",
        "debug" | "release",
        "incremental",
        unit,
        session,
        name,
    ] = parts.as_slice()
    else {
        return false;
    };
    !unit.is_empty()
        && session.starts_with("s-")
        && session.len() > 3
        && matches!(
            *name,
            "dep-graph.bin" | "query-cache.bin" | "work-products.bin"
        )
}
fn plain(meta: &fs::Metadata) -> bool {
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        if meta.file_attributes() & 1024 != 0 {
            return false;
        }
    }
    !meta.is_symlink()
}
fn visit(root: &Path, rel: &Path, items: &mut Vec<(PathBuf, u64, String)>) -> Result<u64> {
    let path = root.join(rel);
    let meta = match fs::symlink_metadata(&path) {
        Ok(m) => m,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(0),
        Err(e) => return Err(e.into()),
    };
    if !plain(&meta) {
        return Err("Refusing linked build storage".into());
    }
    if meta.is_dir() {
        let mut bytes = 0u64;
        for entry in fs::read_dir(path)? {
            let child = rel.join(entry?.file_name());
            bytes = bytes
                .checked_add(visit(root, &child, items)?)
                .ok_or("Size overflow")?;
        }
        return Ok(bytes);
    }
    if !meta.is_file() {
        return Err("Unexpected build object".into());
    }
    if eligible(rel) && meta.modified()?.elapsed().is_ok_and(|age| age >= AGE) {
        let mut h = Sha256::new();
        let mut input = File::open(path)?;
        let mut buffer = [0; 16384];
        loop {
            let n = std::io::Read::read(&mut input, &mut buffer)?;
            if n == 0 {
                break;
            }
            h.update(&buffer[..n]);
        }
        items.push((
            rel.to_path_buf(),
            meta.len(),
            HEXLOWER.encode(&h.finalize()),
        ));
    }
    Ok(meta.len())
}

pub fn command(args: &[String]) -> Result<()> {
    let (action, expected) = match args {
        [v] if matches!(
            v.as_str(),
            "plan" | "inspect" | "budget" | "report" | "verify"
        ) =>
        {
            (v, None)
        }
        [v, pin] if v == "clean" => (v, Some(pin)),
        _ => {
            return Err(
                "Use storage inspect|budget|plan|report|verify or storage clean PLAN_SHA256".into(),
            );
        }
    };
    let root = std::env::current_dir()?.canonicalize()?;
    let rust = fs::symlink_metadata(root.join("rust"))?;
    if !plain(&rust)
        || !rust.is_dir()
        || !fs::read_to_string(root.join("rust/Cargo.toml"))?.contains("name = \"orethium-local\"")
    {
        return Err("Run at the Orethium source root".into());
    }
    let mut locks = Vec::new();
    if expected.is_some() {
        for profile in ["debug", "release"] {
            let base = root.join("rust/target");
            if !plain(&base.symlink_metadata()?) {
                return Err("Target link".into());
            }
            let dir = base.join(profile);
            if !dir.try_exists()? {
                continue;
            }
            if !plain(&dir.symlink_metadata()?) {
                return Err("Profile link".into());
            }
            let path = dir.join(".cargo-lock");
            if !plain(&path.symlink_metadata()?) {
                return Err("Lock link".into());
            }
            let lock = File::options().read(true).write(true).open(path)?;
            lock.try_lock()?;
            locks.push(lock);
        }
    }
    let mut files = Vec::new();
    let mut sizes = serde_json::Map::new();
    for name in ["rust/target", "node_modules", ".oth-scratch"] {
        sizes.insert(
            name.to_string(),
            json!(visit(&root, Path::new(name), &mut files)?),
        );
    }
    files.sort();
    let reclaimable = files.iter().map(|x| x.1).sum::<u64>();
    let digest = HEXLOWER.encode(&Sha256::digest(serde_json::to_vec(&(&root, &files))?));
    if let Some(pin) = expected {
        if *pin != digest || (!files.is_empty() && locks.is_empty()) {
            return Err("Plan changed. Inspect storage again.".into());
        }
        for (path, size, hash) in &files {
            let mut safe = root.clone();
            for c in path.iter() {
                safe.push(c);
                if !plain(&safe.symlink_metadata()?) {
                    return Err("Link in plan".into());
                }
            }
            let mut recheck = vec![];
            visit(&root, path, &mut recheck)?;
            if recheck != [(path.clone(), *size, hash.clone())] {
                return Err("Build file changed".into());
            }
            fs::remove_file(safe)?;
        }
    }
    let bytes = sizes.values().filter_map(|x| x.as_u64()).sum::<u64>();
    println!(
        "{}",
        json!({"action":action,"beforeBytes":sizes,"managedBytes":bytes,"aboveSoftBudget":bytes>16*1024*1024*1024,
        "eligibleBytes":reclaimable,"planSha256":digest,"files":files,"removedBytes":if expected.is_some(){reclaimable}else{0}})
    );
    Ok(())
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn only_incremental_metadata() {
        assert!(eligible(Path::new(
            "rust/target/debug/incremental/oth-a/s-b-c/query-cache.bin"
        )));
        for name in [
            "rust/target/release/oth.exe",
            "rust/target/release/incremental/oth/s-b-c/votes.oth",
            "keys/s-b-c/dep-graph.bin",
            "rust/target/debug/incremental/oth/s-b-c/master.key",
            "node_modules/query-cache.bin",
            ".oth-scratch/seat-1/votes.oth",
        ] {
            assert!(!eligible(Path::new(name)));
        }
    }
}
