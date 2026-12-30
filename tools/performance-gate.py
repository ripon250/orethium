#!/usr/bin/env python3
"""Compare two locally built, independently pinned Windows validators.

Run from the checkout with Python 3.11+ and Node on PATH. Output is one JSON
document on stdout. Redirect to a new evidence file outside the checkout.
The built-in self-test uses synthetic measurements and starts no processes.
"""
import argparse
import hashlib
import json
import math
import os
from pathlib import Path
import re
from statistics import fmean
import subprocess
import sys
import time
from datetime import datetime, timezone


ROOT = Path(__file__).resolve().parents[1]
DRIVER = ROOT / "tools" / "native-rate.mjs"
ORDER = ("baseline", "candidate", "candidate", "baseline")
SEATS = (4, 7)
BLOCKS, WIDTH = 10, 32
TIMEOUT = 480  # seconds per invocation, including both committees and replay
LIMITS = {"wallTps": 0.95, "replayMs": 1.10, "journalBytesPerTxPerSeat": 1.01}


def require(ok, reason):
    # Enforce these checks under python -O too.
    if not ok:
        raise ValueError(reason)


class Arguments(argparse.ArgumentParser):
    def error(self, message):
        raise ValueError("Invalid arguments. See --help")


def options():
    parser = Arguments(description=__doc__, allow_abbrev=False)
    parser.add_argument("--self-test", action="store_true")
    for role in ("baseline", "candidate"):
        parser.add_argument(f"--{role}", metavar="EXE")
        parser.add_argument(f"--{role}-sha256", metavar="HEX")
    args = vars(parser.parse_args())
    if args.pop("self_test"):
        require(not any(v is not None for v in args.values()), "Use --self-test alone")
        return None
    require(all(args.values()), "Both paths and both SHA-256 pins are mandatory")
    return args


def digest(path):
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def executable(raw):
    # The driver appends .exe to names without this exact suffix. Ensure the
    # file being measured is the very same local file that was hashed.
    path = Path(os.path.abspath(raw))
    require(re.fullmatch(r"[a-zA-Z]:", path.drive) and ":" not in str(path)[2:]
            and path.suffix == ".exe", "Expected a local Windows .exe")
    require(path.is_file() and path.resolve(strict=True) == path, "Invalid executable path")
    return path


def node_executable():
    # Do not use cmd.exe, shell associations, or a current-directory fallback.
    for entry in os.environ.get("PATH", "").split(os.pathsep):
        folder = Path(entry.strip('"'))
        if folder.is_absolute() and folder != ROOT:
            path = folder / "node.exe"
            if path.is_file():
                return executable(str(path))
    raise ValueError("No local node.exe on PATH")


def positive(value, label):
    require(type(value) in (int, float) and math.isfinite(value) and value > 0,
            f"Invalid {label}")
    return value


def unique(pairs):
    obj = dict(pairs)
    require(len(obj) == len(pairs), "Duplicate driver field")
    return obj


def sample(row, seats):
    stats, runs = row["stats"], row["runs"]
    require(row["seats"] == row["verifiedNodes"] == seats
            and row["signing"] == "parallel" and row["transactionsPerBlock"] == WIDTH
            and row["warmupBlocks"] == 1 and stats["pipeline"] is True
            and stats["soak"] is False and stats["senders"] == 1
            and stats["transactions"] == BLOCKS * WIDTH, "Unexpected workload or seat count")
    require(isinstance(runs, list) and len(runs) == BLOCKS
            and [r["height"] for r in runs] == list(range(3, BLOCKS + 3)),
            "Missing or out-of-order measured blocks")
    for run in runs:
        require(type(run["leader"]) is int and 1 <= run["leader"] <= seats,
                "Invalid block leader")
        positive(run["totalMs"], "block duration")
    growth = stats["journalBytes"]
    require(isinstance(growth, list) and len(growth) == seats
            and all(type(n) is int and 0 < n < 2**53 for n in growth),
            "Incomplete per-seat journal growth")
    retries = stats["readRetries"]
    require(type(retries) is int and retries >= 0, "Invalid read retry count")
    wall = positive(stats["wallMs"], "wall time")
    tps = positive(stats["wallTps"], "wall TPS")
    require(math.isclose(tps, BLOCKS * WIDTH * 1000 / wall, rel_tol=1e-9),
            "TPS inconsistent with elapsed time")
    return {
        "seats": seats, "transactions": BLOCKS * WIDTH, "readRetries": retries,
        "wallTps": tps, "wallMs": wall, "replayMs": positive(stats["replayMs"], "replay"),
        "journalBytes": growth, "journalBytesPerTxPerSeat": fmean(growth) / (BLOCKS * WIDTH),
    }


def parse(data):
    lines = data.decode("utf-8").splitlines()
    require(len(lines) == len(SEATS), "Expected exactly two committee results")
    return [sample(json.loads(line, object_pairs_hook=unique), n)
            for line, n in zip(lines, SEATS, strict=True)]


def compare(runs):
    require(tuple(run["role"] for run in runs) == ORDER, "Incomplete ABBA trial")
    comparisons = []
    for index, seats in enumerate(SEATS):
        by_role = {}
        for role in ("baseline", "candidate"):
            rows = [r["samples"][index] for r in runs if r["role"] == role]
            require(all(row["seats"] == seats for row in rows), "Mismatched committees")
            by_role[role] = {metric: fmean(row[metric] for row in rows) for metric in LIMITS}
        ratios = {m: by_role["candidate"][m] / by_role["baseline"][m] for m in LIMITS}
        failed = [m for m, ratio in ratios.items()
                  if (ratio < LIMITS[m] if m == "wallTps" else ratio > LIMITS[m])]
        comparisons.append({"seats": seats, "averages": by_role,
                            "candidateOverBaseline": ratios, "failedMetrics": failed})
    return comparisons


def invoke(argv, env, evidence):
    # native-rate owns its scratch directories and normal child cleanup.
    # On timeout, stop only the tree started here before leaving the gate.
    start = time.monotonic()
    with subprocess.Popen(argv, shell=False, cwd=ROOT, env=env, stdin=subprocess.DEVNULL,
                          stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                          creationflags=subprocess.CREATE_NO_WINDOW) as child:
        try:
            data, errors = child.communicate(timeout=TIMEOUT)
        finally:
            if child.poll() is None:
                try:
                    kill = Path(os.environ["SystemRoot"]) / "System32" / "taskkill.exe"
                    subprocess.run([str(kill), "/PID", str(child.pid), "/T", "/F"],
                                   timeout=15, check=True, shell=False,
                                   stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
                finally:
                    child.kill()
            evidence["elapsedMs"] = (time.monotonic() - start) * 1000
    evidence.update(exitCode=child.returncode, stdoutSha256=hashlib.sha256(data).hexdigest())
    if errors:
        # Do not put arbitrary child stderr, paths or wallet material in public evidence.
        evidence["stderrSha256"] = hashlib.sha256(errors).hexdigest()
        evidence["errorCodes"] = sorted(set(re.findall(
            r"\b(?:ETIMEDOUT|ECONNRESET|ECONNREFUSED|ENOSPC|EACCES|ERR_ASSERTION)\b",
            errors.decode("utf-8", errors="replace"))))
    require(child.returncode == 0, "Native driver failed. No automatic rerun")
    samples = parse(data)
    require(sum(r["wallMs"] + r["replayMs"] for r in samples) <= evidence["elapsedMs"] + 10,
            "Driver timings exceed process elapsed time")
    evidence["samples"] = samples


def run(args, evidence):
    require(sys.platform == "win32", "Run the pinned Windows binaries on Windows")
    paths, hashes = {}, {}
    for role in ("baseline", "candidate"):
        expected = args[role + "_sha256"].lower()
        require(re.fullmatch("[0-9a-f]{64}", expected), f"Invalid {role} SHA-256")
        paths[role] = executable(args[role])
        hashes[role] = expected
    require(hashes["baseline"] != hashes["candidate"], "Expected two distinct builds")
    node = node_executable()
    driver_hash, node_hash = digest(DRIVER), digest(node)

    def verify_files():
        for role, path in paths.items():
            require(digest(path) == hashes[role], f"{role} SHA-256 mismatch")
        require(digest(DRIVER) == driver_hash and digest(node) == node_hash,
                "Driver or runtime changed during the comparison")

    evidence.update(binarySha256=hashes, driverSha256=driver_hash, nodeSha256=node_hash,
                    limits=LIMITS, order=ORDER, blocks=BLOCKS, size=WIDTH, runs=[])
    verify_files()  # Validate both before launching either of them.
    env = {k: v for k, v in os.environ.items()
           if k.upper() not in ("NODE_OPTIONS", "NODE_PATH", "NODE_EXTRA_CA_CERTS")}
    for role in ORDER:
        attempt = {"role": role}
        evidence["runs"].append(attempt)
        argv = [str(node), str(DRIVER), str(paths[role]), str(BLOCKS), f"--size={WIDTH}", "--pipeline"]
        invoke(argv, env, attempt)
        verify_files()
    evidence["comparisons"] = compare(evidence["runs"])
    return not any(row["failedMetrics"] for row in evidence["comparisons"])


def self_test():
    # Exercise exact boundaries as well as each independent regression.
    for metric, limit in LIMITS.items():
        for ratio, failure in ((1.0, False), (limit, False),
                               (limit + (-0.001 if metric == "wallTps" else 0.001), True)):
            runs = []
            for role in ORDER:
                samples = [{"seats": n, **dict.fromkeys(LIMITS, 100.0)} for n in SEATS]
                if role == "candidate":
                    samples[1][metric] *= ratio
                runs.append({"role": role, "samples": samples})
            four, seven = compare(runs)
            require(not four["failedMetrics"] and seven["failedMetrics"] == ([metric] if failure else []),
                    f"Threshold test failed for {metric}")
    try:
        compare(runs[:-1])
    except ValueError:
        return True
    raise ValueError("Partial ABBA trial passed")


def main():
    evidence = {"startedUtc": datetime.now(timezone.utc).isoformat(), "passed": False}
    try:
        require(sys.version_info >= (3, 11), "Python 3.11 or later required")
        args = options()
        evidence["selfTest"] = args is None
        evidence["passed"] = self_test() if args is None else run(args, evidence)
    except (OSError, subprocess.SubprocessError, ValueError, TypeError, KeyError,
            IndexError, ArithmeticError, RecursionError, KeyboardInterrupt) as error:
        evidence["error"] = str(error) if type(error) is ValueError else type(error).__name__
    evidence["finishedUtc"] = datetime.now(timezone.utc).isoformat()
    print(json.dumps(evidence, allow_nan=False))
    return 0 if evidence["passed"] else 1


if __name__ == "__main__":
    sys.exit(main())
