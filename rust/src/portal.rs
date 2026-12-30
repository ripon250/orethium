//! Local wallet portal. Keys never cross the browser boundary. The host serves
//! a closed list of compiled assets and independently replays its pinned network.
//! A paired worker can only propose a proof for the exact active wallet job.
use super::{Query, Sources, gateway, ports};
use crate::{Result, miner, next_transaction_sequence, node::http, valid_address};
use data_encoding::HEXLOWER;
use rand::{TryRng, rngs::SysRng};
use serde::Deserialize;
use serde_json::{Value, json};
#[path = "site.rs"]
mod browser;
use super::web_state;
#[path = "web_auth.rs"]
mod web_auth;
#[path = "web_bridge.rs"]
mod web_bridge;
#[path = "web_explorer.rs"]
pub(super) mod web_explorer;
#[path = "web_services.rs"]
mod web_services;
#[path = "web_write.rs"]
mod web_write;
use std::{
    collections::BTreeSet,
    io::{Read, Write},
    net::{Ipv4Addr, TcpListener, TcpStream},
    sync::{
        Arc, Mutex,
        atomic::{AtomicUsize, Ordering},
    },
    thread,
    time::{Duration, Instant},
};

const LEASE: Duration = Duration::from_secs(60);
const MAX: usize = 3 * 1024 * 1024;
fn capability() -> Result<String> {
    let mut bytes = [0; 32];
    SysRng
        .try_fill_bytes(&mut bytes)
        .map_err(|_| "System entropy unavailable")?;
    Ok(HEXLOWER.encode(&bytes))
}
struct Pair {
    owner: String,
    worker: String,
    address: String,
    seen: Instant,
    // Only keep a candidate while its full public work descriptor matches.
    pending: Option<(Value, u32)>,
    claims: u64,
    earned: u64,
}
// A read-only view of a second, explicitly enrolled committee. Request data
// cannot select a destination. No cookies, wallet keys, faucet or HTTP writes
// cross the two origins. The replay cursor survives a temporary disconnection.
struct Pilot {
    genesis: String,
    first: u16,
    site: u16,
    sources: Option<Sources>,
    last_attempt: Option<Instant>,
    verified_summary: Option<(Instant, Value)>,
}
impl Pilot {
    fn configured(raw: &str, own: &str, seats: usize, local: u16, peers: &[u16]) -> Result<Self> {
        let fields: Vec<_> = raw.split(',').collect();
        let [pin, first, site] = fields.as_slice() else {
            return Err("Expected pilot enrollment".into());
        };
        let first: u16 = first.parse()?;
        let site: u16 = site.parse()?;
        if seats != 4
            || *pin == own
            || !crate::valid_hash(pin)
            || raw != format!("{pin},{first},{site}")
            || !(1024..=65529).contains(&first)
            || site < 1024
            || site == local
            || peers.contains(&site)
            || (first..=first + 6).any(|p| p == site || p == local || peers.contains(&p))
        {
            return Err("Invalid or overlapping pilot enrollment".into());
        }
        Ok(Self {
            genesis: pin.to_string(),
            first,
            site,
            sources: None,
            last_attempt: None,
            verified_summary: None,
        })
    }
    // This is a presentation-only view. No balance, authority, transaction
    // or wallet session can depend on this short-lived copy.
    fn summary(&mut self) -> Result<Value> {
        if let Some((at, value)) = &self.verified_summary
            && at.elapsed() < Duration::from_millis(500)
        {
            return Ok(value.clone());
        }
        self.verified_summary = None;
        if self.sources.is_none() {
            if self
                .last_attempt
                .is_some_and(|t| t.elapsed() < Duration::from_secs(2))
            {
                return Err("Waiting for pilot".into());
            }
            self.last_attempt = Some(Instant::now());
            let list = (self.first..=self.first + 6)
                .map(|n| n.to_string())
                .collect::<Vec<_>>()
                .join(",");
            let mut src = Sources::new_site(&self.genesis, &list)?;
            src.enable_website()?;
            self.sources = Some(src);
        }
        let src = self.sources.as_mut().ok_or("Pilot unavailable")?;
        src.refresh()?;
        let mut report =
            web_state::read(src, "/api/testnet/summary")?.ok_or("Pilot unavailable")?;
        if report["available"] != true
            || report["status"]["genesis"] != self.genesis
            || report["status"]["quorum"] != 5
            || report["status"]["connected"] != true
        {
            return Err("Pilot enrollment mismatch".into());
        }
        report["sitePort"] = json!(self.site);
        self.verified_summary = Some((Instant::now(), report.clone()));
        Ok(report)
    }
}

struct Portal {
    sources: Sources,
    pilot: Option<Arc<Mutex<Pilot>>>,
    csrf: String,
    auth: web_auth::Identity,
    services: web_services::Local,
    pair: Option<Pair>,
    port: u16,
}
#[derive(Deserialize)]
#[serde(untagged, deny_unknown_fields)]
enum Worker {
    Poll {
        token: String,
    },
    Candidate {
        token: String,
        nonce: u64,
        epoch: u64,
        solution: u32,
    },
}
fn challenge(job: &Value) -> Result<String> {
    let bits = job["networkBits"].as_u64().unwrap_or(18);
    Ok(HEXLOWER.encode(&miner::challenge(
        job["network"].as_str().ok_or("Network")?,
        job["from"].as_str().ok_or("Address")?,
        job["nonce"].as_u64().ok_or("Nonce")?,
        job["epoch"].as_u64().ok_or("Epoch")?,
        bits.try_into()?,
    )?))
}
fn work(sources: &Sources, address: &str) -> Result<(Value, Value)> {
    let replica = &sources.replica;
    let state = replica.state();
    if state["treasury"] == address || !valid_address(address) {
        return Err("Use a wallet account".into());
    }
    let emission = http::emission(state)?;
    if emission["canMine"] != true {
        return Ok((Value::Null, emission));
    }
    let sequence = next_transaction_sequence(
        replica.account(address)?["nonce"]
            .as_u64()
            .ok_or("Missing nonce")?,
    )?;
    let mut job = json!({"format":"OTH-WORK-1","from":address,"network":state["network"],"epoch":state["economy"]["epoch"],"nonce":sequence});
    let bits = state["difficulty"]["bits"].as_u64().unwrap_or(18);
    if bits != 18 {
        job["networkBits"] = json!(bits)
    }
    Ok((job, emission))
}
impl Portal {
    fn expire(&mut self) {
        if self
            .pair
            .as_ref()
            .is_some_and(|p| p.seen.elapsed() >= LEASE)
        {
            self.pair = None;
        }
    }
    fn worker(&mut self, request: Worker) -> Result<(u16, Value)> {
        self.expire();
        let token = match &request {
            Worker::Poll { token } | Worker::Candidate { token, .. } => token,
        };
        let Some(pair) = self.pair.as_mut().filter(|p| &p.worker == token) else {
            return Ok((403, Value::Null));
        };
        self.sources.refresh()?;
        let (mut job, emission) = work(&self.sources, &pair.address)?;
        if pair.pending.as_ref().is_some_and(|(old, _)| old != &job) {
            pair.pending = None
        }
        if let Worker::Candidate {
            nonce,
            epoch,
            solution,
            ..
        } = request
        {
            if pair.pending.is_some() || job["nonce"] != nonce || job["epoch"] != epoch {
                return Ok((409, Value::Null));
            }
            if !miner::valid_proof(
                job["network"].as_str().ok_or("Network")?,
                &pair.address,
                nonce,
                epoch,
                solution,
                job["networkBits"].as_u64().unwrap_or(18).try_into()?,
            )? {
                return Ok((400, Value::Null));
            }
            pair.pending = Some((job.clone(), solution));
        }
        if pair.pending.is_some() {
            job = Value::Null;
        }
        Ok((
            200,
            json!({"job":job,"claims":pair.claims,"earned":pair.earned,"nextUnlockAt":emission["nextUnlockAt"]}),
        ))
    }
    fn registration(&mut self, path: &str) -> Result<Value> {
        let port = self.sources.refresh()?;
        let source = self
            .sources
            .clients
            .iter()
            .find(|c| c.port == port)
            .ok_or("Missing source")?;
        match path {
            "/api/committee" => source.get("committee"),
            "/api/block/0" => source.get("block/0"),
            "/api/status" => {
                let state = self.sources.replica.state();
                let head = self.sources.replica.progress()?;
                let seats = head.leader_order.len();
                Ok(
                    json!({"chainId":crate::CHAIN_ID,"genesis":head.genesis,"network":head.network,
                    "tip":head.tip,"height":head.height,"validatorCount":seats,"validatorSuite":4,
                    "profile":if seats==4{"devnet"}else{"testnet"},"gateway":true,"validators":[],
                    "quorum":crate::quorum_for(seats)?,"treasury":state["treasury"],"supply":crate::SUPPLY,
                    "issued":state["issued"],"emission":http::emission(state)?,"decimals":6,"publicLaunch":false}),
                )
            }
            _ => Err("Unsupported endpoint".into()),
        }
    }
    fn rpc(&mut self, body: &[u8]) -> Result<Value> {
        let q: Query = serde_json::from_slice(body)?;
        if q.jsonrpc != "2.0" {
            return Err("JSON-RPC version".into());
        }
        let id = q.id;
        self.expire();
        if q.method == "oth_simulateActions" {
            return Ok(gateway::submit(&mut self.sources, q, true));
        }
        if q.method == "oth_submitActions" {
            let mine = q
                .params
                .get(1)
                .and_then(Value::as_array)
                .filter(|a| a.len() == 1)
                .and_then(|a| a.first())
                .filter(|tx| tx["action"]["type"] == "mine")
                .and_then(|tx| tx["from"].as_str())
                .map(str::to_owned);
            let before = mine
                .as_ref()
                .and_then(|a| self.sources.replica.account(a).ok())
                .and_then(|a| a["mined"].as_u64());
            let reply = gateway::submit(&mut self.sources, q, true);
            if reply.get("result").is_some()
                && let (Some(address), Some(before), Some(pair)) = (mine, before, &mut self.pair)
                && address == pair.address
            {
                let mined = self.sources.replica.account(&address)?["mined"]
                    .as_u64()
                    .ok_or("Missing mined amount")?;
                pair.claims += 1;
                pair.earned += mined.checked_sub(before).ok_or("Unexpected reward")?;
                pair.pending = None;
            }
            return Ok(reply);
        }
        if body.len() >= super::REQUEST_LIMIT as usize {
            return Err("Query too large".into());
        }
        let result = match (q.method.as_str(), q.params.as_slice()) {
            ("oth_openWorker", [Value::String(address)]) if self.pair.is_none() => {
                self.sources.refresh()?;
                work(&self.sources, address)?;
                let pair = Pair {
                    address: address.clone(),
                    owner: capability()?,
                    worker: capability()?,
                    seen: Instant::now(),
                    pending: None,
                    claims: 0,
                    earned: 0,
                };
                let payload = json!({"owner":pair.owner,"file":{"format":"OTH-PAIR-2","from":address,
                    "network":self.sources.replica.progress()?.network,"token":pair.worker,"port":self.port}});
                self.pair = Some(pair);
                payload
            }
            ("oth_closeWorker", [Value::String(owner)])
                if self.pair.as_ref().is_some_and(|p| &p.owner == owner) =>
            {
                self.pair = None;
                json!(true)
            }
            ("oth_walletJob", [Value::String(address), Value::String(owner)]) => {
                self.sources.refresh()?;
                let (job, emission) = work(&self.sources, address)?;
                let solution = if !owner.is_empty() {
                    let pair = self
                        .pair
                        .as_mut()
                        .filter(|p| &p.owner == owner && &p.address == address)
                        .ok_or("Expired pair")?;
                    pair.seen = Instant::now();
                    if pair.pending.as_ref().is_some_and(|(old, _)| old != &job) {
                        pair.pending = None
                    }
                    pair.pending.as_ref().map(|(_, n)| *n)
                } else {
                    None
                };
                let hex = if job.is_null() {
                    None
                } else {
                    Some(challenge(&job)?)
                };
                json!({"job":job,"solution":solution,"challenge":hex,"head":self.sources.replica.progress()?,"emission":emission})
            }
            _ => return Ok(self.sources.request(body)),
        };
        Ok(json!({"jsonrpc":"2.0","id":id,"result":result}))
    }
}

struct Frame {
    head: bool,
    csrf: Option<String>,
    websocket: Option<String>,
    path: String,
    offset: usize,
    size: usize,
}
fn parse(raw: &[u8], port: u16, website: bool) -> Result<Option<Frame>> {
    let mut headers = [httparse::EMPTY_HEADER; 48];
    let mut req = httparse::Request::new(&mut headers);
    let httparse::Status::Complete(offset) = req.parse(raw)? else {
        return Ok(None);
    };
    if req.version != Some(1) || !raw[..offset].ends_with(b"\r\n\r\n") {
        return Err("Expected HTTP/1.1".into());
    }
    let path = req.path.ok_or("Missing route")?;
    let host = format!("127.0.0.1:{port}");
    let expected = format!("http://{host}");
    let mut unique = BTreeSet::new();
    let mut size = None;
    let mut origin = false;
    let mut same = false;
    let mut browser = false;
    let mut marker = false;
    let mut csrf = None;
    let events = website && path == "/api/events";
    let mut upgrade = false;
    let mut connection = false;
    let mut protocol = false;
    let mut websocket = None;
    let mut json = false;
    for field in req.headers.iter() {
        let name = field.name.to_ascii_lowercase();
        let value = std::str::from_utf8(field.value)?;
        if !unique.insert(name.clone()) {
            return Err("Duplicate field".into());
        }
        match name.as_str() {
            "host" if value != host => return Err("Wrong authority".into()),
            "origin" if value == expected => origin = true,
            "upgrade" if events && value.eq_ignore_ascii_case("websocket") => upgrade = true,
            "connection" if events => connection = value.eq_ignore_ascii_case("upgrade"),
            "sec-websocket-version" if events => protocol = value == "13",
            "sec-websocket-key" if events => {
                let bytes = data_encoding::BASE64.decode(value.as_bytes())?;
                if bytes.len() != 16 || data_encoding::BASE64.encode(&bytes) != value {
                    return Err("Invalid websocket key".into());
                }
                websocket = Some(value.to_owned());
            }
            "x-oth-local" if website && crate::valid_hash(value) => csrf = Some(value.to_owned()),
            "origin"
            | "transfer-encoding"
            | "content-encoding"
            | "expect"
            | "upgrade"
            | "forwarded"
            | "x-forwarded-for"
            | "proxy-authorization" => return Err("Forbidden header".into()),
            "sec-fetch-site" => {
                browser = true;
                same = value == "same-origin";
                if !same && value != "none" {
                    return Err("Cross-origin fetch".into());
                }
            }
            "sec-fetch-dest" if matches!(value, "iframe" | "object" | "embed") => {
                return Err("Embedded page".into());
            }
            "x-oth-portal" => marker = value == "1",
            "content-type" => json = value.eq_ignore_ascii_case("application/json"),
            "content-length" => {
                let n = value.parse::<usize>()?;
                if n.to_string() != value {
                    return Err("Length format".into());
                }
                size = Some(n)
            }
            _ => {}
        }
    }
    if !unique.contains("host") {
        return Err("Missing authority".into());
    }
    match (req.method, path, size) {
        (
            Some("GET"),
            "/" | "/portal.css" | "/portal.js" | "/crypto.js" | "/pow-worker.js",
            None | Some(0),
        ) => {}
        (Some("GET"), "/api/status" | "/api/committee" | "/api/block/0", None | Some(0))
            if !origin && !browser => {}
        (Some("GET"), "/api/events", None | Some(0))
            if events
                && upgrade
                && connection
                && protocol
                && origin
                && websocket.is_some()
                && (!browser || same) => {}
        (Some("GET"), _, None | Some(0))
            if website
                && (browser::asset(path).is_some()
                    || gateway::read_route(path)
                    || path == "/api/capabilities"
                    || web_services::get(path)
                    || web_bridge::get(path)
                    || web_state::accepts(path)
                    || web_explorer::accepts(path)) => {}
        (Some("POST"), _, Some(1..=MAX))
            if website
                && json
                && origin
                && same
                && csrf.is_some()
                && (web_write::post(path)
                    || web_services::post(path)
                    || web_bridge::post(path)) => {}
        (Some("GET" | "HEAD"), _, None | Some(0))
            if website && crate::distribution::route(path) => {}
        (Some("POST"), "/rpc", Some(1..=MAX)) if json && origin && marker && same => {}
        (Some("POST"), "/api/mining/worker", Some(1..=1024))
            if json && !origin && !browser && !marker => {}
        _ => return Err("Unsupported request".into()),
    }
    Ok(Some(Frame {
        head: req.method == Some("HEAD"),
        csrf,
        websocket,
        path: path.into(),
        offset,
        size: size.unwrap_or(0),
    }))
}
fn serve(
    socket: &mut TcpStream,
    shared: &Mutex<Portal>,
    website: bool,
    catalog: Option<&crate::distribution::Catalog>,
) -> Result<()> {
    let port = socket.local_addr()?.port();
    let deadline = Instant::now() + Duration::from_secs(6);
    let mut buf = [0; 8192];
    let mut end = 0;
    let frame = loop {
        socket.set_read_timeout(Some(deadline.saturating_duration_since(Instant::now())))?;
        let n = socket.read(&mut buf[end..])?;
        if n == 0 {
            return Err("Truncated headers".into());
        }
        end += n;
        if let Some(f) = parse(&buf[..end], port, website)? {
            break f;
        }
    };
    if end - frame.offset > frame.size {
        return Err("Unframed request".into());
    }
    if let Some(key) = frame.websocket {
        let mut sync = Instant::now()
            .checked_sub(Duration::from_secs(2))
            .unwrap_or_else(Instant::now);
        // Events are hints only. Every subsequent read uses verified state.
        return http::stream_heads_for_site(socket, &key, website, || {
            let mut app = shared.lock().map_err(|_| "Portal offline")?;
            if sync.elapsed() >= Duration::from_secs(2) {
                app.sources.refresh()?;
                sync = Instant::now();
            }
            app.sources.replica.progress()
        });
    }
    if website && (crate::distribution::route(&frame.path) || frame.path == "/api/miner-download") {
        return match catalog {
            Some(release) => release.serve(
                socket,
                if frame.path == "/api/miner-download" {
                    "/api/downloads/miner"
                } else {
                    &frame.path
                },
                frame.head,
            ),
            None if frame.path == "/api/downloads" => {
                // The site is usable without a mounted catalog. Report an empty
                // index explicitly instead of treating that mode as an outage.
                let bytes = br#"{"mounted":false,"items":[]}"#;
                socket.set_write_timeout(Some(Duration::from_secs(5)))?;
                write!(
                    socket,
                    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nCache-Control: no-store\r\nConnection: close\r\nX-Content-Type-Options: nosniff\r\nCross-Origin-Resource-Policy: same-origin\r\n\r\n",
                    bytes.len()
                )?;
                if !frame.head {
                    socket.write_all(bytes)?;
                }
                Ok(())
            }
            None => http::respond(
                socket,
                503,
                json!({"error":"No authenticated distribution is mounted"}),
            ),
        };
    }
    let asset: Option<(&str, &[u8])> = match frame.path.as_str() {
        "/" if !website => Some(("text/html", include_bytes!("portal.html"))),
        "/portal.css" => Some(("text/css", include_bytes!("portal.css"))),
        "/portal.js" => Some(("text/javascript", include_bytes!("../../web/portal.js"))),
        "/crypto.js" => Some(("text/javascript", include_bytes!("../../web/crypto.js"))),
        "/pow-worker.js" => Some(("text/javascript", include_bytes!("../../web/pow-worker.js"))),
        path if website => browser::asset(path),
        _ => None,
    };
    if let Some((mime, data)) = asset {
        socket.set_write_timeout(Some(Duration::from_secs(6)))?;
        // Only illustrations and fonts may be reused. Always fetch the active
        // scripts, signing code, CSS and documents from this running binary.
        let cache = if mime.starts_with("image/") || mime.starts_with("font/") {
            "private, max-age=300"
        } else {
            "no-store"
        };
        write!(
            socket,
            "HTTP/1.1 200 OK\r\nContent-Type: {mime}\r\nContent-Length: {}\r\nCache-Control: {cache}\r\nConnection: close\r\nReferrer-Policy: no-referrer\r\nX-Content-Type-Options: nosniff\r\nCross-Origin-Resource-Policy: same-origin\r\nCross-Origin-Opener-Policy: same-origin\r\nContent-Security-Policy: default-src 'none'; script-src 'self'; connect-src 'self' ws://127.0.0.1:{port}; style-src 'self'; img-src 'self' data: blob:; media-src 'self' blob:; font-src 'self'; worker-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'\r\n\r\n",
            data.len()
        )?;
        return Ok(socket.write_all(data)?);
    }
    if website && web_bridge::get(&frame.path) {
        let (status, data) = web_bridge::get_verified(shared, &frame.path)
            .unwrap_or_else(|_| (503, json!({"error":"Verified history unavailable"})));
        return http::respond(socket, status, data);
    }
    if website && frame.path == "/api/testnet/summary" {
        let link = shared
            .lock()
            .map_err(|_| "Portal unavailable")?
            .pilot
            .clone();
        if let Some(link) = link {
            // Never hold a signer lock while checking an independent network.
            // Allow simultaneous readers to share one successful refresh, but
            // keep a bounded wait when an endpoint fails to respond.
            let until = Instant::now() + Duration::from_secs(2);
            let result = loop {
                match link.try_lock() {
                    Ok(mut p) => break p.summary().unwrap_or_else(|_| json!({"available":false})),
                    Err(std::sync::TryLockError::WouldBlock) if Instant::now() < until => {
                        thread::sleep(Duration::from_millis(10))
                    }
                    Err(_) => break json!({"available":false}),
                }
            };
            return http::respond(socket, 200, result);
        }
    }
    if website && frame.path.starts_with("/api/compact/") {
        let data = {
            let mut app = shared.lock().map_err(|_| "Service unavailable")?;
            app.sources.refresh()?;
            web_explorer::compact(&app.sources, &frame.path)?
        };
        return web_explorer::send_compact(socket, data);
    }
    let mut body = vec![0; frame.size];
    body[..end - frame.offset].copy_from_slice(&buf[frame.offset..end]);
    socket.set_read_timeout(Some(deadline.saturating_duration_since(Instant::now())))?;
    socket.read_exact(&mut body[end - frame.offset..])?;
    let (status, value) = {
        let mut app = shared.lock().map_err(|_| "Service unavailable")?;
        match frame.path.as_str() {
            "/rpc" => (200, app.rpc(&body)?),
            "/api/mining/worker" => app.worker(serde_json::from_slice(&body)?)?,
            path if website && frame.csrf.is_some() && !body.is_empty() => {
                if frame.csrf.as_deref() != Some(&app.csrf) {
                    (
                        403,
                        json!({"error":"Expired local session. Reload the page."}),
                    )
                } else if web_bridge::post(path) {
                    web_bridge::write(&mut app, path, &body)
                        .unwrap_or_else(|_| (400, json!({"error":"Invalid native request"})))
                } else if web_write::post(path) {
                    web_write::handle(&mut app, path, &body)?
                } else {
                    web_services::write(&mut app, path, &body)?
                }
            }
            path if website
                && (web_services::get(path)
                    || web_state::accepts(path)
                    || web_explorer::accepts(path)) =>
            {
                if app.sources.refresh().is_err() {
                    (503, json!({"error":"No verified network available"}))
                } else {
                    let result = if web_state::accepts(path) {
                        web_state::read(&mut app.sources, path)
                    } else if web_explorer::accepts(path) {
                        web_explorer::read(&mut app.sources, path)
                    } else {
                        web_services::read(&mut app, path)
                    };
                    match result {
                        Ok(Some(mut data)) => {
                            if path == "/api/state" {
                                data["token"] = json!(app.csrf);
                                data["nativeSite"] = json!(true);
                                data["nativeFaucet"] = json!(
                                    app.services.faucet.is_some()
                                        && app.sources.replica.progress()?.leader_order.len() == 4
                                );
                                data["pilotFaucet"] = json!(
                                    app.services.faucet.is_some()
                                        && app.sources.replica.progress()?.leader_order.len() == 7
                                );
                            }
                            (200, data)
                        }
                        Ok(None) => (404, json!({"error":"Record not found"})),
                        Err(_) => (
                            400,
                            json!({"error":"Invalid request or unavailable verified record"}),
                        ),
                    }
                }
            }
            path if website && (gateway::read_route(path) || path == "/api/capabilities") => {
                gateway::read(&mut app.sources, path)
                    .unwrap_or((503, json!({"error":"Verified read unavailable"})))
            }
            path => (200, app.registration(path)?),
        }
    };
    http::respond(socket, status, value)
}

struct Permit(Arc<AtomicUsize>);
impl Drop for Permit {
    fn drop(&mut self) {
        self.0.fetch_sub(1, Ordering::AcqRel);
    }
}
pub fn portal(args: &[String]) -> Result<()> {
    run(args, false)
}

/// Website and wallet share one genesis-pinned, monotonically replayed view.
pub fn site(args: &[String]) -> Result<()> {
    run(args, true)
}

fn run(args: &[String], website: bool) -> Result<()> {
    let supervised = args.last().is_some_and(|a| a == "--supervised");
    let args = if supervised {
        &args[..args.len() - 1]
    } else {
        args
    };
    let (args, faucet) = match args {
        [core @ .., flag, dir, roster]
            if website
                && matches!(flag.as_str(), "--local-faucet" | "--pilot-faucet")
                && core.len() == 3 =>
        {
            (
                core,
                Some((
                    dir.as_str(),
                    roster.as_str(),
                    if flag == "--pilot-faucet" { 7 } else { 4 },
                )),
            )
        }
        _ => (args, None),
    };
    let [pin, list, port] = args else {
        return Err("Expected GENESIS_PIN SOURCE_PORTS LISTEN_PORT".into());
    };
    let local = port.parse::<u16>()?;
    if local.to_string() != *port
        || (if website {
            super::site_ports(list)?
        } else {
            ports(list)?
        })
        .contains(&local)
        || (1..1024).contains(&local)
    {
        return Err("Invalid portal port".into());
    }
    let mut sources = if website {
        Sources::new_site(pin, list)?
    } else {
        Sources::new(pin, list)?
    };
    if website {
        sources.enable_website()?;
    }
    sources.refresh()?;
    let head = sources.replica.progress()?;
    if head.genesis != *pin {
        return Err("Wrong genesis".into());
    }
    let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, local))?;
    let port = listener.local_addr()?.port();
    let services = web_services::Local::new(faucet, &sources, website)?;
    if supervised {
        crate::cluster::watch_parent()?
    }
    let catalog = if website {
        crate::distribution::Catalog::configured()?.map(Arc::new)
    } else {
        None
    };
    let pilot = if website {
        std::env::var_os("OTH_PILOT_LINK")
            .map(|v| {
                Pilot::configured(
                    v.to_str().ok_or("Pilot configuration")?,
                    pin,
                    head.leader_order.len(),
                    port,
                    &super::site_ports(list)?,
                )
            })
            .transpose()?
            .map(|v| Arc::new(Mutex::new(v)))
    } else {
        None
    };
    let shared = Arc::new(Mutex::new(Portal {
        pilot,
        sources,
        csrf: capability()?,
        auth: web_auth::Identity::default(),
        services,
        pair: None,
        port,
    }));
    println!(
        "{}",
        json!({"port":port,"genesis":pin,"network":head.network,"publicLaunch":false,"suite":4})
    );
    std::io::stdout().flush()?;
    let busy = Arc::new(AtomicUsize::new(0));
    // Five simultaneous device previews each open a WebSocket and up to
    // six HTTP connections. Keep a hard bound on accepted connections.
    let connection_limit = if website { 48 } else { 12 };
    for conn in listener.incoming() {
        let Ok(mut stream) = conn else { continue };
        let permit = Permit(busy.clone());
        if busy.fetch_add(1, Ordering::AcqRel) >= connection_limit
            || !stream.peer_addr()?.ip().is_loopback()
        {
            continue;
        }
        let portal = shared.clone();
        let release = catalog.clone();
        thread::Builder::new().stack_size(8 << 20).spawn(move || {
            let _permit = permit;
            if serve(&mut stream, &portal, website, release.as_deref()).is_err() {
                let _ = http::respond(&mut stream, 400, json!({"error":"Portal request rejected"}));
            }
        })?;
    }
    Err("Portal stopped".into())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn only_same_origin_browser_requests_can_operate_the_wallet() {
        let req = "POST /rpc HTTP/1.1\r\nHost: 127.0.0.1:19099\r\nOrigin: http://127.0.0.1:19099\r\nSec-Fetch-Site: same-origin\r\nX-OTH-Portal: 1\r\nContent-Type: application/json\r\nContent-Length: 2\r\n\r\n";
        assert!(parse(req.as_bytes(), 19099, false).unwrap().is_some());
        for (a, b) in [
            ("same-origin", "same-site"),
            ("Origin: http", "Origin: https"),
            ("Host: 127", "Host: 128"),
            ("Content-Length: 2", "Content-Length: 4000000"),
            ("/rpc", "/api/mining/worker"),
            ("X-OTH-Portal: 1", "X-OTH-Portal: 2"),
            ("X-OTH-Portal: 1", "Transfer-Encoding: chunked"),
            ("Host:", "Host: example\r\nHost:"),
        ] {
            assert!(parse(req.replace(a, b).as_bytes(), 19099, false).is_err());
            assert!(parse(req.replace(a, b).as_bytes(), 19099, true).is_err());
        }
    }
    #[test]
    fn website_exposes_only_bundled_views_and_typed_reads() {
        let check = |path: &str, website| {
            let request = format!(
                "GET {path} HTTP/1.1\r\nHost: 127.0.0.1:20024\r\nSec-Fetch-Site: same-origin\r\n\r\n"
            );
            parse(request.as_bytes(), 20024, website).is_ok_and(|header| header.is_some())
        };
        for path in [
            "/wallet",
            "/mining",
            "/explorer",
            "/developers",
            "/network",
            "/tokens",
            "/api/head",
            "/api/overview",
            "/api/token/EXAMPLE",
            "/api/capabilities",
            "/api/committee",
            "/api/block/0",
            "/api/state",
            "/api/downloads",
            "/api/downloads/rust",
        ] {
            assert!(check(path, true));
            assert!(!check(path, false));
        }
        for path in [
            "/rpc",
            "/api/token/oth",
            "/api/portfolio/invalid",
            "/api/submit",
            "/api/downloads/../",
            "/api/mining/worker",
            "/api/overview?tip=old",
            "/assets/../portal.rs",
            "/wallet/",
            "/api/block/../",
            "/api/committee/keys",
        ] {
            assert!(!check(path, true), "{path}");
        }
    }
    #[test]
    fn web_writes_require_local_session_header_and_browser_origin() {
        let token = "1".repeat(64);
        let base = format!(
            "POST /api/submit HTTP/1.1\r\nHost: 127.0.0.1:20025\r\nOrigin: http://127.0.0.1:20025\r\nSec-Fetch-Site: same-origin\r\nX-OTH-Local: {token}\r\nContent-Type: application/json\r\nContent-Length: 2\r\n\r\n"
        );
        for endpoint in [
            "/api/submit",
            "/api/simulate",
            "/api/faucet",
            "/api/mining/session",
        ] {
            let req = base.replace("/api/submit", endpoint);
            let parsed = parse(req.as_bytes(), 20025, true).unwrap().unwrap();
            assert_eq!(parsed.csrf.as_deref(), Some(token.as_str()));
            assert!(parse(req.as_bytes(), 20025, false).is_err());
            for (old, new) in [
                ("same-origin", "cross-site"),
                ("Origin: http", "Origin: https"),
                ("X-OTH-Local:", "X-Unknown:"),
                ("Content-Length: 2", "Content-Length: 0"),
                ("application/json", "text/plain"),
                ("X-OTH-Local:", "X-OTH-Local: bad\r\nX-OTH-Local:"),
            ] {
                assert!(parse(req.replace(old, new).as_bytes(), 20025, true).is_err());
            }
        }
    }
    #[test]
    fn workers_never_send_addresses_or_signing_material() {
        assert!(serde_json::from_str::<Worker>(r#"{"token":"a","from":"b"}"#).is_err());
        assert!(serde_json::from_str::<Worker>(r#"{"token":"a","epoch":0,"nonce":1}"#).is_err());
        assert!(
            serde_json::from_str::<Worker>(r#"{"token":"a","epoch":0,"nonce":1,"solution":1}"#)
                .is_ok()
        );
    }
}

#[cfg(test)]
mod pilot_enrollment {
    use super::*;
    #[test]
    fn presentation_cache_expires_without_accepting_an_offline_pilot() {
        let mut pilot = Pilot::configured(
            &format!("{},25610,20130", "2".repeat(64)),
            &"1".repeat(64),
            4,
            20030,
            &[25310],
        )
        .unwrap();
        pilot.last_attempt = Some(Instant::now());
        pilot.verified_summary = Some((Instant::now(), json!({"height":7})));
        assert_eq!(pilot.summary().unwrap()["height"], 7);
        pilot.verified_summary.as_mut().unwrap().0 -= Duration::from_secs(1);
        assert!(pilot.summary().is_err());
        assert!(pilot.verified_summary.is_none());
    }
    #[test]
    fn pilot_requires_separate_pin_and_ports() {
        let own = "1".repeat(64);
        let pin = "2".repeat(64);
        let config =
            |text: &str, n| Pilot::configured(text, &own, n, 20030, &[25310, 25311, 25312, 25313]);
        let ok = format!("{pin},25610,20130");
        assert!(config(&ok, 4).is_ok());
        assert!(config(&ok, 7).is_err());
        for bad in [
            "0,20130",
            "65530,20130",
            "25610,25616",
            "25610,20030",
            "25305,20130",
            "25610,25310",
            "25610,+20130",
            "25610,20130,9",
            "25610,01234",
            "25610,http://localhost",
        ] {
            assert!(config(&format!("{pin},{bad}"), 4).is_err());
        }
        assert!(config(&format!("{own},25610,20130"), 4).is_err());
        assert!(config("bad,25610,20130", 4).is_err());
    }
}
