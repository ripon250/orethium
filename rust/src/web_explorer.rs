//! Read-only projections for the shared browser. Block bodies are retrieved
//! through the same pinned source as the wallet and matched against replay.
use super::Sources;
use crate::rpc::web_market_archive::Archive;
use crate::{Result, authenticated_signer, valid_address, validator::Progress};
use data_encoding::BASE64;
use serde_json::{Value, json};
use std::collections::{BTreeMap, BTreeSet};
use std::io::Write;
use std::net::TcpStream;
use std::time::Duration;

fn segments(path: &str) -> Option<Vec<&str>> {
    let raw = path.strip_prefix("/api/")?.split('?').next()?;
    if raw.is_empty() || raw.len() > 128 {
        return None;
    }
    let parts: Vec<_> = raw.split('/').collect();
    if parts.iter().any(|part| {
        part.is_empty() || !part.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'.')
    }) {
        return None;
    }
    Some(parts)
}

pub(super) fn accepts(path: &str) -> bool {
    segments(path).is_some_and(|parts| match parts.as_slice() {
        ["tokens" | "publications"] | ["markets", "archive"] => true,
        ["account" | "portfolio", owner] => valid_address(owner),
        ["compact", height] => {
            !path.contains('?') && decimal(height, 0, 999_999_999_999_999).is_ok()
        }
        ["block", key] => decimal(key, 0, 9_007_199_254_740_991).is_ok() || id(key).is_ok(),
        ["credits", height] => decimal(height, 1, 9_007_199_254_740_991).is_ok(),
        [
            "publication" | "transaction" | "changes" | "certificates",
            key,
        ] => id(key).is_ok(),
        ["token" | "orderbook" | "quote" | "route", key]
        | ["token", key, "holders" | "activity"] => symbol(key).is_ok_and(|s| s != "OTH"),
        ["names", name] => name.ends_with(".oth") && (7..=28).contains(&name.len()),
        _ => false,
    })
}

// Match the SDK's OCB1 transport. Only binary material is packed, and only
// a previously seen public key can be replaced by a negative reference.
// No field may be omitted, including either component of a hybrid signature.
const COMPACT_LIMIT: usize = 4 * 1024 * 1024;
fn binary(value: &Value, bound: usize, body: &mut Vec<u8>) -> Result<usize> {
    let text = value.as_str().ok_or("Missing binary field")?;
    if text.is_empty() || text.len() > 2 * bound {
        return Err("Invalid binary field length".into());
    }
    let bytes = BASE64.decode(text.as_bytes())?;
    if bytes.len() > bound
        || BASE64.encode(&bytes) != text
        || body.len() + bytes.len() > COMPACT_LIMIT
    {
        return Err("Invalid compact segment".into());
    }
    body.extend_from_slice(&bytes);
    Ok(bytes.len())
}
fn pack_compact(mut block: Value) -> Result<Vec<u8>> {
    // OCB1 does not support later block formats such as a roster handoff.
    if block.as_object().is_none_or(|b| b.len() != 7)
        || ["hash", "stateRoot", "prevHash"]
            .iter()
            .any(|k| !block[*k].as_str().is_some_and(crate::valid_hash))
        || !block["height"].is_u64()
        || !block["timestamp"].is_u64()
        || crate::verify::encoded_len(&block)? > COMPACT_LIMIT
    {
        return Err("Block cannot be represented by OCB1".into());
    }
    let mut body = vec![];
    let mut keys = BTreeMap::<String, i64>::new();
    let txs = block["txs"]
        .as_array_mut()
        .filter(|v| v.len() <= 4096)
        .ok_or("Invalid transaction list")?;
    for tx in txs {
        if tx.as_object().is_none_or(|obj| obj.len() != 7) {
            return Err("Unsupported compact transaction".into());
        }
        let key = tx["publicKey"].as_str().ok_or("Missing public key")?;
        let n = if let Some(index) = keys.get(key) {
            *index
        } else {
            let n = binary(&tx["publicKey"], 2048, &mut body)?;
            keys.insert(key.to_owned(), -(keys.len() as i64 + 1));
            n as i64
        };
        tx["publicKey"] = json!(n);
        tx["signature"] = json!(binary(&tx["signature"], 65536, &mut body)?);
    }
    let votes = block["votes"]
        .as_array_mut()
        .filter(|v| v.len() <= 7)
        .ok_or("Invalid vote list")?;
    for vote in votes {
        if vote.as_object().is_none_or(|obj| obj.len() != 2) {
            return Err("Unsupported compact vote".into());
        }
        vote["signature"] = json!(binary(&vote["signature"], 65536, &mut body)?);
    }
    let mut frame = b"OCB1\0\0\0\0".to_vec();
    serde_json::to_writer(&mut frame, &block)?;
    if frame.len() + body.len() > COMPACT_LIMIT {
        return Err("Compact block exceeds transport bound".into());
    }
    let n = u32::try_from(frame.len() - 8)?;
    frame[4..8].copy_from_slice(&n.to_be_bytes());
    frame.extend_from_slice(&body);
    Ok(frame)
}
pub(super) fn compact(sources: &Sources, path: &str) -> Result<Option<Vec<u8>>> {
    let h = decimal(
        path.strip_prefix("/api/compact/").ok_or("Missing height")?,
        0,
        999_999_999_999_999,
    )?;
    if h > sources.replica.progress()?.height {
        return Ok(None);
    }
    Ok(Some(pack_compact(sources.verified_block(h)?)?))
}
pub(super) fn send_compact(socket: &mut TcpStream, frame: Option<Vec<u8>>) -> Result<()> {
    let Some(bytes) = frame else {
        return crate::node::http::respond(socket, 404, json!({"error":"Unknown block"}));
    };
    socket.set_write_timeout(Some(Duration::from_secs(6)))?;
    write!(
        socket,
        "HTTP/1.1 200 OK\r\nContent-Type: application/vnd.orethium.block-v1\r\nContent-Length: {}\r\nCache-Control: no-store\r\nConnection: close\r\nX-Content-Type-Options: nosniff\r\nCross-Origin-Resource-Policy: same-origin\r\nContent-Security-Policy: default-src 'none'\r\n\r\n",
        bytes.len()
    )?;
    Ok(socket.write_all(&bytes)?)
}

fn decode(s: &str) -> Result<String> {
    let mut bytes = Vec::with_capacity(s.len());
    let mut input = s.bytes();
    while let Some(b) = input.next() {
        bytes.push(match b {
            b'+' => b' ',
            b'%' => {
                let mut nibble = || {
                    input
                        .next()
                        .and_then(|n| (n as char).to_digit(16))
                        .ok_or("Invalid query escape")
                };
                ((nibble()? << 4) | nibble()?) as u8
            }
            _ => b,
        });
    }
    let text = String::from_utf8(bytes)?;
    if text.chars().any(char::is_control) || text.chars().count() > 80 {
        return Err("Invalid query value".into());
    }
    Ok(text)
}

fn decimal(raw: &str, min: u64, max: u64) -> Result<u64> {
    let n = raw.parse::<u64>()?;
    if !(min..=max).contains(&n) || raw != n.to_string() {
        return Err("Expected a canonical integer within range".into());
    }
    Ok(n)
}

#[derive(Default)]
struct Query(BTreeMap<String, String>);
impl Query {
    fn parse(path: &str) -> Result<Self> {
        let mut query = Self::default();
        if let Some((_, raw)) = path.split_once('?') {
            if raw.len() > 1024 {
                return Err("Query too long".into());
            }
            for pair in raw.split('&') {
                let (name, value) = pair.split_once('=').ok_or("Invalid query pair")?;
                if query.0.insert(decode(name)?, decode(value)?).is_some() {
                    return Err("Duplicate query parameter".into());
                }
            }
        }
        Ok(query)
    }
    fn only(&self, allowed: &[&str]) -> Result<()> {
        if !self.0.keys().all(|name| allowed.contains(&name.as_str())) {
            return Err("Unexpected query parameter".into());
        }
        Ok(())
    }
    fn get(&self, field: &str) -> Option<&str> {
        self.0.get(field).map(String::as_str)
    }
    fn required(&self, field: &str) -> Result<&str> {
        self.get(field)
            .ok_or_else(|| "Missing query parameter".into())
    }
    fn bounds(&self, integration: bool) -> Result<(usize, usize)> {
        let offset = decimal(self.get("offset").unwrap_or("0"), 0, 2_147_483_647)? as usize;
        let limit = decimal(
            self.get("limit")
                .unwrap_or(if integration { "50" } else { "25" }),
            1,
            100,
        )? as usize;
        Ok((offset, limit))
    }
    fn page(&self, rows: Vec<Value>, mut result: Value, integration: bool) -> Result<Value> {
        let (offset, limit) = self.bounds(integration)?;
        let len = rows.len();
        if integration {
            result["nextOffset"] = json!((offset + limit < len).then_some(offset + limit));
        }
        result["offset"] = json!(offset);
        result["limit"] = json!(limit);
        result["total"] = json!(len);
        result["items"] = Value::Array(rows.into_iter().skip(offset).take(limit).collect());
        Ok(result)
    }
    fn market_tip(&self, head: &Progress) -> Result<()> {
        if self.get("tip").is_some_and(|pin| pin != head.tip) {
            return Err("Market tip changed, refresh the first page".into());
        }
        Ok(())
    }
    fn matches(&self, field: &Value) -> bool {
        self.get("q").is_none_or(|q| {
            field
                .as_str()
                .unwrap_or_default()
                .to_lowercase()
                .contains(&q.to_lowercase())
        })
    }
}

fn meta(head: &Progress) -> Value {
    json!({"height":head.height,"tip":head.tip,"network":head.network})
}
fn symbol(raw: &str) -> Result<String> {
    if !(2..=12).contains(&raw.len()) || !raw.bytes().all(|b| b.is_ascii_alphanumeric()) {
        return Err("Invalid asset symbol".into());
    }
    Ok(raw.to_ascii_uppercase())
}
fn rows(v: &Value) -> impl DoubleEndedIterator<Item = &Value> {
    v.as_array().into_iter().flatten()
}
fn entries(v: &Value) -> impl Iterator<Item = (&String, &Value)> {
    v.as_object().into_iter().flatten()
}
fn num(v: &Value) -> u64 {
    v.as_u64().unwrap_or_default()
}
fn id(raw: &str) -> Result<String> {
    let key = raw.to_ascii_uppercase();
    if !crate::views::transaction_id(&key) {
        return Err("Invalid transaction ID".into());
    }
    Ok(key)
}
fn now(state: &Value) -> Result<u64> {
    let ms = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)?
        .as_millis();
    Ok(num(&state["timestamp"]).max(ms.try_into()?))
}
fn receipt(sources: &Sources, raw: &str) -> Result<Value> {
    let key = id(raw)?;
    for slim in sources.slim_blocks().iter().rev() {
        if let Some((index, entry)) = rows(&slim["txs"]).enumerate().find(|(_, t)| t["id"] == key) {
            let h = slim["height"].as_u64().ok_or("Missing block height")?;
            let block = sources.verified_block(h)?;
            let tx = &block["txs"][index];
            if tx["id"] != key || block["hash"] != slim["hash"] {
                return Err("Receipt mismatch".into());
            }
            let signer = authenticated_signer(tx)?;
            let mut record = json!({"tx":tx,"signer":signer,"verified":true,"height":h,"timestamp":block["timestamp"],"blockHash":block["hash"],"votes":rows(&block["votes"]).count()});
            if let Some(status) = entry.get("paymentStatus") {
                record["paymentStatus"] = status.clone();
                if let Some(at) = entry["settlementHeight"].as_u64() {
                    let end = sources.verified_block(at)?;
                    record["settlementHeight"] = json!(at);
                    record["settlementHash"] = end["hash"].clone();
                }
            }
            return Ok(record);
        }
    }
    Err("Transaction outside retained history".into())
}
fn publications(blocks: &[Value], q: &Query, tip: Value) -> Result<Value> {
    q.only(&["address", "kind", "q", "offset", "limit"])?;
    if q.get("address").is_some_and(|a| !valid_address(a))
        || q.get("kind")
            .is_some_and(|k| !matches!(k, "text" | "image" | "video"))
    {
        return Err("Invalid publication query".into());
    }
    let mut posts = Vec::new();
    for b in blocks.iter().rev() {
        for tx in rows(&b["txs"]).rev() {
            let a = &tx["action"];
            if a["type"] == "publish"
                && q.get("address")
                    .is_none_or(|v| tx["from"] == v || a["recipient"] == v)
                && q.get("kind").is_none_or(|v| a["kind"] == v)
                && (q.matches(&a["title"]) || q.matches(&a["caption"]))
            {
                posts.push(json!({"tx":tx,"height":b["height"],"timestamp":b["timestamp"],"blockHash":b["hash"],"votes":rows(&b["votes"]).count()}));
            }
        }
    }
    q.page(posts, tip, false)
}

fn asset(state: &Value, symbol: &str) -> Value {
    let t = &state["tokens"][symbol];
    let native = symbol == "OTH";
    json!({"id":format!("orethium:{}:{symbol}",state["network"].as_str().unwrap_or_default()),"symbol":symbol,"decimals":6,"native":native,
        "name":t["name"].as_str().unwrap_or("Orethium"),"issuer":t["owner"],"supply":if native{&state["issued"]}else{&t["supply"]},
        "market":state["pools"][symbol].is_object().then(||format!("{symbol}/OTH"))})
}
/// A bounded, validated account page for the read-only loopback companion.
/// Reuse the site's asset accounting without enabling any other site route.
pub(in crate::rpc) struct PortfolioPage<'a> {
    address: &'a str,
    query: Query,
}

impl<'a> PortfolioPage<'a> {
    pub(in crate::rpc) fn parse(path: &'a str) -> Result<Self> {
        let address = path
            .strip_prefix("/api/portfolio/")
            .and_then(|rest| rest.split_once('?'))
            .map(|(owner, _)| owner)
            .filter(|owner| valid_address(owner))
            .ok_or("Invalid portfolio address")?;
        let query = Query::parse(path)?;
        query.only(&["limit", "offset"])?;
        query.required("limit")?;
        query.required("offset")?;
        query.bounds(true)?;
        Ok(Self { address, query })
    }

    pub(in crate::rpc) fn read(&self, state: &Value, head: &Progress) -> Result<Value> {
        portfolio(state, head, self.address, &self.query)
    }
}

fn portfolio(state: &Value, head: &Progress, address: &str, q: &Query) -> Result<Value> {
    q.only(&["offset", "limit"])?;
    if !valid_address(address) {
        return Err("Invalid portfolio address".into());
    }
    let mut pending = BTreeMap::<&str, u64>::new();
    let mut escrow = BTreeMap::<&str, u64>::new();
    for (_, stream) in entries(&state["streams"]).filter(|(_, s)| s["to"] == address) {
        let key = stream["symbol"].as_str().ok_or("Missing stream symbol")?;
        *pending.entry(key).or_default() += num(&stream["amount"])
            .checked_sub(num(&stream["claimed"]))
            .ok_or("Invalid stream balance")?;
    }
    for (_, order) in entries(&state["limitOrders"]).filter(|(_, o)| o["maker"] == address) {
        let (key, n) = if order["side"] == "buy" {
            ("OTH", num(&order["oth"]))
        } else {
            (
                order["symbol"].as_str().ok_or("Missing order symbol")?,
                num(&order["token"]),
            )
        };
        *escrow.entry(key).or_default() += n;
    }
    let mut tokens = Vec::new();
    for (symbol, t) in entries(&state["tokens"]) {
        let liquid = num(&t["balances"][address]);
        let vesting = pending.get(symbol.as_str()).copied().unwrap_or(0);
        let reserved = escrow.get(symbol.as_str()).copied().unwrap_or(0);
        let locked = vesting
            + reserved
            + entries(&t["locks"])
                .filter(|(_, l)| l["owner"] == address)
                .map(|(_, l)| num(&l["amount"]))
                .sum::<u64>();
        if liquid > 0 || locked > 0 {
            let mut row = asset(state, symbol);
            row["liquid"] = json!(liquid);
            row["locked"] = json!(locked);
            row["vesting"] = json!(vesting);
            row["balance"] = json!(liquid + locked);
            tokens.push(row);
        }
    }
    let acc = &state["accounts"][address];
    let mut native = asset(state, "OTH");
    let liquid = num(&acc["balance"]);
    let staked = num(&acc["staked"]);
    let vesting = pending.get("OTH").copied().unwrap_or(0);
    native["liquid"] = json!(liquid);
    native["staked"] = json!(staked);
    native["vesting"] = json!(vesting);
    native["orderEscrow"] = json!(escrow.get("OTH").copied().unwrap_or(0));
    native["balance"] = json!(liquid + staked);
    native["balanceWithVesting"] = json!(liquid + staked + vesting);
    let nfts = entries(&state["nfts"])
        .filter(|(_, n)| n["owner"] == address)
        .count();
    Ok(
        json!({"head":head,"network":head.network,"height":head.height,"tip":head.tip,"address":address,"nonce":num(&acc["nonce"]),
        "controller":acc["controller"].as_str().unwrap_or(address),"native":native,
        "tokens":q.page(tokens,json!({}),true)?,"nfts":nfts}),
    )
}

// Same integer rounding as the execution engine. Never use floating point for
// trade amounts, bounds, accumulated volume or reserve changes.
#[derive(Clone, Copy)]
struct Reserve {
    oth: u64,
    token: u64,
    supply: u64,
    fixed: Option<u64>,
    units: u64,
}
#[derive(Clone, Copy)]
struct Trade {
    out: u64,
    oth: u64,
    amount: u64,
    fee: u64,
    rate: u64,
}
fn ratio(a: u64, b: u64, d: u64, up: bool) -> Result<u64> {
    let numerator = u128::from(a) * u128::from(b);
    if d == 0 {
        return Err("Invalid divisor".into());
    }
    Ok(if up {
        numerator.div_ceil(u128::from(d))
    } else {
        numerator / u128::from(d)
    }
    .try_into()?)
}
impl Reserve {
    fn new(pool: &Value, t: &Value, supply: u64) -> Result<Self> {
        let oth = num(&pool["oth"]);
        let token = num(&pool["token"]);
        if oth == 0 || token == 0 {
            return Err("Market not found".into());
        }
        Ok(Self {
            oth,
            token,
            supply,
            units: 1_000_000,
            fixed: Book::fixed_fee(t),
        })
    }
    fn rate(&self) -> u64 {
        self.fixed.unwrap_or_else(|| {
            crate::execution::web_tier_rate(
                u128::from(self.supply) * u128::from(self.oth)
                    / (u128::from(self.token) * u128::from(crate::UNITS_PER_OTH)),
            )
        })
    }
    fn settle(&mut self, buy: bool, input: u64) -> Result<Trade> {
        let rate = self.rate();
        let paid = if buy {
            input - ratio(input, rate, 100_000, false)?
        } else {
            input
        };
        let (x, y) = if buy {
            (self.oth, self.token)
        } else {
            (self.token, self.oth)
        };
        let weighted = u128::from(paid) * 9970;
        let gross: u64 =
            (u128::from(y) * weighted / (u128::from(x) * 10_000 + weighted)).try_into()?;
        let oth = if buy { input } else { gross };
        let fee = ratio(oth, rate, 100_000, false)?;
        let out = if buy { gross } else { gross - fee };
        if out == 0 {
            return Err("Trade output rounds to zero".into());
        }
        if buy {
            self.oth += paid;
            self.token -= gross;
        } else {
            self.oth -= gross;
            self.token += input;
        }
        Ok(Trade {
            out,
            amount: if buy { gross } else { input },
            oth,
            fee,
            rate,
        })
    }
    fn liquidity(&mut self, shares: u64, add: bool) -> Result<(u64, u64)> {
        let a = ratio(self.oth, shares, self.units, add)?;
        let b = ratio(self.token, shares, self.units, add)?;
        if add {
            self.oth += a;
            self.token += b;
            self.units += shares;
        } else if a < self.oth && b < self.token && shares < self.units {
            self.oth -= a;
            self.token -= b;
            self.units -= shares;
        } else {
            return Err("Invalid liquidity history".into());
        }
        Ok((a, b))
    }
}
fn quote(state: &Value, head: &Progress, symbol: &str, q: &Query, route: bool) -> Result<Value> {
    q.only(&[
        "amount",
        "slippageBps",
        "ttlSeconds",
        if route { "outputSymbol" } else { "side" },
    ])?;
    let pool = &state["pools"][symbol];
    let new = |s: &str| {
        Reserve::new(
            &state["pools"][s],
            &state["tokens"][s],
            num(&state["tokens"][s]["supply"]),
        )
    };
    let mut left = new(symbol)?;
    let amount = decimal(q.required("amount")?, 1, 9_007_199_254_740_991)?;
    let slip = decimal(q.required("slippageBps")?, 0, 1000)?;
    let min = |x| ratio(x, 10_000 - slip, 10_000, true);
    let expires = now(state)? + 1000 * decimal(q.get("ttlSeconds").unwrap_or("60"), 5, 300)?;
    let mut result = meta(head);
    result["slippageBps"] = json!(slip);
    result["lpFeeBps"] = pool["feeBps"].clone();
    if route {
        let output = q.required("outputSymbol")?;
        if symbol == output {
            return Err("Choose two different markets".into());
        }
        let mut right = new(output)?;
        let sale = left.settle(false, amount)?;
        let buy = right.settle(true, sale.out)?;
        result["input"] = json!(symbol);
        result["output"] = json!(output);
        result["bridge"] = json!(sale.out);
        result["out"] = json!(buy.out);
        result["sellCreatorFee"] = json!(sale.fee);
        result["buyCreatorFee"] = json!(buy.fee);
        result["action"] = json!({"type":"swapRoute","network":head.network,"symbol":symbol,"outputSymbol":output,"amount":amount,
            "minBridge":min(sale.out)?,"minOut":min(buy.out)?,"sellFeeCap":sale.rate,"buyFeeCap":buy.rate,"expiresAt":expires});
    } else {
        let side = q.required("side")?;
        let buy = match side {
            "buy" => true,
            "sell" => false,
            _ => return Err("Invalid side".into()),
        };
        let trade = left.settle(buy, amount)?;
        result["input"] = json!(if buy { "OTH" } else { symbol });
        result["output"] = json!(if buy { symbol } else { "OTH" });
        result["out"] = json!(trade.out);
        result["creatorFee"] = json!(trade.fee);
        result["feeMilliPct"] = json!(trade.rate);
        result["action"] = json!({"type":"swap","network":head.network,"symbol":symbol,"side":side,"amount":amount,
            "minOut":min(trade.out)?,"expiresAt":expires});
        if left.fixed.is_none() {
            result["action"]["maxCreatorFeeMilliPct"] = json!(trade.rate);
        }
    }
    Ok(result)
}

fn holders(state: &Value, symbol: &str) -> Result<Vec<Value>> {
    let token = &state["tokens"][symbol];
    if !token.is_object() {
        return Err("Token not found".into());
    }
    let supply = num(&token["supply"]);
    let mut list = BTreeMap::<&str, (u64, u64)>::new();
    for (address, n) in entries(&token["balances"]) {
        list.entry(address).or_default().0 = num(n);
    }
    for (_, lock) in entries(&token["locks"]) {
        let address = lock["owner"].as_str().ok_or("Missing owner")?;
        list.entry(address).or_default().1 += num(&lock["amount"]);
    }
    for (_, s) in entries(&state["streams"]).filter(|(_, x)| x["symbol"] == symbol) {
        let address = s["to"].as_str().ok_or("Missing beneficiary")?;
        list.entry(address).or_default().1 += num(&s["amount"])
            .checked_sub(num(&s["claimed"]))
            .ok_or("Invalid vesting history")?;
    }
    for (_, order) in
        entries(&state["limitOrders"]).filter(|(_, x)| x["side"] == "sell" && x["symbol"] == symbol)
    {
        let address = order["maker"].as_str().ok_or("Missing maker")?;
        list.entry(address).or_default().1 += num(&order["token"]);
    }
    let mut items:Vec<Value>=list.into_iter().filter_map(|(address,(liquid,locked))|{
        let balance=liquid+locked;
        let pct=if supply>0{balance as f64/supply as f64*100.0}else{0.0};
        (balance!=0).then(||json!({"address":address,"liquid":liquid,"locked":locked,"balance":balance,"sharePct":pct}))
    }).collect();
    // Stable order retains the mixed-case address as the tie-break.
    items.sort_by_key(|row| std::cmp::Reverse(num(&row["balance"])));
    Ok(items)
}

#[derive(Default)]
struct Book {
    created: u64,
    created_at: u64,
    created_tx: Value,
    height: u64,
    last: u64,
    supply: u64,
    volume: u128,
    transfers: u64,
    swaps: u64,
    traders: BTreeSet<String>,
    pool: Option<Reserve>,
    fixed: Option<u64>,
}
impl Book {
    fn fixed_fee(token: &Value) -> Option<u64> {
        (token["tiered"] != true).then(|| num(&token["creatorFeeBps"]) * 10)
    }
    fn trade(&mut self, who: &str, volume: u64) -> bool {
        self.volume += u128::from(volume);
        self.swaps += 1;
        self.traders.insert(who.to_owned())
    }
    fn summary(&self, state: &Value, symbol: &str, rank: Option<usize>) -> Result<Value> {
        let t = &state["tokens"][symbol];
        let p = &state["pools"][symbol];
        let people = holders(state, symbol)?;
        let locked: u64 = people.iter().map(|v| num(&v["locked"])).sum();
        let reserves = num(&p["token"]);
        let liquidity = num(&p["oth"]);
        if self.supply != num(&t["supply"])
            || self.fixed != Self::fixed_fee(t)
            || self.created == 0
            || self.pool.map_or((0, 0), |r| (r.oth, r.token)) != (liquidity, reserves)
        {
            return Err("Market projection differs from the verified ledger".into());
        }
        let volume = if self.volume > 9_007_199_254_740_991 {
            json!(self.volume.to_string())
        } else {
            json!(self.volume as u64)
        };
        Ok(
            json!({"symbol":symbol,"name":t["name"],"owner":t["owner"],"supply":self.supply,
            "initialSupply":t["initialSupply"].as_u64().unwrap_or(self.supply),"burned":num(&t["burned"]),
            "locked":locked,"holders":people.len(),"transfers":self.transfers,"swaps":self.swaps,
            "traders":self.traders.len(),"volumeOth":volume,"liquidityOth":liquidity,"tokenReserve":reserves,
            "priceOth":if reserves==0{None}else{Some(liquidity as f64/reserves as f64)},"creatorFees":num(&t["creatorFees"]),
            "createdAt":self.created_at,"createdHeight":self.height,"createdTx":self.created_tx,
            "lastActivity":self.last,"popularityRank":rank}),
        )
    }
}
// A single deterministic projection drives both ordinary requests and
// the disk-backed archive. Only pending order, lock, and vesting state is
// retained alongside the per-market aggregates and unique trader sets.
#[derive(Default)]
pub(in crate::rpc) struct MarketIndex {
    books: BTreeMap<String, Book>,
    trader_pairs: usize,
    streams: BTreeMap<String, (Value, u64)>,
    orders: BTreeMap<String, (Value, Value)>,
    locks: BTreeMap<String, u64>,
}
impl MarketIndex {
    // The optional archive can enforce its own budgets without walking every
    // order, trader and market after each block. Ledger rules remain separate.
    pub(in crate::rpc) fn counts(&self) -> (usize, usize) {
        (
            self.trader_pairs,
            self.streams.len() + self.orders.len() + self.locks.len(),
        )
    }

    pub(in crate::rpc) fn record(
        &mut self,
        height: u64,
        ts: u64,
        txs: &[Value],
        mut emit: impl FnMut(&str, Value) -> Result<()>,
    ) -> Result<()> {
        for tx in txs {
            let original = &tx["action"];
            let tx_id = tx["id"].as_str().ok_or("Missing market transaction ID")?;
            let sender = tx["from"].as_str().ok_or("Missing sender")?;
            let kind = original["type"].as_str().ok_or("Missing action")?;
            let key = original["id"].as_str().unwrap_or_default();
            let mut action = original;
            let mut maker = &Value::Null;
            let closed;
            let mut earned = None;
            match kind {
                "placeOrder" => {
                    self.orders
                        .insert(tx_id.to_owned(), (original.clone(), tx["from"].clone()));
                }
                "fillOrder" | "cancelOrder" => {
                    closed = self.orders.remove(key).ok_or("Missing order history")?;
                    (action, maker) = (&closed.0, &closed.1);
                }
                "fundStream" if original["symbol"] != "OTH" => {
                    self.streams.insert(tx_id.to_owned(), (original.clone(), 0));
                }
                "claimStream" => {
                    let Some((stream, claimed)) = self.streams.get_mut(key) else {
                        continue;
                    };
                    action = stream;
                    let start = num(&action["startsAt"]);
                    let end = num(&action["endsAt"]);
                    let total = num(&action["amount"]);
                    let vested = if ts >= end {
                        total
                    } else {
                        ratio(
                            total,
                            ts.saturating_sub(start),
                            end.checked_sub(start).ok_or("Invalid vesting period")?,
                            false,
                        )?
                    };
                    earned = Some(
                        vested
                            .checked_sub(*claimed)
                            .ok_or("Invalid stream projection")?,
                    );
                    *claimed = vested;
                }
                _ => {}
            }
            let routed = kind == "swapRoute";
            let mut amount = num(&action["amount"]);
            let legs =
                std::iter::once(&action["symbol"]).chain(routed.then_some(&action["outputSymbol"]));
            for (i, market) in legs.enumerate() {
                let Some(symbol) = market.as_str() else {
                    continue;
                };
                if kind == "createToken" {
                    let sequence = self.books.len() as u64 + 1;
                    if self.books.contains_key(symbol) {
                        return Err("Duplicate market".into());
                    }
                    self.books.insert(
                        symbol.to_owned(),
                        Book {
                            created: sequence,
                            created_at: ts,
                            created_tx: tx["id"].clone(),
                            height,
                            fixed: Book::fixed_fee(action),
                            supply: num(&action["supply"]),
                            ..Book::default()
                        },
                    );
                }
                let Some(book) = self.books.get_mut(symbol) else {
                    continue;
                };
                let event_type = if routed { "swap" } else { kind };
                let side = if routed {
                    if i == 0 { json!("sell") } else { json!("buy") }
                } else {
                    action["side"].clone()
                };
                let mut event = json!({"id":tx_id,"height":height,"timestamp":ts,"type":event_type,
                    "from":if kind=="transferFromToken"{&action["owner"]}else{&tx["from"]},"signer":sender,
                    "to":action.get("to").unwrap_or(&action["spender"]),"side":side,"amount":action["amount"],
                    "oth":null,"creatorFee":null,"priceOth":null});
                match event_type {
                    "createToken" => {
                        event["amount"] = action["supply"].clone();
                        event["to"] = json!(sender);
                    }
                    "createPool" => {
                        let mut reserve = Reserve::new(action, &Value::Null, book.supply)?;
                        reserve.fixed = book.fixed;
                        book.pool = Some(reserve);
                        event["oth"] = action["oth"].clone();
                        event["amount"] = action["token"].clone();
                    }
                    "placeOrder" => {
                        event["amount"] = action["token"].clone();
                        event["oth"] = action["oth"].clone();
                    }
                    "cancelOrder" => {
                        event["to"] = maker.clone();
                        if side == "sell" {
                            event["amount"] = action["token"].clone();
                        } else {
                            event["oth"] = action["oth"].clone();
                        }
                    }
                    "fillOrder" => {
                        let maker = maker.as_str().ok_or("Unknown maker")?;
                        event["from"] = json!(if side == "sell" { maker } else { sender });
                        event["to"] = json!(if side == "sell" { sender } else { maker });
                        event["amount"] = action["token"].clone();
                        event["oth"] = action["oth"].clone();
                        let oth = num(&action["oth"]);
                        let rate = book.pool.ok_or("Missing market")?.rate();
                        event["creatorFee"] = json!(ratio(oth, rate, 100_000, false)?);
                        self.trader_pairs += usize::from(book.trade(sender, oth));
                        self.trader_pairs += usize::from(book.traders.insert(maker.to_owned()));
                    }
                    "addLiquidity" | "removeLiquidity" => {
                        let (oth, token) = book
                            .pool
                            .as_mut()
                            .ok_or("Missing liquidity")?
                            .liquidity(num(&action["shares"]), kind == "addLiquidity")?;
                        event["oth"] = json!(oth);
                        event["amount"] = json!(token);
                    }
                    "swap" => {
                        let trade = book
                            .pool
                            .as_mut()
                            .ok_or("Missing pool")?
                            .settle(side == "buy", amount)?;
                        self.trader_pairs += usize::from(book.trade(sender, trade.oth));
                        event["amount"] = json!(trade.amount);
                        event["oth"] = json!(trade.oth);
                        event["creatorFee"] = json!(trade.fee);
                        if routed {
                            amount = trade.out;
                            event["route"] =
                                json!([action["symbol"], "OTH", action["outputSymbol"]]);
                        }
                    }
                    "sendToken" | "transferFromToken" => book.transfers += 1,
                    "burnToken" => {
                        book.supply = book
                            .supply
                            .checked_sub(amount)
                            .ok_or("Invalid supply history")?;
                        if let Some(pool) = &mut book.pool {
                            pool.supply = book.supply;
                        }
                    }
                    "lockToken" => {
                        self.locks.insert(tx_id.to_owned(), amount);
                    }
                    "unlockToken" => {
                        event["amount"] =
                            json!(self.locks.remove(key).ok_or("Missing token lock")?);
                    }
                    "claimStream" => {
                        event["amount"] = json!(earned);
                    }
                    "approveToken" | "revokeToken" | "fundStream" => {}
                    _ => continue,
                }
                book.last = ts;
                if let Some(pool) = book.pool {
                    event["priceOth"] = json!(pool.oth as f64 / pool.token as f64);
                }
                emit(symbol, event)?;
            }
            if kind == "claimStream" && ts >= num(&action["endsAt"]) {
                self.streams.remove(key);
            }
        }
        Ok(())
    }

    fn ranked(&self) -> Rankings<'_> {
        let mut list: Vec<_> = self.books.iter().collect();
        list.sort_by_key(|(_, m)| {
            std::cmp::Reverse((m.traders.len(), m.volume, m.transfers, m.created))
        });
        let mut rank = 0;
        list.into_iter()
            .map(|(name, book)| {
                let position = (book.transfers != 0 || book.swaps != 0).then(|| {
                    rank += 1;
                    rank
                });
                (name.as_str(), book, position)
            })
            .collect()
    }
}

type Rankings<'a> = Vec<(&'a str, &'a Book, Option<usize>)>;

#[derive(Default)]
struct Rebuilt {
    index: MarketIndex,
    events: Vec<Value>,
}
impl Rebuilt {
    fn books<'a>(
        &'a mut self,
        state: &Value,
        blocks: &[Value],
        head: &Progress,
        archive: Option<&'a Archive>,
        only: Option<&str>,
    ) -> Result<Rankings<'a>> {
        if let Some(archive) = archive {
            return Ok(archive.projection(head)?.ranked());
        }
        if state["tokens"]
            .as_object()
            .is_some_and(|registry| registry.is_empty())
        {
            return Ok(vec![]);
        }
        if blocks.len() as u64 != head.height + 1 || num(&state["height"]) != head.height {
            return Err("Market history requires a full archive".into());
        }
        for b in blocks {
            self.index.record(
                num(&b["height"]),
                num(&b["timestamp"]),
                b["txs"].as_array().ok_or("Missing history rows")?,
                |symbol, event| {
                    if only == Some(symbol) {
                        self.events.push(event);
                    }
                    Ok(())
                },
            )?;
        }
        Ok(self.index.ranked())
    }
}

// Each leg represents an explicit, committed delivery. Respect ledger
// settlement height even if a plan spans several submitted blocks.
fn credits(blocks: &[Value], head: &Progress, height: u64, q: &Query) -> Result<Value> {
    q.only(&["address", "offset", "limit"])?;
    if q.get("address").is_some_and(|a| !valid_address(a)) {
        return Err("Invalid credit recipient".into());
    }
    let block = blocks
        .iter()
        .find(|b| b["height"] == height)
        .ok_or("Credit history unavailable")?;
    // An atomic payment can deliver up to 65,536 credits. Count all legs
    // but only construct JSON records for the page we will actually return.
    let (offset, limit) = q.bounds(true)?;
    let mut items = Vec::with_capacity(limit);
    let mut total = 0usize;
    let mut plans = BTreeMap::<(&str, &str, u64), Vec<&Value>>::new();
    for b in blocks.iter().take_while(|b| num(&b["height"]) <= height) {
        for tx in rows(&b["txs"]) {
            let a = &tx["action"];
            let mut kind = a["type"].as_str().ok_or("Missing transfer type")?;
            let atomic = matches!(kind, "atomicTransfer" | "atomicPayout");
            let plan = if atomic {
                if tx["settlementHeight"] != height || tx["paymentStatus"] != "settled" {
                    continue;
                }
                let key = (
                    tx["from"].as_str().ok_or("Missing sender")?,
                    a["plan"].as_str().ok_or("Missing plan")?,
                    num(&tx["nonce"])
                        .checked_sub(num(&a["part"]))
                        .ok_or("Invalid part")?,
                );
                let pending = plans.entry(key).or_default();
                if num(&a["part"]) != pending.len() as u64 {
                    return Err("Missing earlier settlement history".into());
                }
                pending.push(tx);
                if num(&a["part"]) + 1 != num(&a["parts"]) {
                    continue;
                }
                kind = if kind == "atomicTransfer" {
                    "transfer"
                } else {
                    "multiTransfer"
                };
                Some(plans.remove(&key).ok_or("Missing settlement plan")?)
            } else if b["height"] != height {
                continue;
            } else {
                None
            };
            for &tx in plan.as_deref().unwrap_or_else(|| std::slice::from_ref(&tx)) {
                let a = &tx["action"];
                let symbol = match kind {
                    "sendToken" | "transferFromToken" => {
                        a["symbol"].as_str().ok_or("Missing asset")?
                    }
                    "transfer" | "multiTransfer" | "requestPay" | "sendName" | "relay" => "OTH",
                    _ => continue,
                };
                let memo = if kind == "requestPay" {
                    &a["reference"]
                } else {
                    &a["memo"]
                };
                let from = if kind == "transferFromToken" {
                    &a["owner"]
                } else {
                    &tx["from"]
                };
                let legs = if kind == "multiTransfer" {
                    a["payments"]
                        .as_array()
                        .ok_or("Missing payments")?
                        .as_slice()
                } else {
                    std::slice::from_ref(a)
                };
                for (i, payment) in legs.iter().enumerate() {
                    if q.get("address").is_some_and(|addr| payment["to"] != addr) {
                        continue;
                    }
                    total += 1;
                    if total <= offset || items.len() >= limit {
                        continue;
                    }
                    let tx_id = tx["id"].as_str().ok_or("Missing ID")?;
                    items.push(json!({"eventId":format!("{}:{tx_id}:{i}",head.network),"txId":tx_id,"index":i,"height":height,"blockHash":block["hash"],
                        "from":from,"operator":tx["from"],"to":payment["to"],"amount":payment["amount"],"symbol":symbol,
                        "assetId":format!("orethium:{}:{symbol}",head.network),"kind":kind,"memo":memo.as_str().unwrap_or("")}));
                }
            }
        }
    }
    if !plans.is_empty() {
        return Err("Missing settlement end".into());
    }
    let mut result = meta(head);
    result["blockHeight"] = json!(height);
    result["blockHash"] = block["hash"].clone();
    result["previous"] = block["prevHash"].clone();
    result["confirmations"] = json!(head.height - height + 1);
    result["votes"] = json!(rows(&block["votes"]).count());
    result["items"] = Value::Array(items);
    result["nextOffset"] = json!((offset + limit < total).then_some(offset + limit));
    result["total"] = json!(total);
    result["offset"] = json!(offset);
    result["limit"] = json!(limit);
    Ok(result)
}

pub(super) fn read(sources: &mut Sources, path: &str) -> Result<Option<Value>> {
    if !accepts(path) {
        return Ok(None);
    }
    let parts = segments(path).ok_or("Invalid URL")?;
    let q = Query::parse(path)?;
    let head = sources.replica.progress()?;
    let state = sources.replica.state();
    let blocks = sources.slim_blocks();
    let cursor = json!({"height":head.height,"tip":head.tip});
    let archive = sources
        .replica
        .website
        .as_ref()
        .and_then(|h| h.markets.as_ref());
    let data = match parts.as_slice() {
        ["markets", "archive"] => {
            q.only(&[])?;
            archive.map_or_else(||json!({"enabled":false,"ready":false,"height":head.height,"tip":head.tip,"genesis":head.genesis,"network":head.network}), |a|a.status(&head))
        }
        ["block", key] => {
            q.only(&[])?;
            let height = if key.len() == 64 {
                let hash = key.to_ascii_lowercase();
                let Some(row) = blocks.iter().find(|b| b["hash"] == hash) else {
                    return Ok(None);
                };
                row["height"].as_u64().ok_or("Invalid block")?
            } else {
                decimal(key, 0, 9_007_199_254_740_991)?
            };
            if height > head.height {
                return Ok(None);
            }
            sources.verified_block(height)?
        }
        ["account", address] => {
            q.only(&[])?;
            let mut account = sources.replica.account(address)?;
            account["account"] = account.clone();
            account["head"] = json!(head);
            account
        }
        ["portfolio", owner] => {
            let mut data = portfolio(state, &head, owner, &q)?;
            if q.0.is_empty() {
                // Preserve the cursor-based native reader's liquid-only view
                // alongside the wallet's paginated vesting-aware items.
                let mut native = crate::views::state_query(
                    &sources.replica,
                    "oth_portfolio",
                    &[json!(owner), json!(""), json!(25)],
                )?;
                data["account"] = native["account"].take();
                for field in ["rows", "next"] {
                    data["tokens"][field] = native["tokens"][field].take();
                }
            }
            data
        }
        ["credits", height] => credits(blocks, &head, decimal(height, 1, head.height)?, &q)?,
        ["transaction", key] => {
            q.only(&[])?;
            receipt(sources, key)?
        }
        ["publication", key] => {
            q.only(&[])?;
            let record = receipt(sources, key)?;
            if record["tx"]["action"]["type"] != "publish" {
                return Ok(None);
            }
            json!({"publication":record})
        }
        ["publications"] => publications(blocks, &q, cursor)?,
        ["names", name] => {
            q.only(&[])?;
            let row = &state["names"][*name];
            if num(&row["until"]) <= now(state)? {
                return Ok(None);
            }
            let mut data = meta(&head);
            data["name"] = json!(name);
            for key in ["owner", "revision", "until"] {
                data[key] = row[key].clone();
            }
            data
        }
        ["certificates", digest] => {
            q.only(&["limit", "offset"])?;
            if !crate::valid_hash(digest) {
                return Err("Invalid certificate hash".into());
            }
            let items = entries(&state["certificates"])
                .filter(|(_, row)| row["digest"] == *digest)
                .map(|(key, row)| {
                    let mut copy = row.clone();
                    copy["id"] = json!(key);
                    copy
                })
                .collect();
            q.page(items, meta(&head), true)?
        }
        ["changes", key] => {
            q.only(&[])?;
            let mut change = state["changes"][*key].clone();
            if !change.is_object() {
                return Ok(None);
            }
            change["id"] = json!(key);
            for (field, value) in entries(&meta(&head)) {
                change[field] = value.clone();
            }
            change
        }
        ["orderbook", s] => {
            q.only(&["limit", "offset"])?;
            let pool = &state["pools"][*s];
            if !pool.is_object() {
                return Ok(None);
            }
            let time = now(state)?;
            let items = entries(&state["limitOrders"])
                .filter(|(_, o)| o["symbol"] == *s)
                .map(|(key, row)| {
                    let mut copy = row.clone();
                    copy["id"] = json!(key);
                    copy["expired"] = json!(num(&row["expiresAt"]) <= time);
                    copy
                })
                .collect();
            let mut data = meta(&head);
            data["symbol"] = json!(s);
            data["oth"] = pool["oth"].clone();
            data["token"] = pool["token"].clone();
            data["positionUnits"] = json!(pool["positions"]["total"].as_u64().unwrap_or(1_000_000));
            q.page(items, data, true)?
        }
        ["quote", s] => quote(state, &head, s, &q, false)?,
        ["route", s] => quote(state, &head, s, &q, true)?,
        ["tokens"] => {
            q.only(&["sort", "q", "offset", "limit", "tip"])?;
            q.market_tip(&head)?;
            let (offset, limit) = q.bounds(false)?;
            let mut local = Rebuilt::default();
            let mut items = local.books(state, blocks, &head, archive, None)?;
            match q.get("sort").unwrap_or("new") {
                "popular" => items.retain(|(_, _, rank)| rank.is_some()),
                "new" => items.sort_by_key(|(_, m, _)| std::cmp::Reverse(m.created)),
                _ => return Err("Invalid token order".into()),
            }
            items.retain(|(s, _, _)| {
                q.matches(&state["tokens"][*s]["name"]) || q.matches(&state["tokens"][*s]["symbol"])
            });
            let total = items.len();
            // Holder aggregation is substantially more expensive than ranking.
            // Do the work only for the requested page of markets.
            let rows = items
                .into_iter()
                .skip(offset)
                .take(limit)
                .map(|(s, m, rank)| m.summary(state, s, rank))
                .collect::<Result<Vec<_>>>()?;
            let mut page = json!({"height":head.height,"tip":head.tip,"offset":offset,"limit":limit,
                "total":total,"items":rows,"head":head});
            if q.0.is_empty() {
                page["tokens"] = crate::views::state_query(
                    &sources.replica,
                    "oth_listTokens",
                    &[json!(""), json!(25)],
                )?["tokens"]
                    .take();
            }
            page
        }
        ["token", s, "holders"] => {
            q.only(&["offset", "limit"])?;
            q.page(holders(state, &symbol(s)?)?, cursor, false)?
        }
        ["token", s] | ["token", s, "activity"] => {
            let detail = parts.len() == 2;
            if detail {
                q.only(&[])?;
            } else {
                q.only(&["offset", "limit", "tip"])?;
                q.market_tip(&head)?;
            }
            let key = symbol(s)?;
            if state["tokens"][&key].is_null() {
                return Ok(None);
            }
            let mut local = Rebuilt::default();
            let Some((_, market, rank)) = local
                .books(
                    state,
                    blocks,
                    &head,
                    archive,
                    (!detail).then_some(key.as_str()),
                )?
                .into_iter()
                .find(|(sym, _, _)| *sym == key)
            else {
                return Ok(None);
            };
            let mut summary = market.summary(state, &key, rank)?;
            if detail {
                summary["creatorFeeBps"] = state["tokens"][&key]["creatorFeeBps"].clone();
                summary["feeVault"] = state["tokens"][&key]["feeVault"].clone();
                json!({"height":head.height,"tip":head.tip,"token":summary,"head":head})
            } else if let Some(archive) = archive {
                let (offset, limit) = q.bounds(false)?;
                let (total, items) = archive.page(&head, &key, offset, limit)?;
                json!({"height":head.height,"tip":head.tip,"offset":offset,"limit":limit,"total":total,"items":items})
            } else {
                local.events.reverse();
                q.page(local.events, cursor, false)?
            }
        }
        _ => return Ok(None),
    };
    Ok(Some(data))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn head(height: u64) -> Progress {
        Progress {
            genesis: "a".repeat(64),
            tip: "b".repeat(64),
            network: "c".repeat(64),
            state_root: "d".repeat(64),
            height,
            votes: 4,
            transactions: 1,
            leader_order: vec![1, 2, 3, 4],
        }
    }

    #[test]
    fn paths_and_browser_queries_are_bounded() -> Result<()> {
        for path in [
            "/api/block/0",
            "/api/tokens?sort=new",
            "/api/markets/archive",
            "/api/token/orb/activity",
            "/api/compact/2",
        ] {
            assert!(accepts(path));
        }
        for path in [
            "/api/portfolio/OTH",
            "/api/token/oth",
            "/api/block/-1",
            "/api/compact/00",
            "/api/compact/2.1",
            "/api/credits/00",
            "/api/tokens/extra",
        ] {
            assert!(!accepts(path));
        }
        let current = head(17);
        assert!(
            Query::parse(&format!("?tip={}", current.tip))?
                .market_tip(&current)
                .is_ok()
        );
        assert!(Query::parse("?tip=stale")?.market_tip(&current).is_err());
        assert!(Query::parse("/api/tokens?q=one&%71=two").is_err());
        assert!(Query::parse("/api/tokens?q=%e1").is_err());
        assert_eq!(
            Query::parse("/api/tokens?q=Blue+Moon%21")?.get("q"),
            Some("Blue Moon!")
        );
        let q = Query::parse("/api/tokens?limit=101")?;
        assert!(q.page(vec![], json!({}), false).is_err());
        Ok(())
    }
    #[test]
    fn ocb1_preserves_all_signatures_and_only_references_repeated_keys() -> Result<()> {
        let pubkey = vec![0x04u8; 2001];
        let signature = vec![0xf1u8; 38974];
        let vote = vec![0x42u8; 38974];
        let tx = json!({"action":{"type":"transfer"},"chainId":"test","id":"A".repeat(64),"nonce":1,
           "from":"sender","publicKey":BASE64.encode(&pubkey),"signature":BASE64.encode(&signature)});
        let mut block = json!({"height":1,"timestamp":1,"stateRoot":"a".repeat(64),"prevHash":"b".repeat(64),"hash":"c".repeat(64),
            "txs":[tx,tx],"votes":[{"id":1,"signature":BASE64.encode(&vote)}]});
        let frame = pack_compact(block.clone())?;
        assert_eq!(&frame[..4], b"OCB1");
        let cursor = 8 + u32::from_be_bytes(frame[4..8].try_into()?) as usize;
        let metadata: Value = serde_json::from_slice(&frame[8..cursor])?;
        assert_eq!(metadata["txs"][0]["publicKey"], pubkey.len());
        assert_eq!(metadata["txs"][1]["publicKey"], -1);
        assert_eq!(metadata["txs"][0]["signature"], signature.len());
        assert_eq!(
            &frame[cursor..],
            [&pubkey[..], &signature[..], &signature[..], &vote[..]].concat()
        );
        block["handoff"] = json!({"keys":[]});
        assert!(pack_compact(block.clone()).is_err());
        block.as_object_mut().unwrap().remove("handoff");
        block["txs"][0]["signature"] = json!("invalid base64");
        assert!(pack_compact(block).is_err());
        Ok(())
    }
    #[test]
    fn portfolio_separates_liquid_balances_vesting_escrow_and_stake() -> Result<()> {
        let address = crate::transfer::address_from_bytes(b"explorer account")?;
        let state = json!({"network":"dev","issued":1000,
            "accounts":{(&address):{"balance":80,"staked":20,"nonce":12}},
            "tokens":{"ORB":{"supply":100,"name":"Orbit","balances":{(&address):31},"locks":{"a":{"owner":address,"amount":12}}}},
            "streams":{"b":{"to":address,"symbol":"ORB","amount":23,"claimed":6},"c":{"to":address,"symbol":"OTH","amount":13,"claimed":3}},
            "limitOrders":{"d":{"maker":address,"side":"sell","symbol":"ORB","token":10},"e":{"maker":address,"side":"buy","symbol":"ORB","oth":20}}
        });
        let data = portfolio(&state, &head(1), &address, &Query::default())?;
        assert_eq!(data["native"]["balance"], 100);
        assert_eq!(data["native"]["balanceWithVesting"], 110);
        assert_eq!(data["native"]["orderEscrow"], 20);
        assert_eq!(data["tokens"]["items"][0]["liquid"], 31);
        assert_eq!(data["tokens"]["items"][0]["locked"], 39);
        assert_eq!(data["tokens"]["items"][0]["balance"], 70);
        let holders = holders(&state, "ORB")?;
        assert_eq!(holders.len(), 1);
        assert_eq!(holders[0]["balance"], 70);
        Ok(())
    }
    #[test]
    fn atomic_credits_appear_only_at_settlement_and_require_every_part() -> Result<()> {
        let head = head(2);
        let blocks = vec![
            json!({"height":1,"hash":"a","txs":[{"id":"a","from":"sender","nonce":2,"paymentStatus":"settled","settlementHeight":2,
                "action":{"type":"atomicTransfer","plan":"test","part":0,"parts":2,"to":"a","amount":100}}]}),
            json!({"height":2,"hash":"b","prevHash":"a","votes":[1,2,3],"txs":[{"id":"b","from":"sender","nonce":3,"paymentStatus":"settled","settlementHeight":2,
                "action":{"type":"atomicTransfer","plan":"test","part":1,"parts":2,"to":"b","amount":200}},
                {"id":"c","from":"sender","nonce":4,"action":{"type":"transferFromToken","owner":"owner","to":"c","amount":12,"symbol":"ORB"}}]}),
        ];
        assert_eq!(credits(&blocks, &head, 1, &Query::default())?["total"], 0);
        let first = credits(&blocks, &head, 2, &Query::parse("?limit=1")?)?;
        assert_eq!(first["nextOffset"], 1);
        assert_eq!(first["total"], 3);
        assert_eq!(first["items"][0]["amount"], 100);
        let rest = credits(&blocks, &head, 2, &Query::parse("?offset=1")?)?;
        assert_eq!(rest["items"][0]["amount"], 200);
        assert_eq!(rest["items"][1]["symbol"], "ORB");
        assert_eq!(rest["items"][1]["from"], "owner");
        assert_eq!(rest["items"][1]["operator"], "sender");
        assert!(credits(&blocks[1..], &head, 2, &Query::default()).is_err());
        Ok(())
    }
    #[test]
    fn quotes_and_market_replay_agree_on_integer_fee_and_reserve_accounting() -> Result<()> {
        let mut state = json!({"height":1,"tokens":{"ORB":{"supply":10000000000u64,"creatorFeeBps":75}},
            "pools":{"ORB":{"oth":500000000,"token":2500000000u64,"feeBps":30}}});
        let q = Query::parse("?side=buy&amount=1000000&slippageBps=25")?;
        let result = quote(&state, &head(1), "ORB", &q, false)?;
        assert_eq!(result["creatorFee"], 7500);
        let out = 9970u64 * 992500;
        let expected =
            (u128::from(out) * 2500000000 / (500000000 * 10000u128 + u128::from(out))) as u64;
        assert_eq!(result["out"], expected);
        assert_eq!(
            result["action"]["minOut"],
            (expected * 9975).div_ceil(10000)
        );
        let blocks = vec![
            json!({"height":0,"txs":[]}),
            json!({"height":1,"timestamp":1,"txs":[
                {"id":"a","from":"creator","action":{"type":"createToken","symbol":"ORB","supply":10000000000u64,"creatorFeeBps":75}},
                {"id":"b","from":"creator","action":{"type":"createPool","symbol":"ORB","oth":500000000,"token":2500000000u64}},
                {"id":"c","from":"buyer","action":result["action"]}
            ]}),
        ];
        let mut local = Rebuilt::default();
        let list = local.books(&state, &blocks, &head(1), None, Some("ORB"))?;
        let (_, book, rank) = list[0];
        assert!(book.summary(&state, "ORB", rank).is_err());
        state["pools"]["ORB"]["oth"] = json!(500992500);
        state["pools"]["ORB"]["token"] = json!(2500000000u64 - expected);
        let summary = book.summary(&state, "ORB", rank)?;
        assert_eq!(summary["popularityRank"], 1);
        assert_eq!(summary["volumeOth"], 1000000);
        assert_eq!(local.events[2]["creatorFee"], 7500);
        state["tokens"]["ORB"]["tiered"] = json!(true);
        assert_eq!(
            quote(&state, &head(1), "ORB", &q, false)?["action"]["maxCreatorFeeMilliPct"],
            900
        );
        assert!(
            quote(
                &state,
                &head(1),
                "ORB",
                &Query::parse("?side=sell&amount=7&slippageBps=1001")?,
                false
            )
            .is_err()
        );
        Ok(())
    }
    #[test]
    fn publication_filters_return_newest_slim_records_first() -> Result<()> {
        let blocks = vec![json!({"height":2,"txs":[
            {"id":"a","action":{"type":"publish","kind":"text","title":"A New Day"}},
            {"id":"b","action":{"type":"publish","kind":"image","caption":"A new picture"}},
            {"id":"c","action":{"type":"publish","kind":"text","caption":"New!"}}
        ]})];
        let page = publications(
            &blocks,
            &Query::parse("?q=NEW&kind=text&limit=1")?,
            json!({}),
        )?;
        assert_eq!(page["total"], 2);
        assert_eq!(page["items"][0]["tx"]["id"], "c");
        assert!(publications(&blocks, &Query::parse("?kind=file")?, json!({})).is_err());
        Ok(())
    }
}
