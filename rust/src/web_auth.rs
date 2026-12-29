//! Short-lived, read-only wallet possession proofs. No transaction, relay,
//! pairing or administrative handler consumes these session handles.
use crate::{Result, transfer::address_from_bytes, valid_hash, verify::verify_envelope};
use data_encoding::BASE64;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{
    collections::BTreeMap,
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};

const CHALLENGE_MS: u64 = 120_000;
const SESSION_MS: u64 = 600_000;
const CAPACITY: usize = 256;
const STATEMENT: &str =
    "Sign in to this Orethium node for a read-only session. No spending permission.";

pub(super) fn accepts(path: &str) -> bool {
    matches!(
        path,
        "/api/auth/challenge" | "/api/auth/verify" | "/api/auth/session" | "/api/auth/logout"
    )
}

fn clock() -> Result<u64> {
    Ok(SystemTime::now()
        .duration_since(UNIX_EPOCH)?
        .as_millis()
        .try_into()?)
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct Applicant {
    address: String,
    public_key: String,
}

// Wire order must match proofBytes in proof-format.ts, independent of the
// caller's JSON field order. Only the issued challenge is ever serialized.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Challenge {
    format: &'static str,
    network: String,
    origin: String,
    address: String,
    public_key: String,
    created_at: u64,
    nonce: String,
    message: &'static str,
    file: (),
}

impl Challenge {
    fn bytes(&self) -> Result<Vec<u8>> {
        let mut bytes = b"OTH/v1/login\0".to_vec();
        serde_json::to_writer(&mut bytes, self)?;
        Ok(bytes)
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Verification {
    proof: Value,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Handle {
    session: String,
}

struct Timed<T> {
    created: u64,
    start: Instant,
    data: T,
}
impl<T> Timed<T> {
    fn new(data: T, created: u64) -> Self {
        Self {
            created,
            start: Instant::now(),
            data,
        }
    }
    fn live(&self, now: u64, limit: u64) -> bool {
        now.checked_sub(self.created).is_some_and(|d| d < limit)
            && self.start.elapsed() < Duration::from_millis(limit)
    }
}

#[derive(Default)]
pub(super) struct Identity {
    pending: BTreeMap<String, Timed<Challenge>>,
    sessions: BTreeMap<String, Timed<Value>>,
}

impl Identity {
    pub(super) fn handle(
        &mut self,
        port: u16,
        network: &str,
        path: &str,
        body: &[u8],
    ) -> Result<Value> {
        if !valid_hash(network) || body.len() > 64 * 1024 {
            return Err("Invalid login request".into());
        }
        let origin = format!("http://127.0.0.1:{port}");
        let now = clock()?;
        self.pending
            .retain(|_, entry| entry.live(now, CHALLENGE_MS));
        self.sessions.retain(|_, entry| entry.live(now, SESSION_MS));
        match path {
            "/api/auth/challenge" => {
                if self.pending.len() >= CAPACITY || body.len() > 4096 {
                    return Err("Challenge capacity reached".into());
                }
                let Applicant {
                    address,
                    public_key,
                } = serde_json::from_slice(body)?;
                let key = BASE64.decode(public_key.as_bytes())?;
                if key.len() != 2001
                    || key[0] != 4
                    || BASE64.encode(&key) != public_key
                    || address_from_bytes(&key)? != address
                {
                    return Err("A matching Suite 04 address is required".into());
                }
                let nonce = super::capability()?;
                let challenge = Challenge {
                    format: "OTH-LOGIN-1",
                    network: network.into(),
                    origin,
                    address,
                    public_key,
                    created_at: now,
                    nonce: nonce.clone(),
                    message: STATEMENT,
                    file: (),
                };
                let out = json!({"challenge":challenge,"expiresAt":now+CHALLENGE_MS});
                self.pending.insert(nonce, Timed::new(challenge, now));
                Ok(out)
            }
            "/api/auth/verify" => {
                let Verification { mut proof } = serde_json::from_slice(body)?;
                let nonce = proof["nonce"]
                    .as_str()
                    .filter(|s| valid_hash(s))
                    .ok_or("Missing nonce")?;
                // Consume a challenge before checking any signature or claims.
                let pending = self.pending.remove(nonce).ok_or("Unknown challenge")?;
                let issued = &pending.data;
                let signature = proof
                    .as_object_mut()
                    .and_then(|p| p.remove("signature"))
                    .ok_or("Missing proof")?;
                let signature = signature.as_str().ok_or("Invalid proof")?;
                if issued.network != network
                    || issued.origin != origin
                    || proof != serde_json::to_value(issued)?
                    || self.sessions.len() >= CAPACITY
                {
                    return Err("Invalid challenge".into());
                }
                let wire = BASE64.decode(signature.as_bytes())?;
                if BASE64.encode(&wire) != signature {
                    return Err("Invalid signature".into());
                }
                verify_envelope(
                    &BASE64.decode(issued.public_key.as_bytes())?,
                    &issued.bytes()?,
                    &wire,
                )?;
                let verified = clock()?;
                if !pending.live(verified, CHALLENGE_MS) {
                    return Err("Expired proof".into());
                }
                let token = super::capability()?;
                let mut info = json!({"address":issued.address,"origin":origin,"network":network,
                    "expiresAt":verified+SESSION_MS,"scope":"identity:read"});
                self.sessions
                    .insert(token.clone(), Timed::new(info.clone(), verified));
                info["session"] = Value::String(token);
                Ok(info)
            }
            "/api/auth/session" | "/api/auth/logout" => {
                let Handle { session } = serde_json::from_slice(body)?;
                let info = &self.sessions.get(&session).ok_or("No session")?.data;
                if info["network"] != network || info["origin"] != origin {
                    return Err("Wrong session".into());
                }
                if path == "/api/auth/logout" {
                    self.sessions.remove(&session);
                    Ok(json!({"signedOut":true}))
                } else {
                    Ok(info.clone())
                }
            }
            _ => Err("Unknown identity method".into()),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::HybridSigningKey;

    fn sign(
        service: &mut Identity,
        key: &HybridSigningKey,
        network: &str,
        tamper: Option<usize>,
    ) -> Result<Vec<u8>> {
        let body = serde_json::to_vec(
            &json!({"address":key.address()?,"publicKey":BASE64.encode(&key.public_key())}),
        )?;
        let reply = service.handle(20025, network, "/api/auth/challenge", &body)?;
        let mut proof = reply["challenge"].clone();
        let challenge = &service.pending[proof["nonce"].as_str().unwrap()].data;
        let bytes = challenge.bytes()?;
        // Check JS property order as well as domain separation.
        assert!(bytes.starts_with(b"OTH/v1/login\0{\"format\":\"OTH-LOGIN-1\",\"network\":"));
        let mut signature = key.sign_envelope(&bytes)?;
        if let Some(i) = tamper {
            signature[i] ^= 1;
        }
        proof["signature"] = json!(BASE64.encode(&signature));
        Ok(serde_json::to_vec(&json!({"proof":proof}))?)
    }

    #[test]
    fn login_is_one_use_and_bound_to_both_signatures_origin_and_network() -> Result<()> {
        let mut s = Identity::default();
        let key = HybridSigningKey::generate()?;
        let network = "e".repeat(64);
        for i in [1, 38973] {
            let bad = sign(&mut s, &key, &network, Some(i))?;
            assert!(s.handle(20025, &network, "/api/auth/verify", &bad).is_err());
            assert!(s.pending.is_empty() && s.sessions.is_empty());
        }
        let first = sign(&mut s, &key, &network, None)?;
        assert!(
            s.handle(20026, &network, "/api/auth/verify", &first)
                .is_err()
        );
        assert!(
            s.handle(20025, &network, "/api/auth/verify", &first)
                .is_err()
        );
        let good = sign(&mut s, &key, &network, None)?;
        let session = s.handle(20025, &network, "/api/auth/verify", &good)?;
        assert_eq!(session["address"], key.address()?);
        assert_eq!(session["scope"], "identity:read");
        assert!(
            s.handle(20025, &network, "/api/auth/verify", &good)
                .is_err()
        );
        let handle = serde_json::to_vec(&json!({"session":session["session"]}))?;
        assert!(
            s.handle(20025, &"f".repeat(64), "/api/auth/session", &handle)
                .is_err()
        );
        assert!(
            s.handle(20025, &network, "/api/auth/session", &handle)?
                .get("session")
                .is_none()
        );
        assert!(s.handle(20025, &network, "/api/submit", &handle).is_err());
        s.handle(20025, &network, "/api/auth/logout", &handle)?;
        assert!(
            s.handle(20025, &network, "/api/auth/session", &handle)
                .is_err()
        );
        Ok(())
    }

    #[test]
    fn identity_deadlines_reject_rollback_and_exact_expiration() {
        let row = Timed::new((), 42);
        assert!(!row.live(41, CHALLENGE_MS));
        assert!(row.live(42 + CHALLENGE_MS - 1, CHALLENGE_MS));
        assert!(!row.live(42 + CHALLENGE_MS, CHALLENGE_MS));
        assert!(!row.live(42 + SESSION_MS, SESSION_MS));
    }
}
