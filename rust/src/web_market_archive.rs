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
use std::sync::Mutex;
use std::sync::atomic::{AtomicBool, Ordering};

const MAX_EVENTS: usize = 8_000_000;
const MAX_BYTES: u64 = 4 * 1024 * 1024 * 1024;
const MAX_MARKETS: usize = 8_192;
const MAX_TRADER_PAIRS: usize = 250_000;
const MAX_PENDING: usize = 16_384;
const MAX_ROW: usize = 4096;
const PAGE_ROWS: usize = 64;
const ENTRY_BYTES: usize = 8 + 2 + 32;
const PAGE_BYTES: usize = PAGE_ROWS * ENTRY_BYTES;
const _: () = assert!(PAGE_BYTES <= MAX_ROW);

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

// The in-memory root commits to a complete page of row descriptors. Only
// deserialize offsets / lengths after verifying the page against its root.
// All entry bytes are created from the verified replay in this process.
struct Entry {
    offset: u64,
    size: u16,
    digest: [u8; 32],
}
impl Entry {
    fn new(offset: u64, data: &[u8]) -> Result<Self> {
        Ok(Self {
            offset,
            size: data.len().try_into()?,
            digest: Sha3_256::digest(data).into(),
        })
    }

    fn read(&self, file: &mut File, before: u64) -> Result<Vec<u8>> {
        let size = usize::from(self.size);
        if !(1..=MAX_ROW).contains(&size)
            || self
                .offset
                .checked_add(u64::from(self.size))
                .is_none_or(|end| end > before)
        {
            return Err("Invalid market archive extent".into());
        }
        let mut bytes = vec![0; size];
        file.seek(SeekFrom::Start(self.offset))?;
        file.read_exact(&mut bytes)?;
        if <[u8; 32]>::from(Sha3_256::digest(&bytes)) != self.digest {
            return Err("Unverified market archive data".into());
        }
        Ok(bytes)
    }

    fn entries(&self, file: &mut File, before: u64) -> Result<Vec<Self>> {
        if usize::from(self.size) != PAGE_BYTES {
            return Err("Invalid market index page".into());
        }
        self.read(file, before)?
            .as_chunks::<ENTRY_BYTES>()
            .0
            .iter()
            .map(|item| {
                Ok(Self {
                    offset: u64::from_le_bytes(item[..8].try_into()?),
                    size: u16::from_le_bytes(item[8..10].try_into()?),
                    digest: item[10..].try_into()?,
                })
            })
            .collect()
    }
}

#[derive(Default)]
struct History {
    pages: Vec<Entry>,
    tail: Vec<Entry>,
}
impl History {
    fn len(&self) -> usize {
        self.pages.len() * PAGE_ROWS + self.tail.len()
    }

    fn seal(&mut self, file: &mut File, offset: u64) -> Result<()> {
        let mut page = Vec::with_capacity(PAGE_BYTES);
        for row in &self.tail {
            page.extend_from_slice(&row.offset.to_le_bytes());
            page.extend_from_slice(&row.size.to_le_bytes());
            page.extend_from_slice(&row.digest);
        }
        file.write_all(&page)?;
        self.pages.push(Entry::new(offset, &page)?);
        self.tail.clear();
        Ok(())
    }
}

struct Store {
    // Concurrent queries must not move the file cursor under another read.
    file: Mutex<File>,
    entries: BTreeMap<String, History>,
    bytes: u64,
    index_bytes: u64,
    count: usize,
}
impl Store {
    fn push(&mut self, symbol: &str, row: Value) -> Result<()> {
        let data = serde_json::to_vec(&row)?;
        if self.count >= MAX_EVENTS
            || data.len() > MAX_ROW
            || (self.entries.len() >= MAX_MARKETS && !self.entries.contains_key(symbol))
        {
            return Err("Market archive at capacity".into());
        }
        let history = self.entries.entry(symbol.to_owned()).or_default();
        let seal = history.tail.len() + 1 == PAGE_ROWS;
        let added = if seal { PAGE_BYTES as u64 } else { 0 };
        let end = self
            .bytes
            .checked_add(data.len() as u64)
            .ok_or("Size overflow")?;
        let total = end
            .checked_add(added)
            .filter(|&n| n <= MAX_BYTES)
            .ok_or("Market archive byte capacity reached")?;
        let file = self
            .file
            .get_mut()
            .map_err(|_| "Market archive unavailable")?;
        if file.seek(SeekFrom::End(0))? != self.bytes {
            return Err("Market archive changed length".into());
        }
        file.write_all(&data)?;
        history.tail.push(Entry::new(self.bytes, &data)?);
        if seal {
            history.seal(file, end)?;
            self.index_bytes += added;
        }
        self.count += 1;
        self.bytes = total;
        Ok(())
    }

    fn page(&self, symbol: &str, offset: usize, limit: usize) -> Result<(usize, Vec<Value>)> {
        let mut file = self.file.lock().map_err(|_| "Market archive unavailable")?;
        if !(1..=100).contains(&limit) || file.metadata()?.len() != self.bytes {
            return Err("Invalid market event page or archive length".into());
        }
        let history = self.entries.get(symbol).ok_or("Missing market history")?;
        let total = history.len();
        let mut end = total.saturating_sub(offset);
        let start = end.saturating_sub(limit);
        let mut rows = Vec::with_capacity(end - start);
        // Jump directly to the requested range. Even the oldest 100-event
        // query needs at most three authenticated index-page reads.
        while end > start {
            let number = (end - 1) / PAGE_ROWS;
            let base = number * PAGE_ROWS;
            let decoded;
            let (entries, before) = if let Some(root) = history.pages.get(number) {
                decoded = root.entries(&mut file, self.bytes)?;
                (&decoded, root.offset)
            } else {
                (&history.tail, self.bytes)
            };
            let first = start.max(base);
            for entry in entries[first - base..end - base].iter().rev() {
                rows.push(serde_json::from_slice(&entry.read(&mut file, before)?)?);
            }
            end = first;
        }
        Ok((total, rows))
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
                file: Mutex::new(scratch(directory)?),
                entries: BTreeMap::new(),
                count: 0,
                bytes: 0,
                index_bytes: 0,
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
            || self.index.counts().0 > MAX_TRADER_PAIRS
            || self.index.counts().1 > MAX_PENDING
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
        let (trader_pairs, pending) = self.index.counts();
        json!({"enabled":true,"ready":self.projection(head).is_ok(),
            "genesis":head.genesis,"network":head.network,"height":head.height,"tip":head.tip,
            "indexedHeight":self.head.height,"events":self.store.count,"bytes":self.store.bytes,
            "pageRows":PAGE_ROWS,"indexBytes":self.store.index_bytes,
            "markets":self.store.entries.len(),"maxMarkets":MAX_MARKETS,
            "pending":pending,"maxPending":MAX_PENDING,
            "traderPairs":trader_pairs,"maxTraderPairs":MAX_TRADER_PAIRS,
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
        assert_eq!(a.status(&h)["pending"], 3);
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
        assert_eq!(a.status(&h)["traderPairs"], 2);
        assert_eq!(a.status(&h)["pending"], 0);
        Ok(())
    }

    #[test]
    fn interleaved_pages_match_projection_across_boundaries() -> Result<()> {
        let mut h = genesis();
        let mut a = Archive::open(&h, &std::env::temp_dir())?;
        let mut other = token();
        other["action"]["symbol"] = json!("SUN");
        other["id"] = json!("other");
        advance(&mut a, &mut h, &[token(), other]);
        for i in 1..=PAGE_ROWS * 3 {
            let transfer = |symbol: &str| {
                json!({"id":format!("{symbol}{i}"),"from":"maker",
                    "action":{"type":"sendToken","to":"other","amount":i,"symbol":symbol}})
            };
            advance(&mut a, &mut h, &[transfer("ORB"), transfer("SUN")]);
        }
        assert_eq!(a.status(&h)["indexBytes"], PAGE_BYTES * 6);
        assert_eq!(a.status(&h)["markets"], 2);
        for market in ["ORB", "SUN"] {
            for offset in [0, 1, 62, 63, 64, 65, 93, 120, 190, 193, usize::MAX] {
                let (total, rows) = a.page(&h, market, offset, 100)?;
                assert_eq!(total, 193);
                let ids: Vec<_> = rows.iter().map(|r| r["id"].as_str().unwrap()).collect();
                let expected: Vec<_> = (0..193)
                    .rev()
                    .skip(offset)
                    .take(100)
                    .map(|i| {
                        if i == 0 {
                            if market == "ORB" {
                                "a".to_owned()
                            } else {
                                "other".to_owned()
                            }
                        } else {
                            format!("{market}{i}")
                        }
                    })
                    .collect();
                assert_eq!(ids, expected);
            }
        }
        Ok(())
    }

    #[test]
    fn disk_index_and_rows_each_require_their_commitment() -> Result<()> {
        for damage_index in [false, true] {
            let mut h = genesis();
            let mut a = Archive::open(&h, &std::env::temp_dir())?;
            advance(&mut a, &mut h, &[token()]);
            for i in 1..PAGE_ROWS {
                advance(
                    &mut a,
                    &mut h,
                    &[
                        json!({"id":i.to_string(),"from":"maker","action":{"type":"sendToken",
                        "to":"other","amount":1,"symbol":"ORB"}}),
                    ],
                );
            }
            let root_offset = a.store.entries["ORB"].pages[0].offset;
            let file = a.store.file.get_mut().unwrap();
            file.seek(SeekFrom::Start(if damage_index { root_offset } else { 0 }))?;
            file.write_all(&[0xff; 8])?;
            assert!(a.page(&h, "ORB", PAGE_ROWS - 1, 1).is_err());
            assert_eq!(a.status(&h)["ready"], false);
            assert!(a.page(&h, "ORB", 0, 1).is_err());
        }
        Ok(())
    }

    #[test]
    fn sparse_history_exceeds_both_previous_limits() -> Result<()> {
        let h = genesis();
        let mut a = Archive::open(&h, &std::env::temp_dir())?;
        // Synthetic store rows exercise the actual file, serialization and
        // commitments. No validator traffic or performance claim is implied.
        let body = "x".repeat(540);
        let total = 250_001;
        for i in 0..total {
            a.store.push("ORB", json!({"n":i,"body":body}))?;
        }
        let history = &a.store.entries["ORB"];
        assert_eq!(history.pages.len(), total / PAGE_ROWS);
        assert_eq!(history.tail.len(), total % PAGE_ROWS);
        assert_eq!(
            a.store.index_bytes,
            (history.pages.len() * PAGE_BYTES) as u64
        );
        assert!(a.store.bytes - a.store.index_bytes > 128 * 1024 * 1024);
        assert_eq!(a.store.page("ORB", total - 1, 1)?.1[0]["n"], 0);
        assert_eq!(a.store.page("ORB", 0, 1)?.1[0]["n"], total - 1);
        Ok(())
    }

    #[test]
    fn archive_byte_budget_includes_committing_the_pending_page() -> Result<()> {
        let h = genesis();
        let mut a = Archive::open(&h, &std::env::temp_dir())?;
        for i in 1..PAGE_ROWS {
            a.store.push("ORB", json!(i))?;
        }
        let before = a.store.bytes;
        a.store.bytes = MAX_BYTES - PAGE_BYTES as u64;
        let error = a.store.push("ORB", json!(0)).unwrap_err();
        assert_eq!(error.to_string(), "Market archive byte capacity reached");
        assert_eq!(a.store.file.get_mut().unwrap().metadata()?.len(), before);
        assert_eq!(a.store.count, PAGE_ROWS - 1);
        Ok(())
    }
    #[test]
    fn altered_records_stale_history_and_exhaustion_fail_closed() -> Result<()> {
        let mut h = genesis();
        let mut a = Archive::open(&h, &std::env::temp_dir())?;
        advance(&mut a, &mut h, &[token()]);
        a.store.file.get_mut().unwrap().rewind()?;
        a.store.file.get_mut().unwrap().write_all(&[0])?;
        assert!(a.page(&h, "ORB", 0, 1).is_err());
        assert_eq!(a.status(&h)["ready"], false);
        a.store.file.get_mut().unwrap().set_len(0)?;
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
