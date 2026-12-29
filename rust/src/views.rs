//! Projections shared by the standalone replica and validator RPC servers.
//! The transport must hold its snapshot lock through the entire query.
use crate::{Result, valid_address, validator::Replica};
use data_encoding::BASE64;
use serde_json::{Value, json};

pub(crate) fn transaction_id(id: &str) -> bool {
    id.len() == 64
        && id
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'A'..=b'F').contains(&b))
}
#[cfg(any(test, feature = "node"))]
pub(crate) fn involved(tx: &Value, address: &str) -> bool {
    let action = &tx["action"];
    tx["from"] == address
        || action["to"] == address
        || action["payments"]
            .as_array()
            .is_some_and(|rows| rows.iter().any(|row| row["to"] == address))
}
pub(crate) fn brief(tx: &Value, index: usize) -> Value {
    let a = &tx["action"];
    json!({"index":index,"id":tx["id"],"type":a["type"],"from":tx["from"],
    "nonce":tx["nonce"],"to":a["to"],"amount":a["amount"],"symbol":a["symbol"]})
}
fn limit(v: &Value) -> Result<usize> {
    let n = v
        .as_u64()
        .filter(|n| (1..=100).contains(n))
        .ok_or("Page limit must be between 1 and 100")?;
    Ok(n as usize)
}
fn list_tokens(state: &Value, account: Option<&str>, after: &str, limit: usize) -> Result<Value> {
    let tokens = state["tokens"]
        .as_object()
        .ok_or("Missing token registry")?;
    if !after.is_empty() && !tokens.contains_key(after) {
        return Err("Unknown token cursor".into());
    }
    let mut rows = Vec::new();
    let mut next = None;
    let mut last = "";
    for (symbol, asset) in tokens.iter().filter(|(s, _)| s.as_str() > after) {
        let balance = account.and_then(|addr| asset["balances"][addr].as_u64());
        if account.is_some() && balance.unwrap_or(0) == 0 {
            continue;
        }
        if rows.len() == limit {
            next = Some(last);
            break;
        }
        rows.push(
            json!({"symbol":symbol,"name":asset["name"],"owner":asset["owner"],
             "supply":asset["supply"],"balance":balance,"creatorFeeBps":asset["creatorFeeBps"]}),
        );
        last = symbol;
    }
    Ok(json!({"rows":rows,"next":next}))
}

// Only public scalars may leave these endpoints. Keeping the response schema
// independent of the state schema prevents future private fields leaking.
const RECORDS: &[(&str, &str, &[&str])] = &[
    ("nfts", "nfts", &["name", "owner", "creator"]),
    (
        "contracts",
        "contracts",
        &["name", "owner", "calls", "value"],
    ),
    (
        "governance",
        "proposals",
        &["title", "author", "yes", "no", "endsAt"],
    ),
    (
        "pools",
        "pools",
        &["symbol", "owner", "oth", "token", "feeBps", "creatorFeeBps"],
    ),
    (
        "tokens",
        "tokens",
        &["symbol", "name", "owner", "supply", "creatorFeeBps"],
    ),
    (
        "orders",
        "limitOrders",
        &["maker", "symbol", "side", "oth", "token", "expiresAt"],
    ),
    (
        "streams",
        "streams",
        &["from", "to", "amount", "symbol", "claimed", "endsAt"],
    ),
    (
        "milestones",
        "milestones",
        &["from", "to", "amount", "stages", "expiresAt"],
    ),
    (
        "escrows",
        "escrows",
        &["from", "to", "amount", "status", "unlockAt", "expiresAt"],
    ),
    ("names", "names", &["owner", "until"]),
    (
        "certificates",
        "certificates",
        &["title", "issuer", "kind", "size", "height", "revokedAt"],
    ),
    (
        "changes",
        "changes",
        &["title", "author", "category", "yes", "no", "closes"],
    ),
    // Invoice keys contain merchant memo text. Use a separate projection.
    ("invoices", "accounts", &[]),
];

// Cursors contain public navigation information only. Reject stale and
// cross-collection positions. No private memo is ever encoded in a URL.
fn cursor_position(collection: &str, cursor: &str, tip: Option<&str>) -> Result<(usize, usize)> {
    if cursor.is_empty() {
        return Ok((0, 0));
    }
    let mut parts = cursor.split('-');
    let head = parts.next().ok_or("Missing record cursor")?;
    if !crate::valid_hash(head)
        || tip.is_some_and(|t| t != head)
        || parts.next() != Some(collection)
    {
        return Err("Invalid or stale record cursor".into());
    }
    let mut index = || -> Result<usize> {
        let raw = parts.next().ok_or("Missing record position")?;
        let n = raw.parse::<u32>()?;
        if n.to_string() != raw {
            return Err("Noncanonical record position".into());
        }
        Ok(n as usize)
    };
    let (outer, inner) = (index()?, index()?);
    if parts.next().is_some()
        || (outer == 0 && inner == 0)
        || (collection != "invoices" && inner != 0)
    {
        return Err("Invalid record position".into());
    }
    Ok((outer, inner))
}

#[cfg(feature = "node")]
pub(crate) fn record_route(collection: &str, cursor: &str) -> bool {
    RECORDS.iter().any(|(name, ..)| *name == collection)
        && cursor_position(collection, cursor, None).is_ok()
}

fn list_records(
    state: &Value,
    tip: &str,
    collection: &str,
    cursor: &str,
    n: &Value,
) -> Result<Value> {
    let &(_, field, keys) = RECORDS
        .iter()
        .find(|&&(name, ..)| name == collection)
        .ok_or("Unknown public collection")?;
    let limit = limit(n)?;
    let (start, inner) = cursor_position(collection, cursor, Some(tip))?;
    let registry = state[field].as_object();
    let count = registry.map_or(0, serde_json::Map::len);
    if !cursor.is_empty() && start >= count {
        return Err("Record cursor outside registry".into());
    }
    let mut rows = Vec::with_capacity(limit);
    let mut next = None;
    let resume = |outer: usize, index: usize| Some(format!("{tip}-{collection}-{outer}-{index}"));
    // Stop after at most 512 candidate accounts even for a sparse invoice
    // registry. A page can be empty but have a continuation.
    'page: for (i, (id, item)) in registry.into_iter().flatten().enumerate().skip(start) {
        if rows.len() == limit || i - start >= 512 {
            next = resume(i, 0);
            break;
        }
        if collection == "invoices" {
            let start_at = if i == start { inner } else { 0 };
            let claims = item["settledInvoices"].as_object();
            if start_at > 0 && start_at >= claims.map_or(0, serde_json::Map::len) {
                return Err("Invoice cursor outside registry".into());
            }
            for (j, (reference, tx)) in claims.into_iter().flatten().enumerate().skip(start_at) {
                if rows.len() == limit {
                    next = resume(i, j);
                    break 'page;
                }
                let tx = tx
                    .as_str()
                    .filter(|v| transaction_id(v))
                    .ok_or("Invalid settlement ID")?;
                let (amount, _) = reference.split_once('/').ok_or("Missing invoice amount")?;
                let amount = amount.parse::<u64>()?;
                if !valid_address(id) || !(1..=crate::SUPPLY).contains(&amount) {
                    return Err("Invalid settlement".into());
                }
                rows.push(json!({"id":tx,"to":id,"amount":amount}));
            }
        } else {
            if id.len() > 128 || !item.is_object() {
                return Err("Invalid public record".into());
            }
            let mut row = json!({"id":id});
            for &key in keys {
                let v = &item[key];
                if v.is_object() || v.is_array() || v.as_str().is_some_and(|s| s.len() > 400) {
                    return Err("Record field outside projection".into());
                }
                row[key] = v.clone();
            }
            rows.push(row);
        }
    }
    Ok(json!({"collection":collection,"rows":rows,"next":next}))
}

pub(crate) fn state_query(reader: &Replica, method: &str, params: &[Value]) -> Result<Value> {
    let head = reader.progress()?;
    let count = head.leader_order.len();
    match (method, params) {
        ("oth_listRecords", [Value::String(collection), Value::String(cursor), n]) => {
            let mut page = list_records(reader.state(), &head.tip, collection, cursor, n)?;
            page["head"] = json!(head);
            Ok(page)
        }
        ("oth_getAccounts", [Value::Array(addresses)]) if (1..=16).contains(&addresses.len()) => {
            let mut seen = std::collections::BTreeSet::new();
            let mut accounts = Vec::with_capacity(addresses.len());
            for address in addresses {
                let key = address
                    .as_str()
                    .filter(|key| seen.insert(*key))
                    .ok_or("Expected distinct addresses")?;
                accounts.push(reader.account(key)?);
            }
            Ok(json!({"head":head,"accounts":accounts}))
        }
        ("oth_getToken", [Value::String(symbol)]) if (2..=12).contains(&symbol.len()) => {
            let token = &reader.state()["tokens"][symbol];
            if token.is_null() {
                return Err("Unknown symbol".into());
            }
            Ok(
                json!({"head":head,"token":{"symbol":symbol,"name":token["name"],"owner":token["owner"],
                "supply":token["supply"],"creatorFeeBps":token["creatorFeeBps"],"feeVault":token["feeVault"]}}),
            )
        }
        ("oth_getContract", [Value::String(id)]) if id.len() <= 128 => {
            let contract = &reader.state()["contracts"][id];
            if contract.is_null() {
                return Err("Unknown contract".into());
            }
            Ok(
                json!({"head":head,"contract":{"id":id,"name":contract["name"],"owner":contract["owner"],
                "calls":contract["calls"],"value":contract["value"],"lastCaller":contract["lastCaller"]}}),
            )
        }
        ("oth_listNfts", [Value::String(owner), Value::String(after), n])
            if valid_address(owner) =>
        {
            let registry = reader.state()["nfts"]
                .as_object()
                .ok_or("Missing NFT registry")?;
            let limit = limit(n)?;
            if !after.is_empty()
                && registry
                    .get(after)
                    .is_none_or(|item| item["owner"] != *owner)
            {
                return Err("Invalid NFT cursor".into());
            }
            let mut rows = Vec::new();
            let mut next = None;
            let mut last = "";
            for (id, item) in registry
                .iter()
                .filter(|(id, item)| *id > after && item["owner"] == *owner)
            {
                if rows.len() == limit {
                    next = Some(last);
                    break;
                }
                rows.push(
                    json!({"id":id,"name":item["name"],"owner":owner,"creator":item["creator"]}),
                );
                last = id;
            }
            Ok(json!({"head":head,"nfts":{"rows":rows,"next":next}}))
        }
        ("oth_listTokens", [Value::String(cursor), n]) => {
            Ok(json!({"head":head,"tokens":list_tokens(reader.state(),None,cursor,limit(n)?)?}))
        }
        ("oth_portfolio", [Value::String(addr), Value::String(cursor), n])
            if valid_address(addr) =>
        {
            Ok(json!({"head":head,"account":reader.account(addr)?,
              "tokens":list_tokens(reader.state(),Some(addr),cursor,limit(n)?)?}))
        }
        ("oth_getStake", [] | [_]) => {
            let state = reader.state();
            let economy = &state["economy"];
            let latest = state["operators"]
                .as_array()
                .and_then(|epochs| epochs.last());
            let keys = latest.map_or(&state["validatorKeys"], |row| &row["roster"]["keys"]);
            let delegator = match params.first() {
                Some(Value::String(address)) if valid_address(address) => {
                    Some(&state["accounts"][address])
                }
                Some(_) => return Err("Invalid staking address".into()),
                None => None,
            };
            let mut seats = Vec::new();
            for (i, record) in economy["validators"]
                .as_array()
                .ok_or("Missing seat balances")?
                .iter()
                .enumerate()
            {
                let bytes =
                    BASE64.decode(keys[i].as_str().ok_or("Missing operator")?.as_bytes())?;
                let signer = crate::transfer::address_from_bytes(&bytes)?;
                let active = record["active"]
                    .as_u64()
                    .ok_or("Missing active delegation")?;
                let bond = record["selfStake"].as_u64().ok_or("Missing bond")?;
                let delegated = record["delegated"].as_u64().ok_or("Missing delegation")?;
                let mut row = json!({"id":record["id"], "bondOwner":record["address"], "operator":signer,
                    "selfStake":bond, "delegated":delegated, "active":active,
                    "queued":delegated.checked_sub(active).ok_or("Invalid active delegation")?,
                    "proposerWeight":bond.checked_add(active).ok_or("Stake overflow")?,
                    "slashed":record["slashed"], "ownerRewards":record["rewards"]});
                if let Some(account) = delegator {
                    let d = &account["delegations"][(i + 1).to_string()];
                    row["position"] = json!({"delegated":d["amount"].as_u64().unwrap_or(0),
                        "active":d["active"].as_u64().unwrap_or(0)});
                }
                seats.push(row);
            }
            Ok(
                json!({"head":head,"seats":seats, "quorum":crate::quorum_for(count)?,
                "epoch":economy["epoch"], "epochLength":economy["epochLength"],
                "epochReward":economy["epochReward"], "reserve":economy["reserve"],
                "participation":economy["participation"],
                "operatorCheckins":latest.is_some_and(|row| row["roster"]["operatorCheckins"] == true),
                "delegatorRewards":delegator.map(|account| account["rewards"].as_u64().unwrap_or(0))}),
            )
        }
        ("oth_getValidators", []) => {
            let state = reader.state();
            Ok(
                json!({"head":head,"suite":4,"requiredSignatures":["ML-DSA-65","SLH-DSA-SHA2-192f"],
              "seats":count,"quorum":crate::quorum_for(count)?,
              "transitions":state["operators"].as_array().map_or(0,Vec::len),"publicLaunch":false}),
            )
        }
        _ => Err("Unknown method or invalid parameters".into()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn records_are_bounded_and_only_expose_declared_scalars() -> Result<()> {
        let tip = "a".repeat(64);
        assert_eq!(RECORDS.len(), 13);
        let mut state = json!({});
        for &(collection, field, keys) in RECORDS {
            let empty = list_records(&state, &tip, collection, "", &json!(3))?;
            assert_eq!(
                empty,
                json!({"rows":[],"next":null,"collection":collection})
            );
            if collection == "invoices" {
                continue;
            }
            let mut item = json!({"code":"private","reference":"private","memo":"private","balances":{"sender":"private"},"votes":["private"],"uri":"private"});
            for &k in keys {
                item[k] = json!("visible");
            }
            state[field] = json!({"id-1":item});
            let data = list_records(&state, &tip, collection, "", &json!(1))?;
            assert_eq!(data["rows"][0].as_object().unwrap().len(), keys.len() + 1);
            assert!(!data.to_string().contains("private"));
        }
        for collection in [
            "accounts",
            "safes",
            "multisigs",
            "validatorKeys",
            "shieldSends",
            "operators",
            "settledInvoices",
            "grants",
            "__proto__",
        ] {
            assert!(list_records(&state, &tip, collection, "", &json!(2)).is_err());
        }
        for n in [
            json!(0),
            json!(-2),
            json!(101),
            json!("1"),
            json!(1.2),
            json!(null),
        ] {
            assert!(list_records(&state, &tip, "contracts", "", &n).is_err());
        }
        for bad in [
            json!({"data":"private"}),
            json!(["private"]),
            json!("x".repeat(401)),
        ] {
            state["contracts"]["id-1"]["name"] = bad;
            assert!(list_records(&state, &tip, "contracts", "", &json!(2)).is_err());
        }
        Ok(())
    }

    #[test]
    fn records_reject_stale_cross_collection_and_invalid_positions() -> Result<()> {
        let tip = "a".repeat(64);
        let state =
            json!({"nfts":{"B":{"name":"Two"},"A":{"name":"One"}},"tokens":{"XY":{},"YZ":{}}});
        let query = |head: &str, collection: &str, position: &str| {
            list_records(&state, head, collection, position, &json!(1))
        };
        let first = query(&tip, "nfts", "")?;
        assert_eq!(first["rows"][0]["id"], "A");
        let next = first["next"].as_str().unwrap();
        let last = query(&tip, "nfts", next)?;
        assert_eq!(last["rows"][0]["id"], "B");
        assert!(last["next"].is_null());
        assert!(query(&"b".repeat(64), "nfts", next).is_err());
        assert!(query(&tip, "tokens", next).is_err());
        for suffix in [
            "0-0",
            "2-0",
            "1-1",
            "01-0",
            "1-0-extra",
            "+1-0",
            "4294967296-0",
        ] {
            assert!(query(&tip, "nfts", &format!("{tip}-nfts-{suffix}")).is_err());
        }
        Ok(())
    }

    #[test]
    fn records_resume_sparse_invoices_without_exporting_references() -> Result<()> {
        let tip = "b".repeat(64);
        let mut state = json!({"accounts":{}});
        for i in 0..512 {
            state["accounts"][format!("A{i}")] = json!({});
        }
        let to = crate::transfer::address_from_bytes(b"recipient")?;
        state["accounts"][&to] = json!({"balance":12345,"settledInvoices":{"1/confidential-00000000":"A".repeat(64),"2/confidential-11111111":"B".repeat(64)}});
        let page = |after: &str| list_records(&state, &tip, "invoices", after, &json!(1));
        let sparse = page("")?;
        assert_eq!(sparse["rows"], json!([]));
        let a = page(sparse["next"].as_str().unwrap())?;
        let b = page(a["next"].as_str().unwrap())?;
        assert_eq!(a["rows"], json!([{"id":"A".repeat(64),"amount":1,"to":to}]));
        assert_eq!(b["rows"], json!([{"id":"B".repeat(64),"amount":2,"to":to}]));
        assert!(!a.to_string().contains("confidential"));
        assert!(b["next"].is_null());
        assert!(page(&format!("{tip}-invoices-512-2")).is_err());
        Ok(())
    }

    #[cfg(feature = "node")]
    #[test]
    fn records_follow_a_certified_invoice_at_the_verified_tip() -> Result<()> {
        use crate::{
            HybridSigningKey, execution,
            verify::{digest, vote_message},
        };
        let from = HybridSigningKey::generate()?;
        let voters = (0..4)
            .map(|_| HybridSigningKey::generate())
            .collect::<Result<Vec<_>>>()?;
        let keys: Vec<_> = voters
            .iter()
            .map(|k| BASE64.encode(&k.public_key()))
            .collect();
        let genesis = execution::genesis(&from.address()?, &keys)?;
        let pin = digest(
            "GENESIS",
            &json!({"keys":keys,"block":{"height":0,"timestamp":0,
            "prevHash":"0".repeat(64),"txs":[],"stateRoot":execution::state_root(&genesis)?}}),
        )?;
        let mut replica = Replica::from_genesis(&pin, genesis)?;
        let params = [json!("invoices"), json!(""), json!(5)];
        let read = |replica: &Replica| state_query(replica, "oth_listRecords", &params);
        assert_eq!(read(&replica)?["rows"], json!([]));
        let to = voters[1].address()?;
        let h = replica.progress()?;
        let tx = from.sign_transfer(&h.network, 1, &to, 17, "shop-deadbeef")?;
        let id = tx["id"].clone();
        let mut block = replica.propose(&h, &[tx], None, 1)?;
        let mut votes = Vec::new();
        for seat in 1..=3 {
            let sig = voters[seat as usize - 1]
                .sign_envelope(&vote_message(seat, block["hash"].as_str().unwrap()))?;
            votes.push(json!({"id":seat,"signature":BASE64.encode(&sig)}));
        }
        // The proposal is invisible until the committee has certified it.
        assert_eq!(read(&replica)?["rows"], json!([]));
        block["votes"] = Value::Array(votes);
        let head = replica.commit(block)?;
        let page = read(&replica)?;
        assert_eq!(page["head"]["tip"], head.tip);
        assert_eq!(page["rows"], json!([{"id":id,"to":to,"amount":17}]));
        assert!(!page.to_string().contains("shop-deadbeef"));
        Ok(())
    }

    #[test]
    fn bounded_token_pagination_and_owned_assets() -> Result<()> {
        let state = json!({"tokens":{"AA":{"balances":{"x":0}},"BB":{"balances":{"x":6}},"CC":{"balances":{"x":5}}}});
        let page = list_tokens(&state, Some("x"), "", 1)?;
        assert_eq!(page["next"], "BB");
        assert_eq!(page["rows"][0]["balance"], 6);
        let final_page = list_tokens(&state, Some("x"), "BB", 1)?;
        assert_eq!(final_page["rows"][0]["symbol"], "CC");
        assert!(final_page["next"].is_null());
        assert!(list_tokens(&state, None, "??", 1).is_err());
        for n in [json!(101), json!(0), json!(1.5), json!("1")] {
            assert!(limit(&n).is_err());
        }
        Ok(())
    }
    #[test]
    fn batch_recipient_activity_is_exact() {
        let tx = json!({"from":"s","action":{"payments":[{"to":"a"},{"to":"b"}]}});
        assert!(involved(&tx, "a") && involved(&tx, "s"));
        assert!(!involved(&tx, "A"));
        assert!(transaction_id(&"0F".repeat(32)));
        assert!(!transaction_id(&"0f".repeat(32)));
    }
}
