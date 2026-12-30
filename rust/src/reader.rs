//! Independent, read-only by default HTTP and WebSocket gateway. A single replica per
//! process ensures all connections share one monotonically verified history.
use super::{REQUEST_LIMIT, Sources, site_ports};
use crate::{Result, node::http, validator::Progress};
use serde::Deserialize;
use serde_json::{Value, json};
use std::{
    io::{ErrorKind, Read, Write},
    net::{Ipv4Addr, TcpListener, TcpStream},
    sync::{
        Arc, Mutex,
        atomic::{AtomicUsize, Ordering},
    },
    thread,
    time::{Duration, Instant},
};

#[path = "grouping.rs"]
mod grouping;

struct Reader {
    source: Sources,
    last_stream_refresh: Option<Instant>,
}
type Shared = Arc<Mutex<Reader>>;
struct Permit(Arc<AtomicUsize>);
impl Drop for Permit {
    fn drop(&mut self) {
        self.0.fetch_sub(1, Ordering::AcqRel);
    }
}

impl Reader {
    fn stream_head(&mut self) -> Result<Progress> {
        // Multiple clients share a refresh, including clients sending pings.
        if self
            .last_stream_refresh
            .is_none_or(|t| t.elapsed() >= Duration::from_millis(250))
        {
            self.last_stream_refresh = None;
            self.source.refresh()?;
            self.last_stream_refresh = Some(Instant::now());
        }
        self.source.replica.progress()
    }
}

#[derive(Deserialize)]
struct Envelope {
    id: u32,
}

/// Reject unrecognized fields and forwarding secrets. This endpoint only
/// accepts already signed, ordinary Suite 04 transfers. Wallets are never loaded.
fn relay(source: &mut Sources, query: super::Query) -> Value {
    submit(source, query, false)
}

// New execution opcodes must opt into the public application gateway. Key
// rotation, admin operations and treasury permissions are deliberately absent.
const ACTIONS: &[&str] = &[
    "transfer",
    "multiTransfer",
    "stake",
    "unstake",
    "claimRewards",
    "mine",
    "createToken",
    "sendToken",
    "approveToken",
    "transferFromToken",
    "revokeToken",
    "burnToken",
    "lockToken",
    "unlockToken",
    "issueNft",
    "transferNft",
    "createPool",
    "swap",
    "addLiquidity",
    "removeLiquidity",
    "swapRoute",
    "placeOrder",
    "fillOrder",
    "cancelOrder",
    "createEscrow",
    "claimEscrow",
    "refundEscrow",
    "fundStream",
    "claimStream",
    "fundMilestone",
    "releaseMilestone",
    "refundMilestone",
    "publish",
    "registerName",
    "renewName",
    "offerName",
    "cancelName",
    "acceptName",
    "sendName",
    "certifyFile",
    "revokeFile",
    "requestPay",
    "sealedNote",
    "proposeChange",
    "voteChange",
    "deploy",
    "call",
];

/// Additional account operations exposed only to the first-party wallet
/// after the web server requires same-origin, the local session and a pinned
/// tip. Validators still verify every signed envelope and every authorization.
/// Validator participation messages remain exclusive to enrolled operators.
const WALLET_ONLY: &[&str] = &[
    "limit",
    "guardians",
    "rotate",
    "cancelRotation",
    "recover",
    "cancelRecovery",
    "claim",
    "acceptRotation",
    "grant",
    "spend",
    "revoke",
    "sponsor",
    "relay",
    "revokeSponsor",
    "createMultisig",
    "fundMultisig",
    "proposePayment",
    "approvePayment",
    "cancelPayment",
    "createSafe",
    "withdrawSafe",
    "shieldSend",
    "shieldCancel",
    "shieldRelease",
    "shieldAdd",
    "shieldRemove",
    "shieldTrusted",
    "shieldNominate",
    "shieldEnroll",
    "shieldFreeze",
    "shieldRecover",
    "shieldVeto",
    "shieldRetire",
    "atomicTransfer",
    "atomicPayout",
    "reportDoubleVote",
    "propose",
    "vote",
    "fundService",
    "fundProposal",
    "upgradePayouts",
    "proposeTarget",
    "executeChange",
];

#[derive(Clone, Copy)]
enum Submission {
    Transfer,
    Gateway,
    Wallet,
}

impl Submission {
    fn permits(self, name: &str) -> bool {
        match self {
            Self::Transfer => name == "transfer",
            Self::Gateway => ACTIONS.contains(&name),
            Self::Wallet => ACTIONS.contains(&name) || WALLET_ONLY.contains(&name),
        }
    }
}

/// Run the same execution and authorization rules against an immutable parent.
/// This path must never relay the envelope or insert a transaction into a queue.
fn simulate(source: &Sources, head: &Progress, rows: &[Value]) -> Result<Value> {
    let state = source.replica.state();
    crate::journal::require_transfers04(rows)?;
    let wall: u64 = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)?
        .as_millis()
        .try_into()?;
    let timestamp = wall.max(
        state["timestamp"]
            .as_u64()
            .ok_or("Missing timestamp")?
            .checked_add(1)
            .ok_or("Timestamp overflow")?,
    );
    let height = head.height.checked_add(1).ok_or("Height overflow")?;
    let next = crate::execution::apply_block(state, rows, height, timestamp)?;
    let from = rows
        .first()
        .and_then(|tx| tx["from"].as_str())
        .ok_or("Missing sender")?;
    let account = &next["accounts"][from];
    Ok(
        json!({"head":head,"simulation":true,"submitted":false,"projectedHeight":height,
        "from":from,"available":account["balance"].as_u64().unwrap_or(0),
        "staked":account["staked"].as_u64().unwrap_or(0),
        "timestamp":timestamp,"projectedStateRoot":crate::execution::state_root(&next)?,
        "issued":next["issued"],"ids":rows.iter().map(|tx|&tx["id"]).collect::<Vec<_>>()}),
    )
}

/// The browser and operator gateway share the same verified submit path.
/// The legacy transfer-only method keeps its original action restrictions.
pub(super) fn submit(source: &mut Sources, query: super::Query, actions: bool) -> Value {
    let scope = if actions {
        Submission::Gateway
    } else {
        Submission::Transfer
    };
    submit_scoped(source, query, scope)
}

pub(super) fn submit_wallet(source: &mut Sources, query: super::Query) -> Value {
    submit_scoped(source, query, Submission::Wallet)
}

fn submit_scoped(source: &mut Sources, query: super::Query, scope: Submission) -> Value {
    let id = Some(query.id);
    let bad = || {
        super::failure(
            id,
            -32602,
            "Expected a verified tip and 1 to 48 signed transactions",
        )
    };
    let [Value::String(tip), Value::Array(rows)] = query.params.as_slice() else {
        return bad();
    };
    if query.jsonrpc != "2.0"
        || !crate::valid_hash(tip)
        || !(1..=48).contains(&rows.len())
        || rows.iter().any(|tx| {
            !tx["action"]["type"]
                .as_str()
                .is_some_and(|name| scope.permits(name))
        })
    {
        return bad();
    }
    let Ok(port) = source.refresh() else {
        return super::failure(id, -32001, "No synchronized source");
    };
    let Ok(head) = source.replica.progress() else {
        return super::failure(id, -32002, "No verified head");
    };
    // The preflight pin is not a signed timelock. Never retry on another
    // upstream when the outcome is unknown, including a concurrent new block.
    if &head.tip != tip {
        return super::failure(id, -32003, "Stale preflight tip");
    }
    if query.method == "oth_simulateActions" {
        return match simulate(source, &head, rows) {
            Ok(result) => json!({"jsonrpc":"2.0","id":id,"result":result}),
            Err(_) => super::failure(id, -32005, "Simulation rejected. Nothing submitted"),
        };
    }
    let ids: Vec<_> = rows.iter().map(|tx| tx["id"].clone()).collect();
    match crate::node::submit_verified(&mut source.replica, port, rows.clone()) {
        Ok(next) => {
            json!({"jsonrpc":"2.0","id":id,"result":{"head":next,"previousTip":tip,"ids":ids}})
        }
        Err(error) if error.is::<crate::node::LocalRejection>() => super::failure(
            id,
            -32006,
            "Local checks rejected the transaction before submission",
        ),
        Err(_) => super::failure(
            id,
            -32004,
            "Unconfirmed. Reconcile original IDs before retrying",
        ),
    }
}
/// Translate a small fixed set of GET routes into the very same verified
/// queries as the JSON-RPC reader. Never proxy arbitrary URLs or methods.
fn resolve(path: &str) -> Option<(&'static str, Value)> {
    let (method, params) = match path {
        "/api/overview" => ("oth_getOverview", json!([])),
        "/api/stake" => ("oth_getStake", json!([])),
        "/api/head" => ("oth_getHead", json!([])),
        "/api/supply" => ("oth_getSupply", json!([])),
        "/api/validators" => ("oth_getValidators", json!([])),
        "/api/mining" => ("oth_getMining", json!([])),
        "/api/blocks" => ("oth_recentBlocks", json!([25])),
        "/api/tokens" => ("oth_listTokens", json!(["", 25])),
        _ => {
            let (kind, id) = path.strip_prefix("/api/")?.split_once('/')?;
            match kind {
                "records" => {
                    let (collection, cursor) = match id.split_once('/') {
                        Some((_, "")) => return None,
                        Some(parts) => parts,
                        None => (id, ""),
                    };
                    if !crate::views::record_route(collection, cursor) {
                        return None;
                    }
                    ("oth_listRecords", json!([collection, cursor, 25]))
                }
                "receipt" if crate::views::transaction_id(id) => {
                    ("oth_getReceiptSummary", json!([id]))
                }
                "account" if crate::valid_address(id) => ("oth_getAccount", json!([id])),
                "portfolio" if crate::valid_address(id) => ("oth_portfolio", json!([id, "", 25])),
                "stake" if crate::valid_address(id) => ("oth_getStake", json!([id])),
                "nfts" if crate::valid_address(id) => ("oth_listNfts", json!([id, "", 25])),
                "contract" => {
                    let digest = id.strip_prefix("CTR_").unwrap_or(id);
                    if !crate::views::transaction_id(digest) {
                        return None;
                    }
                    ("oth_getContract", json!([format!("CTR_{digest}")]))
                }
                "token"
                    if (2..=12).contains(&id.len())
                        && id
                            .bytes()
                            .all(|b| b.is_ascii_uppercase() || b.is_ascii_digit()) =>
                {
                    ("oth_getToken", json!([id]))
                }
                _ => return None,
            }
        }
    };
    Some((method, params))
}

pub(super) fn read_route(path: &str) -> bool {
    resolve(path).is_some()
}

pub(super) fn read(source: &mut Sources, path: &str) -> Result<(u16, Value)> {
    if path == "/api/capabilities" {
        return Ok((
            200,
            json!({"actions":ACTIONS,"maxBatch":48,"suite":4,
            "methods":["oth_simulateActions","oth_submitActions"],"publicLaunch":false}),
        ));
    }
    let Some((method, params)) = resolve(path) else {
        return Ok((404, json!({"error":"Unknown read endpoint"})));
    };
    let request =
        serde_json::to_vec(&json!({"jsonrpc":"2.0","method":method,"params":params,"id":1}))?;
    let mut response = source.request(&request);
    if response["error"].is_object() || !response["result"]["head"].is_object() {
        if response["error"]["code"] == -32602 {
            return Ok((404, json!({"error":"Unknown resource"})));
        }
        return Ok((503, json!({"error":"Verified read unavailable"})));
    }
    Ok((200, response["result"].take()))
}

// The Android companion verifies the pinned network before disclosing an
// address. These two routes belong solely to the read-only reader. The
// writable gateway must never describe itself as a read-only endpoint.
enum Companion<'a> {
    Status,
    Portfolio(super::application::web_explorer::PortfolioPage<'a>),
}

impl<'a> Companion<'a> {
    fn parse(path: &'a str) -> Result<Option<Self>> {
        if path == "/api/status" {
            return Ok(Some(Self::Status));
        }
        // A bare portfolio path keeps its original cursor-based RPC response.
        if path.starts_with("/api/portfolio/") && path.contains('?') {
            return Ok(Some(Self::Portfolio(
                super::application::web_explorer::PortfolioPage::parse(path)?,
            )));
        }
        Ok(None)
    }

    fn project(self, state: &Value, head: &Progress) -> Result<Value> {
        if state["network"] != head.network || state["height"] != head.height {
            return Err("Reader state changed".into());
        }
        match self {
            Self::Portfolio(page) => page.read(state, head),
            Self::Status => {
                let count = head.leader_order.len();
                Ok(json!({
                    "format":"OTH-NETWORK-1", "chainId":crate::CHAIN_ID, "symbol":"OTH", "decimals":6,
                    "readOnly":true, "connected":true, "testnet":true, "publicLaunch":false,
                    "network":head.network, "genesis":head.genesis, "tip":head.tip, "height":head.height,
                    "profile":if count==4{"devnet"}else{"testnet"}, "validatorSuite":4,
                    "quorum":crate::quorum_for(count)?, "validatorCount":count
                }))
            }
        }
    }

    fn read(self, source: &mut Sources) -> Result<(u16, Value)> {
        // Do not cache a connected flag or accept upstream account data.
        // Both replies come from the local, pinned, fully executed snapshot.
        let unavailable = || (503, json!({"error":"Verified read unavailable"}));
        if source.refresh().is_err() {
            return Ok(unavailable());
        }
        let head = source.replica.progress()?;
        if head.genesis != source.pin {
            return Ok(unavailable());
        }
        Ok((200, self.project(source.replica.state(), &head)?))
    }
}

fn receive(
    socket: &mut TcpStream,
    shared: &Shared,
    queue: Option<&grouping::Queue>,
) -> Result<(u16, Value)> {
    let writable = queue.is_some();
    let deadline = Instant::now() + Duration::from_secs(5);
    let mut bytes = [0u8; 4096];
    let mut used = 0;
    let port = socket.local_addr()?.port();
    let header = loop {
        socket.set_read_timeout(Some(deadline.saturating_duration_since(Instant::now())))?;
        let count = socket.read(&mut bytes[used..])?;
        if count == 0 {
            return Err("Incomplete reader request".into());
        }
        used += count;
        if let Some(header) = http::parse(&bytes[..used], port)? {
            break header;
        }
    };
    if used - header.start > header.size {
        return Err("Unframed request".into());
    }
    if let Some(key) = header.websocket {
        let _ = http::stream_heads(socket, &key, || {
            shared
                .lock()
                .map_err(|_| "Replica unavailable")?
                .stream_head()
        });
        return Ok((101, Value::Null));
    }
    if header.path != "/rpc" {
        if !writable && header.path == "/api/capabilities" {
            return Ok((404, json!({"error":"Unknown read endpoint"})));
        }
        let mut state = shared.lock().map_err(|_| "Replica unavailable")?;
        state.last_stream_refresh = None;
        if !writable && let Some(request) = Companion::parse(&header.path)? {
            return request.read(&mut state.source);
        }
        let (status, mut response) = read(&mut state.source, &header.path)?;
        if writable && header.path == "/api/capabilities" && status == 200 {
            response["methods"]
                .as_array_mut()
                .ok_or("Invalid capabilities")?
                .push(json!("oth_submitGrouped"));
            response["maxGroup"] = json!(16);
        }
        return Ok((status, response));
    }
    if header.size >= REQUEST_LIMIT as usize && (!writable || header.size > 3 * 1024 * 1024) {
        // Always discard rejected payloads within the HTTP framing and time
        // limits. Closing the socket with unread bytes can reset it on Windows
        // before the caller receives the 413. No JSON or replica state is used.
        let mut left = header.size - (used - header.start);
        while left > 0 {
            socket.set_read_timeout(Some(deadline.saturating_duration_since(Instant::now())))?;
            let chunk = left.min(bytes.len());
            let count = socket.read(&mut bytes[..chunk])?;
            if count == 0 {
                break;
            }
            left -= count;
        }
        return Err(std::io::Error::from(ErrorKind::FileTooLarge).into());
    }
    let mut body = Vec::from(&bytes[header.start..used]);
    while body.len() < header.size {
        socket.set_read_timeout(Some(deadline.saturating_duration_since(Instant::now())))?;
        let chunk = (header.size - body.len()).min(bytes.len());
        let count = socket.read(&mut bytes[..chunk])?;
        if count == 0 {
            return Err("Truncated JSON".into());
        }
        body.extend_from_slice(&bytes[..count]);
    }
    let Envelope { id } = serde_json::from_slice(&body)?;
    let parsed = writable
        .then(|| serde_json::from_slice::<super::Query>(&body).ok())
        .flatten();
    if let Some(queue) = queue
        && parsed
            .as_ref()
            .is_some_and(|q| q.method == "oth_submitGrouped")
    {
        if body.len() > 80 * 1024 {
            return Err(std::io::Error::from(ErrorKind::FileTooLarge).into());
        }
        return Ok((
            200,
            grouping::enqueue(queue, parsed.ok_or("Invalid transfer")?),
        ));
    }
    let mut state = shared.lock().map_err(|_| "Replica unavailable")?;
    state.last_stream_refresh = None;
    let reply = if writable
        && let Some(q) = parsed
        && matches!(
            q.method.as_str(),
            "oth_submitVerified" | "oth_submitActions" | "oth_simulateActions"
        ) {
        if q.method != "oth_submitVerified" {
            submit(&mut state.source, q, true)
        } else {
            relay(&mut state.source, q)
        }
    } else if body.len() >= REQUEST_LIMIT as usize {
        return Err(std::io::Error::from(ErrorKind::FileTooLarge).into());
    } else {
        state.source.request(&body)
    };
    if !reply["id"].is_null() && reply["id"] != id {
        return Err("Mismatched reply".into());
    }
    Ok((200, reply))
}

fn serve(mut socket: TcpStream, shared: Shared, queue: Option<grouping::Queue>) -> Result<()> {
    let (status, value) = receive(&mut socket, &shared, queue.as_ref()).unwrap_or_else(|error| {
        let status = match error
            .downcast_ref::<std::io::Error>()
            .map(std::io::Error::kind)
        {
            Some(ErrorKind::PermissionDenied) => 403,
            Some(ErrorKind::FileTooLarge) => 413,
            Some(ErrorKind::Unsupported) => 415,
            _ => 400,
        };
        (status, json!({"error":"Rejected reader request"}))
    });
    http::respond(&mut socket, status, value)
}

/// Bind only after enrollment and replay. A zero port asks the OS for a port.
/// The sole stdout record is the ready signal for a supervising application.
pub fn reader(args: &[String]) -> Result<()> {
    run(args, false)
}

pub fn writer(args: &[String]) -> Result<()> {
    run(args, true)
}

fn run(args: &[String], writable: bool) -> Result<()> {
    // Supervisors keep stdin open for the lifetime of the listener. The
    // standalone command deliberately works with a closed terminal stdin.
    let supervised = args.last().is_some_and(|arg| arg == "--supervised");
    let args = if supervised {
        &args[..args.len() - 1]
    } else {
        args
    };
    let [pin, list, port] = args else {
        return Err("Expected GENESIS_PIN SOURCE_PORTS LISTEN_PORT".into());
    };
    let local: u16 = port.parse()?;
    let upstream = site_ports(list)?;
    if local.to_string() != *port || upstream.contains(&local) {
        return Err("Invalid reader port".into());
    }
    if supervised {
        thread::Builder::new()
            .name("reader-parent".into())
            .spawn(|| {
                let mut byte = [0u8; 1];
                match std::io::stdin().read(&mut byte) {
                    Ok(0) => std::process::exit(0),
                    _ => std::process::exit(1),
                }
            })?;
    }
    let mut source = Sources::new_site(pin, list)?;
    source.refresh()?;
    let head = source.replica.progress()?;
    if head.genesis != *pin {
        return Err("Unexpected genesis".into());
    }
    let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, local))?;
    let bound = listener.local_addr()?.port();
    if upstream.contains(&bound) {
        return Err("Reader overlaps an upstream".into());
    }
    let state = Arc::new(Mutex::new(Reader {
        source,
        last_stream_refresh: None,
    }));
    let queue = if writable {
        Some(grouping::start(state.clone())?)
    } else {
        None
    };
    let mut ready = json!({"port":bound,"genesis":pin});
    if writable {
        ready["writable"] = json!(true);
    }
    println!("{ready}");
    std::io::stdout().flush()?;
    let busy = Arc::new(AtomicUsize::new(0));
    for connection in listener.incoming() {
        let socket = match connection {
            Err(e) if e.kind() == ErrorKind::Interrupted => continue,
            other => other?,
        };
        if !socket.peer_addr()?.ip().is_loopback() {
            continue;
        }
        let permit = Permit(busy.clone());
        if busy.fetch_add(1, Ordering::AcqRel) >= 16 {
            continue;
        }
        let shared = state.clone();
        let queue = queue.clone();
        thread::Builder::new().stack_size(8 << 20).spawn(move || {
            let _permit = permit;
            let _ = serve(socket, shared, queue);
        })?;
    }
    Err("Reader stopped".into())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn browser_wallet_actions_do_not_expand_public_gateway_authority() {
        for &name in WALLET_ONLY {
            assert!(Submission::Wallet.permits(name));
            assert!(!Submission::Transfer.permits(name));
            assert!(!Submission::Gateway.permits(name));
        }
        for &name in ACTIONS {
            assert!(Submission::Gateway.permits(name));
            assert!(Submission::Wallet.permits(name));
            assert_eq!(Submission::Transfer.permits(name), name == "transfer");
        }
        for name in ["participate", "genesis", "issue", "faucet", "admin", ""] {
            assert!(!Submission::Wallet.permits(name));
        }
    }

    #[test]
    fn companion_requires_valid_address_and_bounded_pagination() -> Result<()> {
        let owner = crate::transfer::address_from_bytes(b"portfolio reader")?;
        let bare = format!("/api/portfolio/{owner}");
        assert!(Companion::parse(&bare)?.is_none());
        assert_eq!(
            resolve(&bare),
            Some(("oth_portfolio", json!([owner, "", 25])))
        );
        assert!(Companion::parse("/api/status?connected=true")?.is_none());
        assert!(Companion::parse("/api/portfolio/OTH?limit=100&offset=0").is_err());
        for query in [
            "",
            "offset=0",
            "limit=100",
            "limit=0&offset=0",
            "limit=101&offset=0",
            "limit=100&offset=0&limit=1",
            "limit=100&offset=-1",
            "limit=100&offset=00",
            "limit=100&offset=2147483648",
            "limit=100&offset=0&extra=1",
            "limit=100&offset=0&%6fffset=0",
        ] {
            assert!(Companion::parse(&format!("{bare}?{query}")).is_err());
        }
        Ok(())
    }

    #[test]
    fn companion_projects_one_verified_tip_and_paged_balances() -> Result<()> {
        let owner = crate::transfer::address_from_bytes(b"portfolio reader")?;
        let mut head = Progress {
            genesis: "a".repeat(64),
            tip: "b".repeat(64),
            network: "c".repeat(64),
            state_root: "d".repeat(64),
            height: 3,
            votes: 3,
            transactions: 2,
            leader_order: vec![1, 2, 3, 4],
        };
        let mut state = json!({"network":head.network,"height":head.height,"issued":1000,
            "accounts":{(&owner):{"balance":80,"staked":20,"nonce":4}},
            "nfts":{"n":{"owner":owner}}, "tokens":{},
            "streams":{"s":{"symbol":"OTH","to":owner,"amount":20,"claimed":8}},
            "limitOrders":{"o":{"side":"buy","maker":owner,"oth":21}}
        });
        for i in 0..101 {
            state["tokens"][format!("T{i:03}")] = json!({"supply":1000,"balances":{(&owner):i+1}});
        }
        let status = Companion::parse("/api/status")?
            .unwrap()
            .project(&state, &head)?;
        assert_eq!(status["format"], "OTH-NETWORK-1");
        assert_eq!(status["genesis"], head.genesis);
        assert_eq!(status["readOnly"], true);
        assert_eq!(status["testnet"], true);
        assert_eq!(status["publicLaunch"], false);
        assert_eq!(status["connected"], true);
        assert_eq!(status["validatorSuite"], 4);
        assert_eq!(status["quorum"], 3);
        for (offset, size) in [(0, 100), (100, 1)] {
            let path = format!("/api/portfolio/{owner}?limit=100&offset={offset}");
            let page = Companion::parse(&path)?.unwrap().project(&state, &head)?;
            for field in ["height", "tip", "network"] {
                assert_eq!(page[field], status[field]);
            }
            assert_eq!(page["controller"], owner);
            assert_eq!(page["nfts"], 1);
            assert_eq!(page["nonce"], 4);
            assert_eq!(page["native"]["balanceWithVesting"], 112);
            assert_eq!(page["native"]["orderEscrow"], 21);
            assert_eq!(page["tokens"]["offset"], offset);
            assert_eq!(page["tokens"]["total"], 101);
            assert_eq!(page["tokens"]["items"].as_array().unwrap().len(), size);
            assert_eq!(
                page["tokens"]["items"][0]["symbol"],
                format!("T{offset:03}")
            );
        }
        head.height += 1;
        assert!(Companion::Status.project(&state, &head).is_err());
        Ok(())
    }

    #[test]
    fn contract_reads_accept_canonical_id_and_legacy_digest() {
        let digest = "AF".repeat(32);
        let key = format!("CTR_{digest}");
        for id in [&key, &digest] {
            assert_eq!(
                resolve(&format!("/api/contract/{id}")),
                Some(("oth_getContract", json!([key])))
            );
        }
        for id in [format!("CTR_{key}"), key.to_lowercase(), format!("{key}/")] {
            assert!(!read_route(&format!("/api/contract/{id}")));
        }
    }

    #[test]
    fn records_routes_accept_only_public_collections_and_canonical_cursors() {
        let tip = "a".repeat(64);
        let token = format!("{tip}-governance-25-0");
        let method = "oth_listRecords";
        assert_eq!(
            resolve("/api/records/nfts"),
            Some((method, json!(["nfts", "", 25])))
        );
        assert_eq!(
            resolve(&format!("/api/records/governance/{token}")),
            Some((method, json!(["governance", token, 25])))
        );
        assert!(!read_route(&format!("/api/records/pools/{token}")));
        for path in [
            "",
            "nfts/",
            "accounts",
            "../roles",
            "contracts/1",
            "nfts?limit=2",
            "invoices/%00",
            "tokens//",
            "Nfts",
            "payments",
            "nfts/anything/else",
        ] {
            assert!(!read_route(&format!("/api/records/{path}")));
        }
    }
}
