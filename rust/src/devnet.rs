//! Native supervision for a private single-host committee. The parent owns
//! one pipe per child. Only the cluster and an explicitly enabled faucet get
//! the vault passphrase, once over private stdin. No network control socket.
use crate::{
    Result,
    vault::{self, Enrollment},
};
use serde_json::{Value, json};
use std::{
    env,
    io::{self, BufRead, BufReader, Read, Write},
    path::Path,
    process::{Child, Command, Stdio},
    sync::mpsc,
    thread,
    time::Duration,
};

struct Service(Child);
impl Drop for Service {
    fn drop(&mut self) {
        drop(self.0.stdin.take());
        for _ in 0..40 {
            if matches!(self.0.try_wait(), Ok(Some(_))) {
                return;
            }
            thread::sleep(Duration::from_millis(25));
        }
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}

fn start(args: &[&str], password: Option<&[u8]>) -> Result<(Service, Value)> {
    let mut cmd = Command::new(env::current_exe()?);
    cmd.env_clear();
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x08000000);
        cmd.env(
            "SystemRoot",
            env::var_os("SystemRoot").ok_or("Missing Windows root")?,
        );
    }
    if args[0] == "cluster" {
        for id in 1..=7 {
            crate::cluster::storage_options(&mut cmd, id)?;
        }
    }
    if args[0] == "site" {
        for key in [
            "OTH_SITE_DATA",
            "OTH_SITE_DOWNLOADS",
            "OTH_SITE_CATALOG_SHA256",
            "OTH_MARKET_ARCHIVE",
            "OTH_PILOT_LINK",
        ] {
            if let Some(val) = env::var_os(key) {
                cmd.env(key, val);
            }
        }
    }
    let mut child = Service(
        cmd.args(args)
            .arg("--supervised")
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::inherit())
            .spawn()?,
    );
    if let Some(secret) = password {
        let pipe = child.0.stdin.as_mut().ok_or("Missing child input")?;
        pipe.write_all(secret)?;
        pipe.write_all(b"\n")?;
        pipe.flush()?;
    }
    let stdout = child.0.stdout.take().ok_or("Missing service output")?;
    let (tx, rx) = mpsc::sync_channel(1);
    thread::Builder::new()
        .name("service-ready".into())
        .spawn(move || {
            let mut bytes = Vec::new();
            if BufReader::new(stdout)
                .take(4096)
                .read_until(b'\n', &mut bytes)
                .is_ok()
                && bytes.ends_with(b"\n")
            {
                let _ = tx.send(bytes);
            }
        })?;
    let line = rx
        .recv_timeout(Duration::from_secs(110))
        .map_err(|_| "Service did not announce readiness")?;
    Ok((child, serde_json::from_slice(&line)?))
}

fn ports(base: u16, site: u16, reader: u16, gateway: u16) -> Result<()> {
    if !(1024..=65519).contains(&base)
        || site < 1024
        || (reader != 0 && reader == gateway)
        || [reader, gateway].contains(&site)
        || [site, reader, gateway]
            .into_iter()
            .any(|v| v != 0 && (v < 1024 || (base..=base + 16).contains(&v)))
    {
        return Err(
            "Devnet requires separate unprivileged ports outside the validator range".into(),
        );
    }
    Ok(())
}

fn pinned(msg: &Value, genesis: &str, port: u16, role: &str) -> bool {
    msg["genesis"] == genesis
        && msg["port"] == port
        && match role {
            "site" => msg["suite"] == 4 && msg["publicLaunch"] == false,
            "reader" => msg.get("writable").is_none() || msg["writable"] == false,
            "gateway" => msg["writable"] == true,
            _ => false,
        }
}

/// The portable launcher derives all validator addresses from a pinned local
/// enrollment. A foreground process may read the passphrase from a short-lived
/// secret provider. Supervised callers instead retain a live control pipe.
pub fn local(args: &[String]) -> Result<()> {
    let [dir, commitment, site, reader, gateway, policy, lifetime] = args else {
        return Err("Expected directory, commitment, three ports, faucet and lifetime".into());
    };
    let cfg = Enrollment::load(Path::new(dir), commitment)?;
    let seats = u8::try_from(cfg.transport_keys.len())?;
    run(
        &[
            dir.clone(),
            commitment.clone(),
            cfg.pin,
            cfg.first_port.to_string(),
            seats.to_string(),
            site.clone(),
            reader.clone(),
            gateway.clone(),
            policy.clone(),
            lifetime.clone(),
        ],
        true,
    )
}

pub fn command(args: &[String]) -> Result<()> {
    run(args, false)
}

fn run(args: &[String], portable: bool) -> Result<()> {
    let [
        dir,
        commitment,
        genesis,
        base,
        seats,
        site,
        reader,
        gateway,
        policy,
        flag,
    ] = args
    else {
        return Err("Expected private Devnet enrollment and ports".into());
    };
    let base = base.parse::<u16>()?;
    let seats = seats.parse::<u8>()?;
    let site = site.parse::<u16>()?;
    let reader = reader.parse::<u16>()?;
    let gateway = gateway.parse::<u16>()?;
    ports(base, site, reader, gateway)?;
    let faucet = match policy.as_str() {
        "--no-faucet" => false,
        "--local-faucet" if seats == 4 => true,
        "--pilot-faucet" if seats == 7 => true,
        _ => return Err("Invalid faucet policy".into()),
    };
    let supervised = match flag.as_str() {
        "--supervised" => true,
        "--foreground" if portable => false,
        _ => return Err("Invalid Devnet lifetime".into()),
    };
    if !matches!(seats, 4 | 7) {
        return Err("Expected a supervised local committee".into());
    }
    let cfg = Enrollment::load(Path::new(dir), commitment)?;
    if !cfg.hosts.is_empty()
        || !cfg.successors.is_empty()
        || cfg.operator_checkins
        || !cfg.retained.is_empty()
        || cfg.first_port != base
        || cfg.pin != *genesis
        || cfg.transport_keys.len() != usize::from(seats)
    {
        return Err("Unexpected committee or network".into());
    }
    let secret = vault::read_password()?;
    let (tx, rx) = mpsc::channel();
    // Retain the sender during foreground operation. Closing the secret
    // provider must not be mistaken for a supervisor shutdown request.
    let _foreground = if supervised {
        thread::Builder::new()
            .name("devnet-parent".into())
            .spawn(move || {
                let _ = io::stdin().read(&mut [0]);
                let _ = tx.send(());
            })?;
        None
    } else {
        Some(tx)
    };
    let (cluster, hello) = start(&["cluster", "serve", dir, commitment], Some(&secret))?;
    if hello["commitment"] != *commitment
        || hello["genesis"] != *genesis
        || hello["seats"] != seats
        || hello["rpcPort"] != cfg.api(1)
        || hello["ready"] != true
    {
        return Err("Unexpected cluster enrollment".into());
    }
    let mut children = vec![cluster];
    let sources = |count| {
        (1..=count)
            .map(|i| cfg.api(i).to_string())
            .collect::<Vec<_>>()
            .join(",")
    };
    let all = sources(seats);
    let number = site.to_string();
    let mut web = vec!["site", genesis.as_str(), &all, &number];
    if faucet {
        web.extend([
            if seats == 7 {
                "--pilot-faucet"
            } else {
                "--local-faucet"
            },
            dir,
            commitment,
        ]);
    }
    let (server, msg) = start(&web, faucet.then_some(secret.as_slice()))?;
    drop(secret);
    if !pinned(&msg, genesis, site, "site") {
        return Err("Unexpected site policy".into());
    }
    children.push(server);
    for (role, port) in [("reader", reader), ("gateway", gateway)] {
        if port == 0 {
            continue;
        }
        let (service, msg) = start(&[role, genesis, &all, &port.to_string()], None)?;
        if !pinned(&msg, genesis, port, role) {
            return Err("Unexpected replica policy".into());
        }
        children.push(service);
    }
    let mut announced = false;
    loop {
        for child in &mut children {
            if child.0.try_wait()?.is_some() {
                return Err("A supervised service stopped".into());
            }
        }
        if !announced {
            if rx.try_recv().is_ok() {
                return Ok(());
            }
            println!(
                "{}",
                json!({"ready":true,"suite":4,"publicLaunch":false,"genesis":genesis,"seats":seats,"port":site,"reader":reader,"gateway":gateway,"faucet":faucet})
            );
            io::stdout().flush()?;
            announced = true;
        }
        if !matches!(
            rx.recv_timeout(Duration::from_millis(200)),
            Err(mpsc::RecvTimeoutError::Timeout)
        ) {
            return Ok(());
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn distinct_ports_and_disabled_replicas() {
        assert!(ports(25300, 20030, 0, 0).is_ok());
        assert!(ports(25300, 20030, 25319, 25318).is_ok());
        for bad in [
            (25300, 25316, 0, 0),
            (25300, 20030, 25310, 0),
            (25300, 20030, 25319, 25319),
            (25300, 20030, 0, 1),
            (65520, 20030, 0, 0),
            (25300, 20030, 20030, 0),
        ] {
            assert!(ports(bad.0, bad.1, bad.2, bad.3).is_err());
        }
    }
    #[test]
    fn require_pinned_roles_and_both_signatures() {
        let mut msg = json!({"port":20030,"genesis":"a","suite":4,"publicLaunch":false});
        assert!(pinned(&msg, "a", 20030, "site"));
        assert!(!pinned(&msg, "b", 20030, "site"));
        assert!(!pinned(&msg, "a", 20031, "site"));
        msg["suite"] = json!(3);
        assert!(!pinned(&msg, "a", 20030, "site"));
        msg["suite"] = json!(4);
        msg["publicLaunch"] = json!(true);
        assert!(!pinned(&msg, "a", 20030, "site"));
        assert!(!pinned(&msg, "a", 20030, "gateway"));
        msg["writable"] = json!(true);
        assert!(pinned(&msg, "a", 20030, "gateway"));
        assert!(!pinned(&msg, "a", 20030, "reader"));
    }
}
