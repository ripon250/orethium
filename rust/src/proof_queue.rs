//! Private, pipe-only JSON-RPC worker for an operator-pinned, immutable tip.
//! No networking, wallet secrets, storage, arbitrary programs or ledger mutation.
//! A fresh process is required to change pins. Keep the install tree read-only.
use crate::{Result, valid_hash, verify::verify_envelope};
use data_encoding::{BASE64, HEXLOWER};
use serde::Deserialize;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use sha3::Sha3_256;
use std::{
    collections::HashMap,
    fs,
    io::{self, BufRead, Read, Write},
    path::PathBuf,
    process::{Command, Stdio},
    sync::{Arc, Mutex, mpsc},
    thread,
    time::{Duration, SystemTime, UNIX_EPOCH},
};

const PROFILE: &str = "OTH-TFHE-ADD-1";
const CIPHER: usize = 2049 * 8;
const CAPACITY: usize = 16;
const REQUEST_LIMIT: u64 = 128 * 1024;
const OUTPUT_LIMIT: u64 = 432_000;
const REFUSED: &str = "Encrypted request rejected";

fn now() -> Result<u64> {
    Ok(SystemTime::now()
        .duration_since(UNIX_EPOCH)?
        .as_millis()
        .try_into()?)
}
fn decode(input: &str, limit: usize) -> Result<Vec<u8>> {
    if input.is_empty() || input.len() > limit.div_ceil(3) * 4 {
        return Err(REFUSED.into());
    }
    let b = BASE64.decode(input.as_bytes())?;
    if b.len() > limit || BASE64.encode(&b) != input {
        return Err(REFUSED.into());
    }
    Ok(b)
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct Job {
    format: String,
    signer_id: String,
    network: String,
    tip: String,
    nonce: String,
    expires: u64,
    ciphertext: String,
    authorization: String,
}
impl Job {
    fn binding(&self) -> Result<String> {
        let fields = serde_json::to_vec(&(
            &self.format,
            &self.signer_id,
            &self.network,
            &self.tip,
            &self.nonce,
            self.expires,
            &self.ciphertext,
        ))?;
        Ok(BASE64.encode(
            &Sha3_256::new()
                .chain_update(b"OTH/TFHE-ADD/REQUEST/1\0")
                .chain_update(fields)
                .finalize(),
        ))
    }
}
struct Provider {
    bin: PathBuf,
    sha: String,
    key: Vec<u8>,
    signer: String,
    network: String,
    tip: String,
}
impl Provider {
    fn load(args: &[String]) -> Result<Self> {
        let [binary, sha, key, network, tip] = args else {
            return Err(REFUSED.into());
        };
        let bin = PathBuf::from(binary);
        if !bin.is_absolute() || ![sha, network, tip].iter().all(|v| valid_hash(v)) {
            return Err(REFUSED.into());
        }
        let public = decode(key, 2001)?;
        if public.len() != 2001 || public[0] != 4 {
            return Err(REFUSED.into());
        }
        let p = Self {
            bin,
            sha: sha.clone(),
            signer: HEXLOWER.encode(&Sha3_256::digest(&public)),
            key: public,
            network: network.clone(),
            tip: tip.clone(),
        };
        p.pin()?;
        Ok(p)
    }
    fn pin(&self) -> Result<()> {
        let meta = fs::symlink_metadata(&self.bin)?;
        if !meta.is_file() || !(1..=64 * 1024 * 1024).contains(&meta.len()) {
            return Err(REFUSED.into());
        }
        let mut file = fs::File::open(&self.bin)?.take(meta.len() + 1);
        let mut hash = Sha256::new();
        let mut buf = [0u8; 16384];
        let mut count = 0;
        loop {
            let n = file.read(&mut buf)?;
            if n == 0 {
                break;
            }
            hash.update(&buf[..n]);
            count += n as u64;
        }
        if count != meta.len() || HEXLOWER.encode(&hash.finalize()) != self.sha {
            return Err(REFUSED.into());
        }
        Ok(())
    }
    fn admit(&self, job: &Job, time: u64) -> Result<String> {
        if job.format != PROFILE
            || job.network != self.network
            || job.tip != self.tip
            || job.signer_id != self.signer
            || !valid_hash(&job.nonce)
            || !(1..=60_000).contains(&job.expires.saturating_sub(time))
        {
            return Err(REFUSED.into());
        }
        let c = decode(&job.ciphertext, 2 * CIPHER)?;
        if c.len() != 2 * CIPHER
            || c.as_chunks::<CIPHER>()
                .0
                .iter()
                .any(|x| x[..CIPHER - 8].iter().all(|b| *b == 0))
        {
            return Err(REFUSED.into());
        }
        let id = job.binding()?;
        let msg = format!("OTH/TFHE-ADD/AUTHORIZE/1\0{id}");
        verify_envelope(
            &self.key,
            msg.as_bytes(),
            &decode(&job.authorization, 48_000)?,
        )?;
        Ok(id)
    }
    fn invoke(&self, role: &str, args: Value, ticket: &Ticket) -> Result<Value> {
        self.pin()?;
        ticket.live()?;
        let mut cmd = Command::new(&self.bin);
        cmd.env_clear();
        #[cfg(windows)]
        if let Some(root) = std::env::var_os("SystemRoot") {
            cmd.env("SystemRoot", root);
        }
        let mut child = cmd
            .arg(role)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()?;
        let mut input = child.stdin.take().ok_or(REFUSED)?;
        let output = child.stdout.take().ok_or(REFUSED)?;
        let data = thread::spawn(move || -> Result<Vec<u8>> {
            let mut buf = Vec::new();
            output.take(OUTPUT_LIMIT + 1).read_to_end(&mut buf)?;
            if buf.len() as u64 > OUTPUT_LIMIT {
                return Err(REFUSED.into());
            }
            Ok(buf)
        });
        let write = thread::spawn(move || writeln!(input, "{args}"));
        // Drain both pipes concurrently. Even a wedged worker is reaped.
        let status = (|| -> Result<()> {
            loop {
                ticket.live()?;
                if let Some(exit) = child.try_wait()? {
                    return if exit.success() {
                        Ok(())
                    } else {
                        Err(REFUSED.into())
                    };
                }
                thread::sleep(Duration::from_millis(5));
            }
        })();
        if status.is_err() {
            let _ = child.kill();
            let _ = child.wait();
        }
        let sent = write.join().map_err(|_| REFUSED)?;
        let received = data.join().map_err(|_| REFUSED)?;
        status?;
        sent?;
        Ok(serde_json::from_slice(&received?)?)
    }
    fn execute(&self, job: &Job, ticket: &Ticket) -> Result<Value> {
        ticket.advance("running")?;
        let id = self.admit(job, now()?)?;
        let pair = self.invoke("prove", json!([id, job.ciphertext]), ticket)?;
        let [output, proof]: [String; 2] = serde_json::from_value(pair)?;
        if decode(&output, CIPHER)?.len() != CIPHER || decode(&proof, 262144)?.is_empty() {
            return Err(REFUSED.into());
        }
        ticket.advance("verifying")?;
        if self.invoke("verify", json!([id, job.ciphertext, output, proof]), ticket)? != true {
            return Err(REFUSED.into());
        }
        Ok(json!({"format":"OTH-TFHE-ADD-RESULT-1","binding":id,"output":output,"proof":proof}))
    }
}

struct Progress {
    status: &'static str,
    value: Option<Value>,
}
struct Ticket {
    nonce: String,
    submitted: u64,
    expires: u64,
    deadline: std::time::Instant,
    result: Mutex<Progress>,
}
impl Ticket {
    fn live(&self) -> Result<()> {
        if now()? >= self.expires
            || std::time::Instant::now() >= self.deadline
            || self.result.lock().map_err(|_| REFUSED)?.status == "cancelled"
        {
            return Err(REFUSED.into());
        }
        Ok(())
    }
    fn advance(&self, status: &'static str) -> Result<()> {
        self.live()?;
        let mut state = self.result.lock().map_err(|_| REFUSED)?;
        if state.status == "cancelled" {
            return Err(REFUSED.into());
        }
        state.status = status;
        Ok(())
    }
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Call {
    jsonrpc: String,
    id: u64,
    method: String,
    #[serde(default)]
    params: Value,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct Handle {
    job_id: String,
}

type Submit = mpsc::SyncSender<(Job, Arc<Ticket>)>;
#[derive(Default)]
struct Queue {
    tickets: HashMap<String, Arc<Ticket>>,
    last: u64,
}
impl Queue {
    fn rpc(&mut self, c: Call, p: &Provider, tx: &Submit) -> Result<Value> {
        let time = now()?;
        if c.jsonrpc != "2.0" || time < self.last {
            return Err(REFUSED.into());
        }
        self.last = time;
        self.tickets.retain(|_, t| t.expires > time);
        match c.method.as_str() {
            "orethium_blindProofCapabilities" if c.params.is_null() || c.params == json!({}) => Ok(
                json!({"format":PROFILE,"configured":true,"signerId":p.signer,"network":p.network,
                    "tip":p.tip,"experimental":true,"zeroKnowledge":false,"threshold":false,
                    "externalDelegation":false,"ledgerWrites":false,"capacity":CAPACITY,"parallelism":1}),
            ),
            "orethium_submitBlindProofJob" => {
                if self.tickets.len() >= CAPACITY {
                    return Err(REFUSED.into());
                }
                let j: Job = serde_json::from_value(c.params)?;
                if self.tickets.values().any(|t| t.nonce == j.nonce) {
                    return Err(REFUSED.into());
                }
                let binding = p.admit(&j, time)?;
                let id = HEXLOWER.encode(&Sha3_256::digest(binding.as_bytes()));
                let t = Arc::new(Ticket {
                    nonce: j.nonce.clone(),
                    submitted: time,
                    expires: j.expires,
                    deadline: std::time::Instant::now()
                        + Duration::from_millis(30_000.min(j.expires - time)),
                    result: Mutex::new(Progress {
                        status: "queued",
                        value: None,
                    }),
                });
                tx.try_send((j, t.clone())).map_err(|_| REFUSED)?;
                self.tickets.insert(id.clone(), t);
                Ok(json!({"jobId":id,"status":"queued"}))
            }
            "orethium_getBlindProofJob"
            | "orethium_cancelBlindProofJob"
            | "orethium_getBlindProofResult" => {
                let h: Handle = serde_json::from_value(c.params)?;
                let t = self.tickets.get(&h.job_id).ok_or(REFUSED)?;
                let mut st = t.result.lock().map_err(|_| REFUSED)?;
                if c.method == "orethium_getBlindProofResult" {
                    return Ok(st.value.clone().ok_or(REFUSED)?);
                }
                if c.method == "orethium_cancelBlindProofJob" {
                    if !matches!(st.status, "queued" | "running" | "verifying") {
                        return Err(REFUSED.into());
                    }
                    st.status = "cancelled";
                }
                Ok(
                    json!({"jobId":h.job_id,"status":st.status,"submittedAt":t.submitted,"expiresAt":t.expires}),
                )
            }
            _ => Err(REFUSED.into()),
        }
    }
}

pub fn serve(args: &[String]) -> Result<()> {
    let provider = Arc::new(Provider::load(args)?);
    let p = provider.clone();
    let (tx, rx) = mpsc::sync_channel::<(Job, Arc<Ticket>)>(CAPACITY);
    let worker = thread::spawn(move || {
        for (job, t) in rx {
            let value = p.execute(&job, &t);
            if let Ok(mut st) = t.result.lock()
                && st.status != "cancelled"
            {
                if let Ok(v) = value
                    && now().is_ok_and(|x| x < t.expires)
                    && std::time::Instant::now() < t.deadline
                {
                    st.status = "verified";
                    st.value = Some(v);
                } else {
                    st.status = "failed";
                }
            }
        }
    });
    let mut q = Queue::default();
    let mut input = io::stdin().lock();
    let mut output = io::stdout().lock();
    let result = (|| -> Result<()> {
        loop {
            let mut line = Vec::new();
            if input
                .by_ref()
                .take(REQUEST_LIMIT + 1)
                .read_until(b'\n', &mut line)?
                == 0
            {
                break;
            }
            if line.len() as u64 > REQUEST_LIMIT || !line.ends_with(b"\n") {
                return Err(REFUSED.into());
            }
            let mut id = Value::Null;
            let answer = serde_json::from_slice::<Call>(&line).ok().and_then(|call| {
                id = json!(call.id);
                q.rpc(call, &provider, &tx).ok()
            });
            let reply = match answer {
                Some(data) => json!({"jsonrpc":"2.0","id":id,"result":data}),
                None => json!({"jsonrpc":"2.0","id":id,"error":{"code":-32602,"message":REFUSED}}),
            };
            writeln!(output, "{reply}")?;
            output.flush()?;
        }
        Ok(())
    })();
    for t in q.tickets.values() {
        if let Ok(mut st) = t.result.lock() {
            st.status = "cancelled";
        }
    }
    drop(tx);
    worker.join().map_err(|_| REFUSED)?;
    result
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn reject_wrong_pin_slot_and_malformed_input() {
        assert!(Provider::load(&[]).is_err());
        assert!(decode("AAAA", 2).is_err());
        assert!(
            serde_json::from_str::<Call>(
                r#"{"jsonrpc":"2.0","id":0,"method":"x","privateKey":"bad"}"#
            )
            .is_err()
        );
    }
    #[test]
    fn suite_four_binding_and_nonce_retention() -> Result<()> {
        let wallet = crate::HybridSigningKey::generate()?;
        let key = wallet.public_key();
        let signer = HEXLOWER.encode(&Sha3_256::digest(&key));
        let provider = Provider {
            bin: "unused".into(),
            sha: "0".repeat(64),
            key: key.to_vec(),
            signer: signer.clone(),
            network: "1".repeat(64),
            tip: "2".repeat(64),
        };
        let mut job = Job {
            format: PROFILE.into(),
            signer_id: signer,
            network: provider.network.clone(),
            tip: provider.tip.clone(),
            nonce: "3".repeat(64),
            expires: 5000,
            ciphertext: BASE64.encode(&vec![3; CIPHER * 2]),
            authorization: String::new(),
        };
        let msg = format!("OTH/TFHE-ADD/AUTHORIZE/1\0{}", job.binding()?);
        let sig = wallet.sign_envelope(msg.as_bytes())?;
        job.authorization = BASE64.encode(&sig);
        provider.admit(&job, 123)?;
        assert!(provider.admit(&job, 5000).is_err());
        for idx in [0, 1, 3310] {
            let mut bad = sig.clone();
            bad[idx] ^= 1;
            job.authorization = BASE64.encode(&bad);
            assert!(provider.admit(&job, 123).is_err());
        }
        job.authorization = BASE64.encode(&sig);
        job.tip = "4".repeat(64);
        assert!(provider.admit(&job, 123).is_err());
        Ok(())
    }
}
