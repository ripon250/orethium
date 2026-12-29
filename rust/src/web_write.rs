//! First-party form requests have a narrow adapter over the same pinned
//! gateway used by the native wallet. No request here holds signing authority.
use super::{Portal, Query, gateway, web_auth};
use crate::{Result, execution, valid_hash};
use serde::Deserialize;
use serde_json::{Value, json};

pub(super) fn post(path: &str) -> bool {
    matches!(
        path,
        "/api/simulate" | "/api/submit" | "/api/contracts/verify" | "/api/checkpoint"
    ) || web_auth::accepts(path)
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Batch {
    tip: String,
    txs: Vec<Value>,
}

fn signed_query(bytes: &[u8], simulation: bool) -> Result<Query> {
    let Batch { tip, txs } = serde_json::from_slice(bytes)?;
    if !valid_hash(&tip) || !(1..=48).contains(&txs.len()) {
        return Err("Expected a verified tip and 1 to 48 signed transactions".into());
    }
    let method = if simulation {
        "oth_simulateActions"
    } else {
        "oth_submitActions"
    };
    Ok(Query {
        jsonrpc: "2.0".into(),
        method: method.into(),
        id: 1,
        params: vec![Value::String(tip), Value::Array(txs)],
    })
}

fn error(status: u16, message: &str) -> (u16, Value) {
    (status, json!({"error":message}))
}

fn projection(reply: Value, simulation: bool) -> Result<(u16, Value)> {
    if let Some(failure) = reply.get("error") {
        return Ok(match failure["code"].as_i64() {
            Some(-32001 | -32002) => error(503, "Verified network unavailable"),
            Some(-32003) => error(
                409,
                "The network advanced. Refresh and review the action again.",
            ),
            Some(-32004) => error(
                503,
                "Finality uncertain. Check the original IDs in Explorer before retrying.",
            ),
            Some(-32005) => error(400, "Simulation rejected. No transaction was submitted."),
            Some(-32006) => error(
                400,
                "Local verification failed. No transaction was submitted.",
            ),
            _ => error(
                400,
                "Expected a supported, signed Suite 04 transaction batch",
            ),
        });
    }
    let value = reply.get("result").ok_or("Missing result")?;
    if simulation {
        if value["simulation"] != true || value["submitted"] != false {
            return Err("Invalid simulation response".into());
        }
        return Ok((200, value.clone()));
    }
    // The browser separately verifies the certificate at /api/block/:height
    // and compares all signed transaction IDs, signatures and the parent tip.
    let head = &value["head"];
    let rows = value["ids"].as_array().ok_or("Missing confirmed IDs")?;
    if head["height"].as_u64().is_none()
        || !head["tip"].as_str().is_some_and(valid_hash)
        || rows.is_empty()
    {
        return Err("Missing certified head".into());
    }
    Ok((
        200,
        json!({
            "height":head["height"], "hash":head["tip"],
            "txs":rows.iter().map(|id|json!({"id":id})).collect::<Vec<_>>()
        }),
    ))
}

fn inspect(state: &Value, body: &[u8]) -> Result<Value> {
    if body.len() > 2048 {
        return Err("Module inspection request too large".into());
    }
    let request: Value = serde_json::from_slice(body)?;
    if !request.as_object().is_some_and(|fields| {
        fields
            .keys()
            .all(|k| matches!(k.as_str(), "id" | "code" | "input"))
    }) {
        return Err("Unexpected verification fields".into());
    }
    let id = request["id"].as_str().ok_or("Missing ID")?;
    // Distinguish omitted fields from null and empty user-supplied bytecode.
    let code = request
        .get("code")
        .map(|v| v.as_str().ok_or("Expected module bytes"))
        .transpose()?;
    let input = request
        .get("input")
        .map(|v| -> Result<i32> { Ok(i32::try_from(v.as_i64().ok_or("Expected integer input")?)?) })
        .transpose()?;
    execution::inspect_contract(state, id, code, input)
}

pub(super) fn handle(app: &mut Portal, path: &str, body: &[u8]) -> Result<(u16, Value)> {
    match path {
        "/api/simulate" | "/api/submit" => {
            let simulation = path == "/api/simulate";
            let Ok(query) = signed_query(body, simulation) else {
                return Ok(error(
                    400,
                    "Include the current verified tip and 1 to 48 signed transactions",
                ));
            };
            // The gateway compares the caller's tip after refresh and verifies
            // both envelope signatures. The write is dispatched at most once.
            app.expire();
            // A single mining claim updates the existing paired worker's
            // accounting after certification. All other browser batches may
            // additionally use the first-party wallet's signed operations.
            let reply = if !simulation
                && query.params[1]
                    .as_array()
                    .is_some_and(|rows| rows.len() == 1 && rows[0]["action"]["type"] == "mine")
            {
                app.rpc(&serde_json::to_vec(
                    &json!({"jsonrpc":"2.0","method":query.method,
                    "id":query.id,"params":query.params}),
                )?)?
            } else {
                gateway::submit_wallet(&mut app.sources, query)
            };
            projection(reply, simulation)
        }
        "/api/contracts/verify" => {
            if app.sources.refresh().is_err() {
                return Ok(error(503, "Verified network unavailable"));
            }
            Ok(match inspect(app.sources.replica.state(), body) {
                Ok(value) => (200, value),
                Err(_) => error(400, "Unknown contract, invalid module or input"),
            })
        }
        "/api/checkpoint" => Ok(error(
            409,
            "The Rust network requires a signed transaction to produce a block.",
        )),
        _ if web_auth::accepts(path) => {
            let network = app.sources.replica.progress()?.network;
            Ok(match app.auth.handle(app.port, &network, path, body) {
                Ok(value) => (200, value),
                Err(_) => error(400, "Invalid, expired or already used sign-in request"),
            })
        }
        _ => Ok(error(404, "Unknown route")),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn writes_require_explicit_tip_and_reject_other_authorities() -> Result<()> {
        assert!(post("/api/submit"));
        assert!(!post("/api/submit?network=other"));
        assert!(!post("/api/validator"));
        assert!(!post("/api/mining/worker"));
        let tip = "a".repeat(64);
        for bad in [
            json!({"txs":[{}]}),
            json!({"tip":tip, "txs":[]}),
            json!({"tip":"ABCD","txs":[{}]}),
            json!({"tip":tip, "txs":[{}], "secret":"unexpected"}),
            json!({"tip":tip, "txs":vec![Value::Null;49]}),
        ] {
            assert!(signed_query(&serde_json::to_vec(&bad)?, false).is_err());
        }
        let body = serde_json::to_vec(&json!({"tip":tip,"txs":[{"id":"original"}]}))?;
        let sim = signed_query(&body, true)?;
        let real = signed_query(&body, false)?;
        assert_eq!(sim.method, "oth_simulateActions");
        assert_eq!(real.method, "oth_submitActions");
        assert_eq!(sim.params, real.params);
        assert_eq!(sim.params[0], tip);
        assert_eq!(sim.params[1][0]["id"], "original");
        Ok(())
    }

    #[test]
    fn receipts_keep_order_and_never_report_uncertain_finality() -> Result<()> {
        let hash = "7".repeat(64);
        let reply = json!({"result":{"head":{"tip":hash,"height":12},"ids":["B","A"]}});
        assert!(projection(reply.clone(), true).is_err());
        let (code, receipt) = projection(reply, false)?;
        assert_eq!(code, 200);
        assert_eq!(
            receipt,
            json!({"hash":hash,"height":12,"txs":[{"id":"B"},{"id":"A"}]})
        );
        for (err, status) in [(-32003, 409), (-32004, 503), (-32005, 400), (-32006, 400)] {
            let (code, reply) = projection(json!({"error":{"code":err}}), false)?;
            assert_eq!(code, status);
            assert!(reply.get("hash").is_none());
        }
        Ok(())
    }
}
