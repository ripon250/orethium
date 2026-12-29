//! Optional, disposable market event index. Only the verified website replica
//! can feed this projection. We never trust old cache files or persist a second
//! set of block bodies. On startup the normal pinned replay rebuilds the index.
//! An archive failure disables market history, never voting or wallet execution.
use super::application::web_explorer::MarketIndex;
use crate::{Result, validator::Progress};
use data_encoding::HEXLOWER;
use rand::{TryRng, rngs::SysRng};
use serde_json::{Value, json};
use sha3::{Digest, Sha3_256};
use std::collections::BTreeMap;
use std::fs::{self, File, OpenOptions};
use std::io::{Read, Seek, SeekFrom, Write};
use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};

const MAX_EVENTS: usize = 250_000;
const MAX_BYTES: u64 = 128 * 1024 * 1024;
const MAX_ROW: usize = 4096;

fn scratch(directory: &Path) -> Result<File> {
    if !fs::symlink_metadata(directory)?.is_dir() {
        return Err("Expected a local market data directory".into());
    }
    let mut nonce = [0u8; 16];
    SysRng
        .try_fill_bytes(&mut nonce)
        .map_err(|_| "System entropy unavailable")?;
    let path = directory.join(format!("market-{}.tmp", HEXLOWER.encode(&nonce)));
    let mut options = OpenOptions::new();
    options.read(true).write(true).create_new(true);
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        // FILE_FLAG_DELETE_ON_CLOSE and exclusive access prevent reuse.
        options.share_mode(0).custom_flags(0x0400_0000);
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let file = options.open(&path)?;
    #[cfg(not(windows))]
    fs::remove_file(path)?;
    Ok(file)
}

struct Entry {
    offset: u64,
    size: u16,
    digest: [u8; 32],
}

struct Store {
    file: File,
    entries: BTreeMap<String, Vec<Entry>>,
    bytes: u64,
    count: usize,
}
impl Store {
    fn push(&mut self, symbol: &str, row: Value) -> Result<()> {
        let data = serde_json::to_vec(&row)?;
        let end = self
            .bytes
            .checked_add(data.len() as u64)
            .ok_or("Size overflow")?;
        if self.count >= MAX_EVENTS || data.len() > MAX_ROW || end > MAX_BYTES {
            return Err("Market archive at capacity".into());
        }
        if self.file.seek(SeekFrom::End(0))? != self.bytes {
            return Err("Market archive changed length".into());
        }
        self.file.write_all(&data)?;
        // The lookup table and commitments live only in trusted process
        // memory. Disk bytes cannot select offsets, lengths or digest values.
        self.entries
            .entry(symbol.to_owned())
            .or_default()
            .push(Entry {
                offset: self.bytes,
                size: data.len().try_into()?,
                digest: Sha3_256::digest(&data).into(),
            });
        self.count += 1;
        self.bytes = end;
        Ok(())
    }

    fn page(&self, symbol: &str, offset: usize, limit: usize) -> Result<(usize, Vec<Value>)> {
        if !(1..=100).contains(&limit) || self.file.metadata()?.len() != self.bytes {
            return Err("Invalid market event page or archive length".into());
        }
        let entries = self.entries.get(symbol).ok_or("Missing market history")?;
        let mut rows = Vec::with_capacity(limit);
        let mut file = &self.file;
        for row in entries.iter().rev().skip(offset).take(limit) {
            let mut data = vec![0u8; row.size as usize];
            file.seek(SeekFrom::Start(row.offset))?;
            file.read_exact(&mut data)?;
            if <[u8; 32]>::from(Sha3_256::digest(&data)) != row.digest {
                return Err("Unverified market archive event".into());
            }
            rows.push(serde_json::from_slice(&data)?);
        }
        Ok((entries.len(), rows))
    }
}

pub(super) struct Archive {
    head: Progress,
    index: MarketIndex,
    store: Store,
    unavailable: AtomicBool,
}
impl Archive {
    pub(super) fn configured(head: &Progress) -> Result<Option<Self>> {
        let Some(flag) = std::env::var_os("OTH_MARKET_ARCHIVE") else {
            return Ok(None);
        };
        if flag != "1" {
            return Err("Expected OTH_MARKET_ARCHIVE=1 or unset".into());
        }
        let folder = std::env::var_os("OTH_SITE_DATA").ok_or("Missing market archive directory")?;
        Self::open(head, Path::new(&folder)).map(Some)
    }
    fn open(head: &Progress, directory: &Path) -> Result<Self> {
        if head.height != 0 || head.tip != head.genesis || !crate::valid_hash(&head.genesis) {
            return Err("Market history must start at verified genesis".into());
        }
        Ok(Self {
            head: head.clone(),
            index: MarketIndex::default(),
            store: Store {
                file: scratch(directory)?,
                entries: BTreeMap::new(),
                count: 0,
                bytes: 0,
            },
            unavailable: AtomicBool::new(false),
        })
    }

    pub(super) fn record(&mut self, head: &Progress, prev: &str, timestamp: u64, txs: &[Value]) {
        if self.unavailable.load(Ordering::Relaxed) {
            return;
        }
        if head.genesis != self.head.genesis
            || head.network != self.head.network
            || head.height.checked_sub(1) != Some(self.head.height)
            || prev != self.head.tip
            || !crate::valid_hash(&head.tip)
            || self
                .index
                .record(head.height, timestamp, txs, |symbol, row| {
                    self.store.push(symbol, row)
                })
                .is_err()
        {
            self.unavailable.store(true, Ordering::Relaxed);
            return;
        }
        self.head.clone_from(head);
    }

    pub(super) fn projection(&self, head: &Progress) -> Result<&MarketIndex> {
        if self.unavailable.load(Ordering::Relaxed)
            || head.genesis != self.head.genesis
            || head.network != self.head.network
            || head.height != self.head.height
            || head.tip != self.head.tip
            || head.state_root != self.head.state_root
        {
            return Err("Market archive unavailable for the verified head".into());
        }
        Ok(&self.index)
    }

    pub(super) fn page(
        &self,
        head: &Progress,
        symbol: &str,
        offset: usize,
        limit: usize,
    ) -> Result<(usize, Vec<Value>)> {
        self.projection(head)?;
        if !(1..=100).contains(&limit) || !self.store.entries.contains_key(symbol) {
            return Err("Invalid archive page request".into());
        }
        self.store.page(symbol, offset, limit).inspect_err(|_| {
            self.unavailable.store(true, Ordering::Relaxed);
        })
    }

    pub(super) fn status(&self, head: &Progress) -> Value {
        json!({"enabled":true,"ready":self.projection(head).is_ok(),
            "genesis":head.genesis,"network":head.network,"height":head.height,"tip":head.tip,
            "indexedHeight":self.head.height,"events":self.store.count,"bytes":self.store.bytes,
            "maxEvents":MAX_EVENTS,"maxBytes":MAX_BYTES})
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn genesis() -> Progress {
        Progress {
            genesis: "a".repeat(64),
            network: "b".repeat(64),
            tip: "a".repeat(64),
            state_root: "c".repeat(64),
            height: 0,
            votes: 0,
            transactions: 0,
            leader_order: vec![1, 2, 3, 4],
        }
    }
    fn advance(a: &mut Archive, h: &mut Progress, txs: &[Value]) {
        let prev = h.tip.clone();
        h.height += 1;
        h.tip = format!("{:064x}", h.height);
        h.transactions += txs.len() as u64;
        a.record(h, &prev, h.height, txs);
    }
    fn token() -> Value {
        json!({"id":"a","from":"maker","signature":"do not copy",
            "action":{"type":"createToken","symbol":"ORB","supply":1_000_000,
            "profile":{"description":"do not copy"},"creatorFeeBps":5}})
    }

    #[test]
    fn history_after_display_eviction_is_paged_and_head_bound() -> Result<()> {
        let mut h = genesis();
        let mut a = Archive::open(&h, &std::env::temp_dir())?;
        advance(&mut a, &mut h, &[token()]);
        let size = a.store.bytes;
        for _ in 0..4_100 {
            advance(
                &mut a,
                &mut h,
                &[json!({"id":"plain","from":"sender","action":{"type":"transfer","amount":1}})],
            );
        }
        assert_eq!(a.store.bytes, size);
        advance(
            &mut a,
            &mut h,
            &[
                json!({"id":"z","from":"maker","action":{"type":"sendToken","to":"other","amount":10,"symbol":"ORB"}}),
            ],
        );
        assert_eq!(a.status(&h)["indexedHeight"], 4_102);
        let (total, latest) = a.page(&h, "ORB", 0, 1)?;
        assert_eq!(total, 2);
        assert_eq!(latest[0]["height"], 4_102);
        let (_, oldest) = a.page(&h, "ORB", 1, 1)?;
        assert_eq!(oldest[0]["height"], 1);
        assert_eq!(oldest[0]["id"], "a");
        assert!(!oldest[0].to_string().contains("do not copy"));
        assert!(a.page(&h, "ORB", 2, 100)?.1.is_empty());
        assert!(a.page(&h, "ORB", 0, 101).is_err());
        assert!(a.page(&h, "MISSING", 0, 1).is_err());
        assert!(a.page(&genesis(), "ORB", 0, 1).is_err());
        let mut other = h.clone();
        other.state_root = "d".repeat(64);
        assert!(a.projection(&other).is_err());
        other = h.clone();
        other.network = "e".repeat(64);
        assert!(a.projection(&other).is_err());
        other = h.clone();
        other.tip = "f".repeat(64);
        assert!(a.projection(&other).is_err());
        assert!(Archive::open(&h, &std::env::temp_dir()).is_err());
        Ok(())
    }
    #[test]
    fn cross_block_orders_locks_and_streams_are_preserved() -> Result<()> {
        let mut h = genesis();
        let mut a = Archive::open(&h, &std::env::temp_dir())?;
        advance(
            &mut a,
            &mut h,
            &[
                token(),
                json!({"id":"market","from":"maker","action":{"type":"createPool","symbol":"ORB","oth":100_000,"token":100_000}}),
                json!({"id":"order","from":"maker","action":{"type":"placeOrder","symbol":"ORB","side":"sell","oth":40_000,"token":200}}),
                json!({"id":"lock","from":"maker","action":{"type":"lockToken","symbol":"ORB","amount":91}}),
                json!({"id":"stream","from":"maker","action":{"type":"fundStream","symbol":"ORB","amount":1_000,"startsAt":1,"endsAt":3,"to":"bob"}}),
            ],
        );
        advance(
            &mut a,
            &mut h,
            &[
                json!({"id":"fill","from":"bob","action":{"type":"fillOrder","id":"order"}}),
                json!({"id":"unlock","from":"maker","action":{"type":"unlockToken","symbol":"ORB","id":"lock"}}),
                json!({"id":"first","from":"bob","action":{"type":"claimStream","id":"stream"}}),
            ],
        );
        advance(
            &mut a,
            &mut h,
            &[json!({"id":"second","from":"bob","action":{"type":"claimStream","id":"stream"}})],
        );
        let (total, list) = a.page(&h, "ORB", 0, 4)?;
        assert_eq!(total, 9);
        assert_eq!(list[0]["amount"], 500);
        assert_eq!(list[1]["amount"], 500);
        assert_eq!(list[2]["amount"], 91);
        assert_eq!(list[3]["from"], "maker");
        assert_eq!(list[3]["to"], "bob");
        assert_eq!(list[3]["creatorFee"], 20);
        Ok(())
    }
    #[test]
    fn altered_records_stale_history_and_exhaustion_fail_closed() -> Result<()> {
        let mut h = genesis();
        let mut a = Archive::open(&h, &std::env::temp_dir())?;
        advance(&mut a, &mut h, &[token()]);
        a.store.file.rewind()?;
        a.store.file.write_all(&[0])?;
        assert!(a.page(&h, "ORB", 0, 1).is_err());
        assert_eq!(a.status(&h)["ready"], false);
        a.store.file.set_len(0)?;
        assert!(a.store.page("ORB", 0, 1).is_err());

        let mut h = genesis();
        let mut a = Archive::open(&h, &std::env::temp_dir())?;
        a.store.count = MAX_EVENTS;
        advance(&mut a, &mut h, &[token()]);
        assert_eq!(a.status(&h)["ready"], false);
        assert_eq!(a.store.bytes, 0);
        assert!(a.projection(&h).is_err());
        let mut a = Archive::open(&genesis(), &std::env::temp_dir())?;
        a.record(&h, "different predecessor", 1, &[token()]);
        assert_eq!(a.status(&h)["ready"], false);
        assert_eq!(a.store.count, 0);
        assert!(a.store.push("ORB", json!("z".repeat(MAX_ROW))).is_err());
        Ok(())
    }
}
