//! Standalone, privately enrolled validator. Every seat owns an encrypted identity,
//! independent journal and verifier. Peer sockets and the JSON service are separate.
#[cfg(test)]
use crate::verify::digest;
use crate::{
    HybridSigningKey, Result, execution,
    journal::Journal,
    mesh::{Channel, Mesh, PeerFrame},
    quorum_for,
    validator::Progress,
    vault::{self, Enrollment},
    verify::{OperatorKeys, encoded_len, vote_message},
};
#[cfg(test)]
use data_encoding::BASE64;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{
    io::{self, Write},
    net::{TcpListener, TcpStream},
    path::Path,
    sync::{Arc, Mutex, MutexGuard},
    thread,
    time::{SystemTime, UNIX_EPOCH},
};
#[path = "admission.rs"]
mod admission;
#[path = "checkpoint.rs"]
pub(crate) mod checkpoint;
#[path = "http.rs"]
pub(crate) mod http;
#[path = "preflight.rs"]
mod preflight;
#[path = "readiness.rs"]
mod readiness;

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

#[derive(Serialize, Deserialize, Clone)]
#[serde(deny_unknown_fields)]
struct Info {
    height: u64,
    tip: String,
    held: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    permit: Option<String>,
}

#[derive(Deserialize)]
#[serde(tag = "op", rename_all = "camelCase", deny_unknown_fields)]
enum Call {
    Head,
    Block { height: u64 },
    Reserved,
    Permit,
    Vote { candidate: Value, eligible: Vec<u8> },
    Commit { block: Value },
    Seal { hash: String, votes: Vec<Value> },
    Forward { txs: Vec<Value> },
    Recover,
    Handoff { commitment: String },
}

struct Session {
    channel: Channel,
    info: Info,
}

// A private computation can overlap the read-only peer probes. It grants
// no right to vote and cannot be sent to any peer. Restrict it to ordinary
// transfers on an unlocked tip where this seat ranks first.
fn may_stage(id: u8, head: &Progress, txs: &[Value]) -> bool {
    head.leader_order.first() == Some(&id)
        && (8..=64).contains(&txs.len())
        && txs.iter().all(|tx| tx["action"]["type"] == "transfer")
}

fn still_current(body: &Value, head: &Progress, txs: &[Value], at: u64) -> bool {
    body["prevHash"] == head.tip
        && head
            .height
            .checked_add(1)
            .is_some_and(|height| body["height"] == height)
        && body.get("handoff").is_none()
        && body.get("votes").is_none()
        && body["timestamp"]
            .as_u64()
            .is_some_and(|t| t.abs_diff(at) < 29_000)
        && body["txs"].as_array().is_some_and(|rows| rows == txs)
}

fn ask(channel: &mut Channel, job: Value) -> Result<Value> {
    channel.send(&job)?;
    reply(channel)
}
fn fetch_block(channel: &mut Channel, height: u64) -> Result<Value> {
    ask(channel, json!({"op":"block","height":height}))
}
fn reply(channel: &mut Channel) -> Result<Value> {
    let mut answer = channel.receive()?;
    if answer.get("result").is_none() {
        return Err("Peer declined the request".into());
    }
    Ok(answer["result"].take())
}

// Each worker validates both vote components against its own authenticated
// channel identity. No transport flags enter a block or a signing message.
fn checked_vote(vote: Value, id: u8, hash: &str, keys: &OperatorKeys) -> Result<Value> {
    if vote["id"] != id || id == 0 {
        return Err("Wrong voting seat".into());
    }
    let sig = vote["signature"]
        .as_str()
        .filter(|s| s.len() == 51_968)
        .ok_or("Missing Suite 04 vote")?;
    crate::verify::with_signature(sig, |bytes| {
        if bytes.first() != Some(&4) {
            return Err("Invalid vote encoding".into());
        }
        keys.verify(id, &vote_message(id, hash), bytes)
    })?;
    Ok(vote)
}
fn request_votes(
    peers: &mut [Session],
    frame: &PeerFrame,
    hash: &str,
    keys: &OperatorKeys,
) -> Vec<(u8, Value)> {
    exchange_using(peers, |channel| {
        channel.send_frame(frame)?;
        checked_vote(reply(channel)?, channel.peer(), hash, keys)
    })
}

// Fields are in canonical JSON order. Borrow large payloads directly and
// serialize each multicast frame once for all authenticated streams.
fn proposal_frame(candidate: &Value, eligible: &[u8], pack: bool) -> Result<PeerFrame> {
    PeerFrame::with_payload(|bytes| {
        bytes.extend_from_slice(br#"{"candidate":"#);
        crate::verify::write_wire(bytes, candidate)?;
        bytes.extend_from_slice(br#","eligible":"#);
        serde_json::to_writer(&mut *bytes, eligible)?;
        bytes.extend_from_slice(br#","op":"vote"}"#);
        Ok(())
    })?
    .multicast(pack)
}

fn forward_frame(txs: &[Value]) -> Result<PeerFrame> {
    PeerFrame::with_payload(|bytes| {
        bytes.extend_from_slice(br#"{"op":"forward","txs":"#);
        crate::verify::write_array(bytes, txs)?;
        bytes.push(b'}');
        Ok(())
    })
}

// Only a completed, ordinary Forward can omit its duplicated array. All
// votes, commitments and metadata still travel on the authenticated link.
// A Commit, seal fallback, block sync, handoff or recovery always sends
// the original payload, even on a connection that supports this encoding.
fn compact_forward_reply(result: &mut Value) -> Result<()> {
    if result.get("handoff").is_some()
        || result["votes"].as_array().is_none_or(Vec::is_empty)
        || result["txs"].as_array().is_none_or(Vec::is_empty)
    {
        return Err("Expected a completed forwarded block".into());
    }
    result
        .as_object_mut()
        .ok_or("Invalid forward result")?
        .remove("txs");
    Ok(())
}

// Reconstruct solely from the original signed request. Never take the
// omitted rows from a network cache or replace a field sent by the peer.
// The normal journal verification and exact local receipt comparison below
// are mandatory for both encodings.
fn restore_forward_reply(reply: &mut Value, txs: Vec<Value>) -> Result<()> {
    if txs.is_empty()
        || reply.get("txs").is_some()
        || reply.get("handoff").is_some()
        || reply["votes"].as_array().is_none_or(Vec::is_empty)
    {
        return Err("Invalid compact forward receipt".into());
    }
    reply["txs"] = Value::Array(txs);
    Ok(())
}

// A forwarded proposal is complete only after the local journal has verified
// the exact receipt. Keep just the transport for participants whose signatures
// are present in that local certificate. Never carry their head into a new round.
fn participated(info: &Info, id: u8, receipt: &Value) -> bool {
    info.held.is_none()
        && info.permit.is_none()
        && receipt.get("handoff").is_none()
        && receipt["prevHash"] == info.tip
        && info
            .height
            .checked_add(1)
            .is_some_and(|h| receipt["height"] == h)
        && receipt["votes"]
            .as_array()
            .is_some_and(|v| v.iter().any(|vote| vote["id"] == id))
}

fn seal_frame(block: &Value, pack: bool) -> Result<PeerFrame> {
    PeerFrame::with_payload(|bytes| {
        bytes.extend_from_slice(br#"{"hash":"#);
        crate::verify::write_wire(bytes, &block["hash"])?;
        bytes.extend_from_slice(br#","op":"seal","votes":"#);
        crate::verify::write_wire(bytes, &block["votes"])?;
        bytes.push(b'}');
        Ok(())
    })?
    .multicast(pack)
}

// Bound fan-out by the enrolled committee size. Each worker owns a separate
// authenticated socket and results stay in the original peer order.
fn exchange(peers: &mut [Session], request: &Value) -> Vec<(u8, Value)> {
    exchange_using(peers, |channel| ask(channel, request.clone()))
}
fn exchange_using(
    peers: &mut [Session],
    request: impl Fn(&mut Channel) -> Result<Value> + Sync,
) -> Vec<(u8, Value)> {
    fan_out(peers, |s| {
        let id = s.channel.peer();
        request(&mut s.channel).map(|v| (id, v))
    })
}

// The coordinator already has a stack and would otherwise wait for all
// callers. Let it handle the last channel, after dispatching the others.
// Each peer is still contacted once and joined in roster order. A failed
// exchange never contributes an observation, vote or acknowledgement.
fn fan_out<T: Send, U: Send>(
    peers: &mut [T],
    request: impl Fn(&mut T) -> Result<U> + Sync,
) -> Vec<U> {
    let Some((last, rest)) = peers.split_last_mut() else {
        return Vec::new();
    };
    thread::scope(|scope| {
        let workers = rest
            .iter_mut()
            .filter_map(|s| {
                thread::Builder::new()
                    .stack_size(8 << 20)
                    .spawn_scoped(scope, || request(s).ok())
                    .ok()
            })
            .collect::<Vec<_>>();
        let final_result = request(last).ok();
        workers
            .into_iter()
            .filter_map(|join| join.join().ok()?)
            .chain(final_result)
            .collect()
    })
}
// Only peers that returned a verified vote and advertised support for
// compact finalization can already have the complete reserved proposal.
// Other peers receive the original block. Retry that original format once
// if the reservation is unavailable or the acknowledgement does not match.
fn send_certificate(
    block: &Value,
    compact: Option<&PeerFrame>,
    mut post: impl FnMut(&PeerFrame) -> Result<Value>,
) -> Result<Value> {
    if let Some(seal) = compact
        && let Ok(report) = post(seal)
        && report["tip"] == block["hash"]
        && report["height"] == block["height"]
    {
        return Ok(report);
    }
    post(&PeerFrame::encode(&json!({"op":"commit","block":block}))?)
}

// Probe independent higher ranks together. Every voter still performs its
// own authenticated checks, regardless of what the proposed roster says.
// A worker failure cannot be interpreted as evidence of an absent seat.
fn higher_available(ids: &[u8], probe: impl Fn(u8) -> bool + Sync) -> Result<bool> {
    let Some((&first, rest)) = ids.split_first() else {
        return Ok(false);
    };
    if rest.is_empty() {
        return Ok(probe(first));
    }
    thread::scope(|scope| {
        let probe = &probe;
        let mut workers = Vec::with_capacity(rest.len());
        for &id in rest {
            workers.push(
                thread::Builder::new()
                    .stack_size(8 << 20)
                    .spawn_scoped(scope, move || probe(id))?,
            );
        }
        let mut available = probe(first);
        for worker in workers {
            available |= worker.join().map_err(|_| "Priority check interrupted")?;
        }
        Ok(available)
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
            permit: chain
                .permit()
                .and_then(|v| v["commitment"].as_str().map(String::from)),
        })
    }
    fn quorum(&self) -> Result<usize> {
        Ok(usize::from(quorum_for(self.cfg.transport_keys.len())?))
    }
    fn probe(&self, id: u8) -> Result<Session> {
        let channel = self
            .mesh
            .connect_host(self.cfg.host(id), self.cfg.peer(id), id)?;
        Self::observe(channel)
    }
    fn observe(mut channel: Channel) -> Result<Session> {
        let info: Info = serde_json::from_value(ask(&mut channel, json!({"op":"head"}))?)?;
        if !crate::valid_hash(&info.tip)
            || info.held.as_deref().is_some_and(|h| !crate::valid_hash(h))
            || info
                .permit
                .as_deref()
                .is_some_and(|h| !crate::valid_hash(h))
        {
            return Err("Invalid peer observation".into());
        }
        Ok(Session { channel, info })
    }
    fn peers(&self) -> Vec<Session> {
        self.round_peers(None)
    }
    fn round_peers(&self, warm: Option<&Progress>) -> Vec<Session> {
        thread::scope(|scope| {
            (1..=self.cfg.transport_keys.len() as u8)
                .filter(|id| *id != self.id)
                .filter_map(|id| {
                    thread::Builder::new()
                        .stack_size(8 << 20)
                        .spawn_scoped(scope, move || {
                            // Only a read-only head request may be retried on
                            // a fresh TLS connection. Give catch-up, changes
                            // of roster and recovery a full frame budget.
                            if let Some(head) = warm
                                && let Some(channel) =
                                    self.mesh.checkout(self.cfg.host(id), self.cfg.peer(id), id)
                                && let Ok(session) = Self::observe(channel)
                                && session.info.tip == head.tip
                                && session.info.height == head.height
                                && session.info.held.is_none()
                                && session.info.permit.is_none()
                            {
                                return Ok(session);
                            }
                            self.probe(id)
                        })
                        .ok()
                })
                .collect::<Vec<_>>()
                .into_iter()
                .filter_map(|join| join.join().ok()?.ok())
                .collect()
        })
    }

    fn open_round(
        &self,
        warm: Option<&Progress>,
        txs: &[Value],
    ) -> Result<(Vec<Session>, Option<Value>)> {
        let Some(head) = warm.filter(|head| may_stage(self.id, head, txs)) else {
            return Ok((self.round_peers(warm), None));
        };
        thread::scope(|scope| {
            // Probes own only the authenticated channels. No network wait
            // occurs while holding the journal lock, including on failure.
            let Ok(peers) = thread::Builder::new()
                .stack_size(4 << 20)
                .spawn_scoped(scope, || self.round_peers(Some(head)))
            else {
                return Ok((self.round_peers(warm), None));
            };
            let body = {
                let mut journal = self.chain()?;
                if journal.pending().is_none()
                    && journal.permit().is_none()
                    && journal.active(&self.cfg)?
                {
                    // A rejection here belongs only to this preliminary
                    // parent. The normal path always decides on the synced tip.
                    journal.propose(head, txs, None, now()?).ok()
                } else {
                    None
                }
            };
            Ok((
                peers.join().map_err(|_| "Peer observation interrupted")?,
                body,
            ))
        })
    }

    fn pull(&self, peers: &mut [Session]) -> Result<Progress> {
        peers.sort_by_key(|s| std::cmp::Reverse(s.info.height));
        let mut budget = 128;
        for s in peers.iter_mut() {
            let target = s.info.height;
            let mut staged = None;
            loop {
                let h = self.chain()?.progress()?.height;
                if h >= target {
                    break;
                }
                let next = h + 1;
                let block = match staged.take() {
                    Some((height, block)) if height == next => block,
                    _ if budget == 0 => break,
                    _ => {
                        budget -= 1;
                        let Ok(block) = fetch_block(&mut s.channel, next) else {
                            break;
                        };
                        block
                    }
                };
                if block["height"] != next || (target == next && block["hash"] != s.info.tip) {
                    break;
                }
                // Overlap the serving peer's archive read with local validation.
                // The worker owns only the channel, reads at most one successor
                // and never mutates state. A speculative read counts against
                // the same round budget even when racing with another commit.
                let (accepted, following) = thread::scope(|scope| -> Result<_> {
                    let worker = if next < target && budget > 0 {
                        thread::Builder::new()
                            .stack_size(8 << 20)
                            .spawn_scoped(scope, || fetch_block(&mut s.channel, next + 1))
                            .ok()
                    } else {
                        None
                    };
                    let accepted = {
                        let mut c = self.chain()?;
                        c.progress()?.height != h || c.commit(block).is_ok()
                    };
                    let following = worker
                        .map(|job| job.join())
                        .transpose()
                        .map_err(|_| "History transfer interrupted")?;
                    Ok((accepted, following))
                })?;
                if let Some(result) = following {
                    budget -= 1;
                    let Ok(block) = result else { break };
                    staged = Some((next + 1, block));
                }
                if !accepted {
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
        if candidate.get("handoff").is_none()
            && candidate["txs"].as_array().is_none_or(Vec::is_empty)
        {
            return Err("Empty or invalid candidate".into());
        }
        let head = self.chain()?.progress()?;
        let rank = head
            .leader_order
            .iter()
            .position(|&id| id == proposer)
            .ok_or("Unknown proposer")?;
        // An eligible quorum led by this proposer cannot include any
        // higher rank. Reject an impossible request before opening sockets.
        // This caps concurrent probes at one for four seats or two for seven.
        let higher = &head.leader_order[..rank];
        if head.leader_order.len() - rank < self.quorum()?
            || higher.iter().any(|id| eligible.contains(id))
            || !eligible.contains(&self.id)
            || !eligible.contains(&proposer)
        {
            return Err("Proposer cannot lead the specified committee".into());
        }
        if higher_available(higher, |id| {
            self.probe(id).is_ok_and(|p| p.info.tip == head.tip)
        })? {
            return Err("A higher-priority validator is available".into());
        }
        let locks = self.locks(candidate)?;
        let mut journal = self.chain()?;
        // Retained signing keys cannot be used by an old mesh after handoff.
        // Hold the journal lock through the activity check and reservation.
        if !journal.active(&self.cfg)? {
            return Err("Inactive voting roster".into());
        }
        let mut vote = journal.vote(&self.signer, proposer, eligible, &locks, candidate, now()?)?;
        // Transport capability only. It is excluded from the vote record.
        vote["compactCommit"] = json!(true);
        Ok(vote)
    }
    fn dispatch(&self, peer: u8, call: Call) -> Result<Value> {
        match call {
            Call::Head => Ok(serde_json::to_value(self.info()?)?),
            Call::Block { height } => self.chain()?.block(height),
            Call::Reserved => Ok(self.chain()?.pending().cloned().unwrap_or(Value::Null)),
            Call::Permit => Ok(self.chain()?.permit().cloned().unwrap_or(Value::Null)),
            Call::Vote {
                candidate,
                eligible,
            } => self.accept_vote(peer, &eligible, &candidate),
            Call::Commit { block } => Ok(serde_json::to_value(self.chain()?.commit(block)?)?),
            Call::Seal { hash, votes } => {
                Ok(serde_json::to_value(self.chain()?.seal(&hash, votes)?)?)
            }
            Call::Forward { txs } => self.propose(txs, false),
            Call::Recover => self.consensus(vec![], false, None),
            Call::Handoff { commitment } => self.consensus(vec![], false, Some(commitment)),
        }
    }
    fn serve_peer(&self, socket: TcpStream) -> Result<()> {
        let source = socket.peer_addr()?.ip();
        let mut link = self.mesh.accept(socket)?;
        let pinned = self.cfg.host(link.peer());
        if source != pinned && !(source.is_loopback() && pinned.is_loopback()) {
            return Err("Unenrolled operator source IP".into());
        }
        let seats = self.cfg.transport_keys.len();
        let local = self.cfg.hosts.iter().all(|host| host.is_loopback());
        for _ in 0..crate::mesh::MAX_REQUESTS {
            let call = serde_json::from_value(link.receive()?)?;
            let compact = link.compact_return() && matches!(&call, Call::Forward { .. });
            // Empty host lists default to loopback. Only simultaneous follower
            // work shares lanes. A forwarded proposer on this same link still
            // receives its normal full budget, as does a multi-host mesh.
            let answer = if local
                && matches!(
                    &call,
                    Call::Vote { .. } | Call::Commit { .. } | Call::Seal { .. }
                ) {
                crate::verify::with_local_voters(seats, || self.dispatch(link.peer(), call))
            } else {
                self.dispatch(link.peer(), call)
            };
            let reply = match answer {
                Ok(mut result) => {
                    if compact {
                        compact_forward_reply(&mut result)?;
                    }
                    let mut reply = serde_json::Map::new();
                    reply.insert("result".into(), result);
                    Value::Object(reply)
                }
                Err(_) => json!({"error":"request rejected"}),
            };
            link.send(&reply)?;
        }
        Ok(())
    }
    fn candidate(&self, head: &Progress, txs: &[Value], handoff: Option<&Value>) -> Result<Value> {
        self.chain()?.propose(head, txs, handoff, now()?)
    }
    fn propose(&self, txs: Vec<Value>, forward: bool) -> Result<Value> {
        if txs.is_empty()
            || txs.len() > 4096
            || crate::verify::transactions_len(&txs)? > 3 * 1024 * 1024
        {
            return Err("Invalid batch size".into());
        }
        self.consensus(txs, forward, None)
    }
    // If this proposer did not authorize the target, never choose its contents
    // from a single response. Obtain matching public proposals from a quorum
    // of the enrolled channels. Each voter still checks its own durable permit.
    fn relay_target(&self, peers: &mut [Session], pin: &str, threshold: usize) -> Result<Value> {
        let mut matching = Vec::new();
        for (id, target) in exchange(peers, &json!({"op":"permit"})) {
            if peers
                .iter()
                .any(|s| s.channel.peer() == id && s.info.permit.as_deref() == Some(pin))
                && target["commitment"] == pin
                && encoded_len(&target)? <= 32 * 1024
                && serde_json::from_value::<execution::Handoff>(target.clone()).is_ok()
            {
                matching.push(target);
            }
        }
        matching
            .iter()
            .find(|candidate| {
                matching.iter().filter(|target| target == candidate).count() >= threshold
            })
            .cloned()
            .ok_or_else(|| "Missing quorum of matching handoff targets".into())
    }
    fn consensus(&self, txs: Vec<Value>, forward: bool, target: Option<String>) -> Result<Value> {
        let recovering = txs.is_empty() && target.is_none();
        let _round = self
            .round
            .try_lock()
            .map_err(|_| "Another local round is active")?;
        let warm = if !recovering && target.is_none() {
            let chain = self.chain()?;
            if !chain.active(&self.cfg)? {
                return Err("This operator roster is inactive".into());
            }
            (chain.pending().is_none() && chain.permit().is_none())
                .then(|| chain.progress())
                .transpose()?
        } else {
            None
        };
        let (mut peers, staged) = self.open_round(warm.as_ref(), &txs)?;
        let head = self.pull(&mut peers)?;
        if !self.chain()?.active(&self.cfg)? {
            return Err("This operator roster is inactive".into());
        }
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
            let job = if let Some(pin) = &target {
                PeerFrame::encode(&json!({"op":"handoff","commitment":pin}))?
            } else if recovering {
                PeerFrame::encode(&json!({"op":"recover"}))?
            } else {
                forward_frame(&txs)?
            };
            lead.channel.send_frame(&job)?;
            drop(job);
            let mut certificate = reply(&mut lead.channel)?;
            if !recovering && target.is_none() && lead.channel.compact_return() {
                restore_forward_reply(&mut certificate, txs)?;
            } else if (!recovering && certificate["txs"].as_array() != Some(&txs))
                || target
                    .as_ref()
                    .is_some_and(|pin| certificate["handoff"]["commitment"] != *pin)
            {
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
            let archived = chain.receipt(head.height + 1)?;
            if archived["hash"] != certificate["hash"]
                || archived["txs"] != certificate["txs"]
                || archived.get("handoff") != certificate.get("handoff")
            {
                return Err("Receipt is not on the local chain".into());
            }
            drop(chain);
            if warm.is_some() {
                for session in peers {
                    if participated(&session.info, session.channel.peer(), &archived) {
                        self.mesh.park(session.channel);
                    }
                }
            }
            return Ok(archived);
        }

        let own = self.info()?;
        if own.tip != head.tip {
            return Err("The parent changed before recovery".into());
        }
        let (pending, permit) = {
            let guard = self.chain()?;
            (guard.pending().cloned(), guard.permit().cloned())
        };
        let mut support = readiness::Support::default();
        support.observe(&own);
        for session in &peers {
            support.observe(&session.info);
        }
        // A proposer can relay a quorum's matching reservations even when
        // its own reservation or permit forbids contributing a vote.
        let mut selected = None;
        for (hash, pin, votes) in support.candidates(threshold) {
            if !recovering && pin != target {
                continue;
            }
            let mut body = pending.as_ref().filter(|p| p["hash"] == hash).cloned();
            for owner in peers
                .iter_mut()
                .filter(|p| p.info.held.as_ref() == Some(&hash) && p.info.permit == pin)
            {
                if body.is_some() {
                    break;
                }
                if let Ok(p) = ask(&mut owner.channel, json!({"op":"reserved"}))
                    && p["hash"] == hash
                    && p["prevHash"] == head.tip
                    && let Some(time) = p["timestamp"].as_u64()
                    && crate::journal::require_suite04(&p).is_ok()
                    // Check the original commitment before considering a
                    // refresh. Real-time election checks still run at vote.
                    && self.chain()?.reader()?.check_proposal(self.id, &eligible, &[], p.clone(), time).is_ok()
                {
                    body = Some(p)
                }
            }
            let Some(body) = body else { continue };
            if (!recovering && body["txs"].as_array() != Some(&txs))
                || body.get("handoff").and_then(|h| h["commitment"].as_str()) != pin.as_deref()
            {
                continue;
            }
            let time = body["timestamp"].as_u64().ok_or("Missing held timestamp")?;
            if time > now()?.saturating_add(30_000) {
                continue;
            }
            if time.saturating_add(29_000) < now()?
                && votes < threshold - self.cfg.transport_keys.len() / 3
            {
                // An isolated stale lock cannot authorize old timestamps.
                // Only enough *unlocked* operators may vote for a fresh time.
                if support.unlocked(&pin) < threshold {
                    continue;
                }
                let batch = body["txs"]
                    .as_array()
                    .ok_or("Invalid pending transaction list")?;
                let Ok(fresh) = self.candidate(&head, batch, body.get("handoff")) else {
                    continue;
                };
                selected = Some(fresh);
            } else {
                selected = Some(body);
            }
            break;
        }
        let mut body = match selected {
            Some(v) => v,
            None if recovering => return Err("No independently recoverable proposal".into()),
            None if support.unlocked(&target) >= threshold => {
                let change = match &target {
                    None => None,
                    Some(_) if own.permit == target => {
                        Some(permit.clone().ok_or("Missing authorized target")?)
                    }
                    Some(pin) => Some(self.relay_target(&mut peers, pin, threshold)?),
                };
                let at = now()?;
                match staged {
                    Some(candidate)
                        if change.is_none()
                            && pending.is_none()
                            && permit.is_none()
                            && still_current(&candidate, &head, &txs, at) =>
                    {
                        candidate
                    }
                    _ => self.candidate(&head, &txs, change.as_ref())?,
                }
            }
            None => return Err("Resolve existing reservations before another batch".into()),
        };
        if body.get("handoff").is_none() && body["txs"].as_array().is_none_or(Vec::is_empty) {
            return Err("Cannot recover an empty proposal".into());
        }
        let hash = body["hash"].as_str().ok_or("No commitment")?.to_owned();
        let mut votes = Vec::new();
        let mut compact = std::collections::BTreeSet::new();
        let locks = self.locks(&body)?;
        let keys = self.mesh.operators();
        let pack = peers.iter().any(|p| p.channel.packed_target());
        let remote = if pending.as_ref().is_none_or(|p| p == &body)
            && permit.as_ref() == body.get("handoff")
        {
            // The encoder has no channel. The first byte can only be sent
            // after reserve_vote successfully validates and fsyncs the lock.
            let (local, remote) = thread::scope(|scope| -> Result<_> {
                let mut guard = self.chain()?;
                if !guard.active(&self.cfg)? {
                    return Err("Inactive proposal roster".into());
                }
                let (reservation, proposal) = thread::scope(|scope| -> Result<_> {
                    let staged = body["txs"]
                        .as_array()
                        .is_some_and(|rows| rows.len() >= 8)
                        .then(|| {
                            thread::Builder::new()
                                .stack_size(4 << 20)
                                .spawn_scoped(scope, || proposal_frame(&body, &eligible, pack))
                                .ok()
                        })
                        .flatten();
                    let reservation = guard.reserve_vote(
                        &self.signer,
                        self.id,
                        &eligible,
                        &locks,
                        &body,
                        now()?,
                    )?;
                    let frame = match staged {
                        Some(worker) => worker
                            .join()
                            .map_err(|_| "Proposal encoding interrupted")??,
                        None => proposal_frame(&body, &eligible, pack)?,
                    };
                    Ok((reservation, frame))
                })?;
                // A reservation has already been fsynced at this point. Exchange
                // the validated proposal while producing our own vote. Release
                // the lock immediately after signing, before waiting on any peer.
                let destinations = &mut peers;
                let expected = &hash;
                let collecting = thread::Builder::new()
                    .stack_size(8 << 20)
                    .spawn_scoped(scope, move || {
                        request_votes(destinations, &proposal, expected, keys)
                    })?;
                let local = reservation.sign();
                drop(guard);
                let remote = collecting
                    .join()
                    .map_err(|_| "Vote collection interrupted")?;
                Ok((local?, remote))
            })?;
            votes.push(local);
            remote
        } else {
            self.chain()?.reader()?.check_proposal(
                self.id,
                &eligible,
                &locks,
                body.clone(),
                now()?,
            )?;
            let proposal = proposal_frame(&body, &eligible, pack)?;
            request_votes(&mut peers, &proposal, &hash, keys)
        };
        for (id, mut vote) in remote {
            if vote["compactCommit"] == true {
                compact.insert(id);
            }
            votes.push(json!({"id":id,"signature":vote["signature"].take()}));
        }
        if votes.len() < threshold {
            return Err("Certificate incomplete. Retry the exact signed batch".into());
        }
        body["votes"] = Value::Array(votes);
        let seal = seal_frame(&body, pack)?;
        self.chain()?.commit(body.clone())?;
        let acknowledgements = exchange_using(&mut peers, |channel| {
            let frame = compact.contains(&channel.peer()).then_some(&seal);
            send_certificate(&body, frame, |request| {
                channel.send_frame(request)?;
                reply(channel)
            })
        });
        if warm.is_some() && body.get("handoff").is_none() {
            for session in peers {
                let id = session.channel.peer();
                if compact.contains(&id)
                    && acknowledgements.iter().any(|(seat, result)| {
                        *seat == id
                            && result["tip"] == body["hash"]
                            && result["height"] == body["height"]
                    })
                {
                    self.mesh.park(session.channel);
                }
            }
        }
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
    if !chain.active(&cfg)? {
        return Err("Operator roster is inactive, bootstrap the authorized checkpoint".into());
    }
    let peer = TcpListener::bind((cfg.host(id), cfg.peer(id)))?;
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
    if !service.chain()?.active(&service.cfg)? {
        return Err("This operator retired during catch-up".into());
    }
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
    replica.sync(&client)?;
    submit_verified(&mut replica, port, txs)
}

/// Only produced by local checks performed before a request can leave the
/// process. A transport, receipt or commit failure must never carry this type.
#[derive(Debug)]
pub(crate) struct LocalRejection(Box<dyn std::error::Error + Send + Sync>);

impl std::fmt::Display for LocalRejection {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        std::fmt::Display::fmt(&self.0, f)
    }
}

impl std::error::Error for LocalRejection {}

pub(crate) fn check_submission(state: &Value, height: u64, txs: &[Value]) -> Result<()> {
    if txs.is_empty() || txs.len() > 4096 || crate::verify::transactions_len(txs)? > 3 * 1024 * 1024
    {
        return Err("Invalid transaction count or size".into());
    }
    crate::journal::require_transfers04(txs)?;
    let timestamp = now()?.max(
        state["timestamp"]
            .as_u64()
            .ok_or("Missing clock")?
            .checked_add(1)
            .ok_or("Clock overflow")?,
    );
    execution::apply_block(
        state,
        txs,
        height.checked_add(1).ok_or("Height overflow")?,
        timestamp,
    )?;
    Ok(())
}

/// Operate on a previously synchronized replica. The response is an untrusted
/// block until the full certificate and post-state have been verified.
pub(crate) fn submit_verified(
    replica: &mut crate::validator::Replica,
    port: u16,
    txs: Vec<Value>,
) -> Result<Progress> {
    let head = replica.progress()?;
    check_submission(replica.state(), head.height, &txs).map_err(LocalRejection)?;
    let client = crate::Client::with_timeout(port, std::time::Duration::from_secs(45));
    #[derive(Serialize)]
    struct Submission<'a> {
        jsonrpc: &'static str,
        method: &'static str,
        id: u32,
        params: [&'a [Value]; 1],
    }
    let method = Submission {
        jsonrpc: "2.0",
        method: "oth_submit",
        id: 1,
        params: [&txs],
    };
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
        || receipt["result"]["txs"].as_array() != Some(&txs)
    {
        return Err("No matching certificate. Reconcile the original IDs before retrying".into());
    }
    replica.commit(receipt["result"].take())
}

pub fn command(args: &[String]) -> Result<()> {
    let result = match args {
        [op, ..]
            if matches!(
                op.as_str(),
                "admission-plan" | "endorse" | "accept-seat" | "governance" | "authorize-governed"
            ) =>
        {
            admission::command(args)?
        }
        [op, path, id, ip] if op == "register" => vault::register(
            Path::new(path),
            id.parse()?,
            ip.parse()?,
            &vault::read_password()?,
        )?,
        [op, path, base, treasury, manifest] if op == "assemble" => vault::assemble(
            Path::new(path),
            base.parse()?,
            treasury,
            Path::new(manifest),
            None,
        )?,
        [op, path, base, old, pin, manifest] if op == "successor" => {
            let cfg = Enrollment::load(Path::new(old), pin)?;
            vault::assemble(
                Path::new(path),
                base.parse()?,
                "",
                Path::new(manifest),
                Some(&cfg),
            )?
        }
        [op, path, old, pin, manifest] if op == "replace" => {
            let cfg = Enrollment::load(Path::new(old), pin)?;
            vault::replace(Path::new(path), &cfg, Path::new(manifest))?
        }
        [op, path, roster, pin] if op == "enroll" => {
            let cfg = Enrollment::load(Path::new(roster), pin)?;
            vault::enroll(Path::new(path), &cfg, &vault::read_password()?)?
        }
        [op, path, pin, output]
            if matches!(
                op.as_str(),
                "snapshot" | "snapshot-packed" | "snapshot-compact"
            ) =>
        {
            use crate::archive::SnapshotFormat;
            let format = match op.as_str() {
                "snapshot" => SnapshotFormat::Json,
                "snapshot-packed" => SnapshotFormat::Packed,
                "snapshot-compact" => SnapshotFormat::Compact,
                _ => return Err("Unsupported snapshot format".into()),
            };
            let dir = Path::new(path);
            let cfg = Enrollment::load(dir, pin)?;
            let key = vault::open(dir, &cfg, &vault::read_password()?)?;
            let mut log = Journal::open(dir, key.id, &cfg)?;
            checkpoint::export(&mut log, Path::new(output), format)?
        }
        [op, path, pin] if op == "checkin" => {
            let dir = Path::new(path);
            let cfg = Enrollment::load(dir, pin)?;
            let identity = vault::open(dir, &cfg, &vault::read_password()?)?;
            let log = Journal::open(dir, identity.id, &cfg)?;
            readiness::attendance(&log, &cfg, &identity)?
        }
        [op, path, pin, roster, next, challenge, reports]
            if matches!(op.as_str(), "attest" | "preflight" | "authorize-checked") =>
        {
            let dir = Path::new(path);
            let cfg = Enrollment::load(dir, pin)?;
            let target = Enrollment::load(Path::new(roster), next)?;
            let plan = preflight::Plan::new(&cfg, &target, challenge, Path::new(reports))?;
            if op == "preflight" {
                plan.verify(None)?
            } else {
                let key = vault::open(dir, &cfg, &vault::read_password()?)?;
                let mut log = Journal::open(dir, key.id, &cfg)?;
                if op == "attest" {
                    plan.attest(&key, &log)?
                } else {
                    plan.verify(Some((key.id, log.progress()?)))?;
                    log.authorize(&cfg, &key.signer, &target)?
                }
            }
        }
        [op, path, pin, file, digest]
            if matches!(op.as_str(), "bootstrap" | "authorize" | "adopt") =>
        {
            let dir = Path::new(path);
            let cfg = Enrollment::load(dir, pin)?;
            let key = vault::open(dir, &cfg, &vault::read_password()?)?;
            let mut log = Journal::open(dir, key.id, &cfg)?;
            if op == "bootstrap" {
                serde_json::to_value(checkpoint::import(&mut log, &cfg, Path::new(file), digest)?)?
            } else {
                let target = Enrollment::load(Path::new(file), digest)?;
                if op == "adopt" {
                    cfg.adopt(dir, &target, key.id, &log)?
                } else {
                    log.authorize(&cfg, &key.signer, &target)?
                }
            }
        }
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
        [op, path, pin, flag] if op == "serve" && flag == "--supervised" => {
            let dir = Path::new(path);
            let cfg = Enrollment::load(dir, pin)?;
            let password = vault::read_password()?;
            crate::cluster::watch_parent()?;
            let identity = vault::open(dir, &cfg, &password)?;
            drop(password);
            return serve(dir, cfg, identity);
        }
        [op, path, pin] if op == "serve" || op == "inspect" => {
            let dir = Path::new(path);
            let cfg = Enrollment::load(dir, pin)?;
            let identity = vault::open(dir, &cfg, &vault::read_password()?)?;
            if op == "serve" {
                return serve(dir, cfg, identity);
            }
            let journal = Journal::open(dir, identity.id, &cfg)?;
            json!({"head":journal.progress()?,"journalPin":journal.pin()?,"reserved":journal.pending().is_some(),"active":journal.active(&cfg)?,"handoff":journal.permit().map(|p|&p["commitment"])})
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

#[cfg(test)]
#[path = "recovery.rs"]
mod recovery;

#[cfg(test)]
mod compact_tests {
    use super::*;

    #[test]
    fn preflight_rejects_either_damaged_signature_before_network_io() -> Result<()> {
        let signer = HybridSigningKey::generate()?;
        let keys = (0..4)
            .map(|_| Ok(BASE64.encode(&HybridSigningKey::generate()?.public_key())))
            .collect::<Result<Vec<_>>>()?;
        let state = execution::genesis(&signer.address()?, &keys)?;
        let tx = signer.sign_transfer(
            state["network"].as_str().unwrap(),
            1,
            state["economy"]["validators"][0]["address"]
                .as_str()
                .unwrap(),
            42,
            "Test",
        )?;
        check_submission(&state, 0, std::slice::from_ref(&tx))?;
        for offset in [1, 38973] {
            let mut edited = tx.clone();
            let mut bytes = BASE64.decode(tx["signature"].as_str().unwrap().as_bytes())?;
            bytes[offset] ^= 1;
            edited["signature"] = json!(BASE64.encode(&bytes));
            assert!(check_submission(&state, 0, &[edited]).is_err());
        }
        Ok(())
    }

    #[test]
    fn fanout_keeps_peer_order_and_waits_for_each_complete_reply() {
        for count in [0, 1, 3, 6] {
            let mut peers = (1..=count).map(|id| (id, 0)).collect::<Vec<_>>();
            let responses = fan_out(&mut peers, |(id, calls)| {
                *calls += 1;
                if *id == 1 {
                    thread::yield_now();
                }
                if *id == 2 {
                    return Err("Unavailable".into());
                }
                Ok(*id)
            });
            assert_eq!(
                responses,
                (1..=count).filter(|id| *id != 2).collect::<Vec<_>>()
            );
            assert!(peers.iter().all(|(_, n)| *n == 1));
        }
    }

    #[test]
    fn speculative_work_is_bound_to_the_lead_tip_full_batch_and_clock() {
        let mut head = Progress {
            genesis: "1".repeat(64),
            network: "2".repeat(64),
            tip: "3".repeat(64),
            state_root: "4".repeat(64),
            height: 17,
            votes: 40,
            transactions: 100,
            leader_order: vec![3, 4, 1, 2],
        };
        let mut rows = vec![json!({"action":{"type":"transfer"},"signature":"original"}); 8];
        assert!(may_stage(3, &head, &rows));
        assert!(!may_stage(1, &head, &rows));
        assert!(!may_stage(3, &head, &rows[..7]));
        let body = json!({"height":18,"prevHash":head.tip,"timestamp":50_000,"txs":rows});
        assert!(still_current(&body, &head, &rows, 50_001));
        for time in [21_000, 79_000] {
            assert!(!still_current(&body, &head, &rows, time));
        }
        for field in ["votes", "handoff"] {
            let mut changed = body.clone();
            changed[field] = Value::Null;
            assert!(!still_current(&changed, &head, &rows, 50_001));
        }
        head.height = u64::MAX;
        assert!(!still_current(&body, &head, &rows, 50_001));
        head.height = 17;
        head.tip = "f".repeat(64);
        assert!(!still_current(&body, &head, &rows, 50_001));
        head.tip = "3".repeat(64);
        rows[7]["signature"] = json!("altered");
        assert!(!still_current(&body, &head, &rows, 50_001));
        rows[7]["action"]["type"] = json!("mine");
        assert!(!may_stage(3, &head, &rows));
    }

    #[test]
    fn vote_worker_binds_the_authenticated_seat_hash_and_both_components() -> Result<()> {
        let key = HybridSigningKey::generate()?;
        let mut roster = vec![BASE64.encode(&key.public_key())];
        for _ in 1..4 {
            roster.push(BASE64.encode(&HybridSigningKey::generate()?.public_key()));
        }
        let keys = OperatorKeys::new(&roster)?;
        let hash = "b".repeat(64);
        let raw = key.sign_envelope(&vote_message(1, &hash))?;
        let vote = json!({"id":1,"signature":BASE64.encode(&raw),"compactCommit":true});
        assert_eq!(checked_vote(vote.clone(), 1, &hash, &keys)?, vote);
        assert!(checked_vote(vote.clone(), 0, &hash, &keys).is_err());
        assert!(checked_vote(vote.clone(), 2, &hash, &keys).is_err());
        assert!(checked_vote(vote.clone(), 1, &"a".repeat(64), &keys).is_err());
        for offset in [0, 1, 38973] {
            let mut edited = raw.clone();
            edited[offset] ^= 1;
            let mut invalid = vote.clone();
            invalid["signature"] = json!(BASE64.encode(&edited));
            assert!(checked_vote(invalid, 1, &hash, &keys).is_err());
        }
        Ok(())
    }

    #[test]
    fn forward_receipts_preserve_every_vote_and_exact_signed_rows() -> Result<()> {
        let txs = (0..32)
            .map(|i| json!({"nonce":i+1,"signature":"A".repeat(51_968),"publicKey":"B".repeat(2668)}))
            .collect::<Vec<_>>();
        for seats in [4, 7] {
            let votes = (1..=seats)
                .map(|id| json!({"id":id,"signature":"C".repeat(51_968)}))
                .collect::<Vec<_>>();
            let certificate = json!({"height":8,"timestamp":45,"hash":"a".repeat(64),
                "prevHash":"b".repeat(64),"stateRoot":"c".repeat(64),"txs":txs,"votes":votes});
            let mut short = certificate.clone();
            compact_forward_reply(&mut short)?;
            assert!(short.get("txs").is_none());
            assert_eq!(short["votes"], certificate["votes"]);
            let full = encoded_len(&certificate)?;
            let compact = encoded_len(&short)?;
            assert!(compact < full / 5);
            eprintln!("{seats} votes, 32 rows, forward result {full} -> {compact} bytes");
            for field in ["txs", "handoff"] {
                let mut changed = short.clone();
                changed[field] = Value::Null;
                assert!(restore_forward_reply(&mut changed, txs.clone()).is_err());
            }
            assert!(restore_forward_reply(&mut short, vec![]).is_err());
            let mut unsigned = short.clone();
            unsigned["votes"] = json!([]);
            assert!(restore_forward_reply(&mut unsigned, txs.clone()).is_err());
            assert!(compact_forward_reply(&mut short).is_err());
            restore_forward_reply(&mut short, txs.clone())?;
            assert_eq!(short, certificate);
            assert!(restore_forward_reply(&mut short, txs.clone()).is_err());
            short["handoff"] = json!({});
            assert!(compact_forward_reply(&mut short).is_err());
        }
        Ok(())
    }

    #[test]
    fn forwarded_frames_and_session_retention_are_bound_to_local_finality() -> Result<()> {
        let txs = vec![json!({"signature":"A".repeat(51968)}), json!({"nonce":123})];
        assert_eq!(
            forward_frame(&txs)?,
            PeerFrame::encode(&json!({"op":"forward","txs":txs}))?
        );
        let mut info = Info {
            height: 11,
            tip: "a".repeat(64),
            held: None,
            permit: None,
        };
        let receipt = json!({"height":12,"prevHash":info.tip,"votes":[{"id":2},{"id":3},{"id":4}]});
        assert!(participated(&info, 2, &receipt));
        assert!(!participated(&info, 1, &receipt));
        let mut changed = receipt.clone();
        changed["handoff"] = json!({});
        assert!(!participated(&info, 2, &changed));
        changed = receipt.clone();
        changed["prevHash"] = json!("b".repeat(64));
        assert!(!participated(&info, 2, &changed));
        info.held = Some("c".repeat(64));
        assert!(!participated(&info, 2, &receipt));
        info.held = None;
        info.permit = Some("d".repeat(64));
        assert!(!participated(&info, 2, &receipt));
        info.permit = None;
        info.height = u64::MAX;
        assert!(!participated(&info, 2, &receipt));
        Ok(())
    }

    #[test]
    fn every_priority_probe_counts_and_an_interruption_fails_closed() -> Result<()> {
        assert!(!higher_available(&[], |_| panic!("unexpected probe"))?);
        assert!(higher_available(&[1], |id| id == 1)?);
        assert!(!higher_available(&[1, 2], |_| false)?);
        for rank in 1..=3 {
            let seen = Mutex::new(vec![]);
            assert!(higher_available(&[1, 2, 3], |id| {
                seen.lock().unwrap().push(id);
                id == rank
            })?);
            let mut checked = seen.into_inner().unwrap();
            checked.sort_unstable();
            assert_eq!(checked, [1, 2, 3]);
        }
        assert!(
            higher_available(&[1, 2], |id| {
                assert_eq!(id, 1);
                false
            })
            .is_err()
        );
        Ok(())
    }

    #[test]
    fn commit_compatibility_and_missing_reservation_fallback() -> Result<()> {
        let block = json!({"hash":"e".repeat(64),"height":6,"txs":[{"signature":"A".repeat(51_968)}],"votes":[{"id":1}]});
        let ack = json!({"tip":block["hash"],"height":6});
        let full = PeerFrame::encode(&json!({"op":"commit","block":block}))?;
        let mut payload = json!({"op":"seal","hash":block["hash"],"votes":block["votes"]});
        let seal = seal_frame(&block, false)?;
        assert_eq!(seal, PeerFrame::encode(&payload)?);
        assert_eq!(
            proposal_frame(&block, &[1, 2, 3, 4], false)?,
            PeerFrame::encode(&json!({"op":"vote","candidate":block,"eligible":[1,2,3,4]}))?
        );
        assert!(serde_json::to_vec(&payload)?.len() < serde_json::to_vec(&block)?.len());
        let mut calls = vec![];
        send_certificate(&block, None, |message| {
            calls.push(message.clone());
            Ok(ack.clone())
        })?;
        assert_eq!(calls, std::slice::from_ref(&full));
        calls.clear();
        send_certificate(&block, Some(&seal), |message| {
            calls.push(message.clone());
            Ok(ack.clone())
        })?;
        assert_eq!(calls, std::slice::from_ref(&seal));
        for rejected in [
            None,
            Some(json!({"tip":block["hash"],"height":5})),
            Some(json!({"tip":"wrong","height":6})),
        ] {
            calls.clear();
            send_certificate(&block, Some(&seal), |message| {
                calls.push(message.clone());
                if calls.len() == 1 {
                    rejected.clone().ok_or("No reservation".into())
                } else {
                    Ok(ack.clone())
                }
            })?;
            assert_eq!(calls, [seal.clone(), full.clone()]);
        }
        payload["txs"] = block["txs"].clone();
        assert!(serde_json::from_value::<Call>(payload).is_err());
        Ok(())
    }
}
