//! Site-only services. Public reads are derived from a committed replica.
//! The loopback faucet is opt-in and accepts no arbitrary payload to sign.
use super::{Portal, Sources, capability, valid_address, work};
use crate::{Result, vault};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{
    fs,
    io::Write,
    path::{Path, PathBuf},
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};

#[path = "web_community.rs"]
mod community;

pub(super) fn get(path: &str) -> bool {
    matches!(
        path,
        "/api/miner-download" | "/api/session" | "/api/community" | "/api/openapi.json"
    ) || path.starts_with("/api/gateway?")
}
pub(super) fn post(path: &str) -> bool {
    matches!(
        path,
        "/api/faucet" | "/api/mining/session" | "/api/gateway" | "/api/community"
    )
}
#[derive(Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Invoice {
    id: String,
    recipient: String,
    reference: String,
    units: u64,
    created: u64,
    after_height: u64,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct NewInvoice {
    recipient: String,
    reference: String,
    units: u64,
}
#[derive(Deserialize, Serialize, Clone)]
#[serde(deny_unknown_fields)]
struct Database {
    network: String,
    invoices: Vec<Invoice>,
    community: Value,
}

pub(super) struct Local {
    pub(super) faucet: Option<vault::Identity>,
    issued: Option<Instant>,
    path: Option<PathBuf>,
    db: Database,
}
impl Local {
    pub(super) fn new(
        enrollment: Option<(&str, &str, usize)>,
        sources: &Sources,
        website: bool,
    ) -> Result<Self> {
        let head = sources.replica.progress()?;
        let network = head.network;
        let faucet = if let Some((folder, pin, seats)) = enrollment {
            let dir = Path::new(folder);
            let cfg = vault::Enrollment::load(dir, pin)?;
            if !website
                || !cfg.hosts.is_empty()
                || !cfg.successors.is_empty()
                || cfg.operator_checkins
                || !cfg.retained.is_empty()
                || cfg.pin != head.genesis
                || cfg.genesis["network"] != network
                || !matches!(seats, 4 | 7)
                || cfg.transport_keys.len() != seats
                || head.leader_order.len() != seats
            {
                return Err("Faucet requires the original matching private committee".into());
            }
            let id = vault::open(&dir.join("treasury"), &cfg, &vault::read_password()?)?;
            if id.id != 0 || cfg.genesis["treasury"] != id.signer.address()? {
                return Err("Wrong local treasury key".into());
            }
            Some(id)
        } else {
            None
        };
        let path = if website {
            std::env::var_os("OTH_SITE_DATA")
                .map(PathBuf::from)
                .map(|d| d.join(format!("apps-{network}.json")))
        } else {
            None
        };
        let db = if let Some(path) = &path
            && path.try_exists()?
        {
            let meta = fs::symlink_metadata(path)?;
            if !meta.is_file() || meta.len() > 16 * 1024 * 1024 {
                return Err("Invalid local record store".into());
            }
            let saved: Database = serde_json::from_slice(&fs::read(path)?)?;
            if saved.network != network
                || saved.community["network"] != network
                || saved.invoices.len() > 4096
            {
                return Err("Wrong local records".into());
            }
            saved
        } else {
            Database {
                community: community::empty(&network),
                network,
                invoices: vec![],
            }
        };
        Ok(Self {
            faucet,
            issued: None,
            path,
            db,
        })
    }
    fn save(&mut self, next: Database) -> Result<()> {
        if let Some(path) = &self.path {
            let bytes = serde_json::to_vec(&next)?;
            if bytes.len() > 16 * 1024 * 1024 {
                return Err("Local records at capacity".into());
            }
            let tmp = path.with_extension(format!("{}.partial", capability()?));
            let mut file = fs::OpenOptions::new()
                .create_new(true)
                .write(true)
                .open(&tmp)?;
            let saved = (|| -> Result<()> {
                file.write_all(&bytes)?;
                file.sync_all()?;
                drop(file);
                fs::rename(&tmp, path)?;
                Ok(())
            })();
            if saved.is_err() {
                let _ = fs::remove_file(&tmp);
            }
            saved?;
        }
        self.db = next;
        Ok(())
    }
}
fn error(code: u16, msg: &str) -> (u16, Value) {
    (code, json!({"error":msg}))
}

#[derive(Deserialize)]
#[serde(tag = "op", rename_all = "lowercase", deny_unknown_fields)]
enum Session {
    Open {
        from: String,
    },
    Poll {
        id: String,
        claims: u64,
        earned: u64,
    },
    Close {
        id: String,
    },
}
fn session(app: &mut Portal, body: &[u8]) -> Result<(u16, Value)> {
    app.expire();
    match serde_json::from_slice::<Session>(body)? {
        Session::Open { from } => {
            let reply = app.rpc(&serde_json::to_vec(
                &json!({"jsonrpc":"2.0","id":1,"method":"oth_openWorker","params":[from]}),
            )?)?;
            let value = &reply["result"];
            if !value["owner"].is_string() {
                return Ok(error(
                    409,
                    "Stop the existing paired miner before starting another.",
                ));
            }
            Ok((
                200,
                json!({"id":value["owner"],"token":value["file"]["token"],"format":"OTH-PAIR-2"}),
            ))
        }
        Session::Close { id } => {
            if app.pair.as_ref().is_some_and(|p| p.owner == id) {
                app.pair = None;
                Ok((200, json!({"closed":true})))
            } else {
                Ok(error(403, "Unknown mining session"))
            }
        }
        Session::Poll { id, claims, earned } => {
            let Some(pair) = app.pair.as_mut().filter(|p| p.owner == id) else {
                return Ok(error(403, "Expired mining session"));
            };
            if claims != pair.claims || earned != pair.earned {
                return Ok(error(
                    409,
                    "Check the verified reward total before resuming.",
                ));
            }
            let (job, emission) = work(&app.sources, &pair.address)?;
            pair.seen = Instant::now();
            if pair
                .pending
                .as_ref()
                .is_some_and(|(prior, _)| prior != &job)
            {
                pair.pending = None;
            }
            Ok((
                200,
                json!({"job":job,"nextUnlockAt":emission["nextUnlockAt"],"solution":pair.pending.as_ref().map(|(_,nonce)|nonce)}),
            ))
        }
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Faucet {
    to: String,
    tip: String,
}
pub(super) fn fund(app: &mut Portal, body: &[u8], pilot: bool) -> Result<(u16, Value)> {
    let input: Faucet = serde_json::from_slice(body)?;
    let Some(vault) = &app.services.faucet else {
        return Ok(error(
            403,
            "Start the matching private network with its faucet enabled.",
        ));
    };
    let prior = app.sources.replica.progress()?;
    let treasury = vault.signer.address()?;
    if prior.tip != input.tip {
        return Ok(error(409, "The network moved. Review the request again."));
    }
    if !valid_address(&input.to)
        || input.to == treasury
        || prior.leader_order.len() != if pilot { 7 } else { 4 }
    {
        return Ok(error(400, "Check the local recipient."));
    }
    if app
        .services
        .issued
        .is_some_and(|at| at.elapsed() < Duration::from_secs(2))
    {
        return Ok(error(
            429,
            "Wait two seconds before requesting more test coins.",
        ));
    }
    let seq = crate::next_transaction_sequence(
        app.sources.replica.account(&treasury)?["nonce"]
            .as_u64()
            .ok_or("No treasury sequence")?,
    )?;
    let tx = vault.signer.sign_transfer(
        &prior.network,
        seq,
        &input.to,
        if pilot { 100_000_000 } else { 1_000_000_000 },
        "",
    )?;
    app.services.issued = Some(Instant::now());
    let reply = app.rpc(&serde_json::to_vec(
        &json!({"jsonrpc":"2.0","id":1,"method":"oth_submitActions","params":[prior.tip,[tx]]}),
    )?)?;
    let result = &reply["result"];
    if result["ids"][0] != tx["id"] || result["head"]["height"] != prior.height + 1 {
        return Ok(error(
            503,
            "Check the explorer before repeating the faucet request.",
        ));
    }
    Ok((
        200,
        json!({"height":result["head"]["height"],"hash":result["head"]["tip"],"txs":[{"id":tx["id"]}]}),
    ))
}
fn list(app: &Portal, recipient: Option<&str>, id: Option<&str>) -> Result<Vec<Value>> {
    if recipient.is_none() && id.is_none() || recipient.is_some_and(|a| !valid_address(a)) {
        return Err("Invalid invoice filter".into());
    }
    let blocks = app.sources.slim_blocks();
    let mut rows = Vec::new();
    for invoice in app.services.db.invoices.iter().rev().filter(|inv| {
        recipient.is_none_or(|r| inv.recipient == r) && id.is_none_or(|i| i == inv.id)
    }) {
        let mut item = serde_json::to_value(invoice)?;
        let memo = format!("OTH-{}", invoice.id);
        let mut entries = vec![];
        if let Some(old) = blocks.get(1)
            && old["height"]
                .as_u64()
                .is_some_and(|h| h > invoice.after_height + 1)
        {
            return Err("Invoice requires older archive history".into());
        }
        for block in blocks.iter().skip(1) {
            let height = block["height"].as_u64().ok_or("Block height missing")?;
            for tx in block["txs"].as_array().ok_or("Transactions missing")? {
                let a = &tx["action"];
                let settled = tx["settlementHeight"].as_u64().unwrap_or(height);
                if settled <= invoice.after_height || tx["paymentStatus"] == "staged" {
                    continue;
                }
                let kind = a["type"].as_str().unwrap_or("");
                if (if kind == "requestPay" {
                    &a["reference"]
                } else {
                    &a["memo"]
                }) != &memo
                {
                    continue;
                }
                let paid =
                    |pay: &Value| pay["amount"] == invoice.units && pay["to"] == invoice.recipient;
                let exact = match kind {
                    "multiTransfer" | "atomicMultiTransfer" => a["payments"]
                        .as_array()
                        .is_some_and(|rows| rows.iter().any(paid)),
                    "transfer" | "atomicTransfer" | "relay" | "requestPay" => paid(a),
                    _ => false,
                };
                if exact {
                    entries.push(json!({"id":tx["id"],"height":settled,"from":tx["from"],"at":block["timestamp"]}));
                }
            }
        }
        item["status"] = json!(match entries.len() {
            0 => "open",
            1 => "paid",
            _ => "duplicate",
        });
        item["memo"] = json!(memo);
        item["payments"] = Value::Array(entries);
        item["network"] = json!(app.services.db.network);
        rows.push(item);
    }
    Ok(rows)
}
fn invoice(app: &mut Portal, body: &[u8]) -> Result<(u16, Value)> {
    let NewInvoice {
        recipient,
        reference,
        units,
    } = serde_json::from_slice(body)?;
    let reference = reference.trim();
    if !valid_address(&recipient)
        || !(1..=crate::SUPPLY).contains(&units)
        || !(1..=48).contains(&reference.len())
        || !reference
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || b" _./-".contains(&c))
    {
        return Ok(error(400, "Check recipient, units and invoice reference."));
    }
    let id = if let Some(inv) = app
        .services
        .db
        .invoices
        .iter()
        .find(|i| i.recipient == recipient && i.reference == reference)
    {
        if units != inv.units {
            return Ok(error(409, "Reference already used for a different amount."));
        }
        inv.id.clone()
    } else {
        if app.services.db.invoices.len() >= 4096 {
            return Ok(error(409, "Local invoice limit reached."));
        }
        let r = capability()?;
        let id = format!(
            "{}-{}-4{}-8{}-{}",
            &r[..8],
            &r[8..12],
            &r[13..16],
            &r[17..20],
            &r[20..32]
        );
        let mut db = app.services.db.clone();
        db.invoices.push(Invoice {
            id: id.clone(),
            recipient,
            reference: reference.to_owned(),
            units,
            created: SystemTime::now()
                .duration_since(UNIX_EPOCH)?
                .as_millis()
                .try_into()?,
            after_height: app.sources.replica.progress()?.height,
        });
        app.services.save(db)?;
        id
    };
    let mut rows = list(app, None, Some(&id))?;
    Ok((200, rows.pop().ok_or("No invoice record")?))
}
pub(super) fn read(app: &mut Portal, path: &str) -> Result<Option<Value>> {
    Ok(Some(match path {
        "/api/session" => json!({"token":app.csrf}),
        "/api/community" => app.services.db.community.clone(),
        "/api/openapi.json" => serde_json::from_str(include_str!("site-openapi.json"))?,
        _ => {
            let mut recipient = None;
            let mut id = None;
            for part in path
                .strip_prefix("/api/gateway?")
                .ok_or("Unknown endpoint")?
                .split('&')
            {
                match part.split_once('=') {
                    Some(("recipient", v)) if recipient.is_none() => recipient = Some(v),
                    Some(("id", v))
                        if id.is_none()
                            && v.len() == 36
                            && v.bytes().all(|b| b.is_ascii_hexdigit() || b == b'-') =>
                    {
                        id = Some(v)
                    }
                    _ => return Err("Invalid invoice query".into()),
                }
            }
            Value::Array(list(app, recipient, id)?)
        }
    }))
}
pub(super) fn write(app: &mut Portal, path: &str, body: &[u8]) -> Result<(u16, Value)> {
    app.sources.refresh()?;
    match path {
        "/api/faucet" => fund(app, body, false),
        "/api/mining/session" => session(app, body),
        "/api/gateway" => invoice(app, body),
        "/api/community" if body.len() <= 16384 => {
            let mut db = app.services.db.clone();
            db.community = community::update(&db.community, serde_json::from_slice(body)?)?;
            app.services.save(db)?;
            Ok((200, app.services.db.community.clone()))
        }
        _ => Ok(error(404, "No local action found")),
    }
}
