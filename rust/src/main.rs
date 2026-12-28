use orethium_local::{
    Client, DEFAULT_PORT, ERA_COUNT, REWARD_SLOTS, Result, SUPPLY, format_oth, parse_oth,
    valid_address,
};
use std::{env, process::ExitCode};

const HELP: &str = "ORETHIUM LOCAL CLIENT
  oth status [GENESIS_HASH]     Read chain status and committee size
  oth account ADDRESS [GENESIS_HASH]  Read available and staked OTH
  oth verify [GENESIS_HASH]     Check commitments, transaction signatures and votes
  oth address ADDRESS           Check mixed-case OTH formatting and checksum offline
  oth to-units AMOUNT           Convert OTH to integer micro-OTH offline
  oth from-units INTEGER        Format integer micro-OTH offline

Network requests use 127.0.0.1 only. Set OTH_PORT to change port 19748.";

fn client() -> Result<Client> {
    let port = match env::var("OTH_PORT") {
        Ok(value) => value.parse::<u16>()?,
        Err(env::VarError::NotPresent) => DEFAULT_PORT,
        Err(e) => return Err(e.into()),
    };
    if port == 0 {
        return Err("Invalid OTH_PORT".into());
    }
    Ok(Client::new(port))
}

fn run() -> Result<()> {
    let args: Vec<_> = env::args().skip(1).collect();
    let command = args.first().map_or("help", String::as_str);
    let params = &args[args.len().min(1)..];
    match (command, params) {
        ("help" | "--help" | "-h", []) => println!("{HELP}"),
        ("status", [] | [_]) => {
            let node = client()?;
            let s = match params.first() {
                Some(pin) => node.status_pinned(pin)?,
                None => node.status()?,
            };
            println!("{}  •  HEIGHT {}", s.chain_id, s.height);
            println!("PROFILE   {}", s.profile);
            if let Some(pin) = params.first() {
                println!("PINNED GENESIS  {pin}");
            }
            println!("CAP       {} OTH", format_oth(s.supply));
            println!("ISSUED    {} OTH", format_oth(s.issued));
            println!("MINED     {} OTH", format_oth(s.emission.mined));
            println!("ERA       {}/{}", s.emission.era, ERA_COUNT);
            println!("SLOT      {}/{}", s.emission.slot, REWARD_SLOTS);
            println!("REWARD    {} OTH", format_oth(s.emission.reward));
            println!("TIP       {}", s.tip);
            println!("TREASURY  {}", s.treasury);
            println!("COMMITTEE {}  •  QUORUM {}", s.seats(), s.quorum);
            if s.validators.is_empty() {
                println!("READY     NOT REPORTED");
            } else {
                println!("READY     {}/{}", s.ready_validators(), s.seats());
            }
            for v in s.validators {
                println!(
                    "V{}  {:7}  HEIGHT {}",
                    v.id,
                    if v.online { "ONLINE" } else { "OFFLINE" },
                    v.height
                );
            }
        }
        ("account", [address] | [address, _]) => {
            let node = client()?;
            let account = match params.get(1) {
                Some(pin) => node.account_pinned(address, pin)?,
                None => node.account(address)?,
            };
            println!("ACCOUNT    {}", account.address);
            println!("AVAILABLE  {} OTH", format_oth(account.balance));
            println!("STAKED     {} OTH", format_oth(account.staked));
            println!("DELEGATION REWARDS  {} OTH", format_oth(account.rewards));
            println!("MINED      {} OTH", format_oth(account.mined));
            println!("NONCE      {}", account.nonce);
        }
        ("verify", [] | [_]) => {
            let report = client()?.verify(params.first().map(String::as_str))?;
            println!("GENESIS   {}", report.genesis);
            println!(
                "TRUST     {}",
                if report.pinned {
                    "PINNED GENESIS"
                } else {
                    "NODE-SUPPLIED GENESIS"
                }
            );
            println!("TIP       {}", report.tip);
            println!("HEIGHT    {}", report.height);
            println!("TX SIGS   {}", report.transactions);
            println!("VOTES     {}", report.votes);
            println!("COMMITMENTS AND SIGNATURES VERIFIED • LEDGER EXECUTION EXCLUDED");
        }
        ("address", [address]) => {
            if !valid_address(address) {
                return Err("Invalid OTH address or checksum".into());
            }
            println!("VALID OTH CHECKSUM");
        }
        ("to-units", [amount]) => println!("{}", parse_oth(amount)?),
        ("from-units", [text]) => {
            if !text.bytes().all(|b| b.is_ascii_digit()) || text.parse::<u64>()? > SUPPLY {
                return Err("Expected unsigned micro-OTH within the local supply".into());
            }
            println!("{}", format_oth(text.parse()?));
        }
        _ => return Err("Unexpected arguments. Run oth --help.".into()),
    }
    Ok(())
}

fn main() -> ExitCode {
    match run() {
        Ok(()) => ExitCode::SUCCESS,
        Err(e) => {
            eprintln!("OTH: {e}");
            ExitCode::FAILURE
        }
    }
}
