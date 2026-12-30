//! Read-only, pinned local release mirror. Never expose a filesystem path as a route.
use crate::{Result, verify};
use data_encoding::{BASE64, HEXLOWER};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{
    collections::BTreeSet,
    fs::{self, File},
    io::{Read, Write},
    net::TcpStream,
    path::{Path, PathBuf},
    sync::Mutex,
    time::Duration,
};

pub(crate) const KEY: &str = "c0a3252914c8767085dfa0f89bae79d9f55a04df06f39ed1df26aa2f8d0a1d2a";
const MANIFEST: &str = "Orethium-0.11.0-Builds.json";
const PRODUCTS: &[(&str, &str)] = &[
    ("rust", "Orethium-Rust-0.11.0-Windows-x64.zip"),
    ("linux", "Orethium-Rust-0.11.0-Linux-x64.tar.gz"),
    ("windows", "Orethium-Wallet-0.11.0-Windows-x64.zip"),
    ("winminer", "Orethium-Miner-0.11.0-Windows-x64.zip"),
    ("android", "Orethium-Wallet-0.11.0-android-debug.apk"),
    (
        "droidminer",
        "Orethium-Phone-Miner-0.11.0-android-debug.apk",
    ),
    ("portfolio", "Orethium-Portfolio-0.11.0-android-debug.apk"),
    ("extension", "Orethium-Wallet-0.11.0-extension.zip"),
    ("offline", "Orethium-Wallet-0.11.0-offline.zip"),
    ("miner", "Orethium-Miner-0.11.0-Offline.html"),
    ("ios", "Orethium-Wallet-0.11.0-ios-source.zip"),
    ("iosminer", "Orethium-Miner-0.11.0-ios-source.zip"),
    ("source", "Orethium-0.11.0-local.zip"),
    ("sdk", "Orethium-0.11.0-SDK.zip"),
    ("docs", "Orethium-0.11.0-Guides.zip"),
    ("hashes", "Orethium-0.11.0-SHA256.txt"),
];
#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct Item {
    id: String,
    name: String,
    size: u64,
    sha256: String,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct SignedList {
    #[serde(rename = "pub")]
    key: String,
    signature: String,
    items: Vec<Item>,
}

pub(crate) fn route(path: &str) -> bool {
    path == "/api/downloads"
        || path
            .strip_prefix("/api/downloads/")
            .is_some_and(|id| id == "manifest" || PRODUCTS.iter().any(|(name, _)| id == *name))
}

fn digest(data: &[u8]) -> String {
    HEXLOWER.encode(&Sha256::digest(data))
}
fn read_regular(dir: &Path, name: &str, max: u64) -> Result<Vec<u8>> {
    let path = dir.join(name);
    let info = fs::symlink_metadata(&path)?;
    if !info.is_file() || info.len() == 0 || info.len() > max || path.canonicalize()? != path {
        return Err("Expected a regular catalog member".into());
    }
    let mut bytes = Vec::new();
    File::open(&path)?.take(max + 1).read_to_end(&mut bytes)?;
    if bytes.len() as u64 != info.len() {
        return Err("Catalog member changed".into());
    }
    Ok(bytes)
}
fn signed_bytes(items: &[Item]) -> Result<Vec<u8>> {
    let mut bytes = b"ORETHIUM/LOCAL-ARTIFACTS/1\0".to_vec();
    bytes.extend(b"0.11.0\0");
    bytes.extend(serde_json::to_vec(items)?);
    Ok(bytes)
}
impl SignedList {
    fn check(&self, key_pin: &str) -> Result<()> {
        let public = BASE64.decode(self.key.as_bytes())?;
        let signature = BASE64.decode(self.signature.as_bytes())?;
        if digest(&public) != key_pin
            || BASE64.encode(&public) != self.key
            || BASE64.encode(&signature) != self.signature
            || self.items.len() != PRODUCTS.len()
        {
            return Err("Unrecognized catalog or publisher".into());
        }
        let mut seen = BTreeSet::new();
        for item in &self.items {
            if !PRODUCTS.contains(&(item.id.as_str(), item.name.as_str()))
                || !seen.insert(&item.id)
                || !(1..=256 * 1024 * 1024).contains(&item.size)
                || !crate::valid_hash(&item.sha256)
            {
                return Err("Invalid catalog entry".into());
            }
        }
        verify::verify_envelope(&public, &signed_bytes(&self.items)?, &signature)
    }
}
pub(crate) struct Catalog {
    dir: PathBuf,
    items: Vec<Item>,
    // One bounded disk read at a time. Validator reads and payments do not acquire this lock.
    reader: Mutex<()>,
}
impl Catalog {
    fn load(dir: &Path, pin: &str) -> Result<Self> {
        if !crate::valid_hash(pin) || !fs::symlink_metadata(dir)?.is_dir() {
            return Err("Invalid catalog directory or digest".into());
        }
        let dir = dir.canonicalize()?;
        let bytes = read_regular(&dir, MANIFEST, 150000)?;
        if digest(&bytes) != pin {
            return Err("Wrong catalog digest".into());
        }
        let manifest: SignedList = serde_json::from_slice(&bytes)?;
        manifest.check(KEY)?;
        let mut items = manifest.items;
        items.push(Item {
            id: "manifest".into(),
            name: MANIFEST.into(),
            size: bytes.len() as u64,
            sha256: pin.into(),
        });
        let catalog = Self {
            dir,
            items,
            reader: Mutex::new(()),
        };
        for item in &catalog.items {
            catalog.read(item)?;
        }
        Ok(catalog)
    }
    pub(crate) fn configured() -> Result<Option<Self>> {
        match (
            std::env::var_os("OTH_SITE_DOWNLOADS"),
            std::env::var_os("OTH_SITE_CATALOG_SHA256"),
        ) {
            (None, None) => Ok(None),
            (Some(dir), Some(pin)) => Ok(Some(Self::load(
                Path::new(&dir),
                pin.to_str().ok_or("Bad catalog pin")?,
            )?)),
            _ => Err("Both OTH_SITE_DOWNLOADS and OTH_SITE_CATALOG_SHA256 are required".into()),
        }
    }
    fn read(&self, item: &Item) -> Result<Vec<u8>> {
        let bytes = read_regular(&self.dir, &item.name, item.size)?;
        if item.size != bytes.len() as u64 || digest(&bytes) != item.sha256 {
            return Err("Download integrity check failed".into());
        }
        Ok(bytes)
    }
    pub(crate) fn serve(&self, socket: &mut TcpStream, path: &str, head: bool) -> Result<()> {
        let catalog = path == "/api/downloads";
        let _guard = self.reader.lock().map_err(|_| "Catalog unavailable")?;
        let (mime, disposition, bytes) = if catalog {
            (
                "application/json",
                String::new(),
                serde_json::to_vec(&{
                    let labels: serde_json::Value =
                        serde_json::from_str(include_str!("site-downloads.json"))?;
                    let mut rows = serde_json::to_value(&self.items)?;
                    for item in rows.as_array_mut().ok_or("Missing catalog rows")? {
                        let id = item["id"].as_str().ok_or("Missing artifact")?;
                        let fields = labels[id].as_object().ok_or("Unknown package")?;
                        item.as_object_mut()
                            .ok_or("Invalid item")?
                            .extend(fields.clone());
                    }
                    serde_json::json!({"mounted":true,"version":"0.11.0","pin":KEY,"items":rows})
                })?,
            )
        } else {
            let id = path
                .strip_prefix("/api/downloads/")
                .ok_or("Unknown download")?;
            let item = self
                .items
                .iter()
                .find(|i| i.id == id)
                .ok_or("Unlisted download")?;
            (
                "application/octet-stream",
                format!(
                    "Content-Disposition: attachment; filename=\"{}\"\r\n",
                    item.name
                ),
                self.read(item)?,
            )
        };
        socket.set_write_timeout(Some(Duration::from_secs(8)))?;
        write!(
            socket,
            "HTTP/1.1 200 OK\r\nContent-Type: {mime}\r\n{disposition}Content-Length: {}\r\nCache-Control: no-store\r\nX-Content-Type-Options: nosniff\r\nCross-Origin-Resource-Policy: same-origin\r\nContent-Security-Policy: default-src 'none'; frame-ancestors 'none'; sandbox\r\nConnection: close\r\n\r\n",
            bytes.len()
        )?;
        if !head {
            socket.write_all(&bytes)?;
        }
        Ok(())
    }
}

pub(crate) fn verified_count(dir: &Path, pin: &str) -> Result<usize> {
    Ok(Catalog::load(dir, pin)?.items.len())
}

pub fn verify_catalog(args: &[String]) -> Result<()> {
    let [dir, pin] = args else {
        return Err("Expected directory and manifest SHA-256".into());
    };
    let cat = Catalog::load(Path::new(dir), pin)?;
    println!(
        "{}",
        serde_json::json!({"verified":cat.items.len(),"suite":4,"publisherSha256":KEY,"manifestSha256":pin})
    );
    Ok(())
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn strict_signed_downloads() -> Result<()> {
        let key = crate::HybridSigningKey::generate()?;
        let public = key.public_key();
        let pin = digest(&public);
        let items: Vec<_> = PRODUCTS
            .iter()
            .map(|(id, name)| Item {
                id: id.to_string(),
                name: name.to_string(),
                size: 1,
                sha256: digest(b"a"),
            })
            .collect();
        let sig = key.sign_envelope(&signed_bytes(&items)?)?;
        let mut list = SignedList {
            items,
            key: BASE64.encode(&public),
            signature: BASE64.encode(&sig),
        };
        list.check(&pin)?;
        assert!(list.check(KEY).is_err());
        for idx in [1, sig.len() - 1] {
            let mut altered = sig.clone();
            altered[idx] ^= 1;
            list.signature = BASE64.encode(&altered);
            assert!(list.check(&pin).is_err());
        }
        list.signature = BASE64.encode(&sig);
        list.items[0].size += 1;
        assert!(list.check(&pin).is_err());
        list.items[0].name = "../unlisted".into();
        assert!(list.check(&pin).is_err());
        for suffix in ["", "..", "../key", "rust?old", "%2F", "rust/"] {
            assert!(!route(&format!("/api/downloads/{suffix}")));
        }
        assert!(route("/api/downloads/rust"));
        Ok(())
    }
}
