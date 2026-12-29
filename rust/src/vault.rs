//! Local operator key containers. No password, seed or decrypted object crosses the RPC boundary.
use crate::{
    HybridSigningKey, Result, execution, mesh, quorum_for, validator::Replica, verify::digest,
    wallet::key_from_seed,
};
use aes_gcm::{
    Aes256Gcm, KeyInit, Nonce,
    aead::{Aead, Payload},
};
use argon2::{Algorithm, Argon2, Params, Version};
use data_encoding::BASE64;
use rand::{TryRng, rngs::SysRng};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{
    collections::BTreeSet,
    fs::{self, File, OpenOptions},
    io::{self, BufRead, IsTerminal, Read, Write},
    path::Path,
};
use zeroize::Zeroizing;

const HEADER: &[u8] = b"OTH/SEAT/1\0";
pub(crate) const KEY_BYTES: usize = 104;
const MATERIAL: usize = KEY_BYTES + 32;

#[derive(Serialize, Deserialize, Clone)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub(crate) struct Enrollment {
    pub genesis: Value,
    pub pin: String,
    pub first_port: u16,
    pub transport_keys: Vec<String>,
}
impl Enrollment {
    pub fn commitment(&self) -> Result<String> {
        digest("NATIVE-ENROLLMENT", &serde_json::to_value(self)?)
    }
    pub fn keys(&self) -> Result<Vec<String>> {
        Ok(serde_json::from_value(
            self.genesis["validatorKeys"].clone(),
        )?)
    }
    pub fn load(dir: &Path, expected: &str) -> Result<Self> {
        let file = File::open(dir.join("committee.json"))?;
        if file.metadata()?.len() > 65536 {
            return Err("Oversized committee".into());
        }
        let cfg: Self = serde_json::from_reader(file.take(65537))?;
        if cfg.commitment()? != expected {
            return Err("Wrong enrollment commitment".into());
        }
        let keys = cfg.keys()?;
        quorum_for(keys.len())?;
        validate_ports(cfg.first_port, keys.len())?;
        if cfg.transport_keys.len() != keys.len()
            || cfg.transport_keys.iter().collect::<BTreeSet<_>>().len() != keys.len()
        {
            return Err("Invalid transport enrollment".into());
        }
        for k in &cfg.transport_keys {
            let bytes = BASE64.decode(k.as_bytes())?;
            if bytes.len() != 44 || BASE64.encode(&bytes) != *k {
                return Err("Noncanonical transport key".into());
            }
        }
        let treasury = cfg.genesis["treasury"].as_str().ok_or("Missing treasury")?;
        if cfg.genesis != execution::genesis(treasury, &keys)? {
            return Err("Unexpected genesis allocation".into());
        }
        Replica::from_genesis(&cfg.pin, cfg.genesis.clone())?;
        Ok(cfg)
    }
    pub fn peer(&self, id: u8) -> u16 {
        self.first_port + u16::from(id) - 1
    }
    pub fn api(&self, id: u8) -> u16 {
        self.peer(id) + 10
    }
}

fn validate_ports(port: u16, count: usize) -> Result<()> {
    if port < 1024 || usize::from(port) + 10 + count > 65536 {
        return Err("Invalid loopback port range".into());
    }
    Ok(())
}
pub(crate) fn read_password() -> Result<Zeroizing<Vec<u8>>> {
    if io::stdin().is_terminal() {
        return Err(
            "Pipe a fresh passphrase from a trusted secret manager via standard input".into(),
        );
    }
    let mut secret = Zeroizing::new(Vec::with_capacity(1026));
    io::stdin()
        .lock()
        .take(1026)
        .read_until(b'\n', &mut secret)?;
    if secret.ends_with(b"\n") {
        secret.pop();
    }
    if secret.ends_with(b"\r") {
        secret.pop();
    }
    if !(20..=1024).contains(&secret.len()) || secret.contains(&0) {
        return Err("Require 20 to 1024 passphrase bytes".into());
    }
    Ok(secret)
}

fn cipher(pass: &[u8], salt: &[u8]) -> Result<Aes256Gcm> {
    let mut key = Zeroizing::new([0u8; 32]);
    let params =
        Params::new(65536, 3, 1, Some(key.len())).map_err(|_| "Invalid password parameters")?;
    Argon2::new(Algorithm::Argon2id, Version::V0x13, params)
        .hash_password_into(pass, salt, key.as_mut())
        .map_err(|_| "Vault derivation failed")?;
    Aes256Gcm::new_from_slice(key.as_ref()).map_err(|_| "Vault key unavailable".into())
}
fn random<const N: usize>() -> Result<Zeroizing<[u8; N]>> {
    let mut b = Zeroizing::new([0; N]);
    SysRng
        .try_fill_bytes(b.as_mut())
        .map_err(|_| "System entropy unavailable")?;
    Ok(b)
}
pub(crate) fn create(path: &Path, bytes: &[u8]) -> Result<()> {
    let mut options = OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let mut f = options.open(path)?;
    f.write_all(bytes)?;
    f.sync_all()?;
    Ok(())
}
fn directory(path: &Path) -> Result<()> {
    let builder = fs::DirBuilder::new();
    #[cfg(unix)]
    let builder = {
        use std::os::unix::fs::DirBuilderExt;
        let mut b = builder;
        b.mode(0o700);
        b
    };
    builder.create(path)?;
    Ok(())
}
fn seal(data: &[u8], pass: &[u8], seat: u8, commitment: &str) -> Result<Vec<u8>> {
    let salt = random::<16>()?;
    let iv = random::<12>()?;
    let aad = format!("OTH/VAULT/1/{commitment}/{seat}");
    let encrypted = cipher(pass, salt.as_ref())?
        .encrypt(
            Nonce::from_slice(iv.as_ref()),
            Payload {
                msg: data,
                aad: aad.as_bytes(),
            },
        )
        .map_err(|_| "Vault sealing failed")?;
    Ok([HEADER, &[seat], salt.as_ref(), iv.as_ref(), &encrypted].concat())
}
pub(crate) struct Identity {
    pub id: u8,
    pub signer: HybridSigningKey,
    pub transport: Zeroizing<[u8; 32]>,
}
pub(crate) fn open(dir: &Path, cfg: &Enrollment, pass: &[u8]) -> Result<Identity> {
    let mut raw = Vec::new();
    File::open(dir.join("identity.oth"))?
        .take(512)
        .read_to_end(&mut raw)?;
    if raw.len() != HEADER.len() + 1 + 16 + 12 + MATERIAL + 16 || !raw.starts_with(HEADER) {
        return Err("Invalid identity header".into());
    }
    let b = &raw[HEADER.len()..];
    let seat = b[0];
    if usize::from(seat) > cfg.transport_keys.len() {
        return Err("Invalid validator seat".into());
    }
    let aad = format!("OTH/VAULT/1/{}/{seat}", cfg.commitment()?);
    let key = Zeroizing::new(
        cipher(pass, &b[1..17])?
            .decrypt(
                Nonce::from_slice(&b[17..29]),
                Payload {
                    msg: &b[29..],
                    aad: aad.as_bytes(),
                },
            )
            .map_err(|_| "Cannot unlock identity")?,
    );
    let signer = key_from_seed(&key[..KEY_BYTES])?;
    let mut transport = Zeroizing::new([0u8; 32]);
    transport.copy_from_slice(&key[KEY_BYTES..]);
    if seat == 0 {
        if cfg.genesis["treasury"] != signer.address()? {
            return Err("Wrong treasury".into());
        }
    } else {
        let index = usize::from(seat) - 1;
        if cfg.keys()?[index] != BASE64.encode(&signer.public_key())
            || mesh::transport_public_key(&transport)? != cfg.transport_keys[index]
        {
            return Err("Identity mismatch".into());
        }
    }
    Ok(Identity {
        id: seat,
        signer,
        transport,
    })
}

/// Creates an isolated development committee, not a public enrollment ceremony.
pub(crate) fn init(dir: &Path, count: usize, base: u16, pass: &[u8]) -> Result<Value> {
    quorum_for(count)?;
    validate_ports(base, count)?;
    let mut material = Vec::new();
    let mut public = Vec::new();
    let mut transports = Vec::new();
    let treasury = random::<MATERIAL>()?;
    let account = key_from_seed(&treasury[..KEY_BYTES])?.address()?;
    material.push(treasury);
    for _ in 0..count {
        let bytes = random::<MATERIAL>()?;
        let signer = key_from_seed(&bytes[..KEY_BYTES])?;
        public.push(BASE64.encode(&signer.public_key()));
        transports.push(mesh::transport_public_key(
            (&bytes[KEY_BYTES..]).try_into()?,
        )?);
        material.push(bytes);
    }
    let genesis = execution::genesis(&account, &public)?;
    let pin = digest(
        "GENESIS",
        &json!({"keys":public,"block":{"height":0,"timestamp":0,"prevHash":"0".repeat(64),"txs":[],"stateRoot":execution::state_root(&genesis)?}}),
    )?;
    Replica::from_genesis(&pin, genesis.clone())?;
    let roster = Enrollment {
        genesis,
        pin,
        first_port: base,
        transport_keys: transports,
    };
    let commitment = roster.commitment()?;
    let config = serde_json::to_vec(&roster)?;
    directory(dir)?;
    for (seat, bytes) in material.into_iter().enumerate() {
        let name = if seat == 0 {
            "treasury".to_owned()
        } else {
            format!("seat-{seat}")
        };
        let path = dir.join(name);
        directory(&path)?;
        create(
            &path.join("identity.oth"),
            &seal(bytes.as_ref(), pass, seat as u8, &commitment)?,
        )?;
        create(&path.join("committee.json"), &config)?;
        if seat != 0 {
            crate::journal::initialize(&path, seat as u8, &commitment)?;
        }
    }
    create(&dir.join("committee.json"), &config)?;
    Ok(
        json!({"commitment":commitment,"genesis":roster.pin,"treasury":account,"network":roster.genesis["network"],"seats":count,"peerPort":base,"rpcPort":base+10}),
    )
}
