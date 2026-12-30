"""Replay a disposable operator upgrade and loss of an archive provider.
Pass an independently trusted new executable and (optionally) the prior one.
Never opens an existing deployment. stdout contains only public measurements.
"""
import argparse
from concurrent.futures import ThreadPoolExecutor
from contextlib import ExitStack, contextmanager
import hashlib
import json
import os
from pathlib import Path
import secrets
import shutil
import socket
import subprocess
import tempfile
import time


def check(value, reason):
    if not value:
        raise RuntimeError(reason)


def clean_env():
    return {k: os.environ[k] for k in ("SystemRoot", "WINDIR") if k in os.environ}


def call(exe, *args, password=b"", reject=False):
    result = subprocess.run([str(exe), *map(str, args)], input=password, env=clean_env(),
                            stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=240)
    if reject:
        check(result.returncode == 1 and result.stderr.startswith(b"OTH: "),
              "Negative case was accepted or crashed")
        if isinstance(reject, bytes):
            check(reject in result.stderr, "Rejected for an unexpected reason")
        return None
    check(result.returncode == 0, "Operator check failed at " + str(args[1]))
    return [json.loads(line) for line in result.stdout.splitlines()]


def digest(path):
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, "sha3_256").hexdigest()


def free_port(offsets=(0,)):
    for _ in range(32):
        base = 20000 + secrets.randbelow(24000)
        try:
            with ExitStack() as stack:
                for offset in offsets:
                    probe = stack.enter_context(socket.socket(socket.AF_INET, socket.SOCK_STREAM))
                    probe.bind(("127.0.0.1", base + offset))
                return base
        except OSError:
            continue
    raise RuntimeError("No available loopback ports")


@contextmanager
def provider(exe, directory, pin, snapshot, manifest, head):
    port = free_port()
    args = [str(exe), "archive", "serve", ".", pin, "parts", snapshot, manifest, str(port)]
    # A bounded blocking read works on both Windows and Linux pipes. Always
    # stop and reap this specific child before joining its reader on timeout.
    with ThreadPoolExecutor(max_workers=1) as reader, subprocess.Popen(
        args, cwd=directory, env=clean_env(), stdin=subprocess.DEVNULL,
        stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
    ) as child:
        try:
            line = reader.submit(child.stdout.readline, 65536).result(timeout=90)
            check(line.endswith(b"\n"), "Archive provider failed to start")
            ready = json.loads(line)
            check(ready["ready"] is True and ready["port"] == port
                  and ready["head"] == head and ready["manifestSha3"] == manifest
                  and ready["publicLaunch"] is False, "Incorrect archive served")
            yield port, child
        finally:
            if child.poll() is None:
                child.terminate()
                try:
                    child.wait(timeout=5)
                except subprocess.TimeoutExpired:
                    child.kill()
                    child.wait(timeout=5)


def damage(directory):
    # Preserve length and the public manifest. The digest must still fail.
    with (directory / "parts" / "part-000000.bin").open("r+b") as stream:
        byte = stream.read(1)[0]
        stream.seek(0)
        stream.write(bytes([byte ^ 1]))


def transport(exe, root, net, pin, parts, count, snapshot, manifest, head):
    primary, backup, client = (root / name for name in ("primary", "backup", "client"))
    for directory in (primary, backup, client):
        directory.mkdir()
        shutil.copyfile(net / "committee.json", directory / "committee.json")
    for directory in (primary, backup):
        store = directory / "parts"
        store.mkdir()
        shutil.copyfile(parts / "manifest.json", store / "manifest.json")
        for i in range(count):
            name = f"part-{i:06}.bin"
            shutil.copyfile(parts / name, store / name)

    with provider(exe, primary, pin, snapshot, manifest, head) as (a, first), \
            provider(exe, backup, pin, snapshot, manifest, head) as (b, second):
        check(a != b and first.pid != second.pid, "Expected independent providers")
        command = ("archive", "fetch", client, pin, f"{a},{b}")
        out = client / "recovered"
        call(exe, *command, snapshot, "0" * 64, out, reject=b"pinned manifest")
        call(exe, *command, "0" * 64, manifest, out, reject=b"Invalid snapshot manifest")
        check(not out.exists(), "Incorrect pins published a snapshot")
        healthy, = call(exe, *command, snapshot, manifest, client / "baseline")
        check(healthy["partsBySource"] == [count, 0] and healthy["missesBySource"] == [0, 0]
              and healthy["head"] == head and digest(client / "baseline") == snapshot,
              "Healthy primary did not serve the complete archive")

        damage(primary)
        result, = call(exe, *command, snapshot, manifest, out)
        check(result["partsBySource"] == [count - 1, 1] and result["missesBySource"] == [1, 0]
              and result["manifestSha3"] == manifest and result["loopbackOnly"] is True
              and result["publicLaunch"] is False and result["head"] == head
              and result["digest"] == digest(out) == snapshot, "Invalid fallback replay")
        untouched = client / "occupied"
        untouched.write_bytes(b"preserve")
        call(exe, *command, snapshot, manifest, untouched, reject=b"unused output path")
        check(untouched.read_bytes() == b"preserve", "Fetcher overwrote an existing file")

        damage(backup)
        lost = client / "lost"
        call(exe, *command, snapshot, manifest, lost, reject=b"All sources failed for archive part 0")
        check(not lost.exists() and not list(client.glob(".oth-*.partial")),
              "Failed fetch left an output or staging file")
        check(first.poll() is None and second.poll() is None, "Provider exited on a corrupt part")
        check(digest(out) == snapshot, "Recovery changed an earlier download")
        return dict(providers=2, loopbackOnly=True, partsBySource=result["partsBySource"],
                    missesBySource=result["missesBySource"], replayVerified=True,
                    badPinsRejected=True, allDamagedRejected=True, overwriteRejected=True)


def exercise(exe, previous, root):
    pw = secrets.token_hex(32).encode("ascii") + b"\n"
    net = root / "private"
    base = free_port((0, 1, 2, 3, 10, 11, 12, 13))
    rows = call(previous, "cluster", "exercise", net, 4, base, 8, 4, 0, password=pw)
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
    fetched = transport(exe, root, net, pin, parts, result["parts"], direct["digest"],
                        manifest, end["head"])
    check(digest(target) == direct["digest"] and digest(seat / "votes.oth") == original,
          "Archive overwrite or journal modification")
    return dict(suite=4, transfers=end["payments"], height=end["head"]["height"],
                inputs=old_sizes, compactBytes=target.stat().st_size,
                partsBySource=recovered["partsBySource"], replayVerified=True,
                transport=fetched, sourceJournalUnchanged=True, publicLaunch=False)


def record_rotation(directory, challenge, proof):
    """Consume a public challenge only after the native verifier succeeded."""
    check(len(challenge) == 64 and all(c in "0123456789abcdef" for c in challenge),
          "Expected a lowercase SHA-256 sized challenge")
    check(proof.get("renewalVerified") is True and proof.get("suite") == 4
          and all(proof.get(k) is False for k in ("authorized", "installationChanged", "publicLaunch")),
          "Unexpected rotation proof")
    check(directory.is_dir() and not directory.is_symlink(), "Use a dedicated local directory")
    target = directory / (challenge + ".receipt")
    # Never clear a partial receipt automatically. A crash consumes the
    # challenge and demands a fresh ceremony rather than authorizing reuse.
    try:
        with target.open("xb") as stream:
            stream.write(json.dumps(dict(proof, challenge=challenge), sort_keys=True).encode() + b"\\n")
            stream.flush()
            os.fsync(stream.fileno())
    except FileExistsError as error:
        raise RuntimeError("Challenge already recorded. Use a fresh challenge") from error
    if os.name == "posix":
        fd = os.open(directory, os.O_RDONLY | os.O_DIRECTORY)
        try:
            os.fsync(fd)
        finally:
            os.close(fd)
    return dict(proof, recorded=True, challenge=challenge)


def check_progress(exe, request, prior, maximum_age):
    folder, commitment, log = request
    check(1 <= maximum_age <= 86400, "Supply an age of one second to one day")
    # Detect a concurrent heartbeat during inspection. Retry once. Never use
    # an unverified append to make a previously verified stale record look fresh.
    def stamp():
        info = Path(log).stat()
        return info.st_ino, info.st_size, info.st_mtime_ns
    for _ in range(2):
        before = stamp()
        progress, = call(exe, "cluster", "progress", folder, commitment, log, *(prior or []))
        if before == stamp():
            break
    else:
        raise RuntimeError("Trial changed during inspection. Retry")
    check(progress["suite"] == 4 and progress["previousVerified"] is bool(prior)
          and progress["publicLaunch"] is False, "Unexpected progress report")
    age = (time.time_ns() - before[2]) / 1e9
    complete = progress["transcriptComplete"]
    healthy = age >= 0 and (complete or age <= maximum_age)
    return dict(progress, logAgeSeconds=round(age, 3), maximumAgeSeconds=maximum_age,
                recentOrComplete=healthy)


def check_recording():
    # Exercise the filesystem boundary separately from the Rust signature tests.
    with tempfile.TemporaryDirectory() as folder:
        destination = Path(folder)
        challenge = secrets.token_hex(32)
        record = dict(renewalVerified=True, suite=4, authorized=False,
                      installationChanged=False, publicLaunch=False)
        record_rotation(destination, challenge, record)
        item = destination / (challenge + ".receipt")
        original = item.read_bytes()
        for token, entry in ((challenge, record), ("../", record),
                             (secrets.token_hex(32), dict(record, renewalVerified=False))):
            try:
                record_rotation(destination, token, entry)
            except RuntimeError:
                continue
            raise RuntimeError("Invalid record was accepted")
        check(list(destination.iterdir()) == [item] and original == item.read_bytes(),
              "Prior receipt was changed")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("candidate", type=Path)
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument("--previous", type=Path)
    mode.add_argument("--progress", nargs=3, metavar=("FOLDER", "COMMITMENT", "LOG"))
    mode.add_argument("--record-rotation", nargs=11, metavar="ARG")
    parser.add_argument("--prior", nargs=2, metavar=("ROWS", "SHA256"))
    parser.add_argument("--maximum-age", type=int)
    opts = parser.parse_args()
    if not opts.progress and (opts.prior or opts.maximum_age is not None):
        parser.error("Use --prior and --maximum-age only with --progress")
    if opts.progress:
        report = check_progress(opts.candidate.resolve(strict=True), opts.progress, opts.prior,
                                120 if opts.maximum_age is None else opts.maximum_age)
        print(json.dumps(report))
        raise SystemExit(0 if report["recentOrComplete"] else 2)
    if opts.record_rotation:
        directory, *inputs = opts.record_rotation
        proof, = call(opts.candidate.resolve(strict=True), "rotation", "verify", *inputs)
        print(json.dumps(record_rotation(Path(directory), inputs[5], proof)))
        raise SystemExit(0)
    check_recording()
    with tempfile.TemporaryDirectory() as tmp:
        print(json.dumps(exercise(opts.candidate.resolve(strict=True),
                                  (opts.previous or opts.candidate).resolve(strict=True),
                                  Path(tmp))))
