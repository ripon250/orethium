//! Local, single-writer pool journal. Only public work and settlement IDs
//! are logged. No bearer credentials, claimant keys or signed payment bytes.
use super::*;
use std::io::{Seek, SeekFrom};
use std::path::Path;

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields, tag = "kind")]
pub(super) enum Entry {
    Join {
        registration: Registration,
    },
    Begin {
        network: String,
        sequence: u64,
        epoch: u64,
        bits: u8,
    },
    Assign {
        worker: usize,
    },
    Shares {
        worker: usize,
        packet: Packet,
    },
    Pending {
        receipt: Value,
    },
    Paid {
        head: Value,
    },
}
#[derive(Default)]
pub(super) struct Recovered {
    pub round: Option<Round>,
    pub uncertain: bool,
    pub receipt: Value,
}
pub(super) struct Log {
    file: File,
    hash: [u8; 32],
    end: u64,
    pub failed: bool,
}

impl Log {
    pub fn open(path: &Path, cfg: &mut Config, config: &[u8]) -> Result<(Self, Recovered)> {
        let header = format!("OTH/POOL/1/{}\n", HEXLOWER.encode(&Sha256::digest(config)));
        let mut opts = OpenOptions::new();
        opts.write(true).read(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            opts.mode(0o600);
        }
        let (mut file, new) = match opts.open(path) {
            Ok(f) => (f, true),
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => {
                if !path.symlink_metadata()?.is_file() {
                    return Err("Bad pool log path".into());
                }
                (OpenOptions::new().read(true).write(true).open(path)?, false)
            }
            Err(e) => return Err(e.into()),
        };
        file.try_lock()?;
        if new {
            file.write_all(header.as_bytes())?;
            file.sync_all()?;
            #[cfg(unix)]
            File::open(path.parent().ok_or("Missing pool directory")?)?.sync_all()?;
        } else {
            let mut actual = vec![0; header.len()];
            file.read_exact(&mut actual)?;
            if header.as_bytes() != actual {
                return Err("Pool enrollment or configuration changed".into());
            }
        }
        let mut recovered = Recovered::default();
        let mut hash = Sha256::digest(header.as_bytes()).into();
        let end = file.metadata()?.len();
        while file.stream_position()? < end {
            let mut len = [0; 4];
            file.read_exact(&mut len)?;
            let n = u32::from_be_bytes(len) as usize;
            if !(1..=LIMIT).contains(&n) {
                return Err("Invalid pool entry size".into());
            }
            let mut bytes = vec![0; n];
            file.read_exact(&mut bytes)?;
            let mut sum = [0; 32];
            file.read_exact(&mut sum)?;
            let expected: [u8; 32] = Sha256::new()
                .chain_update(hash)
                .chain_update(&bytes)
                .finalize()
                .into();
            if sum != expected {
                return Err("Damaged pool journal".into());
            }
            hash = sum;
            let entry: Entry = serde_json::from_slice(&bytes)?;
            if recovered.uncertain && !matches!(entry, Entry::Paid { .. }) {
                return Err("Unreconciled pool entry".into());
            }
            match entry {
                Entry::Join { registration } => {
                    let worker = cfg.candidate(&registration)?;
                    cfg.add_worker(&mut recovered.round, worker);
                }
                Entry::Begin {
                    network,
                    sequence,
                    epoch,
                    bits,
                } => {
                    recovered.round = Some(Round::new(cfg, &network, sequence, epoch, bits)?);
                }
                Entry::Assign { worker } => {
                    cfg.workers.get(worker).ok_or("Unknown worker")?;
                    recovered
                        .round
                        .as_mut()
                        .ok_or("Missing round")?
                        .issue(cfg, worker)?;
                }
                Entry::Shares { worker, packet } => {
                    cfg.workers.get(worker).ok_or("Unknown worker")?;
                    recovered
                        .round
                        .as_mut()
                        .ok_or("Missing round")?
                        .accept(cfg, worker, packet)?;
                }
                Entry::Pending { receipt } => {
                    let round = recovered.round.as_ref().ok_or("Missing round")?;
                    if receipt["round"] != round.id
                        || receipt["confirmed"] != false
                        || receipt["payments"]
                            != round
                                .orders(cfg, receipt["reward"].as_u64().ok_or("Missing reward")?)?
                                [1]["action"]["payments"]
                    {
                        return Err("Invalid persisted orders".into());
                    }
                    recovered.receipt = receipt;
                    recovered.uncertain = true;
                }
                Entry::Paid { head } => {
                    if !recovered.uncertain || head["genesis"] != cfg.genesis {
                        return Err("Unmatched settlement".into());
                    }
                    recovered.receipt["head"] = head;
                    recovered.receipt["confirmed"] = json!(true);
                    recovered.uncertain = false;
                }
            }
        }
        Ok((
            Self {
                file,
                hash,
                end,
                failed: false,
            },
            recovered,
        ))
    }

    pub fn record(&mut self, entry: Entry) -> Result<()> {
        if self.failed {
            return Err("Pool journal fault".into());
        }
        self.failed = true;
        let bytes = serde_json::to_vec(&entry)?;
        if bytes.len() > LIMIT || self.file.seek(SeekFrom::End(0))? != self.end {
            return Err("Unexpected pool log length".into());
        }
        let hash: [u8; 32] = Sha256::new()
            .chain_update(self.hash)
            .chain_update(&bytes)
            .finalize()
            .into();
        self.file.write_all(&(bytes.len() as u32).to_be_bytes())?;
        self.file.write_all(&bytes)?;
        self.file.write_all(&hash)?;
        self.file.sync_all()?;
        self.end += 36 + bytes.len() as u64;
        self.hash = hash;
        self.failed = false;
        Ok(())
    }
}

// Reconstruct the exact certified successor from pinned genesis. Never
// resubmit ambiguous work or infer success from a balance or network reply.
pub(super) fn reconcile(source: &Client, cfg: &Config, receipt: &Value) -> Result<Value> {
    let mut replay = Replica::connect(source, &cfg.genesis)?;
    let height = receipt["height"]
        .as_u64()
        .ok_or("Missing settlement height")?;
    let certified = source.status_pinned(&cfg.genesis)?;
    if height == 0 || height > certified.height {
        return Err("No certified successor".into());
    }
    for index in 1..=height {
        let block: Value = source.get(&format!("block/{index}"))?;
        if index == height {
            let rows = block["txs"]
                .as_array()
                .ok_or("No settlement transactions")?;
            if rows.len() != 2
                || block["prevHash"] != receipt["previousTip"]
                || rows[0]["id"] != receipt["claim"]
                || rows[1]["id"] != receipt["payout"]
                || rows[0]["from"] != cfg.from
                || rows[1]["from"] != cfg.from
                || rows[1]["action"]["payments"] != receipt["payments"]
            {
                return Err("Settlement IDs require manual reconciliation".into());
            }
        }
        replay.commit(block)?;
    }
    let head = json!(replay.progress()?);
    let after = replay.account(&cfg.from)?;
    if after["balance"] != 0
        || after["nonce"] != receipt["nonce"]
        || after["mined"] != receipt["expectedMined"]
        || (receipt["confirmed"] == true && receipt["head"] != head)
    {
        return Err("Incorrect settlement outcome".into());
    }
    Ok(head)
}
