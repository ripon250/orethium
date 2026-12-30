//! Bounded local JSON-RPC. A source supplies data, never the trusted genesis.
//! Every state response is produced by the Rust certificate and execution engine.
use crate::{Client, Result, valid_address, valid_hash, validator::Replica};
use serde::Deserialize;
use serde_json::{Value, json};
use std::collections::BTreeSet;
use std::io::{self, BufRead, Read, Write};

#[cfg(feature = "node")]
#[path = "explorer.rs"]
mod dashboard;
#[cfg(feature = "node")]
pub use dashboard::explorer;
#[cfg(feature = "node")]
#[path = "portal.rs"]
mod application;
#[cfg(feature = "node")]
#[path = "web_market_archive.rs"]
mod web_market_archive;
#[cfg(feature = "node")]
#[path = "web_state.rs"]
pub(crate) mod web_state;
#[cfg(feature = "node")]
pub use application::{portal, site};

#[cfg(feature = "node")]
#[path = "reader.rs"]
mod gateway;
#[cfg(feature = "node")]
pub use gateway::{reader, writer};

#[path = "recent.rs"]
mod recent;
pub(crate) use recent::Recent;

const REQUEST_LIMIT: u64 = 2048;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Query {
    jsonrpc: String,
    id: u32,
    method: String,
    #[serde(default)]
    params: Vec<Value>,
}

fn ports(list: &str) -> Result<Vec<u16>> {
    parse_ports(list, 4)
}

#[cfg(feature = "node")]
fn site_ports(list: &str) -> Result<Vec<u16>> {
    parse_ports(list, 7)
}

fn parse_ports(list: &str, maximum: usize) -> Result<Vec<u16>> {
    let mut seen = BTreeSet::new();
    let mut out = Vec::new();
    for raw in list.split(',') {
        let port: u16 = raw.parse()?;
        if port == 0 || port.to_string() != raw || !seen.insert(port) || out.len() >= maximum {
            return Err(format!("Supply 1 to {maximum} distinct loopback ports").into());
        }
        out.push(port);
    }
    Ok(out)
}

/// Each source is a local node or an authenticated peer's local gateway.
/// State survives failover. A lagging source cannot undo any accepted block.
struct Sources {
    clients: Vec<Client>,
    replica: Replica,
    pin: String,
}

impl Sources {
    fn new(pin: &str, list: &str) -> Result<Self> {
        Self::connect(pin, ports(list)?)
    }

    #[cfg(feature = "node")]
    fn new_site(pin: &str, list: &str) -> Result<Self> {
        let sources = Self::connect(pin, site_ports(list)?)?;
        if sources.clients.len() > sources.replica.progress()?.leader_order.len() {
            return Err("More service sources than enrolled validator seats".into());
        }
        Ok(sources)
    }

    fn connect(pin: &str, ports: Vec<u16>) -> Result<Self> {
        if !valid_hash(pin) {
            return Err("Provide an independent genesis hash".into());
        }
        // Bound loopback stalls per HTTP exchange. Pinned enrollment makes
        // several requests before we can move to the next archive.
        let clients: Vec<_> = ports
            .into_iter()
            .map(|port| Client::with_timeout(port, std::time::Duration::from_secs(2)))
            .collect();
        let mut replica = clients
            .iter()
            .find_map(|client| Replica::connect(client, pin).ok())
            .ok_or("No source with the trusted genesis")?;
        replica.recent = Some(Recent::default());
        Ok(Self {
            clients,
            replica,
            pin: pin.to_owned(),
        })
    }

    fn refresh(&mut self) -> Result<u16> {
        let progress = self.replica.progress()?;
        let mut peers = Vec::new();
        for (idx, client) in self.clients.iter().enumerate() {
            if let Ok(status) = client.status_pinned(&self.pin)
                && status.validator_suite == Some(4)
                && status.network == progress.network
                && status.height >= progress.height
                && (status.height != progress.height || status.tip == progress.tip)
            {
                peers.push((status.height, idx));
            }
        }
        peers.sort_by_key(|(height, _)| std::cmp::Reverse(*height));
        for (_, idx) in peers {
            if self.replica.sync(&self.clients[idx]).is_ok() {
                #[cfg(feature = "node")]
                if let Some(history) = self.replica.website.as_deref_mut() {
                    history.reader_port = Some(self.clients[idx].port);
                }
                return Ok(self.clients[idx].port);
            }
        }
        Err("No synchronized source".into())
    }

    fn request(&mut self, frame: &[u8]) -> Value {
        let Ok(query) = serde_json::from_slice::<Query>(frame) else {
            return failure(None, -32600, "Invalid request");
        };
        self.read_query(query, true)
    }

    // The caller may omit a refresh only for subsequent reads of the same
    // locked, freshly verified view. No write methods are dispatched here.
    fn read_query(&mut self, query: Query, refresh: bool) -> Value {
        let id = Some(query.id);
        if query.jsonrpc != "2.0" {
            return failure(id, -32600, "JSON-RPC 2.0 required");
        }
        let method = query.method.as_str();
        let params = query.params.as_slice();
        if !matches!(
            method,
            "oth_getHead"
                | "oth_getOverview"
                | "oth_getAccount"
                | "oth_getSupply"
                | "oth_getStake"
                | "oth_getValidators"
                | "oth_listTokens"
                | "oth_listRecords"
                | "oth_getToken"
                | "oth_portfolio"
                | "oth_getAccounts"
                | "oth_listNfts"
                | "oth_getContract"
                | "oth_recentBlocks"
                | "oth_getReceiptSummary"
                | "oth_reconcileTransfers"
                | "oth_getActivity"
                | "oth_getMining"
        ) {
            return failure(id, -32601, "Unknown method");
        }
        if refresh && self.refresh().is_err() {
            return failure(id, -32001, "No verified source at the current tip");
        }
        let Ok(progress) = self.replica.progress() else {
            return failure(id, -32002, "No verified head");
        };
        let result = match (method, params) {
            ("oth_getHead", []) => json!({"head":progress}),
            #[cfg(feature = "node")]
            ("oth_getOverview", []) => {
                // One refresh and one immutable tip for the entire landing page.
                let state = self.replica.state();
                let Some(index) = self.replica.recent.as_ref() else {
                    return failure(id, -32002, "History index unavailable");
                };
                let Ok(mut view) = index.query(&progress, "oth_recentBlocks", &[json!(12)]) else {
                    return failure(id, -32002, "Recent history unavailable");
                };
                let Ok(stake) = crate::views::state_query(&self.replica, "oth_getStake", &[])
                else {
                    return failure(id, -32002, "Stake data unavailable");
                };
                let Ok(emission) = crate::node::http::emission(state) else {
                    return failure(id, -32002, "Mining data unavailable");
                };
                view["stake"] = stake;
                view["emission"] = emission;
                view["supply"] =
                    json!({"cap":state["supply"],"issued":state["issued"],"decimals":6});
                view["suite"] = json!(4);
                view["publicLaunch"] = json!(false);
                view
            }
            ("oth_getAccount", [Value::String(address)]) if valid_address(address) => {
                let Ok(row) = self.replica.account(address) else {
                    return failure(id, -32602, "Invalid account");
                };
                json!({"head":progress,"account":row})
            }
            ("oth_getSupply", []) => {
                let state = self.replica.state();
                json!({"head":progress,"supply":{"cap":state["supply"],"issued":state["issued"],"decimals":6}})
            }
            #[cfg(feature = "node")]
            ("oth_getMining", []) => {
                let state = self.replica.state();
                let Ok(emission) = crate::node::http::emission(state) else {
                    return failure(id, -32002, "Mining data unavailable");
                };
                json!({"head":progress,"emission":emission,"epoch":state["economy"]["epoch"],"bits":state["difficulty"]["bits"].as_u64().unwrap_or(18)})
            }
            (
                "oth_recentBlocks"
                | "oth_getActivity"
                | "oth_getReceiptSummary"
                | "oth_reconcileTransfers",
                _,
            ) => {
                let Some(recent) = self.replica.recent.as_ref() else {
                    return failure(id, -32002, "Missing index");
                };
                let Ok(result) = recent.query(&progress, method, params) else {
                    return failure(id, -32602, "Invalid history query");
                };
                result
            }
            _ => {
                let Ok(result) = crate::views::state_query(&self.replica, method, params) else {
                    return failure(id, -32602, "Invalid parameters");
                };
                result
            }
        };
        json!({"jsonrpc":"2.0","id":id,"result":result})
    }
}

fn failure(id: Option<u32>, code: i32, message: &str) -> Value {
    json!({"jsonrpc":"2.0","id":id,"error":{"code":code,"message":message}})
}

/// One request per line. No fallback to unverified status or account endpoints.
pub fn serve(pin: &str, list: &str) -> Result<()> {
    let mut source = Sources::new(pin, list)?;
    let mut input = io::stdin().lock();
    let mut output = io::stdout().lock();
    loop {
        let mut frame = Vec::new();
        let n = input
            .by_ref()
            .take(REQUEST_LIMIT + 1)
            .read_until(b'\n', &mut frame)?;
        if n == 0 {
            return Ok(());
        }
        if n as u64 > REQUEST_LIMIT || frame.last() != Some(&b'\n') {
            return Err("Oversized or incomplete RPC frame".into());
        }
        serde_json::to_writer(&mut output, &source.request(&frame))?;
        output.write_all(b"\n")?;
        output.flush()?;
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn only_distinct_local_ports() {
        assert_eq!(ports("19748,19749").unwrap(), vec![19748, 19749]);
        for bad in [
            "",
            "00",
            "0",
            "1,1",
            "1,2,3,4,5",
            "080",
            "+80",
            "65536",
            "localhost:80",
            "80\n",
        ] {
            assert!(ports(bad).is_err());
        }
    }
    #[cfg(feature = "node")]
    #[test]
    fn extended_ports_for_enrolled_network_services_only() {
        let list = "19801,19802,19803,19804,19805,19806,19807";
        assert!(ports(list).is_err());
        assert_eq!(site_ports(list).unwrap().len(), 7);
        assert!(site_ports(&format!("{list},19808")).is_err());
        for bad in [
            "19801,19801",
            "0",
            "019801",
            "",
            "65536",
            "19801,",
            "localhost:19801",
        ] {
            assert!(site_ports(bad).is_err());
        }
    }
    #[test]
    fn reject_untrusted_parameters() {
        for bad in [
            r#"{"jsonrpc":"2.0","method":"oth_getHead","id":1,"id":2}"#,
            r#"{"jsonrpc":"2.0","method":"oth_getHead","id":0,"url":"http://example.invalid"}"#,
            r#"{"jsonrpc":"2.0","method":"oth_getHead","id":-1}"#,
        ] {
            assert!(serde_json::from_str::<Query>(bad).is_err());
        }
    }
}
