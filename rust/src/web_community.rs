//! Revision-checked, network-bound local test log. All changes are staged in
//! a private copy. Review aliases are not identities or governance votes.
use crate::{Result, valid_hash};
use serde_json::{Value, json};
use std::time::{SystemTime, UNIX_EPOCH};

const SEVERITY: &[&str] = &["low", "medium", "high", "critical"];
const BOUNTIES: &[&str] = &["pending", "candidate", "ineligible"];
const GRANT: &[&str] = &["title", "details", "amountOTH", "milestone"];
const UPGRADE: &[&str] = &["title", "details", "version", "height", "rollback"];

pub(super) fn empty(network: &str) -> Value {
    json!({
        "network":network,
        "scope":"Single-host test log. Aliases are unverified. No payment, vote, deployment or external report.",
        "revision":0, "testers":[], "findings":[], "grants":[], "upgrades":[]
    })
}

fn string<'a>(v: &'a Value, field: &str) -> Result<&'a str> {
    v[field]
        .as_str()
        .ok_or_else(|| "Missing community field".into())
}
fn options<'a>(data: &'a Value, field: &str, values: &[&str]) -> Result<&'a str> {
    let value = string(data, field)?;
    if values.contains(&value) {
        Ok(value)
    } else {
        Err("Unknown review option".into())
    }
}
fn fields(data: &Value, keys: &[&str], extra: &[&str]) -> Result<()> {
    let base = ["op", "network", "revision"];
    let map = data.as_object().ok_or("Expected request object")?;
    if map.len() != base.len() + keys.len() + extra.len()
        || !base
            .iter()
            .chain(keys)
            .chain(extra)
            .all(|k| map.contains_key(*k))
    {
        return Err("Unexpected or missing community fields".into());
    }
    Ok(())
}
fn plain(data: &Value, key: &str, min: usize, max: usize, multiline: bool) -> Result<String> {
    let raw = string(data, key)?;
    if raw.encode_utf16().count() > 2 * max {
        return Err("Community field too long".into());
    }
    let normalized = raw.replace("\r\n", "\n").replace('\r', "\n");
    let value = normalized
        .trim_matches(|c: char| (c.is_whitespace() && c != '\u{0085}') || c == '\u{feff}');
    if !(min..=max).contains(&value.encode_utf16().count())
        || value
            .chars()
            .any(|c| !(multiline && c == '\n') && crate::transfer::invalid_text_char(c))
    {
        return Err("Invalid community text".into());
    }
    Ok(value.to_owned())
}
fn version(s: &str) -> bool {
    let mut parts = s.split('.');
    (0..3).all(|_| {
        parts.next().is_some_and(|v| {
            (1..=5).contains(&v.len())
                && v.bytes().all(|b| b.is_ascii_digit())
                && (v == "0" || !v.starts_with('0'))
        })
    }) && parts.next().is_none()
}
fn proposal(kind: &str, data: &Value) -> Result<Value> {
    let mut result = json!({
        "title":plain(data,"title",3,90,false)?,"details":plain(data,"details",5,1400,true)?
    });
    if kind == "grant" {
        let amount = data["amountOTH"]
            .as_u64()
            .filter(|n| (1..=1000).contains(n))
            .ok_or("Invalid test grant")?;
        result["amountOTH"] = json!(amount);
        result["milestone"] = json!(plain(data, "milestone", 3, 180, false)?);
    } else {
        let tag = string(data, "version")?;
        if !version(tag) {
            return Err("Invalid version".into());
        }
        let height = data["height"]
            .as_u64()
            .filter(|n| (1..=9_007_199_254_740_991).contains(n))
            .ok_or("Invalid target height")?;
        result["height"] = json!(height);
        result["version"] = json!(tag);
        result["rollback"] = json!(plain(data, "rollback", 5, 320, true)?);
    }
    Ok(result)
}

fn moves(kind: &str, status: &str) -> Result<&'static [&'static str]> {
    match (kind, status) {
        ("finding", "reported") => Ok(&["triaged", "declined"]),
        ("finding", "triaged") => Ok(&["retest", "declined"]),
        ("finding", "retest") => Ok(&["resolved", "triaged"]),
        ("finding", "resolved" | "declined") => Ok(&["triaged"]),
        ("grant" | "upgrade", "draft") => Ok(&["review"]),
        ("grant" | "upgrade", "review") => Ok(&["changes", "recommended", "declined"]),
        ("grant" | "upgrade", "recommended" | "declined") => Ok(&["changes"]),
        ("grant" | "upgrade", "changes") => Ok(&[]),
        _ => Err("Invalid local status".into()),
    }
}

fn board_rows<'a>(current: &'a Value, group: &str) -> Result<&'a [Value]> {
    current[group]
        .as_array()
        .map(Vec::as_slice)
        .ok_or_else(|| "Invalid local log".into())
}
fn tester(current: &Value, id: &Value) -> Result<()> {
    if !id.is_string()
        || !board_rows(current, "testers")?
            .iter()
            .any(|r| r["id"] == *id)
    {
        return Err("Unknown tester alias".into());
    }
    Ok(())
}
fn amend(current: &Value, item: &mut Value, data: &Value, now: u64) -> Result<()> {
    let kind = string(item, "kind")?.to_owned();
    let finding = kind == "finding";
    if !matches!(kind.as_str(), "finding" | "upgrade" | "grant")
        || board_rows(item, "history")?.len() >= 40
    {
        return Err("Invalid item or local review limit reached".into());
    }
    let mut entry = if data["op"] == "revise" {
        if finding || !matches!(string(item, "status")?, "draft" | "changes") {
            return Err("Only editable proposals can be revised".into());
        }
        let keys = if kind == "grant" { GRANT } else { UPGRADE };
        fields(data, &["id"], keys)?;
        let next = proposal(&kind, data)?;
        let mut prior = json!({});
        for key in keys {
            prior[*key] = item[*key].clone();
            item[*key] = next[*key].clone();
        }
        if prior == next {
            return Err("Change at least one field".into());
        }
        item["status"] = json!("draft");
        json!({"by":item["testerId"],"note":"Draft revised","prior":prior})
    } else {
        fields(
            data,
            &["id", "reviewerId", "status", "note"],
            if finding {
                &["severity", "bounty"]
            } else {
                &[]
            },
        )?;
        tester(current, &data["reviewerId"])?;
        if data["reviewerId"] == item["testerId"] {
            return Err("Reviewer must differ from the author".into());
        }
        let status = options(data, "status", moves(&kind, string(item, "status")?)?)?;
        let mut record = json!({"by":data["reviewerId"],"note":plain(data,"note",3,420,true)?});
        if finding {
            let severity = options(data, "severity", SEVERITY)?;
            let bounty = options(data, "bounty", BOUNTIES)?;
            if status == "declined" && bounty != "ineligible" {
                return Err("Declined reports must be ineligible".into());
            }
            for (k, v) in [("severity", severity), ("bounty", bounty)] {
                record[k] = json!(v);
                item[k] = json!(v);
            }
        }
        item["status"] = json!(status);
        record
    };
    item["updated"] = json!(now);
    item["moves"] = json!(moves(&kind, string(item, "status")?)?);
    entry["status"] = item["status"].clone();
    entry["at"] = json!(now);
    item["history"]
        .as_array_mut()
        .ok_or("Missing history")?
        .push(entry);
    Ok(())
}

fn create(
    current: &Value,
    op: &str,
    group: &str,
    prefix: char,
    data: &Value,
    now: u64,
) -> Result<Value> {
    let rows = board_rows(current, group)?;
    if rows.len() >= if op == "tester" { 80 } else { 200 } {
        return Err("Local category is full".into());
    }
    let id = format!("{prefix}-{:03}", rows.len() + 1);
    let mut item = json!({"id":id,"kind":op,"created":now,"updated":now});
    if op == "tester" {
        fields(data, &["alias", "focus"], &[])?;
        let alias = plain(data, "alias", 2, 32, false)?;
        if !alias.as_bytes()[0].is_ascii_alphanumeric()
            || !alias
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b"._ -".contains(&b))
            || rows.iter().any(|t| {
                t["alias"]
                    .as_str()
                    .is_some_and(|a| a.eq_ignore_ascii_case(&alias))
            })
        {
            return Err("Invalid or duplicate alias".into());
        }
        item["alias"] = json!(alias);
        item["focus"] = json!(options(
            data,
            "focus",
            &["wallet", "network", "contracts", "apps", "review"]
        )?);
        return Ok(item);
    }
    tester(current, &data["testerId"])?;
    item["testerId"] = data["testerId"].clone();
    item["history"] = json!([]);
    if op == "finding" {
        fields(data, &["testerId", "title", "details", "severity"], &[])?;
        item["title"] = json!(plain(data, "title", 3, 90, false)?);
        item["details"] = json!(plain(data, "details", 5, 1400, true)?);
        item["severity"] = json!(options(data, "severity", SEVERITY)?);
        item["bounty"] = json!("pending");
        item["status"] = json!("reported");
    } else {
        let keys = if op == "grant" { GRANT } else { UPGRADE };
        fields(data, &["testerId"], keys)?;
        let proposed = proposal(op, data)?;
        for k in keys {
            item[*k] = proposed[*k].clone();
        }
        item["status"] = json!("draft");
    }
    item["moves"] = json!(moves(op, string(&item, "status")?)?);
    Ok(item)
}

pub(super) fn update(current: &Value, data: Value) -> Result<Value> {
    let network = string(current, "network")?;
    if !valid_hash(network) || data["network"] != network {
        return Err("Wrong network".into());
    }
    let revision = current["revision"]
        .as_u64()
        .filter(|n| *n < 9_007_199_254_740_991)
        .ok_or("Invalid log revision")?;
    if data["revision"].as_u64() != Some(revision) {
        return Err("Stale local revision".into());
    }
    let op = string(&data, "op")?;
    let now = SystemTime::now()
        .duration_since(UNIX_EPOCH)?
        .as_millis()
        .try_into()?;
    let (group, prefix) = match op {
        "tester" => ("testers", 'T'),
        "finding" => ("findings", 'F'),
        "grant" => ("grants", 'G'),
        "upgrade" => ("upgrades", 'U'),
        "review" | "revise" => {
            let id = string(&data, "id")?;
            let (group, index) = ["findings", "grants", "upgrades"]
                .into_iter()
                .find_map(|name| {
                    current[name]
                        .as_array()?
                        .iter()
                        .position(|i| i["id"] == id)
                        .map(|i| (name, i))
                })
                .ok_or("Unknown local item")?;
            let mut item = current[group][index].clone();
            amend(current, &mut item, &data, now)?;
            let mut updated = current.clone();
            let rows = updated[group].as_array_mut().ok_or("Missing local items")?;
            rows.remove(index);
            rows.insert(0, item);
            updated["revision"] = json!(revision + 1);
            return Ok(updated);
        }
        _ => return Err("Unknown local operation".into()),
    };
    let item = create(current, op, group, prefix, &data, now)?;
    let mut updated = current.clone();
    updated[group]
        .as_array_mut()
        .ok_or("Missing local category")?
        .insert(0, item);
    updated["revision"] = json!(revision + 1);
    Ok(updated)
}

#[cfg(test)]
mod tests {
    use super::*;
    fn call(log: &Value, mut data: Value) -> Result<Value> {
        data["network"] = log["network"].clone();
        data["revision"] = log["revision"].clone();
        update(log, data)
    }
    fn ready() -> Result<Value> {
        let initial = empty(&"a".repeat(64));
        let first = call(
            &initial,
            json!({"op":"tester","alias":"Alice","focus":"wallet"}),
        )?;
        assert!(
            call(
                &first,
                json!({"op":"tester","alias":"alice","focus":"apps"})
            )
            .is_err()
        );
        call(
            &first,
            json!({"op":"tester","alias":"Bob","focus":"review"}),
        )
    }
    #[test]
    fn changes_are_atomic_and_constrained_to_network_and_revision() -> Result<()> {
        let board = ready()?;
        let payload = json!({"op":"finding","network":board["network"],"revision":2,
            "testerId":"T-001","severity":"high","title":"Example","details":"Some\r\ndetails"});
        let mut wrong = payload.clone();
        wrong["network"] = json!("b".repeat(64));
        assert!(update(&board, wrong).is_err());
        let next = update(&board, payload.clone())?;
        assert!(update(&next, payload).is_err());
        assert_eq!(next["findings"][0]["details"], "Some\ndetails");
        let mut review = json!({"op":"review","id":"F-001","reviewerId":"T-001","status":"declined",
            "severity":"low","bounty":"candidate","note":"Reviewed"});
        assert!(call(&next, review.clone()).is_err());
        review["reviewerId"] = json!("T-002");
        assert!(call(&next, review.clone()).is_err());
        review["bounty"] = json!("ineligible");
        let done = call(&next, review)?;
        assert_eq!(done["findings"][0]["history"][0]["status"], "declined");
        assert_eq!(next["findings"][0]["status"], "reported");
        Ok(())
    }
    #[test]
    fn grants_and_versions_require_valid_revisions_and_keep_history() -> Result<()> {
        assert!(version("0.1.99999"));
        for bad in ["01.0.1", "0.0", "0.0.100000", "1.0.0x"] {
            assert!(!version(bad));
        }
        let board = ready()?;
        let valid = json!({"op":"grant","testerId":"T-001","title":"Grant","milestone":"First","details":"Long enough","amountOTH":5});
        let next = call(&board, valid)?;
        let mut edit = json!({"op":"revise","id":"G-001","title":"Grant","milestone":"First","details":"Long enough","amountOTH":5});
        assert!(call(&next, edit.clone()).is_err());
        edit["amountOTH"] = json!(1001);
        assert!(call(&next, edit.clone()).is_err());
        edit["amountOTH"] = json!(35);
        let changed = call(&next, edit)?;
        assert_eq!(changed["grants"][0]["history"][0]["prior"]["amountOTH"], 5);
        assert_eq!(changed["grants"][0]["amountOTH"], 35);
        assert!(
            call(
                &board,
                json!({"op":"tester","alias":"Ai\u{2067}","focus":"apps"})
            )
            .is_err()
        );
        Ok(())
    }
}
