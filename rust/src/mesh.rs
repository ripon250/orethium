//! Local validator links. TLS 1.3 carries one strictly pinned RFC 7250 identity
//! per seat. Both ends must then prove Suite 04 possession on this exact TLS
//! connection before either receives a Channel. No transport key can cast a vote.

use crate::{HybridSigningKey, Result, valid_hash, verify};
use data_encoding::BASE64;
use ed25519_dalek::{
    Signer as _, SigningKey, VerifyingKey,
    pkcs8::{DecodePublicKey, EncodePublicKey},
};
use rustls::{
    CertificateError, CipherSuite, ClientConfig, ClientConnection, CommonState,
    DigitallySignedStruct, DistinguishedName, Error as TlsError, NamedGroup, ProtocolVersion,
    ServerConfig, ServerConnection, SignatureAlgorithm, SignatureScheme, StreamOwned,
    client::{
        AlwaysResolvesClientRawPublicKeys, Resumption,
        danger::{HandshakeSignatureValid, ServerCertVerified, ServerCertVerifier},
    },
    crypto::{CryptoProvider, WebPkiSupportedAlgorithms, verify_tls13_signature_with_raw_key},
    pki_types::{CertificateDer, ServerName, SubjectPublicKeyInfoDer, UnixTime},
    server::{
        AlwaysResolvesServerRawPublicKeys, NoServerSessionStorage,
        danger::{ClientCertVerified, ClientCertVerifier},
    },
    sign::{self, CertifiedKey},
    version::TLS13,
};
use serde::Serialize;
use serde_json::Value;
use sha3::{Digest, Sha3_256};
use std::{
    collections::BTreeSet,
    io::{self, BufReader, IoSlice, Read, Write},
    net::{IpAddr, Ipv4Addr, SocketAddr, TcpStream},
    sync::{
        Arc, Mutex,
        atomic::{AtomicUsize, Ordering},
    },
    thread,
    time::{Duration, Instant},
};

const PROTOCOL: &[u8] = b"orethium-devnet/17";
// TLS binds the framing choice. Both protocols require exactly the same
// transport keys, hybrid key exchange, cipher suite and channel proofs.
const PACKED_PROTOCOL: &[u8] = b"orethium-devnet/31";
// A forwarding peer already has the exact signed transactions. Only when
// TLS negotiates this version may a Forward reply omit that duplicate array.
const RETURN_PROTOCOL: &[u8] = b"orethium-devnet/36";
fn protocols() -> Vec<Vec<u8>> {
    [RETURN_PROTOCOL, PACKED_PROTOCOL, PROTOCOL]
        .map(<[u8]>::to_vec)
        .into()
}
const PACKED_V2: &[u8] = b"\xffOTH\x02";
const PACK_AT: usize = 128 * 1024;
const HOST: &str = "validator.orethium.invalid";
const KX: NamedGroup = NamedGroup::X25519MLKEM768;
const SUITE: CipherSuite = CipherSuite::TLS13_AES_256_GCM_SHA384;
const FRAME_LIMIT: usize = 5 * 1024 * 1024;
const AUTH_BYTES: usize = 38_974;
const AUTH_DEADLINE: Duration = Duration::from_secs(10);
const IO_DEADLINE: Duration = Duration::from_secs(15);
// Keep at most one outgoing TLS stream per enrolled peer. Reauthenticate
// before the listener's 136-request limit or its per-frame idle timeout.
pub(crate) const MAX_REQUESTS: usize = 136;
const REUSE_REQUESTS: usize = 120;
const MAX_IDLE: Duration = Duration::from_secs(8);
const MAX_LIFETIME: Duration = Duration::from_secs(30);
// Loopback gets a short timeout. A dead Windows listener can otherwise
// consume several seconds per priority probe before a replacement can vote.
// This budget covers only TCP connect on this machine. Mutual TLS, peer
// authentication and message deadlines retain their independent budgets.
const CONNECT_LIMIT: Duration = Duration::from_millis(50);

/// Public DER SubjectPublicKeyInfo for a separate vault-generated TLS key.
pub fn transport_public_key(seed: &[u8; 32]) -> Result<String> {
    let key = SigningKey::from_bytes(seed);
    Ok(BASE64.encode(key.verifying_key().to_public_key_der()?.as_bytes()))
}

pub(crate) fn decode_pin(text: &str) -> Result<Vec<u8>> {
    if text.len() != 60 {
        return Err("Invalid transport public key length".into());
    }
    let bytes = BASE64.decode(text.as_bytes())?;
    let key = VerifyingKey::from_public_key_der(&bytes)?;
    if key.is_weak() || BASE64.encode(key.to_public_key_der()?.as_bytes()) != text {
        return Err("Expected a canonical Ed25519 transport identity".into());
    }
    Ok(bytes)
}

/// Delegate CertificateVerify to Dalek directly. Keep the zeroizing key behind
/// an Arc instead of serializing a second private copy into a PKCS#8 buffer.
#[derive(Clone)]
struct TlsSigner(Arc<SigningKey>);

impl std::fmt::Debug for TlsSigner {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("TLS transport signer")
    }
}

impl sign::SigningKey for TlsSigner {
    fn choose_scheme(&self, offered: &[SignatureScheme]) -> Option<Box<dyn sign::Signer>> {
        offered
            .contains(&SignatureScheme::ED25519)
            .then(|| Box::new(self.clone()) as Box<dyn sign::Signer>)
    }
    fn algorithm(&self) -> SignatureAlgorithm {
        SignatureAlgorithm::ED25519
    }
}

impl sign::Signer for TlsSigner {
    fn sign(&self, message: &[u8]) -> std::result::Result<Vec<u8>, TlsError> {
        self.0
            .try_sign(message)
            .map(|signature| signature.to_bytes().to_vec())
            .map_err(|_| TlsError::General("TLS transport signing failed".into()))
    }
    fn scheme(&self) -> SignatureScheme {
        SignatureScheme::ED25519
    }
}

/// A raw public key has no issuer, hostname or X.509 validity period. Trust
/// comes from the exact enrollment and proof of possession. Check the pin and
/// use rustls/webpki to verify CertificateVerify separately in both directions.
#[derive(Debug)]
struct Pins {
    allowed: Vec<Vec<u8>>,
    algorithms: WebPkiSupportedAlgorithms,
}

impl Pins {
    fn require(
        &self,
        key: &CertificateDer<'_>,
        chain: &[CertificateDer<'_>],
    ) -> std::result::Result<(), TlsError> {
        if !chain.is_empty() || !self.allowed.iter().any(|p| p.as_slice() == key.as_ref()) {
            return Err(TlsError::InvalidCertificate(
                CertificateError::UnknownIssuer,
            ));
        }
        Ok(())
    }

    fn signature(
        &self,
        message: &[u8],
        key: &CertificateDer<'_>,
        signature: &DigitallySignedStruct,
    ) -> std::result::Result<HandshakeSignatureValid, TlsError> {
        self.require(key, &[])?;
        if signature.scheme != SignatureScheme::ED25519 {
            return Err(TlsError::InvalidCertificate(CertificateError::BadSignature));
        }
        verify_tls13_signature_with_raw_key(
            message,
            &SubjectPublicKeyInfoDer::from(key.as_ref()),
            signature,
            &self.algorithms,
        )
    }
}

macro_rules! require_tls13 {
    () => {
        fn requires_raw_public_keys(&self) -> bool {
            true
        }
        fn supported_verify_schemes(&self) -> Vec<SignatureScheme> {
            vec![SignatureScheme::ED25519]
        }
        fn verify_tls12_signature(
            &self,
            _: &[u8],
            _: &CertificateDer<'_>,
            _: &DigitallySignedStruct,
        ) -> std::result::Result<HandshakeSignatureValid, TlsError> {
            Err(TlsError::General("TLS 1.3 required".into()))
        }
        fn verify_tls13_signature(
            &self,
            message: &[u8],
            key: &CertificateDer<'_>,
            signature: &DigitallySignedStruct,
        ) -> std::result::Result<HandshakeSignatureValid, TlsError> {
            self.signature(message, key, signature)
        }
    };
}

impl ServerCertVerifier for Pins {
    require_tls13!();

    fn verify_server_cert(
        &self,
        key: &CertificateDer<'_>,
        chain: &[CertificateDer<'_>],
        name: &ServerName<'_>,
        ocsp: &[u8],
        _: UnixTime,
    ) -> std::result::Result<ServerCertVerified, TlsError> {
        if name.to_str() != HOST || !ocsp.is_empty() {
            return Err(TlsError::InvalidCertificate(CertificateError::BadEncoding));
        }
        self.require(key, chain)?;
        Ok(ServerCertVerified::assertion())
    }
}

impl ClientCertVerifier for Pins {
    require_tls13!();

    fn client_auth_mandatory(&self) -> bool {
        true
    }
    fn root_hint_subjects(&self) -> &[DistinguishedName] {
        &[]
    }

    fn verify_client_cert(
        &self,
        key: &CertificateDer<'_>,
        chain: &[CertificateDer<'_>],
        _: UnixTime,
    ) -> std::result::Result<ClientCertVerified, TlsError> {
        self.require(key, chain)?;
        Ok(ClientCertVerified::assertion())
    }
}

/// Absolute deadlines apply across all fragments of a handshake or frame.
/// A peer sending one byte per timeout cannot reserve a worker indefinitely.
struct Deadline {
    stream: BufReader<TcpStream>,
    end: Instant,
}

impl Deadline {
    fn new(stream: TcpStream) -> Result<Self> {
        for addr in [stream.peer_addr()?, stream.local_addr()?] {
            if !matches!(addr.ip(),IpAddr::V4(ip) if crate::vault::private_endpoint(ip)) {
                return Err("Native Devnet requires enrolled private IPv4 links".into());
            }
        }
        stream.set_nonblocking(false)?;
        stream.set_nodelay(true)?;
        Ok(Self {
            // Stage at most 64 KiB of ciphertext per admitted TLS socket.
            // A read may cover several records. Only rustls receives them.
            stream: BufReader::with_capacity(64 * 1024, stream),
            end: Instant::now() + AUTH_DEADLINE,
        })
    }

    fn remaining(&self) -> io::Result<Duration> {
        self.end
            .checked_duration_since(Instant::now())
            .filter(|d| !d.is_zero())
            .ok_or_else(|| io::ErrorKind::TimedOut.into())
    }
}

impl Read for Deadline {
    fn read(&mut self, bytes: &mut [u8]) -> io::Result<usize> {
        let remaining = self.remaining()?;
        if self.stream.buffer().is_empty() {
            self.stream.get_ref().set_read_timeout(Some(remaining))?;
        }
        self.stream.read(bytes)
    }
}

impl Write for Deadline {
    fn write(&mut self, bytes: &[u8]) -> io::Result<usize> {
        self.stream
            .get_ref()
            .set_write_timeout(Some(self.remaining()?))?;
        self.stream.get_mut().write(bytes)
    }
    // Forward rustls' record list as a single vectored write. A partial
    // write is reported verbatim so rustls retains the unsent records.
    fn write_vectored(&mut self, chunks: &[IoSlice<'_>]) -> io::Result<usize> {
        self.stream
            .get_ref()
            .set_write_timeout(Some(self.remaining()?))?;
        self.stream.get_mut().write_vectored(chunks)
    }
    fn flush(&mut self) -> io::Result<()> {
        self.stream.get_mut().flush()
    }
}

trait Duplex: Read + Write {}
impl<T: Read + Write> Duplex for T {}

enum Wire {
    Incoming(StreamOwned<ServerConnection, Deadline>),
    Outgoing(StreamOwned<ClientConnection, Deadline>),
}

impl Wire {
    fn protocol(&self) -> Option<&[u8]> {
        match self {
            Self::Incoming(s) => s.conn.alpn_protocol(),
            Self::Outgoing(s) => s.conn.alpn_protocol(),
        }
    }

    fn accepts_packed(&self) -> bool {
        matches!(self.protocol(), Some(RETURN_PROTOCOL | PACKED_PROTOCOL))
    }

    fn stream(&mut self) -> &mut dyn Duplex {
        match self {
            Self::Incoming(s) => s,
            Self::Outgoing(s) => s,
        }
    }

    fn frame(&mut self) -> &mut dyn Duplex {
        let deadline = Instant::now() + IO_DEADLINE;
        match self {
            Self::Incoming(s) => s.sock.end = deadline,
            Self::Outgoing(s) => s.sock.end = deadline,
        }
        self.stream()
    }
}

/// A single bounded serialization for the same immutable proposal on several
/// independently authenticated channels. Never construct one from raw wire bytes.
#[cfg_attr(test, derive(Clone, Debug, PartialEq))]
pub(crate) struct PeerFrame(Vec<u8>, Option<Vec<u8>>);
impl PeerFrame {
    pub(crate) fn encode(message: &impl Serialize) -> Result<Self> {
        Self::with_payload(|bytes| Ok(serde_json::to_writer(bytes, message)?))
    }

    pub(crate) fn with_payload(write: impl FnOnce(&mut Vec<u8>) -> Result<()>) -> Result<Self> {
        // Supply the length prefix together with the payload to avoid a
        // separate four-byte TLS write on every round trip.
        let mut bytes = vec![0; 4];
        write(&mut bytes)?;
        let size = bytes
            .len()
            .checked_sub(4)
            .ok_or("Missing peer frame header")?;
        if size == 0 || size > FRAME_LIMIT {
            return Err("Oversized peer frame".into());
        }
        bytes[..4].copy_from_slice(&u32::try_from(size)?.to_be_bytes());
        Ok(Self(bytes, None))
    }

    /// Pack public proposal or certificate bytes once for the entire
    /// multicast. Never put private inputs, TLS proofs or channel state
    /// into a dictionary. Legacy recipients use the original JSON frame.
    pub(crate) fn multicast(mut self, pack: bool) -> Result<Self> {
        let raw = &self.0[4..];
        if pack && raw.len() >= PACK_AT {
            let packed = crate::journal::frames::pack(raw.to_vec())?;
            if packed.len() < raw.len() && packed.starts_with(PACKED_V2) {
                let mut wire = Vec::with_capacity(packed.len() + 4);
                wire.extend_from_slice(&u32::try_from(packed.len())?.to_be_bytes());
                wire.extend_from_slice(&packed);
                self.1 = Some(wire);
            }
        }
        Ok(self)
    }

    fn bytes(&self, packed: bool) -> &[u8] {
        if packed && let Some(wire) = &self.1 {
            return wire;
        }
        &self.0
    }
}

// Require the complete canonical reserialization, including object order,
// escaping and lengths, without allocating another multi-megabyte buffer.
struct MatchBytes<'a>(&'a [u8]);

impl Write for MatchBytes<'_> {
    fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
        self.0 = self.0.strip_prefix(buf).ok_or(io::ErrorKind::InvalidData)?;
        Ok(buf.len())
    }
    fn flush(&mut self) -> io::Result<()> {
        Ok(())
    }
}

fn decode_message(bytes: &[u8]) -> Result<Value> {
    let message: Value = serde_json::from_slice(bytes)?;
    let mut remaining = MatchBytes(bytes);
    if verify::write_wire(&mut remaining, &message).is_err() || !remaining.0.is_empty() {
        return Err("Noncanonical peer JSON".into());
    }
    Ok(message)
}

fn decode_payload(bytes: &[u8], packed: bool) -> Result<Value> {
    if bytes.first() != Some(&0xff) {
        return decode_message(bytes);
    }
    if !packed || !bytes.starts_with(PACKED_V2) {
        return Err("Unsupported packed peer frame".into());
    }
    // Bound both compressed and restored lengths. The decoder only returns
    // bytes; canonical JSON and all ordinary proposal checks still follow.
    let restored = crate::journal::frames::unpack(bytes, FRAME_LIMIT)?;
    if restored.len() < PACK_AT || restored.len() <= bytes.len() {
        return Err("Invalid packed peer frame length".into());
    }
    decode_message(&restored)
}

/// A channel is returned only after authentication. A partial, oversized or
/// malformed frame poisons the connection, so bytes cannot be reinterpreted.
pub struct Channel {
    peer: u8,
    wire: Option<Wire>,
    packed_target: bool,
    owner: Arc<()>,
    opened: Instant,
    sent: usize,
}

impl Channel {
    pub fn peer(&self) -> u8 {
        self.peer
    }

    pub(crate) fn packed_target(&self) -> bool {
        self.packed_target
    }

    pub(crate) fn compact_return(&self) -> bool {
        self.wire.as_ref().and_then(Wire::protocol) == Some(RETURN_PROTOCOL)
    }

    pub fn send(&mut self, message: &Value) -> Result<()> {
        let frame = PeerFrame::with_payload(|bytes| verify::write_wire(bytes, message))
            .inspect_err(|_| self.wire = None)?;
        self.send_frame(&frame)
    }
    pub(crate) fn send_frame(&mut self, message: &PeerFrame) -> Result<()> {
        let mut wire = self.wire.take().ok_or("Closed peer channel")?;
        let bytes = message.bytes(self.packed_target);
        let frame = wire.frame();
        frame.write_all(bytes)?;
        frame.flush()?;
        self.sent = self.sent.saturating_add(1);
        self.wire = Some(wire);
        Ok(())
    }

    pub fn receive(&mut self) -> Result<Value> {
        let mut wire = self.wire.take().ok_or("Closed peer channel")?;
        let frame = wire.frame();
        let mut len = [0; 4];
        frame.read_exact(&mut len)?;
        let size = u32::from_be_bytes(len) as usize;
        if !(1..=FRAME_LIMIT).contains(&size) {
            return Err("Invalid peer frame size".into());
        }
        let mut bytes = vec![0; size];
        frame.read_exact(&mut bytes)?;
        let message = decode_payload(&bytes, wire.accepts_packed())?;
        self.wire = Some(wire);
        Ok(message)
    }
}

// Packing saves bandwidth for large remote broadcasts. The extra encode
// and decode costs are unnecessary for validators on the same machine.
fn pack_for(host: Ipv4Addr, wire: &Wire) -> bool {
    !host.is_loopback() && wire.accepts_packed()
}

/// Both directions share one immutable enrollment. TLS names never resolve
/// through DNS. Socket addresses and seat numbers are untrusted routing hints.
pub struct Mesh {
    seat: u8,
    keys: verify::OperatorKeys,
    pins: Vec<Vec<u8>>,
    signer: Arc<HybridSigningKey>,
    roster: [u8; 32],
    server: Arc<ServerConfig>,
    clients: Vec<Arc<ClientConfig>>,
    owner: Arc<()>,
    idle: Mutex<Vec<Option<(Instant, Channel)>>>,
    proving: AtomicUsize,
}

// At most one speculative proof per remote seat in aggregate, even when
// concurrent RPCs request additional head observations. No queued signers.
struct ProofPermit<'a>(&'a AtomicUsize);

impl Drop for ProofPermit<'_> {
    fn drop(&mut self) {
        self.0.fetch_sub(1, Ordering::Relaxed);
    }
}

fn provider() -> Result<Arc<CryptoProvider>> {
    let mut p = rustls_pure::provider();
    p.kx_groups.retain(|g| g.name() == KX);
    p.cipher_suites.retain(|s| s.suite() == SUITE);
    if p.kx_groups.len() != 1 || p.cipher_suites.len() != 1 {
        return Err("Hybrid TLS provider unavailable".into());
    }
    Ok(Arc::new(p))
}

impl Mesh {
    pub fn new(
        pin: &str,
        seat: u8,
        keys: &[String],
        signer: Arc<HybridSigningKey>,
        tls_seed: &[u8; 32],
        tls_keys: &[String],
    ) -> Result<Self> {
        let operators = verify::OperatorKeys::new(keys)?;
        if !valid_hash(pin)
            || seat == 0
            || usize::from(seat) > keys.len()
            || tls_keys.len() != keys.len()
            || tls_keys.iter().collect::<BTreeSet<_>>().len() != keys.len()
        {
            return Err("Invalid peer enrollment".into());
        }
        let me = usize::from(seat - 1);
        if BASE64.encode(&signer.public_key()) != keys[me]
            || transport_public_key(tls_seed)? != tls_keys[me]
        {
            return Err("Local identities do not match the enrolled seat".into());
        }
        let pins = tls_keys
            .iter()
            .map(|s| decode_pin(s))
            .collect::<Result<Vec<_>>>()?;
        let keys: Vec<_> = keys
            .iter()
            .map(|s| BASE64.decode(s.as_bytes()))
            .collect::<std::result::Result<_, _>>()?;
        let mut digest = Sha3_256::new()
            .chain_update(b"OTH/v1/native-roster\0")
            .chain_update(pin.as_bytes());
        for (key, tls) in keys.iter().zip(&pins) {
            // Both representations have fixed validated lengths.
            digest.update(key);
            digest.update(tls);
        }
        let roster = digest.finalize().into();
        let provider = provider()?;
        let algorithms = provider.signature_verification_algorithms;
        let tls = Arc::new(TlsSigner(Arc::new(SigningKey::from_bytes(tls_seed))));
        let identity = Arc::new(CertifiedKey::new(
            vec![CertificateDer::from(pins[me].clone())],
            tls,
        ));
        let allowed = pins
            .iter()
            .enumerate()
            .filter(|(i, _)| *i != me)
            .map(|(_, v)| v.clone())
            .collect();
        let mut server = ServerConfig::builder_with_provider(provider.clone())
            .with_protocol_versions(&[&TLS13])?
            .with_client_cert_verifier(Arc::new(Pins {
                allowed,
                algorithms,
            }))
            .with_cert_resolver(Arc::new(AlwaysResolvesServerRawPublicKeys::new(
                identity.clone(),
            )));
        server.alpn_protocols = protocols();
        server.send_tls13_tickets = 0;
        server.session_storage = Arc::new(NoServerSessionStorage {});
        let mut clients = Vec::new();
        for peer in &pins {
            // RFC 7250 requires a pin verifier instead of the X.509 builder.
            let mut config = ClientConfig::builder_with_provider(provider.clone())
                .with_protocol_versions(&[&TLS13])?
                .dangerous()
                .with_custom_certificate_verifier(Arc::new(Pins {
                    allowed: vec![peer.clone()],
                    algorithms,
                }))
                .with_client_cert_resolver(Arc::new(AlwaysResolvesClientRawPublicKeys::new(
                    identity.clone(),
                )));
            config.alpn_protocols = protocols();
            config.resumption = Resumption::disabled();
            clients.push(Arc::new(config));
        }
        Ok(Self {
            seat,
            keys: operators,
            pins,
            signer,
            roster,
            server: Arc::new(server),
            clients,
            owner: Arc::new(()),
            idle: Mutex::new((0..tls_keys.len()).map(|_| None).collect()),
            proving: AtomicUsize::new(0),
        })
    }

    // A proposer needs a matching commit acknowledgement. A forwarding
    // validator needs the participant's vote in its locally verified receipt.
    // Retain only the authenticated stream, never a head or a vote.
    pub(crate) fn park(&self, channel: Channel) {
        if !Arc::ptr_eq(&channel.owner, &self.owner)
            || channel.sent >= REUSE_REQUESTS
            || channel.opened.elapsed() >= MAX_LIFETIME
            || !matches!(channel.wire, Some(Wire::Outgoing(_)))
        {
            return;
        }
        if let Ok(mut idle) = self.idle.lock()
            && let Some(slot) = idle.get_mut(usize::from(channel.peer - 1))
        {
            *slot = Some((Instant::now(), channel));
        }
    }

    pub(crate) fn checkout(&self, host: Ipv4Addr, port: u16, id: u8) -> Option<Channel> {
        // Ownership is exclusive. No mutex is held during a network operation.
        let (since, channel) = self
            .idle
            .lock()
            .ok()?
            .get_mut(usize::from(id.checked_sub(1)?))?
            .take()?;
        let Some(Wire::Outgoing(link)) = &channel.wire else {
            return None;
        };
        (channel.peer == id
            && Arc::ptr_eq(&channel.owner, &self.owner)
            && since.elapsed() < MAX_IDLE
            && channel.opened.elapsed() < MAX_LIFETIME
            && link.sock.stream.get_ref().peer_addr().ok()? == SocketAddr::from((host, port)))
        .then_some(channel)
    }

    fn identify(&self, tls: &CommonState) -> Result<u8> {
        if tls.is_handshaking()
            || tls.protocol_version() != Some(ProtocolVersion::TLSv1_3)
            || tls.negotiated_key_exchange_group().map(|g| g.name()) != Some(KX)
            || tls.negotiated_cipher_suite().map(|c| c.suite()) != Some(SUITE)
            || !matches!(
                tls.alpn_protocol(),
                Some(RETURN_PROTOCOL | PACKED_PROTOCOL | PROTOCOL)
            )
        {
            return Err("Required hybrid TLS settings were not negotiated".into());
        }
        let Some([peer]) = tls.peer_certificates() else {
            return Err("Missing transport key".into());
        };
        let i = self
            .pins
            .iter()
            .position(|pin| pin.as_slice() == peer.as_ref())
            .ok_or("Unknown transport key")?;
        let seat = u8::try_from(i + 1)?;
        if seat == self.seat {
            return Err("A validator cannot peer with itself".into());
        }
        Ok(seat)
    }

    #[cfg(test)]
    pub fn connect(&self, port: u16, expected: u8) -> Result<Channel> {
        self.connect_host(Ipv4Addr::LOCALHOST, port, expected)
    }
    pub fn connect_host(&self, host: Ipv4Addr, port: u16, expected: u8) -> Result<Channel> {
        if !crate::vault::private_endpoint(host) {
            return Err("Unapproved host".into());
        }
        if port == 0
            || expected == self.seat
            || expected == 0
            || usize::from(expected) > self.keys.len()
        {
            return Err("Invalid destination seat or port".into());
        }
        let addr = SocketAddr::from((host, port));
        let deadline = if host.is_loopback() {
            CONNECT_LIMIT
        } else {
            Duration::from_millis(1200)
        };
        let mut sock = Deadline::new(TcpStream::connect_timeout(&addr, deadline)?)?;
        let mut tls = ClientConnection::new(
            self.clients[usize::from(expected - 1)].clone(),
            ServerName::try_from(HOST)?,
        )?;
        tls.complete_io(&mut sock)?;
        let peer = self.identify(&tls)?;
        if peer != expected {
            return Err("Unexpected validator seat".into());
        }
        let binding =
            tls.export_keying_material([0; 32], b"EXPORTER-Channel-Binding", Some(&[]))?;
        let mut wire = Wire::Outgoing(StreamOwned::new(tls, sock));
        let stream = wire.stream();
        self.authenticate_listener(stream, peer, &binding)?;
        let mut accepted = [0; 1];
        stream.read_exact(&mut accepted)?;
        if accepted != [1] {
            return Err("Peer rejected Suite 04 authentication".into());
        }
        Ok(Channel {
            peer,
            packed_target: pack_for(host, &wire),
            wire: Some(wire),
            owner: self.owner.clone(),
            opened: Instant::now(),
            sent: 0,
        })
    }

    fn proof_permit(&self) -> Option<ProofPermit<'_>> {
        self.proving
            .try_update(Ordering::Relaxed, Ordering::Relaxed, |n| {
                (n < self.keys.len() - 1).then_some(n + 1)
            })
            .ok()
            .map(|_| ProofPermit(&self.proving))
    }

    // The exact TLS identity, transport pin and expected seat have already
    // been verified. Compute our response to the local TLS exporter while
    // the other side signs. The worker cannot write to the channel. Even a
    // finished response remains private until both remote signatures pass.
    fn authenticate_listener(
        &self,
        stream: &mut dyn Duplex,
        peer: u8,
        binding: &[u8; 32],
    ) -> Result<()> {
        let prove = || {
            self.prove(self.seat, peer, binding)
                .map(zeroize::Zeroizing::new)
        };
        let response = thread::scope(|scope| -> Result<_> {
            let worker = self.proof_permit().and_then(|permit| {
                thread::Builder::new()
                    .stack_size(4 << 20)
                    .spawn_scoped(scope, move || {
                        let _permit = permit;
                        prove()
                    })
                    .ok()
            });
            let mut sig = vec![0; AUTH_BYTES];
            let checked = stream
                .read_exact(&mut sig)
                .map_err(Into::into)
                .and_then(|()| self.verify(peer, self.seat, peer, binding, &sig));
            let ready = worker
                .map(|job| job.join())
                .transpose()
                .map_err(|_| "Peer authentication interrupted")?;
            checked?;
            ready.unwrap_or_else(prove)
        })?;
        stream.write_all(&response)?;
        stream.flush()?;
        Ok(())
    }

    pub fn accept(&self, stream: TcpStream) -> Result<Channel> {
        let mut sock = Deadline::new(stream)?;
        let mut tls = ServerConnection::new(self.server.clone())?;
        tls.complete_io(&mut sock)?;
        let peer = self.identify(&tls)?;
        let binding =
            tls.export_keying_material([0; 32], b"EXPORTER-Channel-Binding", Some(&[]))?;
        let mut wire = Wire::Incoming(StreamOwned::new(tls, sock));
        let stream = wire.stream();
        stream.write_all(&self.prove(peer, self.seat, &binding)?)?;
        stream.flush()?;
        let mut sig = vec![0; AUTH_BYTES];
        stream.read_exact(&mut sig)?;
        self.verify(peer, peer, self.seat, &binding, &sig)?;
        stream.write_all(&[1])?;
        stream.flush()?;
        Ok(Channel {
            peer,
            packed_target: false,
            wire: Some(wire),
            owner: self.owner.clone(),
            opened: Instant::now(),
            sent: 0,
        })
    }

    fn message(&self, signing_seat: u8, caller: u8, listener: u8, binding: &[u8; 32]) -> Vec<u8> {
        // RFC 9266 channel binding plus fixed-size identities and roles.
        let mut msg = b"OTH/v1/native-peer/17\0".to_vec();
        msg.extend_from_slice(&self.roster);
        msg.extend_from_slice(&[caller, listener, signing_seat]);
        msg.extend_from_slice(binding);
        msg
    }

    fn prove(&self, caller: u8, listener: u8, binding: &[u8; 32]) -> Result<Vec<u8>> {
        self.signer
            .sign_envelope(&self.message(self.seat, caller, listener, binding))
    }

    fn verify(
        &self,
        peer: u8,
        caller: u8,
        listener: u8,
        binding: &[u8; 32],
        signature: &[u8],
    ) -> Result<()> {
        self.keys.verify(
            peer,
            &self.message(peer, caller, listener, binding),
            signature,
        )
    }

    pub(crate) fn operators(&self) -> &verify::OperatorKeys {
        &self.keys
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use rand::{TryRng, rngs::SysRng};
    use serde_json::json;
    use std::{net::TcpListener, thread};
    use zeroize::Zeroizing;

    fn random() -> [u8; 32] {
        let mut bytes = [0; 32];
        SysRng.try_fill_bytes(&mut bytes).unwrap();
        bytes
    }

    struct Fixture {
        keys: Vec<String>,
        pins: Vec<String>,
        signers: Vec<Arc<HybridSigningKey>>,
        seeds: Vec<Zeroizing<[u8; 32]>>,
        genesis: String,
    }

    impl Fixture {
        fn new() -> Self {
            let signers: Vec<_> = (0..4)
                .map(|_| Arc::new(HybridSigningKey::generate().unwrap()))
                .collect();
            let seeds: Vec<_> = (0..4).map(|_| Zeroizing::new(random())).collect();
            let pins = seeds
                .iter()
                .map(|seed| transport_public_key(seed).unwrap())
                .collect();
            let keys = signers
                .iter()
                .map(|s| BASE64.encode(&s.public_key()))
                .collect();
            Self {
                keys,
                pins,
                seeds,
                signers,
                genesis: data_encoding::HEXLOWER.encode(&random()),
            }
        }

        fn seat(&self, id: u8) -> Result<Mesh> {
            let i = usize::from(id - 1);
            Mesh::new(
                &self.genesis,
                id,
                &self.keys,
                self.signers[i].clone(),
                &self.seeds[i],
                &self.pins,
            )
        }
    }

    fn open() -> (Channel, Channel) {
        let roster = Fixture::new();
        let a = roster.seat(1).unwrap();
        let b = roster.seat(2).unwrap();
        let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).unwrap();
        let port = listener.local_addr().unwrap().port();
        let worker = thread::spawn(move || b.accept(listener.accept().unwrap().0));
        let caller = a.connect(port, 2).unwrap();
        (caller, worker.join().unwrap().unwrap())
    }

    #[test]
    fn live_stream_is_exclusive_bound_to_mesh_and_expires() -> Result<()> {
        let roster = Fixture::new();
        let caller = roster.seat(1)?;
        let replacement = roster.seat(1)?;
        let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0))?;
        let port = listener.local_addr()?.port();
        let peer = roster.seat(2)?;
        let server = thread::spawn(move || -> Result<()> {
            let mut link = peer.accept(listener.accept()?.0)?;
            for height in 1..=3 {
                assert_eq!(link.receive()?, json!({"op":"head"}));
                link.send(&json!({"height":height}))?;
            }
            Ok(())
        });
        let mut channel = caller.connect(port, 2)?;
        let take = || caller.checkout(Ipv4Addr::LOCALHOST, port, 2);
        for height in 1..=3 {
            channel.send(&json!({"op":"head"}))?;
            assert_eq!(channel.receive()?, json!({"height":height}));
            caller.park(channel);
            assert!(caller.checkout(Ipv4Addr::LOCALHOST, port, 3).is_none());
            channel = take().expect("expected the live link");
            assert!(take().is_none());
        }
        server.join().unwrap()?;
        replacement.park(channel);
        assert!(replacement.checkout(Ipv4Addr::LOCALHOST, port, 2).is_none());
        Ok(())
    }

    #[test]
    fn only_live_links_with_a_request_budget_can_be_parked() -> Result<()> {
        let roster = Fixture::new();
        let caller = roster.seat(1)?;
        let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0))?;
        let port = listener.local_addr()?.port();
        let peer = roster.seat(2)?;
        let server = thread::spawn(move || -> Result<()> {
            for _ in 0..3 {
                peer.accept(listener.accept()?.0)?;
            }
            Ok(())
        });
        let take = || caller.checkout(Ipv4Addr::LOCALHOST, port, 2);
        let mut exhausted = caller.connect(port, 2)?;
        exhausted.sent = REUSE_REQUESTS;
        caller.park(exhausted);
        assert!(take().is_none());
        let mut old = caller.connect(port, 2)?;
        old.opened -= MAX_LIFETIME;
        caller.park(old);
        assert!(take().is_none());
        caller.park(caller.connect(port, 2)?);
        assert!(caller.checkout(Ipv4Addr::LOCALHOST, 0, 2).is_none());
        assert!(take().is_none());
        server.join().unwrap()?;
        Ok(())
    }

    #[test]
    fn hybrid_transport_preserves_certificate_sized_frames_and_seat_identity() {
        let provider = provider().unwrap();
        assert_eq!(provider.kx_groups.len(), 1);
        assert_eq!(provider.kx_groups[0].name(), KX);
        assert_eq!(provider.cipher_suites.len(), 1);
        assert_eq!(provider.cipher_suites[0].suite(), SUITE);
        let (mut a, mut b) = open();
        assert_eq!((a.peer(), b.peer()), (2, 1));
        let worker = thread::spawn(move || {
            let received = b.receive().unwrap();
            assert_eq!(received["votes"].as_str().unwrap().len(), 4 * 1024 * 1024);
            b.send(&json!({"ack":1})).unwrap();
        });
        a.send(&json!({"votes":"x".repeat(4*1024*1024)})).unwrap();
        assert_eq!(a.receive().unwrap(), json!({"ack":1}));
        worker.join().unwrap();
    }

    #[test]
    fn parallel_and_serial_proofs_require_the_exact_listener_before_writing() -> Result<()> {
        let f = Fixture::new();
        let (caller, server) = (f.seat(1)?, f.seat(2)?);
        let binding = random();
        let proof = server.prove(1, 2, &binding)?;
        for saturated in [false, true] {
            let held: Vec<_> = if saturated {
                (1..caller.keys.len())
                    .map(|_| caller.proof_permit().unwrap())
                    .collect()
            } else {
                vec![]
            };
            assert_eq!(caller.proof_permit().is_none(), saturated);
            let attempt = |input: Vec<u8>, accept: bool| -> Result<()> {
                let mut wire = io::Cursor::new(input.clone());
                let outcome = caller.authenticate_listener(&mut wire, 2, &binding);
                assert_eq!(caller.proving.load(Ordering::Relaxed), held.len());
                if accept {
                    outcome?;
                    let (original, response) = wire.get_ref().split_at(AUTH_BYTES);
                    assert_eq!(original, input);
                    server.verify(1, 1, 2, &binding, response)?;
                    assert!(server.verify(1, 1, 2, &random(), response).is_err());
                } else {
                    assert!(outcome.is_err());
                    assert_eq!(wire.into_inner(), input, "caller disclosed a proof");
                }
                Ok(())
            };
            attempt(proof.clone(), true)?;
            for i in [0, 1, AUTH_BYTES - 1] {
                let mut bad = proof.clone();
                bad[i] ^= 1;
                attempt(bad, false)?;
            }
            attempt(proof[..AUTH_BYTES - 1].to_vec(), false)?;
            attempt(server.prove(1, 2, &random())?, false)?;
            attempt(caller.prove(1, 2, &binding)?, false)?;
        }
        assert_eq!(caller.proving.load(Ordering::Relaxed), 0);
        Ok(())
    }

    #[test]
    fn binding_rejects_reflection_replay_and_each_damaged_signature() {
        let f = Fixture::new();
        let (a, b) = (f.seat(1).unwrap(), f.seat(2).unwrap());
        let exporter = random();
        let signature = a.prove(1, 2, &exporter).unwrap();
        b.verify(1, 1, 2, &exporter, &signature).unwrap();
        assert!(b.verify(1, 2, 1, &exporter, &signature).is_err());
        assert!(b.verify(1, 1, 2, &random(), &signature).is_err());
        assert!(b.verify(2, 1, 2, &exporter, &signature).is_err());
        for i in [0, 1, AUTH_BYTES - 1] {
            let mut changed = signature.clone();
            changed[i] ^= 1;
            assert!(b.verify(1, 1, 2, &exporter, &changed).is_err());
        }
    }

    #[test]
    fn authenticated_session_handles_a_full_sync_round() {
        let (mut client, mut server) = open();
        let worker = thread::spawn(move || {
            for height in 1..=136 {
                assert_eq!(
                    server.receive().unwrap(),
                    json!({"op":"block","height":height})
                );
                server.send(&json!({"result":{"height":height}})).unwrap();
            }
        });
        for height in 1..=136 {
            client.send(&json!({"op":"block","height":height})).unwrap();
            assert_eq!(
                client.receive().unwrap(),
                json!({"result":{"height":height}})
            );
        }
        worker.join().unwrap();
    }

    #[test]
    fn wrong_roster_genesis_and_transport_identity_never_open_channels() {
        let mut f = Fixture::new();
        let a = f.seat(1).unwrap();
        assert!(a.connect(1, 1).is_err());
        assert!(a.connect(1, 0).is_err());
        assert!(a.connect(1, 5).is_err());
        for scenario in 0..3 {
            let mut other = f.seat(2).unwrap();
            let mut expected = 2;
            match scenario {
                0 => expected = 3,
                1 => {
                    f.genesis = data_encoding::HEXLOWER.encode(&random());
                    other = f.seat(2).unwrap();
                }
                _ => {
                    let replacement = Fixture::new();
                    other = replacement.seat(2).unwrap();
                }
            }
            let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).unwrap();
            let port = listener.local_addr().unwrap().port();
            let worker = thread::spawn(move || other.accept(listener.accept().unwrap().0));
            assert!(a.connect(port, expected).is_err());
            assert!(worker.join().unwrap().is_err());
        }
        f.pins.swap(0, 1);
        assert!(f.seat(1).is_err());
        f.pins[0] = f.pins[1].clone();
        assert!(f.seat(2).is_err());
    }

    #[test]
    fn a_pinned_tls_key_alone_does_not_authorize_either_direction() {
        let f = Fixture::new();
        for wrong_caller in [false, true] {
            let (mut a, mut b) = (f.seat(1).unwrap(), f.seat(2).unwrap());
            // Foreign Suite 04 signer behind an otherwise valid TLS identity.
            if wrong_caller {
                a.signer = f.signers[2].clone();
            } else {
                b.signer = f.signers[2].clone();
            }
            let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).unwrap();
            let port = listener.local_addr().unwrap().port();
            let worker = thread::spawn(move || b.accept(listener.accept().unwrap().0));
            assert!(a.connect(port, 2).is_err());
            assert!(worker.join().unwrap().is_err());
        }
    }

    #[test]
    fn gathered_records_and_buffered_reads_still_obey_one_absolute_deadline() -> Result<()> {
        let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0))?;
        let mut sender = Deadline::new(TcpStream::connect(listener.local_addr()?)?)?;
        let mut receiver = Deadline::new(listener.accept()?.0)?;
        let mut segments = [
            IoSlice::new(b"first"),
            IoSlice::new(b"second"),
            IoSlice::new(b"third"),
        ];
        let mut remaining = &mut segments[..];
        while !remaining.is_empty() {
            let n = sender.write_vectored(remaining)?;
            assert!(n > 0);
            IoSlice::advance_slices(&mut remaining, n);
        }
        let mut first = [0; 5];
        receiver.read_exact(&mut first)?;
        assert_eq!(&first, b"first");
        // Ensure the test covers the in-memory path even if TCP delivered
        // the three ranges in separate packets.
        use std::io::BufRead;
        assert!(!receiver.stream.fill_buf()?.is_empty());
        receiver.end = Instant::now();
        assert_eq!(
            receiver.read(&mut first).unwrap_err().kind(),
            io::ErrorKind::TimedOut
        );
        assert_eq!(
            receiver.write_vectored(&segments).unwrap_err().kind(),
            io::ErrorKind::TimedOut
        );
        receiver.end = Instant::now() + IO_DEADLINE;
        let mut tail = [0; 11];
        receiver.read_exact(&mut tail)?;
        assert_eq!(&tail, b"secondthird");
        Ok(())
    }

    #[test]
    fn plaintext_and_expired_deadlines_are_rejected_before_readiness() {
        let b = Fixture::new().seat(2).unwrap();
        let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).unwrap();
        let mut plain = TcpStream::connect(listener.local_addr().unwrap()).unwrap();
        plain.write_all(b"plain public test data").unwrap();
        plain.shutdown(std::net::Shutdown::Write).unwrap();
        assert!(b.accept(listener.accept().unwrap().0).is_err());
        let _other = TcpStream::connect(listener.local_addr().unwrap()).unwrap();
        let mut socket = Deadline::new(listener.accept().unwrap().0).unwrap();
        socket.end = Instant::now();
        assert_eq!(
            socket.read(&mut [0; 1]).unwrap_err().kind(),
            io::ErrorKind::TimedOut
        );
    }

    #[test]
    fn framed_bytes_match_canonical_wire_and_all_input_must_be_consumed() -> Result<()> {
        let payload = json!({"op":"vote","candidate":{"txs":[{
            "memo":"quoted \"\nπ", "signature":"A".repeat(51_968)
        }]}});
        let frame = PeerFrame::encode(&payload)?;
        let raw = serde_json::to_vec(&payload)?;
        assert_eq!(frame.0[..4], (raw.len() as u32).to_be_bytes());
        assert_eq!(&frame.0[4..], &raw);
        assert_eq!(decode_message(&raw)?, payload);
        assert!(PeerFrame::encode(&"A".repeat(FRAME_LIMIT)).is_err());
        assert!(decode_message(&[raw, vec![b' ']].concat()).is_err());
        for noncanonical in [r#"{"x":1,"x":1}"#, r#"{"s":"\u0061"}"#, " 1", "1\n"] {
            assert!(decode_message(noncanonical.as_bytes()).is_err());
        }
        Ok(())
    }

    #[test]
    fn packed_multicast_restores_canonical_bytes_and_bounds_expansion() -> Result<()> {
        let entries: Vec<_> = (0..32u8)
            .map(|i| {
                json!({"nonce":i,"publicKey":BASE64.encode(&[4;2001]),
                "signature":BASE64.encode(&[i;38974]),"memo":"quoted \"\nπ"})
            })
            .collect();
        let payload = json!({"candidate":{"txs":entries},"eligible":[1,2,3,4],"op":"vote"});
        let raw = serde_json::to_vec(&payload)?;
        let start = Instant::now();
        let frame =
            PeerFrame::with_payload(|buf| verify::write_wire(buf, &payload))?.multicast(true)?;
        let encoded = start.elapsed();
        let bytes = frame.bytes(true);
        let packed = &bytes[4..];
        assert_eq!(&frame.bytes(false)[4..], raw);
        assert_eq!(bytes[..4], (packed.len() as u32).to_be_bytes());
        assert!(packed.len() < raw.len() * 3 / 4);
        assert_eq!(&*crate::journal::frames::unpack(packed, FRAME_LIMIT)?, raw);
        let start = Instant::now();
        let received = decode_payload(packed, true)?;
        let decoded = start.elapsed();
        assert_eq!(received, payload);
        eprintln!(
            "32 envelopes, JSON {} B, packed {} B, encode {encoded:?}, decode {decoded:?}",
            raw.len(),
            packed.len()
        );
        assert!(decode_payload(packed, false).is_err());
        assert!(decode_payload(&packed[..packed.len() - 1], true).is_err());
        let mut wrong = packed.to_vec();
        wrong[4] = 3;
        assert!(decode_payload(&wrong, true).is_err());
        let mut trailing = packed.to_vec();
        trailing.push(b' ');
        assert!(decode_payload(&trailing, true).is_err());
        let huge = serde_json::to_vec(&vec!["A".repeat(51_968); 102])?;
        assert!(huge.len() > FRAME_LIMIT);
        let tiny = crate::journal::frames::pack(huge)?;
        assert!(tiny.len() < PACK_AT);
        assert!(decode_payload(&tiny, true).is_err());
        Ok(())
    }

    #[test]
    fn multicast_and_return_negotiate_all_transport_versions() -> Result<()> {
        let roster = Fixture::new();
        let payload = json!({"votes":vec!["A".repeat(51_968);4]});
        let local = PeerFrame::encode(&payload)?.multicast(false)?;
        assert!(local.1.is_none());
        let msg = local.multicast(true)?;
        assert!(msg.bytes(true).len() < msg.bytes(false).len());
        for legacy in [0, 1, 2, 3, 4] {
            let mut a = roster.seat(1)?;
            let mut b = roster.seat(2)?;
            if legacy == 1 {
                Arc::get_mut(&mut a.clients[1]).unwrap().alpn_protocols = vec![PROTOCOL.to_vec()];
            }
            if legacy == 2 {
                Arc::get_mut(&mut b.server).unwrap().alpn_protocols = vec![PROTOCOL.to_vec()];
            }
            if legacy == 3 {
                Arc::get_mut(&mut a.clients[1]).unwrap().alpn_protocols =
                    vec![PACKED_PROTOCOL.to_vec(), PROTOCOL.to_vec()];
            }
            if legacy == 4 {
                Arc::get_mut(&mut b.server).unwrap().alpn_protocols =
                    vec![PACKED_PROTOCOL.to_vec(), PROTOCOL.to_vec()];
            }
            let packed = !matches!(legacy, 1 | 2);
            let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0))?;
            let port = listener.local_addr()?.port();
            let worker = thread::spawn(move || -> Result<Value> {
                let mut link = b.accept(listener.accept()?.0)?;
                assert_eq!(link.wire.as_ref().unwrap().accepts_packed(), packed);
                assert_eq!(link.compact_return(), legacy == 0);
                link.receive()
            });
            let mut caller = a.connect(port, 2)?;
            assert_eq!(caller.wire.as_ref().unwrap().accepts_packed(), packed);
            assert_eq!(caller.compact_return(), legacy == 0);
            assert!(!caller.packed_target());
            // Exercise the remote encoding policy over this disposable
            // authenticated connection without requiring a second host.
            caller.packed_target =
                pack_for(Ipv4Addr::new(10, 0, 0, 1), caller.wire.as_ref().unwrap());
            assert_eq!(caller.packed_target(), packed);
            caller.send_frame(&msg)?;
            assert_eq!(worker.join().unwrap()?, payload);
        }
        Ok(())
    }

    #[test]
    fn forbidden_frame_lengths_and_duplicate_fields_close_link() {
        for data in [
            vec![0, 0, 0, 0],
            u32::MAX.to_be_bytes().to_vec(),
            [13u32.to_be_bytes().as_slice(), br#"{"a":1,"a":2}"#].concat(),
        ] {
            let (mut a, mut b) = open();
            let stream = a.wire.as_mut().unwrap().frame();
            stream.write_all(&data).unwrap();
            stream.flush().unwrap();
            assert!(b.receive().is_err());
            assert!(b.wire.is_none());
            assert!(b.send(&Value::Null).is_err());
        }
    }
}
