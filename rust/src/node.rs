//! Standalone, single-host validator. Every seat owns an encrypted identity,
//! independent journal and verifier. Peer sockets and the JSON service are separate.
use crate::{
    HybridSigningKey, Result, execution,
    journal::Journal,
    mesh::{Channel, Mesh},
    quorum_for,
    validator::Progress,
    vault::{self, Enrollment},
    verify::{digest, verify_envelope, vote_message},
};
use data_encoding::BASE64;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{
    collections::BTreeMap,
    io::{self, Write},
    net::{TcpListener, TcpStream},
    path::Path,
    sync::{Arc, Mutex, MutexGuard},
    thread,
    time::{SystemTime, UNIX_EPOCH},
};
#[path = "http.rs"]
mod http;

fn now() -> Result<u64> {
    Ok(SystemTime::now()
        .duration_since(UNIX_EPOCH)?
        .as_millis()
        .try_into()?)
}

struct Seat {
    cfg: Enrollment,
    id: u8,
    signer: Arc<HybridSigningKey>,
    mesh: Mesh,
    chain: Mutex<Journal>,
    round: Mutex<()>,
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Info {
    height: u64,
    tip: String,
    held: Option<String>,
}

#[derive(Deserialize)]
#[serde(tag = "op", rename_all = "camelCase", deny_unknown_fields)]
enum Call {
    Head,
    Block { height: u64 },
    Reserved,
    Vote { candidate: Value, eligible: Vec<u8> },
    Commit { block: Value },
    Forward { txs: Vec<Value> },
}

struct Session {
    channel: Channel,
    info: Info,
}
fn ask(channel: &mut Channel, job: Value) -> Result<Value> {
    channel.send(&job)?;
    let mut answer = channel.receive()?;
    if answer.get("result").is_none() {
        return Err("Peer declined the request".into());
    }
    Ok(answer["result"].take())
}

// Bound fan-out by the enrolled committee size. Each worker owns a separate
// authenticated socket and results stay in the original peer order.
fn exchange(peers: &mut [Session], request: &Value) -> Vec<(u8, Value)> {
    thread::scope(|scope| {
        peers
            .iter_mut()
            .filter_map(|s| {
                thread::Builder::new()
                    .stack_size(8 << 20)
                    .spawn_scoped(scope, move || {
                        let id = s.channel.peer();
                        ask(&mut s.channel, request.clone()).ok().map(|v| (id, v))
                    })
                    .ok()
            })
            .collect::<Vec<_>>()
            .into_iter()
            .filter_map(|join| join.join().ok()?)
            .collect()
    })
}
impl Seat {
    fn chain(&self) -> Result<MutexGuard<'_, Journal>> {
        self.chain.lock().map_err(|_| "Journal unavailable".into())
    }
    fn info(&self) -> Result<Info> {
        let chain = self.chain()?;
        let h = chain.progress()?;
        Ok(Info {
            height: h.height,
            tip: h.tip,
            held: chain
                .pending()
                .and_then(|v| v["hash"].as_str().map(String::from)),
        })
    }
    fn quorum(&self) -> Result<usize> {
        Ok(usize::from(quorum_for(self.cfg.transport_keys.len())?))
    }
    fn probe(&self, id: u8) -> Result<Session> {
        let mut channel = self.mesh.connect(self.cfg.peer(id), id)?;
        let info = serde_json::from_value(ask(&mut channel, json!({"op":"head"}))?)?;
        Ok(Session { channel, info })
    }
    fn peers(&self) -> Vec<Session> {
        thread::scope(|scope| {
            (1..=self.cfg.transport_keys.len() as u8)
                .filter(|id| *id != self.id)
                .filter_map(|id| {
                    thread::Builder::new()
                        .stack_size(8 << 20)
                        .spawn_scoped(scope, move || self.probe(id))
                        .ok()
                })
                .collect::<Vec<_>>()
                .into_iter()
                .filter_map(|join| join.join().ok()?.ok())
                .collect()
        })
    }
    fn pull(&self, peers: &mut [Session]) -> Result<Progress> {
        peers.sort_by_key(|s| std::cmp::Reverse(s.info.height));
        let mut budget = 128;
        for s in peers.iter_mut() {
            let target = s.info.height;
            while budget > 0 {
                let h = self.chain()?.progress()?.height;
                if h >= target {
                    break;
                }
                budget -= 1;
                let Ok(block) = ask(&mut s.channel, json!({"op":"block","height":h+1})) else {
                    break;
                };
                if block["height"] != h + 1 || (target == h + 1 && block["hash"] != s.info.tip) {
                    break;
                }
                let mut c = self.chain()?;
                if c.progress()?.height != h {
                    continue;
                }
                if c.commit(block).is_err() {
                    break;
                }
            }
        }
        self.chain()?.progress()
    }
    fn sync(&self) -> Result<Progress> {
        let _guard = self
            .round
            .try_lock()
            .map_err(|_| "Another local round is active")?;
        self.pull(&mut self.peers())
    }
    fn locks(&self, candidate: &Value) -> Result<Vec<u8>> {
        let timestamp = candidate["timestamp"]
            .as_u64()
            .ok_or("Missing block time")?;
        if timestamp.saturating_add(29_000) >= now()? {
            return Ok(vec![]);
        }
        // An old proposal may be retried only on evidence from the actual
        // authenticated lock owners. Never trust another node's list of locks.
        let own = self.info()?;
        let mut held = Vec::new();
        if own.held.as_deref().is_some_and(|h| candidate["hash"] == h) {
            held.push(self.id)
        }
        for session in self.peers() {
            if session.info.tip == own.tip
                && session
                    .info
                    .held
                    .as_deref()
                    .is_some_and(|h| candidate["hash"] == h)
            {
                held.push(session.channel.peer())
            }
        }
        Ok(held)
    }
    fn accept_vote(&self, proposer: u8, eligible: &[u8], candidate: &Value) -> Result<Value> {
        if candidate["txs"].as_array().is_none_or(Vec::is_empty) {
            return Err("Empty or invalid candidate".into());
        }
        let head = self.chain()?.progress()?;
        for &higher in head.leader_order.iter().take_while(|&&id| id != proposer) {
            if higher == self.id || self.probe(higher).is_ok_and(|p| p.info.tip == head.tip) {
                return Err("A higher-priority validator is available".into());
            }
        }
        let locks = self.locks(candidate)?;
        self.chain()?
            .vote(&self.signer, proposer, eligible, &locks, candidate, now()?)
    }
    fn dispatch(&self, peer: u8, call: Call) -> Result<Value> {
        match call {
            Call::Head => Ok(serde_json::to_value(self.info()?)?),
            Call::Block { height } => self.chain()?.block(height),
            Call::Reserved => Ok(self.chain()?.pending().cloned().unwrap_or(Value::Null)),
            Call::Vote {
                candidate,
                eligible,
            } => self.accept_vote(peer, &eligible, &candidate),
            Call::Commit { block } => Ok(serde_json::to_value(self.chain()?.commit(block)?)?),
            Call::Forward { txs } => self.propose(txs, false),
        }
    }
    fn serve_peer(&self, socket: TcpStream) -> Result<()> {
        let mut link = self.mesh.accept(socket)?;
        for _ in 0..136 {
            let request = link.receive()?;
            let reply = match self.dispatch(link.peer(), serde_json::from_value(request)?) {
                Ok(result) => json!({"result":result}),
                Err(_) => json!({"error":"request rejected"}),
            };
            link.send(&reply)?;
        }
        Ok(())
    }
    fn candidate(&self, head: &Progress, txs: &[Value]) -> Result<Value> {
        let chain = self.chain()?;
        let state = chain.reader()?.state();
        let height = head.height.checked_add(1).ok_or("Height overflow")?;
        let timestamp = now()?.max(
            state["timestamp"]
                .as_u64()
                .ok_or("No block time")?
                .saturating_add(1),
        );
        let next = execution::apply_block(state, txs, height, timestamp)?;
        let mut body = json!({"height":height,"timestamp":timestamp,"prevHash":head.tip,"txs":txs,"stateRoot":execution::state_root(&next)?});
        body["hash"] = json!(digest("BLOCK", &body)?);
        Ok(body)
    }
    fn propose(&self, txs: Vec<Value>, forward: bool) -> Result<Value> {
        if txs.is_empty() || txs.len() > 4096 || serde_json::to_vec(&txs)?.len() > 3 * 1024 * 1024 {
            return Err("Invalid batch size".into());
        }
        let _round = self
            .round
            .try_lock()
            .map_err(|_| "Another local round is active")?;
        let mut peers = self.peers();
        let head = self.pull(&mut peers)?;
        peers.retain(|s| s.info.tip == head.tip && s.info.height == head.height);
        let mut eligible = vec![self.id];
        eligible.extend(peers.iter().map(|s| s.channel.peer()));
        let threshold = self.quorum()?;
        if eligible.len() < threshold {
            return Err("No synchronized quorum".into());
        }
        let proposer = *head
            .leader_order
            .iter()
            .find(|id| eligible.contains(id))
            .ok_or("No lead")?;
        if proposer != self.id {
            if !forward {
                return Err("Another seat is the proposer".into());
            }
            let lead = peers
                .iter_mut()
                .find(|s| s.channel.peer() == proposer)
                .ok_or("Lead unavailable")?;
            let certificate = ask(&mut lead.channel, json!({"op":"forward","txs":txs}))?;
            if certificate["txs"] != json!(txs) {
                return Err("Unrelated receipt".into());
            }
            let mut chain = self.chain()?;
            if certificate["height"] != head.height + 1 || certificate["prevHash"] != head.tip {
                return Err("Unexpected receipt position".into());
            }
            if chain.progress()?.height == head.height {
                chain.commit(certificate.clone())?;
            }
            // Report only the locally verified certificate from the journal.
            let archived = chain.block(head.height + 1)?;
            if archived["hash"] != certificate["hash"] || archived["txs"] != certificate["txs"] {
                return Err("Receipt is not on the local chain".into());
            }
            return Ok(archived);
        }
        // Retry the exact authenticated prior candidate, including timestamp.
        // Never sign a replacement if this seat already reserved another hash.
        let mut candidate = self.chain()?.pending().cloned();
        if candidate.is_none() {
            let mut held = BTreeMap::new();
            for s in &peers {
                if let Some(h) = &s.info.held {
                    *held.entry(h.clone()).or_insert(0usize) += 1
                }
            }
            if let Some((hash, _)) = held.into_iter().max_by_key(|(_, n)| *n) {
                for s in peers
                    .iter_mut()
                    .filter(|s| s.info.held.as_ref() == Some(&hash))
                {
                    if let Ok(body) = ask(&mut s.channel, json!({"op":"reserved"}))
                        && body["hash"] == hash
                        && body["txs"] == json!(txs)
                    {
                        candidate = Some(body);
                        break;
                    }
                }
            }
        }
        let mut body = match candidate {
            Some(v) if v["txs"] == json!(txs) => v,
            Some(_) => return Err("Retry the pending signed batch first".into()),
            None => self.candidate(&head, &txs)?,
        };
        let hash = body["hash"].as_str().ok_or("No commitment")?.to_owned();
        let locks = self.locks(&body)?;
        let mut votes =
            vec![
                self.chain()?
                    .vote(&self.signer, self.id, &eligible, &locks, &body, now()?)?,
            ];
        let keys = self.cfg.keys()?;
        let proposal = json!({"op":"vote","candidate":body,"eligible":eligible});
        for (id, vote) in exchange(&mut peers, &proposal) {
            if vote["id"] != id {
                continue;
            }
            let Some(sig) = vote.get("signature").and_then(Value::as_str) else {
                continue;
            };
            let Ok(signature) = BASE64.decode(sig.as_bytes()) else {
                continue;
            };
            if BASE64.encode(&signature) != sig {
                continue;
            }
            let public = BASE64.decode(keys[usize::from(id) - 1].as_bytes())?;
            if verify_envelope(&public, &vote_message(id, &hash), &signature).is_ok() {
                votes.push(json!({"id":id,"signature":sig}));
            }
        }
        if votes.len() < threshold {
            return Err("Certificate incomplete. Retry the exact signed batch".into());
        }
        body["votes"] = json!(votes);
        self.chain()?.commit(body.clone())?;
        exchange(&mut peers, &json!({"op":"commit","block":body}));
        Ok(body)
    }
}

fn serve(path: &Path, cfg: Enrollment, identity: vault::Identity) -> Result<()> {
    let id = identity.id;
    if id == 0 {
        return Err("Treasury cannot operate a validator".into());
    }
    let signer = Arc::new(identity.signer);
    let mesh = Mesh::new(
        &cfg.commitment()?,
        id,
        &cfg.keys()?,
        signer.clone(),
        &identity.transport,
        &cfg.transport_keys,
    )?;
    let chain = Journal::open(path, id, &cfg)?;
    let peer = TcpListener::bind((std::net::Ipv4Addr::LOCALHOST, cfg.peer(id)))?;
    let api = TcpListener::bind((std::net::Ipv4Addr::LOCALHOST, cfg.api(id)))?;
    let service = Arc::new(Seat {
        cfg,
        id,
        signer,
        mesh,
        chain: Mutex::new(chain),
        round: Mutex::new(()),
    });
    let other = service.clone();
    thread::Builder::new()
        .name("peer-service".into())
        .spawn(move || {
            if http::listen(peer, other, true).is_err() {
                std::process::exit(1);
            }
        })?;
    let head = service.sync()?;
    println!(
        "{}",
        json!({"ready":true,"seat":id,"genesis":head.genesis,"height":head.height,"port":service.cfg.api(id),"peerPort":service.cfg.peer(id)})
    );
    io::stdout().flush()?;
    http::listen(api, service, false)
}

/// Submit only a batch that locally executes against the pinned archive. Check
/// the actual receipt and both signatures of each voter before returning it.
pub fn submit(port: u16, genesis: &str, txs: Vec<Value>) -> Result<Progress> {
    use crate::{Client, validator::Replica};
    let client = Client::with_timeout(port, std::time::Duration::from_secs(45));
    let mut replica = Replica::connect(&client, genesis)?;
    let head = replica.sync(&client)?;
    if txs.is_empty() || txs.len() > 4096 || serde_json::to_vec(&txs)?.len() > 3 * 1024 * 1024 {
        return Err("Invalid transaction count or size".into());
    }
    let method = json!({"jsonrpc":"2.0","method":"oth_submit","id":1,"params":[txs]});
    crate::journal::require_suite04(&json!({"txs":txs}))?;
    let timestamp = now()?.max(
        replica.state()["timestamp"]
            .as_u64()
            .ok_or("Missing clock")?
            .saturating_add(1),
    );
    execution::apply_block(replica.state(), &txs, head.height + 1, timestamp)?;
    let mut response = client
        .agent
        .post(format!("http://127.0.0.1:{port}/rpc"))
        .header("Content-Type", "application/json")
        .send(serde_json::to_vec(&method)?)?;
    let bytes = response
        .body_mut()
        .with_config()
        .limit(4 * 1024 * 1024)
        .read_to_vec()?;
    let mut receipt: Value = serde_json::from_slice(&bytes)?;
    if response.status() != 200
        || receipt["jsonrpc"] != "2.0"
        || receipt["id"] != 1
        || receipt.get("error").is_some()
        || receipt["result"]["txs"] != json!(txs)
    {
        return Err("No matching certificate. Reconcile the original IDs before retrying".into());
    }
    replica.commit(receipt["result"].take())
}

pub fn command(args: &[String]) -> Result<()> {
    let result = match args {
        [op, port, pin] if op == "submit" => {
            use std::io::Read;
            let mut bytes = Vec::new();
            io::stdin()
                .lock()
                .take(3 * 1024 * 1024 + 4097)
                .read_to_end(&mut bytes)?;
            if bytes.len() > 3 * 1024 * 1024 + 4096 {
                return Err("Oversized signed input".into());
            }
            let batch = match serde_json::from_slice(&bytes)? {
                Value::Array(txs) => txs,
                single @ Value::Object(_) => vec![single],
                _ => {
                    return Err(
                        "Pass a signed transaction or array of transactions on stdin".into(),
                    );
                }
            };
            serde_json::to_value(submit(port.parse()?, pin, batch)?)?
        }
        [op, path, count, base] if op == "init" => vault::init(
            Path::new(path),
            count.parse()?,
            base.parse()?,
            &vault::read_password()?,
        )?,
        [op, path, pin] if op == "serve" || op == "inspect" => {
            let dir = Path::new(path);
            let cfg = Enrollment::load(dir, pin)?;
            let identity = vault::open(dir, &cfg, &vault::read_password()?)?;
            if op == "serve" {
                return serve(dir, cfg, identity);
            }
            let journal = Journal::open(dir, identity.id, &cfg)?;
            json!({"head":journal.progress()?,"reserved":journal.pending().is_some()})
        }
        [op, path, pin, sequence, to, amount] if op == "sign" => {
            let dir = Path::new(path);
            let cfg = Enrollment::load(dir, pin)?;
            let key = vault::open(dir, &cfg, &vault::read_password()?)?;
            if key.id != 0 {
                return Err("A voting key cannot be used as the test treasury".into());
            }
            key.signer.sign_transfer(
                cfg.genesis["network"].as_str().ok_or("No network")?,
                sequence.parse()?,
                to,
                amount.parse()?,
                "",
            )?
        }
        _ => return Err("Invalid node arguments. See oth help".into()),
    };
    println!("{result}");
    Ok(())
}
