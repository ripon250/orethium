//! Browser projections over an already verified replica. The history cache
//! receives blocks only after execution, both signature checks and persistence.
//! It never supplies an input to consensus, authorizations or signing.
use super::Sources;
use crate::{Result, execution::Handoff, node::http, validator::Progress};
use data_encoding::{BASE64, HEXLOWER};
use serde_json::{Value, json};
use sha3::{Digest, Sha3_256};
use std::collections::{BTreeSet, VecDeque};
use std::time::{SystemTime, UNIX_EPOCH};

const SLIM_LIMIT: usize = 4096;
const SLIM_BYTES: usize = 8 * 1024 * 1024;
const CHECKPOINT_LIMIT: usize = 131_072;

fn now() -> Result<u64> {
    Ok(SystemTime::now()
        .duration_since(UNIX_EPOCH)?
        .as_millis()
        .try_into()?)
}

// A block's ordinary hash does not commit to the votes. Pin the exact
// certificate observed at validation, independent of vote ordering.
fn certificate<'a>(votes: impl Iterator<Item = (u8, &'a str)>) -> [u8; 32] {
    let mut entries: Vec<_> = votes.collect();
    entries.sort_unstable_by_key(|(seat, _)| *seat);
    let mut hash = Sha3_256::new();
    hash.update(b"OTH/LOCAL/VERIFIED-CERTIFICATE/1\0");
    for (id, sig) in entries {
        hash.update([id]);
        hash.update((sig.len() as u64).to_be_bytes());
        hash.update(sig.as_bytes());
    }
    hash.finalize().into()
}

struct Checkpoint {
    hash: String,
    certificate: [u8; 32],
}
impl Checkpoint {
    fn check(&self, height: u64, mut candidate: Value) -> Result<Value> {
        let object = candidate.as_object_mut().ok_or("Malformed block")?;
        let hash = object.remove("hash").ok_or("Missing hash")?;
        let votes = object.remove("votes").ok_or("Missing votes")?;
        if hash != self.hash
            || candidate["height"] != height
            || crate::verify::digest("BLOCK", &candidate)? != self.hash
        {
            return Err("Archived block does not match the verified chain".into());
        }
        let rows = votes
            .as_array()
            .filter(|v| v.len() <= 7)
            .ok_or("Invalid certificate")?;
        let mut parsed = Vec::with_capacity(rows.len());
        for vote in rows {
            if vote.as_object().is_none_or(|m| m.len() != 2) {
                return Err("Unexpected vote fields".into());
            }
            let id = vote["id"].as_u64().ok_or("Invalid seat")?.try_into()?;
            let sig = vote["signature"].as_str().ok_or("Missing signature")?;
            parsed.push((id, sig));
        }
        if certificate(parsed.into_iter()) != self.certificate {
            return Err("Certificate differs from the verified certificate".into());
        }
        candidate["hash"] = hash;
        candidate["votes"] = votes;
        Ok(candidate)
    }
}

fn atomic(action: &Value) -> bool {
    matches!(
        action["type"].as_str(),
        Some("atomicTransfer" | "atomicPayout")
    )
}

fn slim(tx: &Value) -> Value {
    let mut action = tx["action"].clone();
    if action["type"] == "publish" {
        if let Some(data) = action.as_object_mut() {
            data.remove("data");
        }
    } else if action["type"] == "createToken"
        && let Some(profile) = action.get_mut("profile").and_then(Value::as_object_mut)
    {
        profile.remove("logo");
        profile.remove("banner");
    }
    let mut row = json!({"from":tx["from"],"id":tx["id"],"nonce":tx["nonce"]});
    if atomic(&action) {
        row["paymentStatus"] = json!("staged");
    }
    row["action"] = action;
    row
}

fn mark_settled(blocks: &mut [Value], end: &Value, height: u64) {
    let a = &end["action"];
    let base = end["nonce"]
        .as_u64()
        .and_then(|n| n.checked_sub(a["part"].as_u64()?));
    if base.is_none() {
        return;
    }
    // Match by plan, sender and nonce interval, including plans whose
    // earliest parts have already left this site's display window.
    for block in blocks.iter_mut().rev() {
        let Some(rows) = block["txs"].as_array_mut() else {
            continue;
        };
        for tx in rows {
            let part = &tx["action"];
            if tx["from"] == end["from"]
                && part["type"] == a["type"]
                && part["plan"] == a["plan"]
                && tx["nonce"]
                    .as_u64()
                    .and_then(|n| n.checked_sub(part["part"].as_u64()?))
                    == base
            {
                tx["paymentStatus"] = json!("settled");
                tx["settlementHeight"] = json!(height);
            }
        }
    }
}

pub(crate) struct History {
    started: u64,
    pub(super) reader_port: Option<u16>,
    pub(super) markets: Option<super::web_market_archive::Archive>,
    genesis: Value,
    blocks: Vec<Value>,
    bytes: usize,
    sizes: VecDeque<usize>,
    checkpoints: VecDeque<Checkpoint>,
}

impl History {
    fn new(head: &Progress, state: &Value) -> Result<Self> {
        if head.height != 0 || head.tip != head.genesis {
            return Err("Enable the site before initial sync".into());
        }
        let genesis = json!({"height":0,"hash":head.genesis,"stateRoot":head.state_root,
            "prevHash":"0".repeat(64),"timestamp":0,"txs":[],"votes":[]});
        Ok(Self {
            started: now()?,
            reader_port: None,
            markets: super::web_market_archive::Archive::configured(head)?,
            genesis: state.clone(),
            blocks: vec![genesis],
            bytes: 0,
            sizes: VecDeque::new(),
            checkpoints: VecDeque::new(),
        })
    }
    pub(crate) fn record<'a>(
        &mut self,
        head: &Progress,
        prev: &str,
        timestamp: u64,
        txs: &[Value],
        votes: impl Iterator<Item = (u8, &'a str)> + Clone,
        handoff: Option<&Handoff>,
    ) {
        let cert = certificate(votes.clone());
        let ids: Vec<_> = votes.map(|(id, _)| id).collect();
        let mut row = json!({"height":head.height,"timestamp":timestamp,"hash":head.tip,"prevHash":prev,
          "stateRoot":head.state_root,"votes":ids,"txs":txs.iter().map(slim).collect::<Vec<_>>()});
        if let Some(h) = handoff {
            row["handoff"] = json!(h);
        }
        if let Some(markets) = &mut self.markets {
            markets.record(head, prev, timestamp, txs);
        }
        self.checkpoints.push_back(Checkpoint {
            hash: head.tip.clone(),
            certificate: cert,
        });
        if self.checkpoints.len() > CHECKPOINT_LIMIT {
            self.checkpoints.pop_front();
        }
        // Settlement may add metadata to previously staged rows. Reserve a
        // bounded allowance and subtract the same charge on eviction.
        let charge = crate::verify::encoded_len(&row).unwrap_or(SLIM_BYTES) + txs.len() * 64;
        self.bytes += charge;
        self.sizes.push_back(charge);
        self.blocks.push(row);
        for end in txs {
            let a = &end["action"];
            if atomic(a)
                && a["part"].as_u64().and_then(|part| part.checked_add(1)) == a["parts"].as_u64()
            {
                mark_settled(&mut self.blocks, end, head.height)
            }
        }
        while self.blocks.len() > 2
            && (self.blocks.len() > SLIM_LIMIT + 1 || self.bytes > SLIM_BYTES)
        {
            self.blocks.remove(1);
            self.bytes = self
                .bytes
                .saturating_sub(self.sizes.pop_front().unwrap_or(0));
        }
    }
    fn checkpoint(&self, height: u64) -> Option<&Checkpoint> {
        if height == 0 {
            return None;
        }
        let latest = self.blocks.last()?["height"].as_u64()?;
        let pos = usize::try_from(latest.checked_sub(height)?).ok()?;
        self.checkpoints
            .get(self.checkpoints.len().checked_sub(pos + 1)?)
    }
}

impl Sources {
    pub(super) fn enable_website(&mut self) -> Result<()> {
        self.replica.website = Some(Box::new(History::new(
            &self.replica.progress()?,
            self.replica.state(),
        )?));
        Ok(())
    }
    fn history(&self) -> Result<&History> {
        self.replica
            .website
            .as_deref()
            .ok_or_else(|| "Web history disabled".into())
    }
    pub(super) fn slim_blocks(&self) -> &[Value] {
        self.replica
            .website
            .as_deref()
            .map_or(&[], |h| h.blocks.as_slice())
    }
    pub(super) fn verified_block(&self, height: u64) -> Result<Value> {
        let history = self.history()?;
        if height == 0 {
            return Ok(history.blocks[0].clone());
        }
        let checkpoint = history
            .checkpoint(height)
            .ok_or("Outside verified checkpoint window")?;
        for client in &self.clients {
            if let Ok(raw) = client.get::<Value>(&format!("block/{height}"))
                && let Ok(value) = checkpoint.check(height, raw)
            {
                return Ok(value);
            }
        }
        Err("Full certified block unavailable".into())
    }
}

// Genesis keys remain the permanent trust anchor. Validator identity badges
// show the roster activated by the latest fully executed handoff, if any.
fn active_keys(state: &Value) -> Result<&[Value]> {
    let genesis = state["validatorKeys"]
        .as_array()
        .ok_or("Missing committee")?;
    let Some(history) = state.get("operators") else {
        return Ok(genesis);
    };
    let epoch = history
        .as_array()
        .and_then(|rows| rows.last())
        .ok_or("Missing operator history")?;
    let keys = epoch["roster"]["keys"]
        .as_array()
        .filter(|rows| rows.len() == genesis.len())
        .ok_or("Missing active operator roster")?;
    Ok(keys)
}

fn validators(sources: &Sources, head: &Progress) -> Result<Vec<Value>> {
    let keys = active_keys(sources.replica.state())?;
    let mut seats = Vec::with_capacity(keys.len());
    for (i, key) in keys.iter().enumerate() {
        let public = BASE64.decode(key.as_str().ok_or("Missing validator key")?.as_bytes())?;
        seats.push(
            json!({"id":i+1,"identity":HEXLOWER.encode(&Sha3_256::digest(public)),
            "online":false,"height":0,"leader":false,"links":[],"pid":null,"port":null}),
        );
    }
    // A local port can report availability, never signing authority. Only
    // display a synchronized endpoint if all public commitments match the
    // certified head. Do not count a duplicate seat twice.
    for client in &sources.clients {
        let Ok(node) = client.get::<Value>("status") else {
            continue;
        };
        if node["genesis"] != head.genesis
            || node["network"] != head.network
            || node["height"] != head.height
            || node["tip"] != head.tip
            || node["stateRoot"] != head.state_root
            || node["validatorSuite"] != 4
            || node["active"] != true
        {
            continue;
        }
        let Some(id) = node["nativeSeat"]
            .as_u64()
            .and_then(|v| u8::try_from(v).ok())
            .filter(|&v| v > 0)
        else {
            continue;
        };
        if let Some(row) = seats.get_mut(usize::from(id - 1)) {
            row["online"] = json!(true);
            row["height"] = json!(head.height);
            row["port"] = json!(client.port);
            row["transport"] = json!("TLSv1.3");
            row["group"] = json!("X25519MLKEM768");
            row["cipher"] = json!("TLS_AES_256_GCM_SHA384");
        }
    }
    // Native sessions are ephemeral. These are available routes between
    // synchronized local seats, not a count of open sockets or signed votes.
    let active = |id: &u8| seats[usize::from(*id - 1)]["online"] == true;
    let routes: Vec<_> = head.leader_order.iter().copied().filter(active).collect();
    for seat in &mut seats {
        if seat["online"] == true {
            let id = seat["id"].as_u64().ok_or("Missing seat")?;
            seat["leader"] = json!(routes.first().is_some_and(|&first| u64::from(first) == id));
            seat["links"] = json!(
                routes
                    .iter()
                    .filter(|&&peer| u64::from(peer) != id)
                    .collect::<Vec<_>>()
            );
        }
    }
    Ok(seats)
}

// Index rows by enrolled seat, even when an RPC port is absent or out
// of order in the launch configuration. Only report the reader if it is
// still synchronized to the replica head that passed verification.
fn providers(seats: &[Value], head: &Progress, reader: Option<u16>) -> (Value, Option<usize>) {
    let mut selected = None;
    let mut providers = Vec::with_capacity(seats.len());
    for (index, seat) in seats.iter().enumerate() {
        let ready = seat["online"] == true && seat["height"] == head.height;
        if ready && reader.is_some_and(|port| seat["port"] == port) {
            selected = Some(index);
        }
        providers.push(json!({"id":seat["id"],"index":index,"ready":ready,
            "height":seat["height"],"hash":if ready {&head.tip}else{""}}));
    }
    (Value::Array(providers), selected)
}

fn pilot(sources: &Sources, head: &Progress) -> Result<Value> {
    if head.leader_order.len() != 7 {
        return Ok(json!({"available":false}));
    }
    let seats = validators(sources, head)?;
    let (providers, source) = providers(&seats, head, sources.history()?.reader_port);
    Ok(
        json!({"available":true,"providers":providers,"status":{"profile":"testnet",
        "height":head.height,"tip":head.tip,"genesis":head.genesis,"network":head.network,
        "quorum":crate::quorum_for(seats.len())?,"connected":source.is_some(),"sourceIndex":source}}),
    )
}

fn performance(blocks: &[Value], at: u64) -> Value {
    let (mut n, mut votes, mut transactions, mut credits) = (0usize, 0usize, 0usize, 0usize);
    let start = at.saturating_sub(60_000);
    for block in blocks.iter().rev() {
        if block["height"] == 0 || block["timestamp"].as_u64().unwrap_or(0) < start {
            break;
        }
        n += 1;
        votes += block["votes"].as_array().map_or(0, Vec::len);
        if let Some(txs) = block["txs"].as_array() {
            transactions += txs.len();
            for tx in txs {
                let a = &tx["action"];
                credits += match a["type"].as_str() {
                    Some("transfer" | "sendToken" | "transferFromToken") => 1,
                    Some("multiTransfer") => a["payments"].as_array().map_or(0, Vec::len),
                    _ => 0,
                }
            }
        }
    }
    json!({"endMs":at,"periodSeconds":60,"transactions":transactions,"credits":credits,
      "blocks":n,"votes":votes,"tps":transactions as f64/60.0})
}
fn emission(state: &Value) -> Result<Value> {
    let mut result = http::emission(state)?;
    let boundaries = crate::era_boundaries(
        result["startedAt"]
            .as_u64()
            .ok_or("Missing emission start")?,
    );
    result["eras"]=Value::Array((1..=crate::ERA_COUNT).map(|era|{
        let end=crate::cumulative_budget(era);
        let budget=end-crate::cumulative_budget(era-1);
        let last=u64::from(era)*crate::HALVING_SLOTS;
        json!({"era":era,"startsAt":boundaries[usize::from(era-1)],"endsAt":boundaries[usize::from(era)],
            "reward":budget.div_ceil(crate::HALVING_SLOTS),"budget":budget,"cumulative":end,
            "firstSlot":last-crate::HALVING_SLOTS+1,"lastSlot":last})
    }).collect());
    Ok(result)
}

fn examples() -> Value {
    json!([
        {"name":"Running total","description":"Add a signed adjustment to the public counter.","code":"AGFzbQEAAAABBwFgAn9/AX8DAgEABwgBBHN0ZXAAAAoJAQcAIAAgAWoL","input":5},
        {"name":"High score","description":"Keep the highest score submitted so far.","code":"AGFzbQEAAAABBwFgAn9/AX8DAgEABwgBBHN0ZXAAAAoOAQwAIAEgACABIABKGws=","input":42},
        {"name":"Stock remaining","description":"Add or subtract items with a floor of zero.","code":"AGFzbQEAAAABBwFgAn9/AX8DAgEABwgBBHN0ZXAAAAoUARIAIAAgAWpBACAAIAFqQQBKGws=","input":25}
    ])
}

fn snapshot(sources: &Sources, head: &Progress, full: bool) -> Result<Value> {
    let state = sources.replica.state();
    let history = sources.history()?;
    let count = head.leader_order.len();
    let first = history
        .blocks
        .get(1)
        .and_then(|v| v["height"].as_u64())
        .unwrap_or(1);
    let mut output = if full {
        // The state object is the validated public state, never the local
        // journal, operator configuration or signing vault.
        let mut value = state.clone();
        value["blocks"] = json!(&history.blocks);
        value["firstHeight"] = json!(first);
        value["pruned"] = json!(first > 1);
        value["examples"] = examples();
        value["nodeStarted"] = json!(history.started);
        value
    } else {
        json!({"chainId":crate::CHAIN_ID, "profile":if count==7{"testnet"}else{"devnet"},
          "genesis":head.genesis,"network":head.network,"gateway":true,"validatorCount":count,
          "quorum":crate::quorum_for(count)?,"epoch":state["economy"]["epoch"],"networkBits":state["difficulty"]["bits"].as_u64().unwrap_or(18),
          "height":head.height,"tip":head.tip,"started":history.started,"supply":crate::SUPPLY,"issued":state["issued"],
          "treasury":state["treasury"],"decimals":6,"protection":"AES-256-GCM","stateRoot":head.state_root})
    };
    let schedule = emission(state)?;
    let at = schedule["asOf"].as_u64().ok_or("Missing emission clock")?;
    output["emission"] = schedule;
    output["serverTime"] = json!(at);
    output["recentPerformance"] = performance(&history.blocks, at);
    output["validators"] = Value::Array(validators(sources, head)?);
    if let Some(epochs) = state.get("operators") {
        output["firstHandoff"] = epochs[0]["height"].clone();
    }
    if !full {
        let seats = output["validators"]
            .as_array()
            .ok_or("Missing status rows")?;
        let (_, reader) = providers(seats, head, history.reader_port);
        output["sourceIndex"] = json!(reader);
        output["connected"] = json!(reader.is_some());
        output["disposable"] = json!(false);
        output["payoutCap"] = json!(if count == 7 { 512 } else { 2048 });
    }
    output["validatorSuite"] = json!(4);
    output["vault"] = json!("argon2id");
    output["publicLaunch"] = json!(false);
    output["version"] = json!("0.11.0");
    Ok(output)
}

fn network(head: &Progress, state: &Value) -> Result<Value> {
    let count = head.leader_order.len();
    Ok(
        json!({"format":"OTH-NETWORK-1","chainId":crate::CHAIN_ID,"network":head.network,
    "height":head.height,"tip":head.tip,"genesis":head.genesis,"readOnly":false,
    "name":if count==4{"Orethium local devnet"}else{"Orethium isolated testnet"},"profile":if count==4{"devnet"}else{"testnet"},
    "testnet":true,"publicLaunch":false,"decimals":6,"symbol":"OTH","addressPrefix":"OTH",
    "caseSensitive":true,"quorum":crate::quorum_for(count)?,"validatorCount":count,
    "assetId":format!("orethium:{}:OTH",head.network),"assetDirectory":"/api/assets","explorer":"/explorer",
    "rpc":"/rpc","events":"/api/events","validatorSuite":4,
    "mining":{"protocol":"OTH/MINE/1","bits":state["difficulty"]["bits"].as_u64().unwrap_or(18),
        "encoding":"SHA-256 over 32-byte challenge and big-endian uint32"},
    "methods":["oth_getHead","oth_getOverview","oth_getAccount","oth_getSupply","oth_getStake",
        "oth_getValidators","oth_listTokens","oth_listRecords","oth_getToken","oth_portfolio","oth_getAccounts",
        "oth_listNfts","oth_getContract","oth_recentBlocks","oth_getReceiptSummary","oth_reconcileTransfers",
        "oth_getActivity","oth_getMining","oth_simulateActions","oth_submitActions"]}),
    )
}

fn integer(value: &str) -> Result<u64> {
    let n = value.parse::<u64>()?;
    if n.to_string() != value || n > 9_007_199_254_740_991 {
        return Err("Expected a canonical safe integer".into());
    }
    Ok(n)
}

fn assets(state: &Value, head: &Progress, query: Option<&str>) -> Result<Value> {
    let (mut offset, mut limit, mut symbol) = (0usize, 50usize, None);
    let mut seen = BTreeSet::new();
    if let Some(query) = query {
        for param in query.split('&') {
            let (k, v) = param.split_once('=').ok_or("Invalid parameter")?;
            if !seen.insert(k) {
                return Err("Duplicate parameter".into());
            }
            match k {
                "limit" => limit = integer(v)?.try_into()?,
                "offset" => offset = integer(v)?.try_into()?,
                "symbol"
                    if (2..=12).contains(&v.len())
                        && v.as_bytes()[0].is_ascii_uppercase()
                        && v.bytes()
                            .all(|x| x.is_ascii_uppercase() || x.is_ascii_digit()) =>
                {
                    symbol = Some(v)
                }
                _ => return Err("Unknown asset parameter".into()),
            }
        }
    }
    if !(1..=100).contains(&limit) || offset > i32::MAX as usize {
        return Err("Invalid asset range".into());
    }
    let registry = state["tokens"]
        .as_object()
        .ok_or("Token registry unavailable")?;
    let names = std::iter::once("OTH")
        .chain(registry.keys().map(String::as_str))
        .filter(|&id| symbol.is_none_or(|value| value == id));
    let total = names.clone().count();
    let rows = names
        .skip(offset)
        .take(limit)
        .map(|id| {
            let token = &state["tokens"][id];
            json!({"id":format!("orethium:{}:{id}",head.network),"symbol":id,"decimals":6,
            "native":id=="OTH","name":token["name"].as_str().unwrap_or("Orethium"),
            "issuer":token["owner"],"supply":if id=="OTH"{&state["issued"]}else{&token["supply"]},
            "market":(!state["pools"][id].is_null()).then(||format!("{id}/OTH"))})
        })
        .collect::<Vec<_>>();
    Ok(
        json!({"network":head.network,"height":head.height,"tip":head.tip,"total":total,
      "offset":offset,"limit":limit,"nextOffset":(offset+limit<total).then_some(offset+limit),"items":rows}),
    )
}

pub(super) fn accepts(path: &str) -> bool {
    matches!(
        path,
        "/api/state"
            | "/api/status"
            | "/api/network"
            | "/api/performance"
            | "/api/committee"
            | "/api/providers"
            | "/api/testnet/summary"
            | "/api/rehearsal"
            | "/api/benchmark"
            | "/api/drill"
            | "/api/assets"
    ) || path.starts_with("/api/assets?")
        || path.starts_with("/api/checkpoint/")
}

pub(super) fn read(sources: &mut Sources, path: &str) -> Result<Option<Value>> {
    if !accepts(path) {
        return Ok(None);
    }
    let head = sources.replica.progress()?;
    let history = sources.history()?;
    let state = sources.replica.state();
    let result = match path {
        "/api/state" => snapshot(sources, &head, true)?,
        "/api/status" => snapshot(sources, &head, false)?,
        "/api/committee" => {
            json!({"keys":history.genesis["validatorKeys"],"genesis":history.genesis})
        }
        "/api/network" => network(&head, state)?,
        "/api/providers" => providers(&validators(sources, &head)?, &head, history.reader_port).0,
        "/api/testnet/summary" => pilot(sources, &head)?,
        "/api/performance" => performance(&history.blocks, now()?),
        "/api/rehearsal" => serde_json::from_str(include_str!("../../evidence/continuity.json"))?,
        "/api/benchmark" | "/api/drill" => json!({"running":false,"started":0,"available":false}),
        _ if path.starts_with("/api/checkpoint/") => {
            let height = integer(&path["/api/checkpoint/".len()..])?;
            let hash = if height == 0 {
                &head.genesis
            } else {
                &history.checkpoint(height).ok_or("Unknown checkpoint")?.hash
            };
            json!({"network":head.network,"genesis":head.genesis,"height":height,"hash":hash})
        }
        _ => assets(state, &head, path.split_once('?').map(|(_, v)| v))?,
    };
    Ok(Some(result))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn head() -> Progress {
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

    #[test]
    fn active_identity_uses_the_latest_roster_without_moving_the_genesis_pin() -> Result<()> {
        let mut state = json!({"validatorKeys":["a","b","c","d"]});
        assert_eq!(active_keys(&state)?[0], "a");
        state["operators"] = json!([
            {"height":1,"roster":{"keys":["e","f","g","h"]}},
            {"height":7,"roster":{"keys":["i","j","k","l"]}}
        ]);
        assert_eq!(active_keys(&state)?[0], "i");
        assert_eq!(state["validatorKeys"][0], "a");
        state["operators"][1]["roster"]["keys"] = json!([]);
        assert!(active_keys(&state).is_err());
        Ok(())
    }

    #[test]
    fn pilot_status_follows_verified_reader_and_seat_order() {
        let mut head = head();
        head.height = 11;
        head.leader_order.extend([5, 6, 7]);
        let mut rows = (1..=7)
            .map(|id| json!({"id":id,"online":true,"height":11,"port":7100-id}))
            .collect::<Vec<_>>();
        rows[0]["online"] = json!(false);
        rows[1]["height"] = json!(10);
        let (view, selected) = providers(&rows, &head, Some(7093));
        assert_eq!(selected, Some(6));
        assert_eq!(view[6]["hash"], head.tip);
        assert_eq!(view[1]["ready"], false);
        assert_eq!(view[0]["hash"], "");
        assert!(providers(&rows, &head, Some(7099)).1.is_none());
        assert!(providers(&rows, &head, Some(7098)).1.is_none());
        assert!(providers(&rows, &head, None).1.is_none());
    }

    #[test]
    fn cached_certificate_binds_identity_signature_content_and_height() -> Result<()> {
        let mut block = json!({"height":1,"timestamp":7,"prevHash":"a".repeat(64),"stateRoot":"b".repeat(64),"txs":[]});
        let hash = crate::verify::digest("BLOCK", &block)?;
        block["hash"] = json!(hash);
        block["votes"] = json!([{"id":3,"signature":"third"},{"id":1,"signature":"first"},{"id":2,"signature":"second"}]);
        let checkpoint = Checkpoint {
            hash,
            certificate: certificate([(1, "first"), (2, "second"), (3, "third")].into_iter()),
        };
        assert_eq!(checkpoint.check(1, block.clone())?, block);
        assert!(checkpoint.check(2, block.clone()).is_err());
        for (path, substitute) in [
            ("/votes/1/id", json!(4)),
            ("/votes/2/signature", json!("different")),
            (
                "/votes/1",
                json!({"signature":"first","id":1,"extra":"unspecified"}),
            ),
            ("/txs", json!([{"action":{"type":"transfer"}}])),
            ("/hash", json!("0".repeat(64))),
            ("/prevHash", json!("0".repeat(64))),
        ] {
            let mut changed = block.clone();
            *changed.pointer_mut(path).ok_or("Fixture path")? = substitute;
            assert!(checkpoint.check(1, changed).is_err(), "{path}");
        }
        Ok(())
    }

    #[test]
    fn projection_keeps_genesis_and_checkpoints_after_eviction() -> Result<()> {
        let mut tip = head();
        let mut h = History::new(&tip, &json!({}))?;
        for height in 1..=SLIM_LIMIT as u64 + 2 {
            let prior = tip.tip;
            tip.tip = format!("{height:064x}");
            tip.height = height;
            h.record(&tip, &prior, 123 + height, &[], std::iter::empty(), None);
        }
        assert_eq!(h.blocks.len(), SLIM_LIMIT + 1);
        assert_eq!(h.blocks[0]["hash"], tip.genesis);
        assert_eq!(h.blocks[1]["height"], 3);
        assert_eq!(h.blocks[SLIM_LIMIT]["hash"], tip.tip);
        assert!(h.checkpoint(0).is_none());
        assert!(h.checkpoint(tip.height + 1).is_none());
        assert_eq!(
            h.checkpoint(1).ok_or("Missing earlier checkpoint")?.hash,
            format!("{:064x}", 1)
        );
        assert_eq!(h.bytes, h.sizes.iter().sum::<usize>());
        Ok(())
    }

    #[test]
    fn slim_screen_rows_drop_signatures_and_attachments() {
        let media = slim(
            &json!({"from":"owner","signature":"sig","publicKey":"key","id":"id","nonce":1,
            "action":{"type":"publish","data":"media","title":"kept"}}),
        );
        assert_eq!(
            media,
            json!({"from":"owner","id":"id","nonce":1,"action":{"type":"publish","title":"kept"}})
        );
        let token = slim(&json!({"from":"owner","id":"id","nonce":1,
            "action":{"type":"createToken","profile":{"website":"example","logo":"x","banner":"y"}}}));
        assert_eq!(token["action"]["profile"], json!({"website":"example"}));
    }

    #[test]
    fn settled_atomic_rows_match_sender_plan_and_nonce() {
        let first = json!({"from":"sender","nonce":3,"action":{"type":"atomicTransfer","plan":"example","part":0,"parts":2}});
        let mut last = first.clone();
        last["nonce"] = json!(4);
        last["action"]["part"] = json!(1);
        let mut other = first.clone();
        other["nonce"] = json!(1);
        let mut wrong_sender = first.clone();
        wrong_sender["from"] = json!("other");
        let mut blocks = vec![
            json!({"txs":[slim(&first),slim(&other),slim(&wrong_sender)]}),
            json!({"txs":[slim(&last)]}),
        ];
        mark_settled(&mut blocks, &last, 2);
        assert_eq!(blocks[0]["txs"][0]["settlementHeight"], 2);
        assert_eq!(blocks[1]["txs"][0]["paymentStatus"], "settled");
        assert_eq!(blocks[0]["txs"][1]["paymentStatus"], "staged");
        assert_eq!(blocks[0]["txs"][2]["paymentStatus"], "staged");
    }

    #[test]
    fn asset_pages_are_bounded_and_separate_issued_oth_from_token_supply() -> Result<()> {
        let state = json!({"issued":123,"tokens":{"BLU":{"owner":"issuer","name":"Blue","supply":456}},
            "pools":{"BLU":{}}});
        let first = assets(&state, &head(), Some("limit=1"))?;
        assert_eq!(first["total"], 2);
        assert_eq!(first["items"][0]["supply"], 123);
        assert_eq!(first["nextOffset"], 1);
        let second = assets(&state, &head(), Some("offset=1&limit=1"))?;
        assert_eq!(second["items"][0]["supply"], 456);
        assert_eq!(second["items"][0]["market"], "BLU/OTH");
        assert!(second["nextOffset"].is_null());
        for query in [
            "limit=0",
            "limit=101",
            "symbol=blu",
            "symbol=BLU&symbol=OTH",
            "offset=00",
            "offset=-1",
            "extra=0",
        ] {
            assert!(assets(&state, &head(), Some(query)).is_err());
        }
        Ok(())
    }

    #[test]
    fn all_emission_eras_follow_the_ledger() -> Result<()> {
        let schedule =
            emission(&json!({"issued":crate::PREMINE,"timestamp":0,"economy":{"startedAt":null}}))?;
        let rows = schedule["eras"]
            .as_array()
            .ok_or("Missing emission schedule")?;
        assert_eq!(rows.len(), usize::from(crate::ERA_COUNT));
        assert_eq!(rows[0]["reward"], schedule["nominalReward"]);
        assert_eq!(
            rows.last().ok_or("Missing final era")?["cumulative"],
            crate::SUPPLY - crate::PREMINE
        );
        for pair in rows.windows(2) {
            assert_eq!(pair[0]["endsAt"], pair[1]["startsAt"]);
        }
        Ok(())
    }
}
