# Linux x86-64 · Build 36

Use only isolated test infrastructure. Verify the signed catalog from a separate trusted copy of the Rust client. Compare the SHA-256 digest of the compressed archive with the checked catalog entry before extracting it. Extract into a new directory. The static Linux binary needs no system Node installation. The web assets are embedded in the executable. The service examples assume systemd with encrypted credentials.

## Disposable exercise

Run as an unprivileged account. Supply one strong disposable passphrase line through a private pipe from your own secret provider. The exercise creates an unused directory, starts separate local validator processes, verifies two individual rejoins and performs a cold replay. Replace SECRET_PROVIDER with the operator command. Keep your working directory private.

```sh
umask 077
SECRET_PROVIDER | ./oth cluster exercise ./private-lab 4 26600 8 4 0
```

For a persistent isolated network, pipe the same private passphrase to each command. Save the genesis and commitment on another trusted device. Use a fresh directory only for initialization. Use the actual commitment on restart.

```sh
SECRET_PROVIDER | ./oth node init ./private-net 4 26600
SECRET_PROVIDER | ./oth local ./private-net COMMITMENT 20036 26619 26618 --no-faucet --foreground
```

## Separate services

Deploy only selected roles. Place the extracted files under /opt/orethium, owned by root with no service write access. Install oth@.service (named oth.service.in in the source tree) under /etc/systemd/system. Create a dedicated system account and group named oth-ROLE for each role. Keep configuration under /etc/orethium owned by root. The executable binds local APIs to loopback. Avoid public exposure of development RPC, wallet or faucet services.

For a reader, use /etc/orethium/reader.env with your independent genesis hash and locally reachable pinned RPC ports. Use a separate file and a distinct port for each additional instance. Suggested ports are 26619 for reader, 26618 for gateway, 20036 for site and 20636 for explorer. Only enable services you actually need. A reader or explorer requires no signing secret.

```text
GENESIS=REPLACE_WITH_64_LOWERCASE_HEX_DIGITS
SOURCES=26610,26611,26612,26613
PORT=26619
```

On a separate host use authenticated private tunnels for each local source. Map a different port to each independently administered validator. Check genesis, tips and quorum before enabling writes. The gateway accepts signed transfers. It must never receive wallet secret material.

An independent validator operator must complete the private-network enrollment procedure in docs/OPERATORS-36.md. Never copy the whole local committee or the treasury to the operator. For one installed validator, set SEAT_DIR=/var/lib/oth-validator/seat and COMMITMENT in /etc/orethium/validator.env. Limit directory permissions to the validator user. Create an encrypted systemd credential named validator from the seat passphrase via a protected local provider. Add this drop-in at /etc/systemd/system/oth@validator.service.d/credentials.conf.

```ini
[Service]
LoadCredentialEncrypted=validator:/etc/credstore.encrypted/validator
ReadWritePaths=/var/lib/oth-validator
```

Use systemctl daemon-reload after reviewing configuration. Start the chosen instance with systemctl start oth@reader or systemctl start oth@validator. Check systemctl status and compare a replayed head with independent sources. Repeated failures stop after three starts within five minutes. Review operator logs before resuming. For staged archives set OTH_COLD_STORE_N and OTH_JOURNAL_PIN_N for the real seat number and verify access to the separate read-only volume. Keep offline backups of both history and checkpoints.

The example units are operator templates. A single-host launch cannot verify physical operator independence. Only unsigned development binaries and test credentials are supported in this kit.
