//! Public, content-pinned snapshots over separate operator-provided loopback
//! tunnels. No cookies, ambient proxies, redirects, URLs or node credentials.
use super::*;
use std::net::{Ipv4Addr, TcpListener, TcpStream};
use std::time::{Duration, Instant};

fn port(text: &str) -> Result<u16> {
    let value = text.parse::<u16>()?;
    if value < 1024 || text != value.to_string() {
        return Err("Expected a canonical port from 1024 to 65535".into());
    }
    Ok(value)
}

fn origins(list: &str) -> Result<Vec<u16>> {
    let mut ports = Vec::new();
    for entry in list.split(',') {
        let p = port(entry)?;
        if ports.len() == 8 || ports.contains(&p) {
            return Err("Expected distinct archive ports".into());
        }
        ports.push(p);
    }
    if ports.len() < 2 {
        return Err("Supply two to eight archive ports".into());
    }
    Ok(ports)
}

fn download(port: u16, name: &str, limit: u64, digest: &str) -> Result<Vec<u8>> {
    let agent = ureq::Agent::config_builder()
        .proxy(None)
        .max_redirects(0)
        .timeout_global(Some(Duration::from_secs(20)))
        .build()
        .new_agent();
    let mut reply = agent
        .get(format!("http://127.0.0.1:{port}/{name}"))
        .header("Accept", "application/octet-stream")
        .header("Connection", "close")
        .call()?;
    let headers = reply.headers();
    if reply.status() != 200
        || headers.contains_key("content-encoding")
        || headers.contains_key("transfer-encoding")
        || headers.get_all("content-length").iter().count() != 1
        || headers.get("content-type").and_then(|h| h.to_str().ok())
            != Some("application/octet-stream")
    {
        return Err("Unacceptable archive response".into());
    }
    let size = headers
        .get("content-length")
        .ok_or("No size")?
        .to_str()?
        .parse::<u64>()?;
    if !(1..=limit).contains(&size) {
        return Err("Archive object outside size limit".into());
    }
    let bytes = reply.body_mut().with_config().limit(size).read_to_vec()?;
    if bytes.len() as u64 != size || sha(&bytes) != digest {
        return Err("Archive object failed integrity checks".into());
    }
    Ok(bytes)
}

pub(super) fn fetch(
    cfg: &Enrollment,
    list: &str,
    pin: &str,
    manifest_pin: &str,
    output: &Path,
) -> Result<Value> {
    let ports = origins(list)?;
    if !valid_hash(manifest_pin) || output.try_exists()? {
        return Err("Expected independent manifest digest and unused output path".into());
    }
    let raw = ports
        .iter()
        .find_map(|p| download(*p, "manifest.json", MANIFEST_LIMIT, manifest_pin).ok())
        .ok_or("No archive provider returned the pinned manifest")?;
    let trusted = parse_manifest(&raw, pin)?;
    let mut served = vec![0usize; ports.len()];
    let mut missed = vec![0usize; ports.len()];
    publish_verified(cfg, output, |file| {
        for (i, digest) in trusted.parts.iter().enumerate() {
            let n = (trusted.bytes - i as u64 * CHUNK as u64).min(CHUNK as u64);
            let mut found = false;
            for (j, p) in ports.iter().enumerate() {
                if let Ok(bytes) = download(*p, &part_name(i), n, digest)
                    && bytes.len() as u64 == n
                {
                    file.write_all(&bytes)?;
                    served[j] += 1;
                    found = true;
                    break;
                }
                missed[j] += 1;
            }
            if !found {
                return Err(format!("All sources failed for archive part {i}").into());
            }
        }
        Ok((
            pin.into(),
            None,
            json!({"manifestSha3":manifest_pin,"partsBySource":served,
            "missesBySource":missed,"parts":trusted.parts.len(),"loopbackOnly":true}),
        ))
    })
}

fn select<'a>(request: &'a [u8], host: &str) -> Result<&'a str> {
    let mut headers = [httparse::EMPTY_HEADER; 32];
    let mut req = httparse::Request::new(&mut headers);
    if req.parse(request)? != httparse::Status::Complete(request.len())
        || req.method != Some("GET")
        || req.version != Some(1)
    {
        return Err("Expected a single GET".into());
    }
    let mut seen = false;
    for h in req.headers {
        if h.name.eq_ignore_ascii_case("host") {
            if seen || h.value != host.as_bytes() {
                return Err("Unexpected archive host".into());
            }
            seen = true;
        } else if [
            "origin",
            "cookie",
            "authorization",
            "proxy-authorization",
            "upgrade",
            "content-length",
            "transfer-encoding",
            "expect",
        ]
        .iter()
        .any(|v| h.name.eq_ignore_ascii_case(v))
        {
            return Err("Unexpected archive request header".into());
        }
    }
    if !seen {
        return Err("Host required".into());
    }
    req.path
        .and_then(|v| v.strip_prefix('/'))
        .ok_or_else(|| "Object required".into())
}

fn serve_one(
    stream: &mut TcpStream,
    host: &str,
    manifest: &[u8],
    source: &mut Source<'_>,
) -> Result<()> {
    let until = Instant::now() + Duration::from_secs(3);
    let mut request = [0; 4096];
    let mut len = 0;
    while !request[..len].ends_with(b"\r\n\r\n") {
        stream.set_read_timeout(Some(until.saturating_duration_since(Instant::now())))?;
        let n = stream.read(&mut request[len..])?;
        if n == 0 {
            return Err("Incomplete archive request".into());
        }
        len += n;
    }
    let path = select(&request[..len], host)?;
    let data;
    let result = if path == "manifest.json" {
        manifest
    } else {
        let num = path
            .strip_prefix("part-")
            .and_then(|n| n.strip_suffix(".bin"))
            .ok_or("Unexpected path")?;
        let i = num.parse::<usize>()?;
        if part_name(i) != path {
            return Err("Unexpected segment name".into());
        }
        data = source.chunk(i)?;
        if data.is_empty() {
            return Err("Unknown part".into());
        }
        &data
    };
    write!(
        stream,
        "HTTP/1.1 200 OK\r\nConnection: close\r\nContent-Type: application/octet-stream\r\nX-Content-Type-Options: nosniff\r\nContent-Length: {}\r\n\r\n",
        result.len()
    )?;
    stream.write_all(result)?;
    Ok(())
}

pub(super) fn serve(
    cfg: &Enrollment,
    root: &Path,
    pin: &str,
    manifest_pin: &str,
    address: &str,
) -> Result<Value> {
    let listen = port(address)?;
    let trust = manifest(root, pin)?;
    let raw = serde_json::to_vec(&trust)?;
    if sha(&raw) != manifest_pin {
        return Err("Manifest pin mismatch".into());
    }
    let mut parts = Segments {
        source: Source::Directory(root, trust),
        segment: Cursor::default(),
        seen: vec![],
        length: 0,
    };
    let head = verify(&mut parts, cfg, pin, None, |_| {})?;
    let mut source = parts.source;
    let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, listen))?;
    let host = format!("127.0.0.1:{listen}");
    println!(
        "{}",
        json!({"ready":true,"port":listen,"head":head,"publicLaunch":false,"manifestSha3":manifest_pin})
    );
    io::stdout().flush()?;
    for connection in listener.incoming() {
        let mut stream = connection?;
        stream.set_write_timeout(Some(Duration::from_secs(8)))?;
        // A malformed request or a file changed since startup terminates only
        // that connection. The OS drops the socket at the end of this scope.
        let _ = serve_one(&mut stream, &host, &raw, &mut source);
    }
    Err("Archive provider stopped".into())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn archive_sources_require_distinct_operator_ports() {
        assert_eq!(origins("27019,27119").unwrap(), [27019, 27119]);
        for text in [
            "",
            "27019",
            "08080,1234",
            "1234,1234",
            "80,9000",
            "localhost:8080,2345",
            "2345,65536",
            "4000,4001,4002,4003,4004,4005,4006,4007,4008",
        ] {
            assert!(origins(text).is_err());
        }
    }

    #[test]
    fn archive_server_refuses_cross_origin_credentials_and_ambiguous_messages() {
        let host = "127.0.0.1:1234";
        let req = "GET /manifest.json HTTP/1.1\r\nHost: 127.0.0.1:1234\r\n";
        assert_eq!(
            select(format!("{req}\r\n").as_bytes(), host).unwrap(),
            "manifest.json"
        );
        for suffix in [
            "Origin: null\r\n\r\n",
            "Cookie: a=b\r\n\r\n",
            "Authorization: Bearer x\r\n\r\n",
            "Host: replica\r\n\r\n",
            "Content-Length: 0\r\n\r\n",
            "\r\nunexpected",
        ] {
            assert!(select(format!("{req}{suffix}").as_bytes(), host).is_err());
        }
        assert!(select(format!("{req}\r\n").as_bytes(), "example.org").is_err());
    }
}
