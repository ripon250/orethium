"""Replay a disposable operator upgrade and loss of an archive provider.
Pass an independently trusted new executable and (optionally) the prior one.
Never opens an existing deployment. stdout contains only public measurements.
"""
import argparse
import hashlib
import json
import os
from pathlib import Path
import secrets
import subprocess
import tempfile


def check(value, reason):
    if not value:
        raise RuntimeError(reason)


def call(exe, *args, password=b"", reject=False):
    env = {k: os.environ[k] for k in ("SystemRoot", "WINDIR") if k in os.environ}
    result = subprocess.run([str(exe), *map(str, args)], input=password, env=env,
                            stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=240)
    if reject:
        check(result.returncode != 0, "Negative case was accepted")
        return None
    check(result.returncode == 0, "Operator check failed at " + str(args[1]))
    return [json.loads(line) for line in result.stdout.splitlines()]


def digest(path):
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, "sha3_256").hexdigest()


def exercise(exe, previous, root):
    pw = secrets.token_hex(32).encode("ascii") + b"\n"
    net = root / "private"
    rows = call(previous, "cluster", "exercise", net, 4, 28450, 8, 4, 0, password=pw)
    pin, end = rows[0]["commitment"], rows[-1]
    check(end["stage"] == "complete" and end["suite"] == 4 and
          end["payments"] == 32 and end["replayedSeats"] == 4 and
          end["publicLaunch"] is False, "Incomplete source history")
    seat = net / "seat-1"
    original = digest(seat / "votes.oth")
    # Require the new build to open the encrypted identity from the prior build.
    call(exe, "node", "inspect", seat, pin, password=b"incorrect-test-password\n", reject=True)
    current, = call(exe, "node", "inspect", seat, pin, password=pw)
    check(current["head"] == end["head"], "Upgraded replay differs")
    compact = root / "expected"
    direct, = call(previous, "node", "snapshot-compact", seat, pin, compact, password=pw)
    old_sizes = {}
    for mode in ("snapshot", "snapshot-packed"):
        old, output = root / mode, root / (mode + ".converted")
        source, = call(previous, "node", mode, seat, pin, old, password=pw)
        old_hash = digest(old)
        check(old_hash == source["digest"], "Source digest mismatch")
        call(exe, "archive", "migrate", net, pin, old, "0" * 64, output, reject=True)
        check(not output.exists(), "Bad pin left an output")
        new, = call(exe, "archive", "migrate", net, pin, old, old_hash, output)
        check(new["head"] == end["head"] and new["digest"] == digest(output)
              == direct["digest"] and digest(old) == old_hash, "Compatibility failure")
        call(previous, "archive", "verify", net, pin, output, new["digest"])
        old_sizes[mode] = old.stat().st_size
    parts, missing = root / "parts", root / "lost"
    result, = call(exe, "archive", "split", net, pin, compact, direct["digest"], parts)
    manifest = digest(parts / "manifest.json")
    check(manifest == result["manifestSha3"], "Invalid manifest pin")
    # Model one missing operator, one present operator with a bad object and
    # an independently mounted archive. Leave the original files untouched.
    bad = root / "corrupt"
    bad.mkdir()
    (bad / "part-000000.bin").write_bytes(b"invalid")
    target = root / "new-public-snapshot"
    prefix = ("archive", "recover", net, pin, missing, direct["digest"])
    call(exe, *prefix, "0" * 64, target, parts, reject=True)
    call(exe, *prefix, manifest, target, bad, reject=True)
    check(not target.exists(), "Failed recovery left a destination")
    recovered, = call(exe, *prefix, manifest, target, bad, parts)
    check(recovered["partsBySource"] == [0, 0, result["parts"]]
          and recovered["head"] == end["head"], "Different recovered history")
    call(exe, *prefix, manifest, target, parts, reject=True)
    check(digest(target) == direct["digest"] and digest(seat / "votes.oth") == original,
          "Archive overwrite or journal modification")
    return dict(suite=4, transfers=end["payments"], height=end["head"]["height"],
                inputs=old_sizes, compactBytes=target.stat().st_size,
                partsBySource=recovered["partsBySource"], replayVerified=True,
                sourceJournalUnchanged=True, publicLaunch=False)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("candidate", type=Path)
    parser.add_argument("--previous", type=Path)
    opts = parser.parse_args()
    with tempfile.TemporaryDirectory() as tmp:
        print(json.dumps(exercise(opts.candidate.resolve(strict=True),
                                  (opts.previous or opts.candidate).resolve(strict=True),
                                  Path(tmp))))
