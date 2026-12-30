//! Standalone local fault and endurance test. Only fresh, isolated vaults
//! can ever supply payments. All replicas validate the full signed history.
use super::{Seat, local, quantity, readiness, start};
use crate::{
    HybridSigningKey, Result, node,
    validator::{Progress, Replica},
    vault::{self, Enrollment},
};
use serde_json::{Value, json};
use std::{
    env,
    io::{self, Write},
    path::Path,
    thread,
    time::{Duration, Instant},
};

#[path = "exercise_log.rs"]
pub(super) mod exercise_log;

struct Plan {
    seats: usize,
    base: u16,
    blocks: u64,
    size: u64,
    window: Duration,
}

impl Plan {
    fn parse(fields: &[String]) -> Result<Self> {
        let [n, port, count, size, window] = fields else {
            return Err("Expected seats, base, blocks, payments and duration".into());
        };
        let seats = quantity(n, 7)? as usize;
        let blocks = quantity(count, 1024)?;
        let base = quantity(port, 65519)? as u16;
        let seconds = if window == "0" {
            0
        } else {
            quantity(window, 604800)?
        };
        if !matches!(seats, 4 | 7) || base < 1024 || blocks < 8 || !blocks.is_multiple_of(8) {
            return Err("Expected four or seven seats, unprivileged base and 8 to 1024 blocks in multiples of eight".into());
        }
        Ok(Self {
            seats,
            base,
            blocks,
            size: quantity(size, 48)?,
            window: Duration::from_secs(seconds),
        })
    }
    // Outages are disjoint. Leave enough time for the recovered seats
    // to vote in another block and exercise their recovered histories.
    fn missing(&self, index: u64) -> Option<usize> {
        match index * 8 / self.blocks {
            1 | 2 => Some(0),
            5 | 6 => Some(self.seats - 1),
            _ => None,
        }
    }
}

struct Lab<'a> {
    dir: &'a Path,
    pin: &'a str,
    cfg: &'a Enrollment,
}
impl Lab<'_> {
    fn boot(&self, secret: &[u8]) -> Result<Vec<Option<Seat>>> {
        let children = (1..=self.cfg.transport_keys.len())
            .map(|i| start(self.dir, self.pin, i as u8, secret))
            .collect::<Result<Vec<_>>>()?;
        Ok(readiness(children, self.cfg)?
            .into_iter()
            .map(Some)
            .collect())
    }
    fn available(&self, seats: &mut [Option<Seat>], missing: Option<usize>) -> Result<()> {
        if self.dir.join("stop").try_exists()? {
            return Err("Exercise stopped before completion".into());
        }
        for (i, seat) in seats.iter_mut().enumerate() {
            if let Some(s) = seat {
                if missing == Some(i) || s.0.try_wait()?.is_some() {
                    return Err("Unexpected local validator state".into());
                }
            } else if missing != Some(i) {
                return Err("Missing required validator".into());
            }
        }
        Ok(())
    }
    fn replicas(&self) -> Result<Vec<Replica>> {
        self.cfg
            .transport_keys
            .iter()
            .map(|_| Replica::from_genesis(&self.cfg.pin, self.cfg.genesis.clone()))
            .collect()
    }
    fn check(
        &self,
        replicas: &mut [Replica],
        missing: Option<usize>,
        receipt: &Progress,
        recipient: &str,
        count: u64,
    ) -> Result<()> {
        let address = self.cfg.genesis["treasury"]
            .as_str()
            .ok_or("Missing treasury")?;
        let funds = self.cfg.genesis["accounts"][address]["balance"]
            .as_u64()
            .ok_or("Missing treasury balance")?;
        let remaining = funds.checked_sub(count).ok_or("Invalid test amount")?;
        thread::scope(|scope| -> Result<()> {
            let mut tasks = vec![];
            for (slot, replica) in replicas.iter_mut().enumerate() {
                if Some(slot) == missing {
                    continue;
                }
                let port = self.cfg.api((slot + 1) as u8);
                tasks.push(
                    thread::Builder::new()
                        .name("exercise-replay".into())
                        .spawn_scoped(scope, move || -> Result<()> {
                            let client = crate::Client::with_timeout(port, Duration::from_secs(45));
                            let head = replica.sync(&client)?;
                            let from = replica.account(address)?;
                            if head.genesis != self.cfg.pin
                                || head.tip != receipt.tip
                                || head.state_root != receipt.state_root
                                || head.height != receipt.height
                                || head.transactions != count
                                || head.votes != receipt.votes
                                || from["balance"] != remaining
                                || from["nonce"] != count
                                || replica.account(recipient)?["balance"] != count
                                || crate::execution::state_root(replica.state())?
                                    != receipt.state_root
                            {
                                return Err("Exercise failed to reconcile a validator".into());
                            }
                            Ok(())
                        })?,
                );
            }
            for task in tasks {
                task.join().map_err(|_| "Exercise replay interrupted")??;
            }
            Ok(())
        })
    }
}
fn emit(row: Value) -> Result<()> {
    let mut out = io::stdout().lock();
    writeln!(out, "{row}")?;
    out.flush()?;
    Ok(())
}

pub(super) fn exercise(args: &[String]) -> Result<()> {
    let [path, fields @ ..] = args else {
        return Err("Expected an unused private directory".into());
    };
    let dir = Path::new(path);
    let plan = Plan::parse(fields)?;
    if dir.try_exists()?
        || (1..=plan.seats).any(|i| {
            env::var_os(format!("OTH_COLD_STORE_{i}")).is_some()
                || env::var_os(format!("OTH_JOURNAL_PIN_{i}")).is_some()
        })
    {
        return Err(
            "Use a new private exercise directory with no previous journal settings".into(),
        );
    }
    let secret = vault::read_password()?;
    let init = vault::init(dir, plan.seats, plan.base, &secret)?;
    let pin = init["commitment"].as_str().ok_or("Missing commitment")?;
    let cfg = local(dir, pin)?;
    let lab = Lab {
        dir,
        pin,
        cfg: &cfg,
    };
    let mut fleet = lab.boot(&secret)?;
    let mut replicas = lab.replicas()?;
    let network = cfg.genesis["network"].as_str().ok_or("Missing network")?;
    let receiver = HybridSigningKey::generate()?.address()?;
    let initial = replicas[0].progress()?;
    if initial.transactions != 0 || initial.height != 0 {
        return Err("Expected a fresh genesis".into());
    }
    emit(
        json!({"stage":"ready","format":"OTH-EXERCISE-36","genesis":cfg.pin,"commitment":pin,
        "suite":4,"seats":plan.seats,"blocks":plan.blocks,"size":plan.size,"windowSeconds":plan.window.as_secs(),
        "publicLaunch":false,"singleHost":true,"independenceVerified":false}),
    )?;
    let mut last = initial;
    let mut absent: Option<usize> = None;
    let mut rejoined_votes = 0u64;
    let mut recoveries = 0;
    let mut probes = 0u64;
    let begun = Instant::now();
    let mut checked_at = begun;
    for i in 0..plan.blocks {
        let target = plan.window * (i as u32) / ((plan.blocks - 1) as u32);
        while let Some(left) = target.checked_sub(begun.elapsed()) {
            lab.available(&mut fleet, absent)?;
            thread::sleep(left.min(Duration::from_secs(2)));
            if checked_at.elapsed() >= Duration::from_secs(30) {
                lab.check(&mut replicas, absent, &last, &receiver, i * plan.size)?;
                probes += 1;
                emit(
                    json!({"stage":"heartbeat","height":last.height,"tip":last.tip,
                "active":plan.seats-usize::from(absent.is_some()),"checks":probes,"elapsedMs":begun.elapsed().as_millis()}),
                )?;
                checked_at = Instant::now();
            }
        }
        let missing = plan.missing(i);
        let mut rejoined = None;
        if missing != absent {
            if let Some(id) = missing {
                drop(fleet[id].take().ok_or("Seat already stopped")?);
            } else {
                let seat = absent.ok_or("No offline seat")?;
                let survivors: Vec<_> =
                    fleet.iter().map(|s| s.as_ref().map(|c| c.0.id())).collect();
                fleet[seat] = Some(super::rejoin(
                    dir,
                    pin,
                    &cfg,
                    &secret,
                    (seat + 1) as u8,
                    last.height,
                )?);
                for (idx, child) in fleet.iter().enumerate() {
                    if idx != seat && child.as_ref().map(|c| c.0.id()) != survivors[idx] {
                        return Err("Surviving process changed".into());
                    }
                }
                rejoined = Some(seat + 1);
                lab.check(&mut replicas, None, &last, &receiver, i * plan.size)?;
                recoveries += 1;
            }
            absent = missing;
        }
        lab.available(&mut fleet, absent)?;
        let slot = last
            .leader_order
            .iter()
            .filter_map(|&id| usize::from(id).checked_sub(1))
            .find(|&id| id < plan.seats && Some(id) != absent)
            .ok_or("No eligible local seat")?;
        // Only hold the decrypted treasury while signing this one batch.
        let payer = vault::open(&dir.join("treasury"), &cfg, &secret)?;
        if payer.id != 0 || payer.signer.address()? != cfg.genesis["treasury"] {
            return Err("Incorrect local exercise key".into());
        }
        let mut txs = Vec::with_capacity(plan.size as usize);
        for k in 1..=plan.size {
            txs.push(
                payer
                    .signer
                    .sign_transfer(network, i * plan.size + k, &receiver, 1, "")?,
            );
        }
        drop(payer);
        let receipt = node::submit_verified(&mut replicas[slot], cfg.api((slot + 1) as u8), txs)?;
        let count = (i + 1) * plan.size;
        if receipt.height != i + 1 || receipt.transactions != count {
            return Err("Unexpected activity in the test enrollment".into());
        }
        lab.check(&mut replicas, absent, &receipt, &receiver, count)?;
        lab.available(&mut fleet, absent)?;
        let signed = receipt
            .votes
            .checked_sub(last.votes)
            .ok_or("Invalid vote counter")?;
        if signed != (plan.seats - usize::from(absent.is_some())) as u64 {
            return Err("Exercise requires a distinct verified vote from every active seat".into());
        }
        if rejoined.is_some() {
            rejoined_votes += 1;
        }
        last = receipt;
        checked_at = Instant::now();
        emit(
            json!({"stage":"confirmed","height":last.height,"tip":last.tip,"payments":count,
            "rejoined":rejoined,"newVotes":signed,"offlineSeat":absent.map(|k|k+1),"checked":plan.seats-usize::from(absent.is_some()),"recoveries":recoveries}),
        )?;
    }
    drop(fleet);
    let mut rebooted = lab.boot(&secret)?;
    drop(secret);
    let count = plan.blocks * plan.size;
    lab.check(&mut lab.replicas()?, None, &last, &receiver, count)?;
    lab.available(&mut rebooted, None)?;
    drop(rebooted);
    if recoveries != 2 || rejoined_votes != 2 || begun.elapsed() < plan.window {
        return Err("Incomplete operator exercise".into());
    }
    emit(
        json!({"stage":"complete","format":"OTH-EXERCISE-36","head":last,"suite":4,
        "liveRejoins":rejoined_votes,"replayedSeats":plan.seats,"payments":count,"recoveries":recoveries,"waitChecks":probes,
        "elapsedMs":begun.elapsed().as_millis(),"publicLaunch":false,"singleHost":true,"independenceVerified":false}),
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    fn plan(arg: &str) -> Result<Plan> {
        Plan::parse(
            &arg.split_whitespace()
                .map(str::to_owned)
                .collect::<Vec<_>>(),
        )
    }
    #[test]
    fn isolates_outages_before_final_cold_replay() -> Result<()> {
        for n in [4, 7] {
            let p = plan(&format!("{n} 21000 128 32 172800"))?;
            assert_eq!(p.missing(0), None);
            assert_eq!(p.missing(16), Some(0));
            assert_eq!(p.missing(48), None);
            assert_eq!(p.missing(80), Some(n - 1));
            assert_eq!(p.missing(112), None);
            assert_eq!(p.missing(127), None);
        }
        Ok(())
    }
    #[test]
    fn refuses_unbounded_runs() {
        for x in [
            "3 23000 8 1 0",
            "4 65520 8 1 0",
            "4 22000 9 1 1",
            "4 22000 8 49 2",
            "4 22000 8 1 604801",
            "4 22000 8 0 0",
            "7 23000 8 2 00",
        ] {
            assert!(plan(x).is_err());
        }
    }
}
