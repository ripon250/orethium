#!/usr/bin/env python3
"""Create or replay an isolated public Orethium snapshot with Python 3.11+.

Use 'roundtrip EXE' for a single-machine check. For separate hosts, run
'produce EXE NEW_DIR', transfer just committee.json and snapshot.bin, and
pass the printed pins to 'verify EXE DIR' through an independent channel.
Each host uses its own trusted build. Never transfer the executable or keys.
"""
import argparse
import hashlib
import json
import os
from pathlib import Path
import re
import secrets
import socket
import subprocess
import sys
from contextlib import ExitStack
from tempfile import TemporaryDirectory


SEATS = 7
VOTES = [7, 6, 6, 7, 7, 6, 6, 7]
PINS = ("commitment", "digest", "genesis", "tip", "state_root")
ROSTER = "committee.json"
SNAPSHOT = "snapshot.bin"


class Rejected(Exception):
    """A failed check. Messages never contain subprocess output or paths."""


def require(condition, reason):
    if not condition:
        raise Rejected(reason)


def run(exe, *args, password=b"", cwd=None):
    # Only the fresh local exercise needs a secret, supplied on stdin.
    # No CI credentials, existing enrollment settings or operator logs.
    env = {k: os.environ[k] for k in ("SystemRoot", "WINDIR") if k in os.environ}
    result = subprocess.run([str(exe), *map(str, args)], input=password, env=env,
                            stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
                            shell=False, cwd=cwd, timeout=240)
    require(result.returncode == 0, f"Rust {args[0]} {args[1]} rejected")
    return [json.loads(line) for line in result.stdout.splitlines()]


def base_port():
    for _ in range(32):
        base = 20000 + secrets.randbelow(22000)
        try:
            with ExitStack() as stack:
                for offset in (0, 10):
                    for seat in range(SEATS):
                        sock = stack.enter_context(socket.socket(socket.AF_INET, socket.SOCK_STREAM))
                        sock.bind(("127.0.0.1", base + offset + seat))
                return base
        except OSError:
            continue
    raise Rejected("No free loopback port range")


def read_file(path, limit):
    require(not path.is_symlink() and path.is_file() and 0 < path.stat().st_size <= limit,
            "Expected a bounded regular public file")
    with path.open("rb") as stream:
        data = stream.read(limit + 1)
    require(0 < len(data) <= limit, "Public input too large")
    return data


def public_roster(cfg):
    fields = ("genesis", "pin", "firstPort", "transportKeys")
    require(set(cfg) == set(fields), "Non-local enrollment")
    return json.dumps({k: cfg[k] for k in fields}, separators=(",", ":")).encode()


def read_public(directory):
    require(not directory.is_symlink() and {p.name for p in directory.iterdir()} == {ROSTER, SNAPSHOT},
            "Wrong public inventory")
    return read_file(directory / ROSTER, 65536), read_file(directory / SNAPSHOT, 32 * 1024 * 1024)


def verify(exe, directory, pins):
    require(all(re.fullmatch("[0-9a-f]{64}", pins[key]) for key in PINS), "Invalid independent pins")
    committee, snapshot = read_public(directory)
    cfg = json.loads(committee)
    require(committee == public_roster(cfg) and cfg["pin"] == pins["genesis"]
            and len(cfg["transportKeys"]) == SEATS, "Unexpected public enrollment")
    require(snapshot.startswith(b"OTH/SNAPSHOT/31\0")
            and hashlib.sha3_256(snapshot).hexdigest() == pins["digest"],
            "Compact snapshot digest mismatch")

    # Replay an isolated copy of precisely the two checked files. Rust
    # checks the complete enrollment including deterministic genesis,
    # canonical compact frames, both signatures, votes and state transitions.
    with TemporaryDirectory() as temp:
        root = Path(temp)
        (root / ROSTER).write_bytes(committee)
        (root / SNAPSHOT).write_bytes(snapshot)
        report, = run(exe, "archive", "verify", root, pins["commitment"],
                      root / SNAPSHOT, pins["digest"], cwd=root)
        require(read_public(root) == (committee, snapshot), "Replay modified public inputs")
    head = report["head"]
    require(report["digest"] == pins["digest"] and head["genesis"] == pins["genesis"]
            and head["tip"] == pins["tip"] and head["stateRoot"] == pins["state_root"]
            and head["height"] == len(VOTES) and head["transactions"] == 32
            and head["votes"] == sum(VOTES) and sorted(head["leaderOrder"]) == list(range(1, 8)),
            "Replayed head mismatch")
    return head


def produce(exe, destination):
    require(not destination.exists(), "Use a fresh public output directory")
    with TemporaryDirectory() as temp:
        root = Path(temp)
        net, public = root / "private", root / "public"
        public.mkdir()
        secret = secrets.token_hex(32).encode() + b"\n"
        rows = run(exe, "cluster", "exercise", net, SEATS, base_port(), 8, 4, 0, password=secret)
        ready, end = rows[0], rows[-1]
        require(ready["stage"] == "ready" and ready["seats"] == SEATS
                and end["stage"] == "complete" and end["suite"] == 4
                and end["publicLaunch"] is False and end["liveRejoins"] == 2
                and end["replayedSeats"] == SEATS and end["payments"] == 32
                and [r["newVotes"] for r in rows[1:-1]] == VOTES, "Incomplete local exercise")
        head = end["head"]
        exported, = run(exe, "node", "snapshot-compact", net / "seat-1", ready["commitment"],
                        public / SNAPSHOT, password=secret)
        require(exported["head"] == head, "Exported head mismatch")
        pins = dict(commitment=ready["commitment"], digest=exported["digest"],
                    genesis=ready["genesis"], tip=head["tip"], state_root=head["stateRoot"])
        roster = json.loads(read_file(net / ROSTER, 65536))
        (public / ROSTER).write_bytes(public_roster(roster))
        require(verify(exe, public, pins) == head, "Producer replay mismatch")
        destination.mkdir()
        for filename in (ROSTER, SNAPSHOT):
            with (destination / filename).open("xb") as out:
                out.write((public / filename).read_bytes())
    # The private network has been removed. Reopen the actual transfer
    # directory and replay in a second, fresh public-only working directory.
    require(verify(exe, destination, pins) == head, "Post-cleanup replay mismatch")
    return pins


def roundtrip(exe):
    with TemporaryDirectory() as temp:
        public = Path(temp) / "transfer"
        pins = produce(exe, public)
        extra = public / ".unexpected"
        extra.touch()
        try:
            verify(exe, public, pins)
        except Rejected:
            extra.unlink()
        else:
            raise Rejected("Extra files passed verification")
        for field in PINS:
            changed = dict(pins)
            changed[field] = ("1" if pins[field][0] == "0" else "0") + pins[field][1:]
            try:
                verify(exe, public, changed)
            except Rejected:
                continue
            raise Rejected("A changed pin passed verification")
        # Even if the transport digest is updated, damaged history must fail.
        path = public / SNAPSHOT
        data = bytearray(path.read_bytes())
        data[-1] ^= 1
        path.write_bytes(data)
        try:
            verify(exe, public, dict(pins, digest=hashlib.sha3_256(data).hexdigest()))
        except Rejected:
            return
        raise Rejected("Damaged history passed replay")


def publish_summary(pins, expected):
    commit = os.environ["CHECKOUT_SHA"]
    require(re.fullmatch("[0-9a-f]{40}", commit) and commit == expected == os.environ["GITHUB_SHA"],
            "Source commit mismatch")
    with Path(os.environ["GITHUB_STEP_SUMMARY"]).open("a", encoding="utf-8") as out:
        print("## Public snapshot replay passed\n", file=out)
        print("Suite 04 · 7 seats · 8 blocks · 32 payments · 52 votes\n", file=out)
        print(f"- Source commit `{commit}`", file=out)
        for key in PINS:
            label = "Snapshot SHA3-256" if key == "digest" else key.replace("_", " ").capitalize()
            print(f"- {label} `{pins[key]}`", file=out)


def main():
    parser = argparse.ArgumentParser(description=__doc__, allow_abbrev=False)
    sub = parser.add_subparsers(dest="mode", required=True)
    for mode in ("produce", "verify", "roundtrip"):
        command = sub.add_parser(mode, allow_abbrev=False)
        command.add_argument("exe", type=Path)
        if mode != "roundtrip":
            command.add_argument("directory", type=Path)
        if mode == "produce":
            command.add_argument("--github-output", action="store_true")
        if mode == "verify":
            command.add_argument("--github-source", help="Source commit from producer job output")
            for key in PINS:
                command.add_argument("--" + key.replace("_", "-"), required=True)
    args = parser.parse_args()
    exe = args.exe.resolve(strict=True)
    if args.mode == "roundtrip":
        roundtrip(exe)
    elif args.mode == "produce":
        pins = produce(exe, args.directory)
        if args.github_output:
            publish_summary(pins, os.environ["GITHUB_SHA"])
            with Path(os.environ["GITHUB_OUTPUT"]).open("a", encoding="utf-8") as out:
                for key in PINS:
                    print(f"{key}={pins[key]}", file=out)
        else:
            print(json.dumps(pins))
        return
    else:
        pins = {key: getattr(args, key) for key in PINS}
        verify(exe, args.directory, pins)
        if args.github_source is not None:
            publish_summary(pins, args.github_source)
    print(json.dumps(dict(mode=args.mode, suite=4, seats=SEATS, payments=32,
                          votes=sum(VOTES), publicLaunch=False, verified=True)))


if __name__ == "__main__":
    try:
        main()
    except Rejected as error:
        sys.exit(str(error))
    except (OSError, ValueError, KeyError, IndexError, TypeError, subprocess.SubprocessError) as error:
        sys.exit(f"Cross-host check failed ({type(error).__name__})")
